/**
 * HTML shell for the extension's webviews (v1.2 N45 SAC1): a strict CSP (`default-src 'none'`), scripts only by
 * nonce, styles inline or from the extension, images from the extension or data: URLs, and no remote content.
 * No `vscode` import: unit-tested with node, and the E2E test parses the live panels' HTML.
 */
import crypto from 'node:crypto';

export function makeNonce(): string {
  return crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The one CSP every panel uses: nothing by default, scripts by nonce only, no forms, no <base>, no frames, no network. */
export function webviewCsp(o: { cspSource: string; nonce: string; style: string; fonts?: boolean }): string {
  return `default-src 'none'; img-src ${o.cspSource} data:; style-src ${o.style}; ${o.fonts ? `font-src ${o.cspSource}; ` : ''}script-src 'nonce-${o.nonce}'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';`;
}

export function webviewShell(o: { title: string; cspSource: string; nonce: string; style: string; body: string; script: string }): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${webviewCsp({ cspSource: o.cspSource, nonce: o.nonce, style: `${o.cspSource} 'unsafe-inline'` })}">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(o.title)}</title>
<style>${o.style}</style></head>
<body>${o.body}<script nonce="${o.nonce}">${o.script}</script></body></html>`;
}

/** The main chat panel (T261/T289): the same strict CSP as webviewShell, with the extension's own stylesheet, icon font and script file. */
export function chatPanelHtml(o: { cspSource: string; nonce: string; icons: string; style: string; script: string }): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${webviewCsp({ cspSource: o.cspSource, nonce: o.nonce, style: o.cspSource, fonts: true })}">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><link href="${escapeHtml(o.icons)}" rel="stylesheet"><link href="${escapeHtml(o.style)}" rel="stylesheet"><title>Tugline</title></head>
<body><div id="app"></div><script nonce="${o.nonce}" src="${escapeHtml(o.script)}"></script></body></html>`;
}

/** Theme-aware form controls for the panels (UI tour: the arena and board showed browser-default buttons). */
export const THEMED_CONTROLS = `button{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:1px solid var(--vscode-button-border,var(--vscode-panel-border));border-radius:3px;padding:2px 8px;margin:2px 4px 2px 0;font:inherit;cursor:pointer}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent}
button.primary:hover{background:var(--vscode-button-hoverBackground)}button:disabled{opacity:.5;cursor:default}
select{background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);border:1px solid var(--vscode-dropdown-border,transparent);border-radius:3px;padding:2px;font:inherit;margin:0 4px}
input,textarea{padding:3px 5px;border-radius:3px;font:inherit}input[type=checkbox]{width:auto}
label{margin-right:4px}`;

export interface CspAudit {
  ok: boolean;
  problems: string[];
}

/** Every start tag in the markup outside <script>/<style> bodies and comments, with its attributes (double-quoted, single-quoted or unquoted). */
function startTags(html: string): { name: string; attrs: { name: string; value: string }[] }[] {
  const clean = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b([^>]*)>[\s\S]*?<\/\1\s*>/gi, '<$1$2></$1>');
  const out: { name: string; attrs: { name: string; value: string }[] }[] = [];
  for (const m of clean.matchAll(/<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)) {
    const attrs: { name: string; value: string }[] = [];
    for (const a of m[2].matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) attrs.push({ name: a[1].toLowerCase(), value: a[2] ?? a[3] ?? a[4] ?? '' });
    out.push({ name: m[1].toLowerCase(), attrs });
  }
  return out;
}

/** Check a webview's HTML: CSP present and strict, every script nonce-bound, no remote URLs, no inline handlers (quoted or not). */
export function auditWebviewHtml(html: string): CspAudit {
  const problems: string[] = [];
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i.exec(html)?.[1];
  const tags = startTags(html);
  if (!csp) problems.push('no Content-Security-Policy meta tag');
  else {
    if (!/default-src 'none'/.test(csp)) problems.push(`CSP lacks default-src 'none': ${csp}`);
    if (!/form-action 'none'/.test(csp)) problems.push(`CSP lacks form-action 'none': ${csp}`);
    if (!/base-uri 'none'/.test(csp)) problems.push(`CSP lacks base-uri 'none': ${csp}`);
    const script = /script-src ([^;]+)/.exec(csp)?.[1] ?? '';
    if (!/^'nonce-[A-Za-z0-9+/=]+'$/.test(script.trim())) problems.push(`script-src is not a single nonce: ${script}`);
    if (/unsafe-eval|\*|https?:/.test(script)) problems.push(`script-src too broad: ${script}`);
    const nonce = /'nonce-([^']+)'/.exec(script)?.[1];
    for (const t of tags) if (t.name === 'script' && t.attrs.find((a) => a.name === 'nonce')?.value !== nonce) problems.push(`script without the nonce: <script ${t.attrs.map((a) => a.name).join(' ')}>`);
  }
  for (const t of tags) {
    for (const a of t.attrs) {
      if ((['src', 'action', 'formaction', 'poster'].includes(a.name) || (a.name === 'href' && t.name === 'link')) && /^\s*(https?:)?\/\//i.test(a.value)) problems.push(`remote resource: <${t.name} ${a.name}="${a.value}">`);
      if (/^on[a-z]+$/.test(a.name)) problems.push(`inline event handler attribute: <${t.name} ${a.name}>`);
    }
    if (['base', 'iframe', 'object', 'embed'].includes(t.name)) problems.push(`forbidden element: <${t.name}>`);
  }
  if (/@import\s+url\(\s*['"]?https?:/i.test(html)) problems.push('remote stylesheet import');
  return { ok: problems.length === 0, problems };
}
