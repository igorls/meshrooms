/**
 * The document a card runs in (#407): the HTML the sandboxed frame is handed, built around the author's fragment.
 *
 * It reuses the policy of sandboxed HTML documents unchanged (html-artifact-csp.ts: the fixed head with its
 * Content-Security-Policy, scripts only), and adds what a card needs and nothing else:
 * - the theme layer: the `--ui-*` variables, each with a fixed light and dark value so a card is readable before the
 *   room theme arrives, and the rules for the `.ui-*` classes of the authoring contract;
 * - a small script that hands the app one private port, reports the card's height over it and applies a theme switch.
 *
 * The policy refuses requests, but it is not a promise that a running script reaches no outside host: the review of
 * #407 measured WebRTC, dns-prefetch and preconnect getting out. Nothing here or in the app's words may say otherwise.
 *
 * A card has no bridge to the room: no documents, no member data, no way to send. The port carries the height one way
 * and the theme the other. A plain `.html` Preview gets the same frame without the theme layer.
 */
import { HTML_ARTIFACT_FIXED_HEAD_PREFIX, safeInlineJson, type ArtifactTheme } from '../../documents/html-artifact/html-artifact-csp';
import type { CardFrameMode } from './card-model';

/** The channel name on the one message a card document posts to its parent. Distinct from the documents bridge's. */
export const CARD_CHANNEL = 'mr-card-v1' as const;

/** The variables a card may rely on: the whole list, in the contract's order. */
export const CARD_UI_VAR_NAMES = [
  '--ui-bg',
  '--ui-surface',
  '--ui-surface-2',
  '--ui-ink',
  '--ui-muted',
  '--ui-border',
  '--ui-accent',
  '--ui-accent-ink',
  '--ui-ok',
  '--ui-warn',
  '--ui-danger',
  '--ui-radius',
  '--ui-radius-sm',
  '--ui-font',
  '--ui-mono',
] as const;
export type CardUiVarName = (typeof CARD_UI_VAR_NAMES)[number];
export type CardUiVars = Readonly<Record<CardUiVarName, string>>;

/** The classes of the authoring contract: the rules below style exactly these. */
export const CARD_UI_CLASSES = [
  'ui-card',
  'ui-grid',
  'ui-row',
  'ui-spread',
  'ui-stack',
  'ui-stat',
  'ui-kpi',
  'ui-label',
  'ui-pill',
  'ui-bar',
  'ui-mono',
  'ui-muted',
  'ui-divider',
  'ui-bleed',
  'ui-btn',
  'ui-btn-ghost',
] as const;

// The frame loads no fonts (font-src is data: only), so the font variables name what the reader's system has.
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const MONO = "ui-monospace, 'Cascadia Mono', Consolas, Menlo, monospace";

/** The fixed values: what a card shows before the room theme arrives, and when the app gives none. */
export const DEFAULT_CARD_UI_VARS: Readonly<Record<ArtifactTheme, CardUiVars>> = {
  light: {
    '--ui-bg': '#ffffff',
    '--ui-surface': '#f8fafc',
    '--ui-surface-2': '#eef2f7',
    '--ui-ink': '#202b3b',
    '--ui-muted': '#626d7d',
    '--ui-border': '#e2e7ee',
    '--ui-accent': '#285de5',
    '--ui-accent-ink': '#ffffff',
    '--ui-ok': '#1f7a57',
    '--ui-warn': '#8a6410',
    '--ui-danger': '#b3261e',
    '--ui-radius': '10px',
    '--ui-radius-sm': '6px',
    '--ui-font': FONT,
    '--ui-mono': MONO,
  },
  dark: {
    '--ui-bg': '#111926',
    '--ui-surface': '#162131',
    '--ui-surface-2': '#1c2a3d',
    '--ui-ink': '#e6edf5',
    '--ui-muted': '#98a6b8',
    '--ui-border': '#223146',
    '--ui-accent': '#3263e0',
    '--ui-accent-ink': '#ffffff',
    '--ui-ok': '#7ed6b2',
    '--ui-warn': '#f0c975',
    '--ui-danger': '#f6a094',
    '--ui-radius': '10px',
    '--ui-radius-sm': '6px',
    '--ui-font': FONT,
    '--ui-mono': MONO,
  },
};

/** The app's tokens the colours come from. Radius and fonts stay fixed: they are the contract's, not the theme's. */
const HOST_TOKENS: Partial<Record<CardUiVarName, string>> = {
  '--ui-bg': '--color-surface',
  '--ui-surface': '--color-surface-2',
  '--ui-surface-2': '--color-surface-soft',
  '--ui-ink': '--color-text',
  '--ui-muted': '--color-text-muted',
  '--ui-border': '--color-border',
  '--ui-accent': '--color-accent',
  '--ui-accent-ink': '--color-text-on-accent',
  '--ui-ok': '--color-success-text',
  '--ui-warn': '--color-warn-text',
  '--ui-danger': '--color-error-text',
};

// A colour as the app's tokens write one: nothing that could close the declaration or open another.
const SAFE_COLOR = /^[#a-zA-Z0-9(),.%\s/-]{1,80}$/;

/** The card variables for a theme: the fixed values, with the colours the app's own theme gives where they are safe. */
export function resolveCardUiVars(theme: ArtifactTheme, colors?: Partial<Record<CardUiVarName, string>>): CardUiVars {
  const resolved: Record<CardUiVarName, string> = { ...DEFAULT_CARD_UI_VARS[theme] };
  if (colors) {
    for (const name of CARD_UI_VAR_NAMES) {
      if (!HOST_TOKENS[name]) continue;
      const value = colors[name]?.trim();
      if (value && SAFE_COLOR.test(value)) resolved[name] = value;
    }
  }
  return resolved;
}

/** The card variables read from the app's document, as its theme stands now. */
export function readHostCardUiVars(doc: Document | null | undefined, theme: ArtifactTheme): CardUiVars {
  const win = doc?.defaultView;
  if (!doc || !win || typeof win.getComputedStyle !== 'function') return DEFAULT_CARD_UI_VARS[theme];
  const styles = win.getComputedStyle(doc.documentElement);
  const colors: Partial<Record<CardUiVarName, string>> = {};
  for (const name of CARD_UI_VAR_NAMES) {
    const token = HOST_TOKENS[name];
    if (token) colors[name] = styles.getPropertyValue(token);
  }
  return resolveCardUiVars(theme, colors);
}

const declarations = (vars: CardUiVars) => CARD_UI_VAR_NAMES.map(name => `${name}:${vars[name]}`).join(';');

/**
 * The rules for the contract's classes. Written for this app; only the names are shared with the convention agents
 * use elsewhere. Everything is drawn from the `--ui-*` variables, so a theme switch restyles a card without a reload.
 */
export const CARD_UI_RULES = [
  '*,*::before,*::after{box-sizing:border-box}',
  'html{-webkit-text-size-adjust:100%}',
  'body{margin:0;background:var(--ui-bg);color:var(--ui-ink);font:14px/1.45 var(--ui-font);overflow-wrap:anywhere}',
  'body[data-frame="card"]{padding:16px}',
  'body[data-frame="bleed"]{padding:0}',
  'h1,h2,h3,h4,p{margin:0}',
  'img,svg,canvas{max-width:100%}',
  '.ui-card{background:var(--ui-surface);border:1px solid var(--ui-border);border-radius:var(--ui-radius);padding:14px}',
  '.ui-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px}',
  '.ui-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
  '.ui-spread{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}',
  '.ui-stack{display:flex;flex-direction:column;gap:8px}',
  '.ui-stat{display:flex;flex-direction:column;gap:2px;min-width:0}',
  '.ui-kpi{font-size:26px;line-height:1.15;font-weight:650;font-variant-numeric:tabular-nums}',
  '.ui-label{font-size:12px;line-height:1.3;color:var(--ui-muted);letter-spacing:.02em}',
  '.ui-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:var(--ui-surface-2);border:1px solid var(--ui-border);font-size:12px;line-height:1.4;white-space:nowrap}',
  '.ui-bar{height:8px;border-radius:999px;background:var(--ui-surface-2);overflow:hidden}',
  '.ui-bar>*{display:block;height:100%;border-radius:inherit;background:var(--ui-accent)}',
  '.ui-mono{font-family:var(--ui-mono);font-size:13px;font-variant-numeric:tabular-nums}',
  '.ui-muted{color:var(--ui-muted)}',
  '.ui-divider{height:1px;border:0;margin:4px 0;background:var(--ui-border)}',
  'body[data-frame="card"] .ui-bleed{margin-left:-16px;margin-right:-16px}',
  '.ui-btn,.ui-btn-ghost{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:6px 12px;border-radius:var(--ui-radius-sm);font:inherit;font-weight:600;cursor:pointer}',
  '.ui-btn{background:var(--ui-accent);color:var(--ui-accent-ink);border:1px solid var(--ui-accent)}',
  '.ui-btn-ghost{background:transparent;color:var(--ui-ink);border:1px solid var(--ui-border)}',
  '.ui-btn:focus-visible,.ui-btn-ghost:focus-visible{outline:2px solid var(--ui-accent);outline-offset:2px}',
  '.ui-btn:disabled,.ui-btn-ghost:disabled{opacity:.55;cursor:default}',
  '.ui-btn[aria-pressed="true"],.ui-btn-ghost[aria-pressed="true"]{background:var(--ui-surface-2);color:var(--ui-ink);border-color:var(--ui-accent)}',
].join('');

/**
 * The script every card document starts with. It makes one MessageChannel, keeps one end and posts the other to the
 * parent once, with the per-frame nonce the app made. Over it the card reports its height (whenever its content
 * changes size, at most ten times a second) and takes a theme switch. It exposes nothing to the author's script, takes
 * the port's methods and the reader of a message's data before that script can replace them, and removes itself.
 */
export function buildCardBootstrapScript(options: { readonly nonce: string; readonly themed: boolean }): string {
  const cfg = safeInlineJson({ channel: CARD_CHANNEL, nonce: options.nonce, themed: options.themed, vars: options.themed ? CARD_UI_VAR_NAMES : [] });
  const body =
    `(function(){'use strict';` +
    `var C=${cfg};` +
    `var ch=new MessageChannel(),port=ch.port1,last=-1,queued=false,sentAt=0,themed=C.themed===true;` +
    // Bound now, before any of the card's own code runs. Nothing here is looked up again when a message is sent, so a
    // card that later replaces `postMessage`, `call`, `bind` or `setTimeout` is never handed the port.
    `var post=MessagePort.prototype.postMessage.bind(port),later=window.setTimeout.bind(window),now=Date.now;` +
    `var raf=window.requestAnimationFrame?window.requestAnimationFrame.bind(window):function(fn){return later(fn,16);};` +
    `function send(m){try{post(m);}catch(_e){}}` +
    // The reader of a message's data, taken now for the same reason. Read through `ev.data` later, a getter the card had
    // put on MessageEvent.prototype would run with the event in hand, and the event leads to the port. Without it, no
    // theme is read.
    `var dataDesc=Object.getOwnPropertyDescriptor(MessageEvent.prototype,'data');` +
    `var dataOf=dataDesc&&typeof dataDesc.get==='function'?Function.prototype.call.bind(dataDesc.get):null;` +
    `function measure(){var wait=100-(now()-sentAt);if(wait>0&&wait<=100){later(measure,wait);return;}` +
    `queued=false;var d=document.documentElement,b=document.body;if(!d)return;` +
    `var h=Math.ceil(Math.max(d.scrollHeight,b?b.scrollHeight:0));` +
    `if(h!==last){last=h;sentAt=now();send({type:'height',px:h});}}` +
    `function queue(){if(queued)return;queued=true;raf(measure);}` +
    // While the port's message is handled, `window.event` is that message, and its target is the port: any of the card's
    // code that ran then (a hooked style setter, a getter on the document) could take it. So the handler only reads the
    // data, through the captured getter, and the theme is applied by a timer, once the event is over.
    `port.onmessage=function(ev){if(!dataOf||!themed)return;var d;try{d=dataOf(ev);}catch(_e){return;}later(function(){theme(d);},0);};` +
    `function theme(d){if(!d||d.type!=='theme')return;` +
    `var root=document.documentElement;if(!root||!root.style)return;` +
    `root.style.colorScheme=d.theme==='dark'?'dark':'light';` +
    `var v=d.vars;if(v&&typeof v==='object'){for(var i=0;i<C.vars.length;i++){var k=C.vars[i];if(typeof v[k]==='string')root.style.setProperty(k,v[k]);}}` +
    `queue();}` +
    `function start(){if(typeof ResizeObserver==='function'){var ro=new ResizeObserver(queue);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}` +
    `window.addEventListener('load',queue);window.addEventListener('resize',queue);queue();send({type:'ready'});}` +
    // Stop a card from adding entries to, or moving, the page's history without a reader gesture (#436), and report
    // frame navigations immediately (including in Firefox, which fires no `load` on a blocked navigation).
    `try{var hp=window.History&&window.History.prototype;if(hp){` +
    `var lock=function(name,kind){try{Object.defineProperty(hp,name,{value:function(){send({type:kind});},writable:false,configurable:false});}catch(_e){}};` +
    `lock('pushState','history');lock('back','nav');lock('forward','nav');lock('go','nav');}}catch(_e){}` +
    `window.addEventListener('hashchange',function(){send({type:'history'});});` +
    `window.addEventListener('beforeunload',function(){send({type:'nav'});});` +
    `window.addEventListener('click',function(ev){if(ev.isTrusted)return;var t=ev.target;` +
    `while(t&&t.nodeType===1){var tag=t.tagName;if(tag==='A'||tag==='AREA'){var href=t.getAttribute('href');` +
    `if(href!==null){ev.preventDefault();send({type:href.charAt(0)==='#'?'history':'nav'});return;}}t=t.parentNode;}},true);` +
    `if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',start,{once:true});}else{start();}` +
    `try{window.parent.postMessage({channel:C.channel,type:'init',nonce:C.nonce},'*',[ch.port2]);}catch(_e){}` +
    `if(document.currentScript&&document.currentScript.parentNode){document.currentScript.parentNode.removeChild(document.currentScript);}` +
    `})();`;
  return `<script data-mr-card>${body}</script>`;
}

export interface BuildCardDocumentOptions {
  /** The author's HTML, as the attachment holds it. Never parsed or changed by the app. */
  readonly html: string;
  /** A random value made for this one frame: the parent accepts the card's port only with it. */
  readonly nonce: string;
  /** `card` (padded) or `bleed` (edge to edge). A plain Preview is `bleed` with no theme layer. */
  readonly frame: CardFrameMode;
  /** Whether the theme layer goes in: yes for a card, no for a plain `.html` Preview. */
  readonly themed: boolean;
  readonly theme: ArtifactTheme;
  readonly vars?: CardUiVars;
}

/**
 * The whole document for the frame. It always starts with the fixed head (charset, no referrer, the policy), then the
 * theme layer and the script, and only then the author's markup inside `<body>`: nothing the author writes can come
 * before the policy.
 */
export function buildCardDocument(options: BuildCardDocumentOptions): string {
  if (!options.nonce || options.nonce.length < 16) throw new Error('A card document needs a random nonce made for its frame.');
  const vars = options.vars ?? DEFAULT_CARD_UI_VARS[options.theme];
  const themeLayer = options.themed
    ? `<style data-mr-card-theme>:root{color-scheme:${options.theme};${declarations(vars)}}${CARD_UI_RULES}</style>`
    : '';
  const markup = options.html.startsWith('﻿') ? options.html.slice(1) : options.html;
  const frame = options.frame === 'bleed' ? 'bleed' : 'card';
  return `${HTML_ARTIFACT_FIXED_HEAD_PREFIX}${themeLayer}${buildCardBootstrapScript({ nonce: options.nonce, themed: options.themed })}</head><body data-frame="${frame}">${markup}</body></html>`;
}

/** A random value for one frame, as lowercase hex. */
export function makeCardNonce(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}
