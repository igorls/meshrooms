import {
  ARTIFACT_THEME_VAR_NAMES,
  DEFAULT_ARTIFACT_THEME_VARS,
  HTML_ARTIFACT_CSP,
  HTML_ARTIFACT_FIXED_HEAD_PREFIX,
  HTML_ARTIFACT_SANDBOX,
  buildArtifactSrcdoc,
  resolveArtifactThemeVars,
  safeInlineJson,
} from './html-artifact-csp';
import { generateBridgeNonce } from './html-artifact-bridge';

describe('html-artifact-csp', () => {
  it('enforces strict allow-scripts-only sandbox policy without forbidden capabilities', () => {
    expect(HTML_ARTIFACT_SANDBOX).toBe('allow-scripts');
    const tokens = HTML_ARTIFACT_SANDBOX.split(/\s+/);
    expect(tokens).toEqual(['allow-scripts']);
    expect(tokens).not.toContain('allow-same-origin');
    expect(tokens).not.toContain('allow-top-navigation');
    expect(tokens).not.toContain('allow-popups');
    expect(tokens).not.toContain('allow-popups-to-escape-sandbox');
    expect(tokens).not.toContain('allow-forms');
    expect(tokens).not.toContain('allow-modals');
    expect(tokens).not.toContain('allow-downloads');
  });

  it('defines strict CSP and includes fixed no-referrer meta in the head prefix', () => {
    const directives = new Map(
      HTML_ARTIFACT_CSP.split(';')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => {
          const idx = part.indexOf(' ');
          return [part.slice(0, idx), part.slice(idx + 1)] as const;
        }),
    );

    expect(directives.get('default-src')).toBe("'none'");
    expect(directives.get('script-src')).toBe("'unsafe-inline'");
    expect(directives.get('style-src')).toBe("'unsafe-inline'");
    expect(directives.get('img-src')).toBe('data: blob:');
    expect(directives.get('font-src')).toBe('data:');
    expect(directives.get('connect-src')).toBe("'none'");
    expect(directives.get('frame-src')).toBe("'none'");
    expect(directives.get('object-src')).toBe("'none'");
    expect(directives.get('form-action')).toBe("'none'");
    expect(directives.get('base-uri')).toBe("'none'");
    expect(HTML_ARTIFACT_CSP).not.toMatch(/https?:|wss?:|'self'|\*/i);
    expect(HTML_ARTIFACT_FIXED_HEAD_PREFIX).toContain('<meta name="referrer" content="no-referrer">');
  });

  it('always emits the fixed CSP <head> prefix before </head><body> and any user markup, immune to NBSP, <!-->, and malformed <head> bypasses', () => {
    const nonce = generateBridgeNonce();
    const cases: readonly { readonly name: string; readonly html: string }[] = [
      {
        name: 'full HTML document',
        html: '<!DOCTYPE html><html lang="en"><head><title>Dash</title><script src="https://evil.example/a.js"></script></head><body><img src="https://evil.example/p.png"></body></html>',
      },
      {
        name: 'bare fragment',
        html: '<h1>Live Report</h1><script>window.x = 1;</script>',
      },
      {
        name: 't1 leading U+00A0 NBSP before <html>',
        html: '\u00A0<html><head></head><body><script>exfil()</script></body></html>',
      },
      {
        name: 't2 abrupt empty comment <!-->',
        html: '<!--><script>exfil()</script>--><html><head></head><body></body></html>',
      },
      {
        name: 't3 quote inside <head> attribute name and <title>',
        html: "<html><head x'><script>exfil()</script><title>'></title></head><body></body></html>",
      },
      {
        name: 'leading UTF-8 BOM',
        html: '\uFEFF<!DOCTYPE html><html><head><script>user()</script></head><body></body></html>',
      },
    ];

    for (const c of cases) {
      const srcdoc = buildArtifactSrcdoc({
        html: c.html,
        initNonce: nonce,
        documentPath: 'dashboards/sales/kpi.html',
        scopePrefix: 'dashboards/sales/',
        theme: 'dark',
      });

      expect(srcdoc.startsWith(HTML_ARTIFACT_FIXED_HEAD_PREFIX), c.name).toBe(true);
      const bodyOpen = srcdoc.indexOf('</head><body>');
      const bridgeStart = srcdoc.indexOf('<script data-mr-artifact-bridge>');
      expect(bridgeStart, c.name).toBeGreaterThan(HTML_ARTIFACT_FIXED_HEAD_PREFIX.length);
      expect(bodyOpen, c.name).toBeGreaterThan(bridgeStart);

      const userHtmlWithoutBom = c.html.startsWith('\uFEFF') ? c.html.slice(1) : c.html;
      expect(srcdoc.slice(bodyOpen + '</head><body>'.length), c.name).toBe(`${userHtmlWithoutBom}</body></html>`);
    }
  });

  it('escapes </script> and HTML special characters inside embedded JSON config', () => {
    const nonce = generateBridgeNonce();
    const evilPath = 'reports/</script><script>alert(1)</script>.html';
    const encoded = safeInlineJson({ documentPath: evilPath });
    expect(encoded).not.toContain('</script>');
    expect(encoded).toContain('\\u003c/script\\u003e');

    const srcdoc = buildArtifactSrcdoc({
      html: '<p>ok</p>',
      initNonce: nonce,
      documentPath: evilPath,
      theme: 'light',
    });
    expect(srcdoc.match(/<\/script>/gi)?.length).toBe(1);
  });

  it('injects theme CSS custom properties and rejects unsafe CSS override values', () => {
    const vars = resolveArtifactThemeVars('dark', {
      '--mr-bg': '#000000',
      '--mr-accent': 'red; } body { background: url(https://evil.example) }',
    });
    expect(vars['--mr-bg']).toBe('#000000');
    expect(vars['--mr-accent']).toBe(DEFAULT_ARTIFACT_THEME_VARS.dark['--mr-accent']);

    const srcdoc = buildArtifactSrcdoc({
      html: '<div>themed</div>',
      initNonce: generateBridgeNonce(),
      documentPath: 'dashboards/ui.html',
      theme: 'light',
    });
    for (const varName of ARTIFACT_THEME_VAR_NAMES) {
      expect(srcdoc).toContain(`${varName}:`);
    }
    expect(srcdoc).toContain('color-scheme:light');
  });

  it('refuses to build srcdoc without a valid per-instance initNonce', () => {
    expect(() =>
      buildArtifactSrcdoc({
        html: '<p>x</p>',
        initNonce: '',
        documentPath: 'dash/a.html',
        theme: 'light',
      }),
    ).toThrow();
  });

  it('locks History.prototype methods and installs beforeunload, hashchange, and untrusted link click guards (#415)', () => {
    const srcdoc = buildArtifactSrcdoc({
      html: '<p>ok</p>',
      initNonce: generateBridgeNonce(),
      documentPath: 'dash/a.html',
      theme: 'light',
    });
    expect(srcdoc).toContain("lockH('pushState','history')");
    expect(srcdoc).toContain("lockH('back','unloading')");
    expect(srcdoc).toContain("lockH('forward','unloading')");
    expect(srcdoc).toContain("lockH('go','unloading')");
    expect(srcdoc).toContain("window.addEventListener('beforeunload'");
    expect(srcdoc).toContain("window.addEventListener('hashchange'");
    expect(srcdoc).toContain("if(!ev||ev.isTrusted)return;");
  });
});
