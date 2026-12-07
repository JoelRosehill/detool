<h1 align="center">DeTool</h1>

<p align="center">
  <em>An AI-extensible new tab page: describe a tool, paste the generated JSON and run it in a local sandbox.</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/language-javascript-f7df1e?style=flat-square&labelColor=0a0a0a">
  <img src="https://img.shields.io/badge/form-browser%20extension-8a8a8a?style=flat-square&labelColor=0a0a0a">
  <img src="https://img.shields.io/badge/runtime-local%20sandbox-3fb950?style=flat-square&labelColor=0a0a0a">
  <img src="https://img.shields.io/badge/tools-ai%20generated-6b46c1?style=flat-square&labelColor=0a0a0a">
</p>

---

DeTool replaces your browser's new-tab page with a fast, dark command surface
where you **build your own tools using any AI**. Describe a tool in plain
language, copy the generated prompt into ChatGPT / Claude / Gemini, paste the
JSON it returns back into DeTool, and a new tool button appears. Each tool runs
locally in a **hardened sandbox** and can talk to your home server through a
controlled bridge.

No build step. No framework. No telemetry. Everything lives in your browser
profile.

---

## The loop

1. **Copy the prompt.** Click *Copy AI prompt*, describe what you want
   (“a notes tool that saves to my home server”). DeTool wraps it in a strict
   prompt that pins the output format and documents the runtime.
2. **Ask any AI.** Paste it into ChatGPT / Claude / Gemini. The AI replies with
   one JSON object — the tool's blueprint.
3. **Paste it back.** Click *Add tool*, paste the JSON (markdown fences and
   stray prose are tolerated), and the tool is saved. Click it to run.

Want to see it first? On the empty screen hit **Load example tools** for a
Scratchpad, a Home-Server Ping, and a Focus Timer.

---

## Run it (self-hosted — recommended)

Host DeTool on your own machine/server and point your browser's start page at it.
This is the best setup: the dashboard and your tools' backends share one origin, so
server-powered tools (like the built-in **YouTube Downloader**) just work — no CORS,
no extension permissions.

```bash
pip install -r requirements.txt        # flask + yt-dlp
# also install ffmpeg (merges video+audio, makes mp3) — e.g. winget install Gyan.FFmpeg
python server.py                       # serves on http://0.0.0.0:8080
```

Then in **Brave**: `Settings → Get started → On startup → Open a specific page`,
add `http://<this-machine-ip>:8080` (or `http://localhost:8080` if it's the same
machine). Set the same URL under `Settings → Appearance → New Tab page` if you want
it on every new tab. Open it — the YouTube Downloader is pre-installed.

> The first time it runs, DeTool seeds the YouTube Downloader tool automatically.
> Use **Settings** to add environment variables, allow extra servers, or back up
> your tools.

## Run it (browser extension — alternative)

If you'd rather override the new-tab page with an extension (no server, but
server-powered tools then need a separate backend + allow-listed origin):

1. `python scripts/gen-icons.py` (icons are already committed)
2. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → pick this folder.

> **Firefox:** the extension path relies on Chromium's sandboxed-pages mechanism
> (`manifest.json → "sandbox"`) for safe `eval`; Firefox doesn't support that key.
> The self-hosted path works in any modern browser.

---

## The tool format (“custom syntax”)

A tool is a single JSON object:

```json
{
  "toolName": "Scratchpad",
  "icon": "📝",
  "description": "A quick notepad that autosaves.",
  "css": "…all styles as one string…",
  "html": "…UI markup, injected into `root`…",
  "javascript": "…logic, runs with DeTool and root in scope…",
  "permissions": { "network": ["{{HOME_SERVER}}"], "env": ["HOME_SERVER"] }
}
```

- `toolName`, and at least one of `html` / `javascript`, are required.
- `icon` is one emoji **or** a complete inline `<svg>…</svg>`.
- `permissions` is advisory; the real network gate is your allow-list.

See `examples/` for full, working tools.

---

## The `DeTool` runtime API (for tools)

Tool `javascript` runs inside a sandboxed iframe with two variables in scope:
`root` (the container element) and `DeTool`:

| Call | Returns | Notes |
| --- | --- | --- |
| `DeTool.fetch(url, options?)` | `{ ok, status, headers, data, text }` | HTTP via the host. Call **your own server with relative URLs** (`/api/...`) — same-origin, no CORS. `data` is parsed JSON when possible. Use `{{VAR}}` in url/headers/body — the host fills in env vars (incl. secrets) before sending. Cross-origin requires an allow-listed origin. |
| `DeTool.origin` | `string` | The origin the dashboard is served from — build file links with it (`DeTool.origin + "/files/x.mp4"`). |
| `DeTool.env.get(name)` | `string \| null` | Non-secret environment variables. |
| `DeTool.storage.get/set/remove(key)` · `.keys()` | `Promise` | Persistent per-tool key/value store. |
| `DeTool.openUrl(url, filename?)` | — | Open a link or **download** a file (host-mediated). Required for downloads — sandboxed `<a download>` is blocked. |
| `DeTool.copy(text)` | — | Copy to clipboard (works over plain http, unlike `navigator.clipboard`). |
| `DeTool.toast(msg)` | — | Brief confirmation in the host UI. |
| `DeTool.setTitle(text)` | — | Update the tool's title bar. |
| `DeTool.close()` | — | Close the tool window. |

Tools are vanilla HTML/CSS/JS only — no external scripts, CDNs, fonts, or
frameworks. Theme variables (`--dt-bg`, `--dt-ink`, `--dt-accent`, `--dt-mono`,
…) are available so tools match the app.

---

## Server-powered tools

Because DeTool is served by your own server, a tool reaches that server with a
**relative URL** and no setup:

```js
const res = await DeTool.fetch("/api/ytdl/download", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url, format: "video" }),
});
```

Add the matching endpoint to `server.py` (the bundled YouTube Downloader already
has its `/api/ytdl/*` endpoints there) and you're done. For links to files the
server returns, prefix with `DeTool.origin`.

**Calling a *different* server** (not the one hosting DeTool): add its origin in
**Settings → Allowed servers**, then reference secrets as `{{MY_KEY}}` in
`DeTool.fetch` (mark them **secret** under Environment variables so tool code
never sees them). Cross-origin calls are subject to that server's CORS unless you
proxy them through `server.py`.

---

## Security model

- **Tools never run in the trusted page.** They execute in a sandboxed iframe
  with an *opaque origin* — no access to your cookies, the extension, other
  tools, or the new-tab DOM.
- **The trusted page never `eval`s.** It renders only its own UI; tool code is
  posted to the sandbox iframe (the only place `eval` runs).
- **Untrusted strings are never `innerHTML`'d** in the trusted page. Names and
  descriptions use `textContent`; tool icons render through an `<img>` data-URL
  so any `<script>` inside an SVG is inert.
- **Network is scoped.** Tools may call the host server (same origin) and any
  origins you explicitly allow-list. Secrets are substituted host-side via
  `{{VAR}}` and never exposed to tool code; requests omit credentials.
  *(In the extension build, cross-origin calls are additionally browser-permission
  gated and bypass CORS via per-origin host permissions.)*

---

## Project layout

```
server.py              self-host server: serves the app + yt-dlp download API
requirements.txt       flask + yt-dlp
manifest.json          MV3 manifest (extension build: new-tab override + sandbox + CSP)
downloads/             finished media (created at runtime, served under /files)
src/
  newtab.html/.css     trusted host page + design system
  app.js               UI controller (grid, dialogs, runner, settings)
  db.js                IndexedDB (tools, per-tool data, settings)
  store.js             theme, env vars, server allow-list, permissions
  prompt.js            the AI prompt template
  schema.js            tolerant JSON parsing + tool validation
  bridge-host.js       trusted side of the host↔sandbox RPC (privileged fetch)
  sandbox.html/.js     sandboxed runtime + the DeTool SDK
  samples.js           built-in example tools
assets/                generated PNG icons
scripts/
  gen-icons.py         icon generator (PIL)
  selftest.mjs         Node tests for the pure logic; emits examples/
examples/              generated sample tools (from samples.js)
```

## Develop / test

```bash
node scripts/selftest.mjs     # validate logic + regenerate examples/
python scripts/gen-icons.py   # regenerate icons
```

After editing files, click the reload ↻ on the DeTool card in
`chrome://extensions`, then open a new tab.
