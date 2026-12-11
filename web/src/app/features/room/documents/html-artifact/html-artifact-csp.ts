/**
 * Security-hardened CSP, theme tokens, and fixed-prefix `srcdoc` assembly
 * for sandboxed live HTML artifacts (`docs/flows/html-artifacts.md`).
 *
 * Security invariants:
 * - Never splices into user markup with a hand-rolled HTML parser. Always emits
 *   a fixed `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta CSP>...`
 *   prefix before `</head><body>` and the user's markup, so browsers always parse and
 *   enforce CSP and execute the bootstrap shim before any user tag or script.
 * - Binds `MessagePort.prototype.postMessage` once to the private port before user
 *   scripts run (zero runtime `Function.prototype.call` lookup), reads `MessageEvent`
 *   payloads via captured `Reflect.apply` + `MessageEvent.prototype.data` getter,
 *   registers `pagehide` and trusted `load` in the capture phase, and answers parent
 *   `ping` probes with `pong` so user scripts cannot forge or suppress teardown.
 * - Queues and paces `window.meshrooms.vfs.*` calls inside the bootstrap (bounded
 *   in-flight, per-second rate, queue depth, raw path length, and per-request timeout)
 *   so honest dashboards fanning out over many files settle cleanly without tripping
 *   parent abuse limits or hanging.
 * - Intercepts same-document `#` fragment links so table-of-contents anchors scroll
 *   in place instead of navigating the frame to the parent app URL.
 *
 * Pure TypeScript with zero Angular or network dependencies.
 */

export type ArtifactTheme = 'light' | 'dark';

export type ArtifactThemeVarName =
  | '--mr-bg'
  | '--mr-surface'
  | '--mr-text'
  | '--mr-muted'
  | '--mr-border'
  | '--mr-accent';

export type ArtifactThemeVars = Readonly<Record<ArtifactThemeVarName, string>>;

/**
 * Strict iframe `sandbox` attribute value.
 *
 * Strictly forbids `allow-same-origin`, `allow-top-navigation`, `allow-popups`,
 * `allow-popups-to-escape-sandbox`, `allow-forms`, `allow-modals`, and `allow-downloads`
 * so the artifact always executes in an opaque `null` origin isolated from parent
 * storage, cookies, and keys.
 */
export const HTML_ARTIFACT_SANDBOX = 'allow-scripts' as const;

/**
 * Strict Content Security Policy injected before any user HTML/scripts.
 * Blocks external scripts, stylesheets, most images/fonts, fetch/XHR/WS, plugins,
 * form submissions, and `<base>` hijacking.
 *
 * Known browser boundaries documented in `docs/flows/html-artifacts.md`:
 * Chromium/Chrome WebRTC STUN/TURN, link hints (`dns-prefetch`, `preconnect`, and
 * `prerender` in Chromium), referrer overrides in Firefox/WebKit, Firefox static
 * `srcset` preload beacons, and nested `srcdoc` frames (which inherit CSP and
 * cannot reach the bridge). Frame self-navigation is blocked by the host page's
 * exact-shell `frame-src` policy, server 403 `Sec-Fetch-Dest` checks, and the
 * bootstrap's `beforeunload`/untrusted-click/`History.prototype` guards.
 */
export const HTML_ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';" as const;

/** Fixed document prefix guaranteed to open `<head>` with charset, no-referrer, and CSP before any user content. */
export const HTML_ARTIFACT_FIXED_HEAD_PREFIX =
  `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">` as const;

/** Versioned `postMessage` handshake channel tag used once to transfer the `MessagePort`. */
export const HTML_ARTIFACT_BRIDGE_CHANNEL = 'mr-artifact-v1' as const;

export const ARTIFACT_THEME_VAR_NAMES: readonly ArtifactThemeVarName[] = [
  '--mr-bg',
  '--mr-surface',
  '--mr-text',
  '--mr-muted',
  '--mr-border',
  '--mr-accent',
] as const;

export const DEFAULT_ARTIFACT_THEME_VARS: Readonly<Record<ArtifactTheme, ArtifactThemeVars>> = {
  light: {
    '--mr-bg': '#ffffff',
    '--mr-surface': '#f8fafc',
    '--mr-text': '#202b3b',
    '--mr-muted': '#626d7d',
    '--mr-border': '#e2e7ee',
    '--mr-accent': '#285de5',
  },
  dark: {
    '--mr-bg': '#111926',
    '--mr-surface': '#162131',
    '--mr-text': '#e6edf5',
    '--mr-muted': '#98a6b8',
    '--mr-border': '#223146',
    '--mr-accent': '#3263e0',
  },
};

const SAFE_CSS_VALUE_RE = /^[#a-zA-Z0-9(),.%+\s/-]{1,80}$/;

/** Resolves a validated map of `--mr-*` theme custom properties for the given theme. */
export function resolveArtifactThemeVars(
  theme: ArtifactTheme,
  overrides?: Partial<Record<ArtifactThemeVarName, string>>,
): ArtifactThemeVars {
  const defaults = DEFAULT_ARTIFACT_THEME_VARS[theme];
  const resolved: Record<ArtifactThemeVarName, string> = { ...defaults };
  if (overrides) {
    for (const key of ARTIFACT_THEME_VAR_NAMES) {
      const candidate = overrides[key]?.trim();
      if (candidate && SAFE_CSS_VALUE_RE.test(candidate)) {
        resolved[key] = candidate;
      }
    }
  }
  return resolved;
}

/** Reads the active Meshrooms CSS tokens from a document root, falling back to built-in palettes. */
export function readHostArtifactThemeVars(doc: Document | null | undefined, theme: ArtifactTheme): ArtifactThemeVars {
  const win = doc?.defaultView;
  if (!doc || !win || typeof win.getComputedStyle !== 'function') {
    return DEFAULT_ARTIFACT_THEME_VARS[theme];
  }
  const styles = win.getComputedStyle(doc.documentElement);
  const pick = (prop: string): string => styles.getPropertyValue(prop).trim();
  return resolveArtifactThemeVars(theme, {
    '--mr-bg': pick('--color-surface'),
    '--mr-surface': pick('--color-surface-2'),
    '--mr-text': pick('--color-text'),
    '--mr-muted': pick('--color-text-muted'),
    '--mr-border': pick('--color-border'),
    '--mr-accent': pick('--color-accent'),
  });
}

export interface BuildArtifactSrcdocOptions {
  readonly html: string;
  /** Fresh 256-bit random one-time handshake nonce used solely to transfer the `MessagePort`. */
  readonly initNonce: string;
  readonly documentPath: string;
  /** Folder prefix readable by this artifact (e.g. `'dashboards/sales/'`), or `null` when self-only/unscoped. */
  readonly scopePrefix?: string | null;
  readonly theme: ArtifactTheme;
  readonly themeVars?: ArtifactThemeVars;
}

/**
 * Serializes a value as JSON safe for embedding inside an inline `<script>` tag
 * (escapes `<`, `>`, `&`, U+2028, and U+2029 to prevent `</script>` breakout).
 */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Builds the `<style>` tag defining `:root` color-scheme and `--mr-*` theme custom properties. */
function buildThemeStyleTag(theme: ArtifactTheme, vars: ArtifactThemeVars): string {
  const declarations = ARTIFACT_THEME_VAR_NAMES.map(key => `${key}:${vars[key]}`).join(';');
  return `<style data-mr-artifact-theme>:root{color-scheme:${theme};${declarations};}</style>`;
}

/**
 * Builds the self-contained inline bootstrap `<script>` shim injected inside the
 * fixed `<head>` right after CSP and theme styles.
 *
 * Creates a `MessageChannel` bound to this `srcdoc` document (private from other
 * documents / navigated pages) and transfers `port2` once to `window.parent` with
 * the one-time `initNonce`.
 */
export function buildArtifactBootstrapScript(options: {
  readonly initNonce: string;
  readonly documentPath: string;
  readonly scopePrefix?: string | null;
  readonly theme: ArtifactTheme;
}): string {
  const cfg = safeInlineJson({
    channel: HTML_ARTIFACT_BRIDGE_CHANNEL,
    nonce: options.initNonce,
    documentPath: options.documentPath,
    scopePrefix: options.scopePrefix ?? null,
    theme: options.theme,
  });

  const body =
    `(function(){'use strict';` +
    `var C=${cfg};` +
    `var bindFn=Function.prototype.bind;` +
    `var applyFn=typeof Reflect!=='undefined'&&Reflect.apply?Reflect.apply:null;` +
    `var rawPost=typeof MessagePort!=='undefined'&&MessagePort.prototype&&MessagePort.prototype.postMessage;` +
    `var msgDataDesc=typeof MessageEvent!=='undefined'&&MessageEvent.prototype&&Object.getOwnPropertyDescriptor?Object.getOwnPropertyDescriptor(MessageEvent.prototype,'data'):null;` +
    `var msgDataGet=msgDataDesc&&typeof msgDataDesc.get==='function'?msgDataDesc.get:null;` +
    `var readMsgData=msgDataGet&&applyFn?function(ev){try{return applyFn(msgDataGet,ev,[]);}catch(_e){return ev.data;}}:function(ev){return ev.data;};` +
    `var nowFn=Date.now;` +
    `var setTimer=bindFn?bindFn.call(window.setTimeout,window):function(fn,ms){return window.setTimeout(fn,ms);};` +
    `var clearTimer=bindFn?bindFn.call(window.clearTimeout,window):function(id){window.clearTimeout(id);};` +
    `var jsonParse=JSON.parse;` +
    `var hasOwn=Object.prototype.hasOwnProperty;` +
    `var isArr=Array.isArray;` +
    `var MAX_IN_FLIGHT=24,MAX_PER_SEC=120,MAX_QUEUE=1024,REQ_TIMEOUT_MS=15000,MAX_RAW_PATH=512;` +
    `var nextId=1,inFlight=0,closed=false,pumpTimer=null;` +
    `var pending=new Map(),queue=[],sentTimes=[],vfsListeners=new Set(),themeListeners=new Set(),currentTheme=C.theme;` +
    `var ch=new MessageChannel();var port=ch.port1;` +
    `var sendPort=rawPost&&bindFn?bindFn.call(rawPost,port):function(m){port.postMessage(m);};` +
    `function send(msg){try{sendPort(msg);}catch(_e){}}` +
    `function makeErr(code,message){var e=new Error(String(message||'VFS bridge error'));if(code)e.code=String(code);return e;}` +
    `function failAll(code,message){` +
    `closed=true;` +
    `if(pumpTimer!==null){clearTimer(pumpTimer);pumpTimer=null;}` +
    `while(queue.length>0){var q=queue.shift();try{q.reject(makeErr(code,message));}catch(_e){}}` +
    `pending.forEach(function(entry){if(entry.timer!==null)clearTimer(entry.timer);try{entry.reject(makeErr(code,message));}catch(_e){}});` +
    `pending.clear();inFlight=0;` +
    `}` +
    `function pump(){` +
    `if(pumpTimer!==null){clearTimer(pumpTimer);pumpTimer=null;}` +
    `if(closed||queue.length===0)return;` +
    `var now=nowFn();` +
    `var cutoff=now-1010;` +
    `while(sentTimes.length>0&&sentTimes[0]<=cutoff){sentTimes.shift();}` +
    `while(queue.length>0&&inFlight<MAX_IN_FLIGHT&&sentTimes.length<MAX_PER_SEC){` +
    `var item=queue.shift();` +
    `var id=nextId++;` +
    `inFlight++;` +
    `sentTimes.push(now);` +
    `var timer=setTimer((function(reqId){return function(){` +
    `var entry=pending.get(reqId);if(!entry)return;` +
    `pending.delete(reqId);inFlight=Math.max(0,inFlight-1);` +
    `entry.reject(makeErr('VFS_TIMEOUT','VFS bridge request timed out.'));` +
    `pump();` +
    `};})(id),REQ_TIMEOUT_MS);` +
    `pending.set(id,{resolve:item.resolve,reject:item.reject,timer:timer});` +
    `var msg={type:'request',id:id,op:item.op};` +
    `if(item.hasPath)msg.path=item.path;` +
    `if(item.hasPrefix)msg.prefix=item.prefix;` +
    `send(msg);` +
    `}` +
    `if(queue.length>0&&inFlight<MAX_IN_FLIGHT&&sentTimes.length>=MAX_PER_SEC){` +
    `var waitMs=Math.max(5,(sentTimes[0]+1010)-nowFn());` +
    `pumpTimer=setTimer(pump,waitMs);` +
    `}` +
    `}` +
    `function call(op,payload){` +
    `if(closed){return Promise.reject(makeErr('BRIDGE_CLOSED','Artifact bridge is closed.'));}` +
    `var hasPath=!!(payload&&typeof payload==='object'&&'path' in payload);` +
    `var hasPrefix=!!(payload&&typeof payload==='object'&&'prefix' in payload);` +
    `if(hasPath&&typeof payload.path==='string'&&payload.path.length>MAX_RAW_PATH){` +
    `return Promise.reject(makeErr('VFS_INVALID_PATH','VFS path exceeds maximum length.'));` +
    `}` +
    `if(hasPrefix&&typeof payload.prefix==='string'&&payload.prefix.length>MAX_RAW_PATH){` +
    `return Promise.reject(makeErr('VFS_INVALID_PATH','VFS prefix exceeds maximum length.'));` +
    `}` +
    `if(queue.length>=MAX_QUEUE){` +
    `return Promise.reject(makeErr('RATE_LIMITED','Too many queued VFS requests.'));` +
    `}` +
    `return new Promise(function(resolve,reject){` +
    `queue.push({op:op,hasPath:hasPath,path:hasPath?payload.path:undefined,hasPrefix:hasPrefix,prefix:hasPrefix?payload.prefix:undefined,resolve:resolve,reject:reject});` +
    `pump();` +
    `});}` +
    `function applyTheme(theme,vars){` +
    `currentTheme=theme==='dark'?'dark':'light';` +
    `var root=document.documentElement;` +
    `if(root&&root.style){` +
    `root.style.colorScheme=currentTheme;` +
    `if(vars&&typeof vars==='object'){` +
    `for(var k in vars){if(applyFn?applyFn(hasOwn,vars,[k]):hasOwn.call(vars,k)){if(k.indexOf('--mr-')===0){root.style.setProperty(k,String(vars[k]));}}}` +
    `}}` +
    `themeListeners.forEach(function(fn){try{fn(currentTheme);}catch(_e){}});` +
    `}` +
    `port.onmessage=function(ev){` +
    `var d=readMsgData(ev);if(!d||typeof d!=='object')return;` +
    `if(d.type==='ping'){` +
    `send({type:'pong',id:d.id});return;` +
    `}else if(d.type==='closed'){` +
    `failAll('BRIDGE_CLOSED','Artifact bridge was closed.');return;` +
    `}else if(d.type==='response'){` +
    `var entry=pending.get(d.id);if(!entry)return;pending.delete(d.id);` +
    `if(entry.timer!==null)clearTimer(entry.timer);` +
    `inFlight=Math.max(0,inFlight-1);` +
    `if(d.ok){entry.resolve(d.result);}else{` +
    `entry.reject(makeErr(d.error&&d.error.code,d.error&&d.error.message?String(d.error.message):'VFS bridge error'));` +
    `}` +
    `pump();` +
    `}else if(d.type==='vfs-change'){` +
    `var paths=isArr(d.paths)?d.paths.slice():[];` +
    `vfsListeners.forEach(function(fn){try{fn({paths:paths});}catch(_e){}});` +
    `}else if(d.type==='theme-change'){` +
    `applyTheme(d.theme,d.vars);` +
    `}};` +
    `if(typeof port.start==='function')port.start();` +
    `function reportError(message,line,column){` +
    `send({type:'runtime-error',message:String(message||'Uncaught error').slice(0,500),line:typeof line==='number'?line:undefined,column:typeof column==='number'?column:undefined});` +
    `}` +
    `window.addEventListener('error',function(ev){` +
    `var msg=(ev&&ev.error&&ev.error.message)||ev.message||'Uncaught error';` +
    `reportError(msg,ev&&ev.lineno,ev&&ev.colno);` +
    `});` +
    `window.addEventListener('unhandledrejection',function(ev){` +
    `var r=ev&&ev.reason;` +
    `var msg=(r&&typeof r==='object'&&'message' in r&&r.message)?r.message:String(r||'Unhandled promise rejection');` +
    `reportError(msg);` +
    `});` +
    `window.addEventListener('keydown',function(ev){` +
    `if(ev&&ev.isTrusted&&ev.key==='Escape'&&!ev.defaultPrevented){send({type:'escape'});}` +
    `});` +
    `try{var hp=window.History&&window.History.prototype;if(hp){` +
    `var lockH=function(name,kind){try{Object.defineProperty(hp,name,{value:function(){send({type:kind});},writable:false,configurable:false});}catch(_e){}};` +
    `lockH('pushState','history');lockH('back','unloading');lockH('forward','unloading');lockH('go','unloading');}}catch(_e){}` +
    `window.addEventListener('hashchange',function(){send({type:'history'});},true);` +
    `window.addEventListener('beforeunload',function(){send({type:'unloading'});},true);` +
    `window.addEventListener('pagehide',function(){` +
    `send({type:'unloading'});` +
    `},true);` +
    `window.addEventListener('load',function(ev){` +
    `if(ev&&ev.isTrusted){send({type:'loaded'});}` +
    `},true);` +
    `window.addEventListener('click',function(ev){` +
    `if(!ev||ev.isTrusted)return;` +
    `var t=ev.target;` +
    `while(t&&t.nodeType===1){var tag=t.tagName;if(tag==='A'||tag==='AREA'){var h=t.getAttribute('href');` +
    `if(h!==null&&h.charAt(0)!=='#'){ev.preventDefault();send({type:'unloading'});return;}}t=t.parentNode;}` +
    `},true);` +
    `document.addEventListener('click',function(ev){` +
    `if(!ev||ev.defaultPrevented||ev.button!==0||ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey)return;` +
    `var el=ev.target;` +
    `while(el&&el.nodeType===1&&el.tagName!=='A'){el=el.parentElement;}` +
    `if(!el||el.tagName!=='A')return;` +
    `var href=el.getAttribute('href');` +
    `if(!href||href.charAt(0)!=='#')return;` +
    `ev.preventDefault();` +
    `var id=href.slice(1);` +
    `if(!id){try{window.scrollTo(0,0);}catch(_e){}return;}` +
    `var decoded=id;try{decoded=decodeURIComponent(id);}catch(_e){}` +
    `var target=document.getElementById(decoded)||(document.getElementsByName&&document.getElementsByName(decoded)[0]);` +
    `if(target&&typeof target.scrollIntoView==='function'){target.scrollIntoView();}` +
    `});` +
    `var vfs=Object.freeze({` +
    `read:function(path){return call('vfs.read',{path:path});},` +
    `readJson:function(path){return call('vfs.read',{path:path}).then(function(doc){return jsonParse(doc.content);});},` +
    `list:function(prefix){return call('vfs.list',prefix===undefined?{}:{prefix:prefix});},` +
    `onChange:function(cb){if(typeof cb!=='function')throw new TypeError('onChange callback must be a function');vfsListeners.add(cb);return function(){vfsListeners.delete(cb);};}` +
    `});` +
    `var api={};` +
    `Object.defineProperties(api,{` +
    `vfs:{value:vfs,enumerable:true},` +
    `documentPath:{value:C.documentPath,enumerable:true},` +
    `scopePrefix:{value:C.scopePrefix,enumerable:true},` +
    `theme:{get:function(){return currentTheme;},enumerable:true},` +
    `onThemeChange:{value:function(cb){if(typeof cb!=='function')throw new TypeError('onThemeChange callback must be a function');themeListeners.add(cb);return function(){themeListeners.delete(cb);};},enumerable:true}` +
    `});` +
    `Object.freeze(api);` +
    `Object.defineProperty(window,'meshrooms',{value:api,writable:false,configurable:false,enumerable:true});` +
    `try{window.parent.postMessage({channel:C.channel,type:'init',nonce:C.nonce},'*',[ch.port2]);}catch(_e){}` +
    `if(document.currentScript&&document.currentScript.parentNode){document.currentScript.parentNode.removeChild(document.currentScript);}` +
    `})();`;

  return `<script data-mr-artifact-bridge>${body}</script>`;
}

/**
 * Builds the hardened `srcdoc` HTML string for a sandboxed live HTML artifact.
 *
 * Guarantees:
 * 1. Always begins with `HTML_ARTIFACT_FIXED_HEAD_PREFIX` (`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta CSP>`),
 *    never splicing into user markup — so leading U+00A0, `<!-->`, malformed `<head>` attributes,
 *    or `<title>` RCDATA tricks can never push CSP out of `<head>`.
 * 2. Theme CSS custom properties (`--mr-*`) and the `MessagePort` bootstrap shim
 *    execute inside `<head>` before `<body>` and any user markup or scripts.
 */
export function buildArtifactSrcdoc(options: BuildArtifactSrcdocOptions): string {
  if (!options.initNonce || options.initNonce.length < 16) {
    throw new Error('Artifact srcdoc requires a random per-instance initNonce.');
  }

  const vars = resolveArtifactThemeVars(options.theme, options.themeVars);
  const themeStyle = buildThemeStyleTag(options.theme, vars);
  const bridgeScript = buildArtifactBootstrapScript({
    initNonce: options.initNonce,
    documentPath: options.documentPath,
    scopePrefix: options.scopePrefix,
    theme: options.theme,
  });
  const userMarkup = options.html.startsWith('\uFEFF') ? options.html.slice(1) : options.html;

  return `${HTML_ARTIFACT_FIXED_HEAD_PREFIX}${themeStyle}${bridgeScript}</head><body>${userMarkup}</body></html>`;
}
