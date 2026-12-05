// The "Resume this session in your terminal" page behind a reply footer's Resume link
// (GET /resume in src/web/app.js). It shows one shell command and copies it to the clipboard.
//
// The command names the channel's work folder, which an administrator chooses — so it is data,
// not markup, in both places it lands: HTML-escaped in the <pre>, and in the inline script as a
// JSON string whose `<`, `>`, `&`, U+2028 and U+2029 are written as escapes. JSON.stringify alone
// leaves `</script>` intact, and the HTML parser ends a script element at that sequence wherever
// it appears, string literal or not. The page also carries its own Content-Security-Policy: only
// the one script and the one style block bearing this response's nonce run, nothing is loaded from
// anywhere, and the page cannot be framed or submit a form — so the page stays inert even if a
// value that reaches it is ever mis-escaped.
import { randomBytes } from "node:crypto";

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] as string);

const SCRIPT_ESCAPES: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029" };

/** `value` as a JavaScript literal that is safe to place inside an inline <script> element. */
export function inlineScriptJson(value: unknown): string {
  return (JSON.stringify(value) ?? "null").replace(/[<>&\u2028\u2029]/g, (char) => SCRIPT_ESCAPES[char] as string);
}

/** The policy for one response; `nonce` must be fresh per response. */
export function resumePageCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

interface ResumePageInput {
  slug: string;
  session: string;
  command: string;
  nonce?: string;
}

export function resumePage({ slug, session, command, nonce = randomBytes(16).toString("base64url") }: ResumePageInput): { html: string; csp: string; nonce: string } {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Resume — ${escapeHtml(slug)}</title>
<style nonce="${nonce}">
  body{font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f1117;color:#e7e9ee;display:grid;place-items:center;min-height:100vh;margin:0}
  .card{background:#171a23;border:1px solid #2a2f3d;border-radius:12px;padding:24px;max-width:680px;width:90%}
  h1{font-size:16px;margin:0 0 4px}.sub{color:#9aa3b2;font-size:12px;margin:0 0 16px}
  pre{background:#1e222e;border:1px solid #2a2f3d;border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-all;color:#e7e9ee}
  button{background:#c98a3a;color:#1a1206;border:none;padding:9px 16px;border-radius:8px;cursor:pointer;font-weight:600}
  .ok{color:#45c46a;font-size:12px;margin-left:10px}
</style></head><body>
  <div class="card">
    <h1>Resume this session in your terminal</h1>
    <p class="sub">Channel: <code>${escapeHtml(slug)}</code> · session <code>${escapeHtml(session)}</code></p>
    <pre id="cmd">${escapeHtml(command)}</pre>
    <button id="copy" type="button">Copy command</button><span id="ok" class="ok"></span>
  </div>
  <script nonce="${nonce}">
    const CMD=${inlineScriptJson(command)};
    function copy(){navigator.clipboard.writeText(CMD).then(()=>{document.getElementById('ok').textContent='Copied ✓';}).catch(()=>{document.getElementById('ok').textContent='Press ⌘C to copy';});}
    document.getElementById('copy').addEventListener('click',copy);
    copy();
  </script>
</body></html>`;
  return { html, csp: resumePageCsp(nonce), nonce };
}
