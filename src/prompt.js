/* ============================================================
   prompt.js — builds the rigid prompt the user copies into an LLM.
   It pins a paste-proof block output format (no escaping) AND documents
   the DeTool runtime SDK so generated tools actually work in the sandbox.
   ============================================================ */

const FORMAT = `OUTPUT FORMAT (strict — this format needs NO escaping; do NOT use JSON):
Output EXACTLY the block below and nothing else (you may wrap the whole thing in a single \`\`\` code fence to preserve formatting). No commentary before or after.
Use these literal marker lines, each alone on its own line, in this order:

@@DETOOL@@
name: <short name, max 60 chars>
icon: <ONE emoji, OR a single-line inline <svg ...>...</svg> using stroke="currentColor">
description: <one sentence, max 240 chars>
@@CSS@@
<all CSS, written normally — real quotes, real newlines, no escaping>
@@HTML@@
<all HTML markup, written normally>
@@JS@@
<all JavaScript, written normally>
@@END@@

FORMAT RULES:
- name, icon and description are each a SINGLE line.
- Everything between @@CSS@@, @@HTML@@ and @@JS@@ is copied into the tool verbatim. Write normal code with normal quotes and newlines — do NOT escape anything and do NOT JSON-encode.
- Never put a line that is exactly @@CSS@@, @@HTML@@, @@JS@@, @@DETOOL@@ or @@END@@ inside your code.
- Required: name plus at least one of HTML or JS. css may be empty.`;

const RUNTIME = `RUNTIME ENVIRONMENT (read carefully):
- Your code runs inside a locked-down sandboxed iframe. There is NO access to the parent page, cookies, extensions, localStorage, or chrome APIs.
- Vanilla HTML/CSS/JS ONLY. No React/Vue/jQuery, no <script src=...>, no import/require, no external CDNs or fonts. Everything must be self-contained in the CSS/HTML/JS sections.
- Your HTML is placed inside a container element. Your JS runs after that, with two variables already in scope:
    • root   — the container DOM element (use root.querySelector(...), not document-wide assumptions)
    • DeTool — the runtime API below
- Your CSS is injected automatically. Theme CSS variables are available and SHOULD be used so the tool matches the app:
    --dt-bg, --dt-surface, --dt-border, --dt-ink, --dt-muted, --dt-accent, --dt-accent-ink, --dt-radius, --dt-font, --dt-mono

DeTool API (all async methods return Promises — use async/await, wrap in try/catch):
- DeTool.fetch(url, options?) -> { ok, status, headers, data, text }
      HTTP through the host page. This dashboard is served by the user's OWN server,
      so call that server with RELATIVE urls (same-origin, no CORS): DeTool.fetch("/api/...").
      \`data\` is parsed JSON when possible, else null; \`text\` is the raw body.
      {{VAR}} placeholders in the url/headers/body are filled from saved environment
      variables (including secret ones) before sending, so secrets never appear in code.
- DeTool.origin -> string
      The origin the dashboard is served from. Use it to build links to files the
      server returns, e.g. DeTool.origin + "/files/clip.mp4".
- DeTool.env.get(name) -> string | null      (non-secret environment variables only)
- DeTool.storage.get(key) / .set(key, value) / .remove(key) / .keys()
      Persistent per-tool storage (JSON-serializable values). Survives reloads.
- DeTool.openUrl(url, filename?)
      Open a link, or DOWNLOAD a file the server returns. MUST be used for downloads:
      creating your own <a download> or <a target="_blank"> inside the tool is blocked
      by the sandbox and just opens a blank tab. Relative urls resolve to your server.
- DeTool.copy(text)
      Copy text to the clipboard. Use this — navigator.clipboard is unavailable over
      plain http on a LAN.
- DeTool.toast(message)                       brief confirmation message
- DeTool.setTitle(text)                       update the tool's title bar
- DeTool.close()                              close the tool window

REQUIREMENTS:
- Implement real, working logic — no placeholders, no "// your code here", no TODOs.
- Handle loading, empty, and error states. Never leave the UI blank on failure; show the error.
- Make it responsive and keyboard-accessible. Respect the theme variables above.
- LAN / NON-SECURE CONTEXT: this dashboard usually runs over plain http on a home network,
  so secure-context-only browser APIs are unavailable. Do NOT use: crypto.randomUUID,
  crypto.subtle, navigator.clipboard, navigator.mediaDevices / getUserMedia, the
  Notifications API, geolocation, or service workers. Instead: generate ids with
  Date.now()+Math.random(); copy with DeTool.copy(); download/open with DeTool.openUrl().
  If you truly need a blocked capability, add a server endpoint and call it via DeTool.fetch.
- If the task needs server-side work (downloads, file access, heavy processing, secrets),
  assume the user can add an endpoint to their own server and call it with a RELATIVE url
  via DeTool.fetch("/api/..."). Document the exact endpoints you expect in a small in-tool
  help panel so the user can implement them.`;

/**
 * Build the full prompt for a given task description.
 * @param {string} task what the user wants the tool to do
 */
export function buildPrompt(task) {
  const t = (task || "").trim() || "(describe the tool you want here)";
  return `You are a senior front-end engineer generating a self-contained mini app ("a tool") for the DeTool new-tab dashboard.

${FORMAT}

${RUNTIME}

THE TOOL TO BUILD:
${t}

Remember: respond with the @@DETOOL@@ block only.`;
}

export const PLACEHOLDER_TASK =
  "A notes tool that saves entries to my server (POST /api/notes) and lists them back (GET /api/notes), with a delete button per note.";
