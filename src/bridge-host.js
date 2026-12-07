/* ============================================================
   bridge-host.js — the trusted side of the host↔sandbox channel.

   A tool runs inside a sandboxed iframe (opaque origin, no privileges).
   It can only ask the host to do privileged things via postMessage RPC:
     • fetch     — host performs the request (CORS-bypassed for allow-listed
                   origins) and substitutes {{ENV}} placeholders, so secrets
                   never enter tool code.
     • storage   — persistent per-tool key/value store.
     • env.get   — read non-secret environment variables.
     • toast / setTitle / resize / close — UI affordances.

   Security model: the sandbox has origin "null", so we cannot trust
   event.origin. Instead we (a) only accept messages whose source is the
   exact iframe.contentWindow we created, and (b) require a random
   per-instance token. Replies use targetOrigin "*" (required for opaque
   origins) but the sandbox applies the same source+token check.
   ============================================================ */

import { ToolData } from "./db.js";
import { isOriginAllowed, envMap, publicEnvMap, normalizeOrigin } from "./store.js";

const MAX_BODY = 6 * 1024 * 1024; // 6 MB cap on response bodies
const SANDBOX_URL = "sandbox.html";

/** Replace {{VAR}} with saved env values (incl. secrets). Used host-side only. */
function substitute(input, vars) {
  if (typeof input !== "string") return input;
  return input.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : m
  );
}

/** Read the host theme and map it onto the sandbox's --dt-* variables. */
function collectThemeVars() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return {
    "color-scheme": document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
    "--dt-bg": v("--bg"),
    "--dt-surface": v("--surface"),
    "--dt-border": v("--border-strong") || v("--border"),
    "--dt-ink": v("--ink"),
    "--dt-muted": v("--ink-muted"),
    "--dt-accent": v("--accent"),
    "--dt-accent-ink": v("--accent-ink"),
  };
}

/**
 * Launch a tool in a sandboxed iframe mounted into `mountEl`.
 * @returns {{ destroy(): void, reload(): void }}
 */
/** Random token that works in non-secure contexts (plain http over LAN),
 *  where crypto.randomUUID is unavailable. */
function uid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }
  return "t-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

export function runTool(tool, mountEl, hooks = {}) {
  const token = uid();
  let destroyed = false;

  let iframe = null;
  function mountFrame() {
    if (iframe) iframe.remove();
    iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.title = tool.name || "Tool";
    iframe.src = SANDBOX_URL;
    mountEl.appendChild(iframe);
  }

  function postToSandbox(msg) {
    iframe?.contentWindow?.postMessage({ channel: "detool", token, ...msg }, "*");
  }

  function reply(id, ok, payload) {
    postToSandbox({ type: "rpc:result", id, ok, ...(ok ? { result: payload } : { error: payload }) });
  }

  async function handleRpc(id, method, params) {
    try {
      switch (method) {
        case "fetch":
          return reply(id, true, await privilegedFetch(params, tool, hooks));
        case "storage.get":
          return reply(id, true, await ToolData.get(tool.id, String(params.key)));
        case "storage.set":
          return reply(id, true, await ToolData.set(tool.id, String(params.key), params.value));
        case "storage.remove":
          return reply(id, true, await ToolData.remove(tool.id, String(params.key)));
        case "storage.keys":
          return reply(id, true, await ToolData.keys(tool.id));
        case "env.get": {
          const map = await publicEnvMap();
          const name = String(params.name || "");
          return reply(id, true, Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null);
        }
        default:
          return reply(id, false, "Unknown method: " + method);
      }
    } catch (e) {
      reply(id, false, String(e?.message || e));
    }
  }

  function onMessage(ev) {
    if (destroyed) return;
    if (ev.source !== iframe.contentWindow) return; // only our iframe
    const d = ev.data;
    if (!d || d.channel !== "detool") return;
    // The first "ready" can't carry a token yet (the host owns it); the
    // iframe.contentWindow source check is sufficient for that one message.
    if (d.type === "ready") return sendInit();
    if (d.token !== token) return;

    switch (d.type) {
      case "rpc":
        handleRpc(d.id, d.method, d.params || {});
        break;
      case "title":
        hooks.onTitle?.(String(d.value || ""));
        break;
      case "toast":
        hooks.onToast?.(String(d.value || ""));
        break;
      case "resize":
        hooks.onResize?.(Number(d.value) || 0);
        break;
      case "open":
        hostOpen(d.url, d.filename);
        break;
      case "copy":
        hostCopy(String(d.value || ""));
        break;
      case "close":
        hooks.onClose?.();
        break;
      case "error":
        hooks.onError?.(d.value);
        break;
      case "log":
        hooks.onLog?.(d.level, d.args);
        break;
    }
  }

  async function sendInit() {
    const env = await publicEnvMap();
    postToSandbox({
      type: "init",
      tool: { id: tool.id, name: tool.name, html: tool.html, css: tool.css, js: tool.js },
      env,
      origin: location.origin, // so tools can build links to files the server returns
      theme: collectThemeVars(),
    });
  }

  window.addEventListener("message", onMessage);
  mountFrame();

  return {
    destroy() {
      destroyed = true;
      window.removeEventListener("message", onMessage);
      if (iframe) iframe.remove();
    },
    reload() {
      mountFrame(); // fresh document: old timers/listeners die with the frame
    },
  };
}

/* ---------- privileged fetch ---------- */

async function privilegedFetch(params, tool, hooks) {
  const vars = await envMap();
  const rawUrl = substitute(String(params?.url || ""), vars);
  if (!rawUrl) throw new Error("DeTool.fetch needs a url");

  // Resolve relative URLs against the dashboard's own origin (your server),
  // so tools can simply call DeTool.fetch("/api/...").
  let url;
  try {
    url = new URL(rawUrl, location.href);
  } catch {
    throw new Error("Invalid URL: " + rawUrl);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http(s) URLs are allowed");

  const origin = url.origin;
  // Same-origin (your own server) is always allowed; cross-origin must be allow-listed.
  if (origin !== location.origin && !(await isOriginAllowed(origin))) {
    throw new Error(
      `Blocked: ${origin} is not allow-listed. Add it under Settings → Allowed servers. ` +
        `(Calls to your own server use relative URLs and need no setup.)`
    );
  }

  const opts = params.options && typeof params.options === "object" ? params.options : {};
  const headers = {};
  if (opts.headers && typeof opts.headers === "object") {
    for (const [k, val] of Object.entries(opts.headers)) headers[k] = substitute(String(val), vars);
  }
  const init = {
    method: (opts.method || "GET").toUpperCase(),
    headers,
    credentials: "omit",
    redirect: "follow",
  };
  if (opts.body != null && init.method !== "GET" && init.method !== "HEAD") {
    init.body = typeof opts.body === "string" ? substitute(opts.body, vars) : JSON.stringify(opts.body);
  }

  hooks.onNetwork?.(origin, init.method);

  const res = await fetch(url.href, init);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_BODY) throw new Error("Response too large (over 6 MB)");
  const text = new TextDecoder().decode(buf);

  let data = null;
  const ctype = res.headers.get("content-type") || "";
  if (ctype.includes("json") || looksLikeJson(text)) {
    try {
      data = JSON.parse(text);
    } catch {
      /* leave as null; tool still gets .text */
    }
  }

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    headers: { "content-type": ctype },
    url: res.url,
    data,
    text,
  };
}

function looksLikeJson(s) {
  const t = s.trim();
  return (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"));
}

/* ---------- host-mediated open / download / copy ----------
   Downloads and clipboard are blocked inside the sandboxed iframe (and
   navigator.clipboard is unavailable over plain http), so tools delegate
   these to the trusted host page, which has no such limits. */

async function hostOpen(rawUrl, filename) {
  const vars = await envMap();
  let url;
  try {
    url = new URL(substitute(String(rawUrl || ""), vars), location.href);
  } catch {
    return;
  }
  if (!/^https?:$/.test(url.protocol)) return;
  if (url.origin !== location.origin && !(await isOriginAllowed(url.origin))) return;
  const a = document.createElement("a");
  a.href = url.href;
  a.rel = "noopener";
  if (filename) a.download = String(filename);
  else {
    a.target = "_blank";
  }
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function hostCopy(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    /* fall through to legacy path */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } catch {
    /* ignore */
  }
  ta.remove();
}

export { normalizeOrigin };
