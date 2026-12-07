/* ============================================================
   sandbox.js — runs INSIDE the sandboxed iframe (opaque origin).
   No chrome APIs, no parent access. Talks to the host only by
   postMessage. Receives the tool code, executes it, and exposes
   the `DeTool` SDK whose privileged calls are proxied to the host.
   Loaded as a classic script (no ES imports) by design.
   ============================================================ */
(function () {
  "use strict";

  var HOST = window.parent;
  var token = null;
  var booted = false;
  var seq = 0;
  var pending = new Map();
  var root = document.getElementById("root");

  function send(msg) {
    var payload = { channel: "detool" };
    if (token) payload.token = token;
    for (var k in msg) payload[k] = msg[k];
    HOST.postMessage(payload, "*");
  }

  /** Issue an RPC to the host and await its reply. */
  function rpc(method, params) {
    return new Promise(function (resolve, reject) {
      var id = "r" + ++seq;
      var timer = setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error("DeTool." + method + " timed out"));
        }
      }, 60000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      send({ type: "rpc", id: id, method: method, params: params || {} });
    });
  }

  /* ---------- the SDK handed to tool code ---------- */
  var DeTool = {
    origin: "", // the origin your dashboard is served from (set on init)
    fetch: function (url, options) {
      return rpc("fetch", { url: url, options: options || {} });
    },
    env: {
      get: function (name) {
        return rpc("env.get", { name: name });
      },
    },
    storage: {
      get: function (key) {
        return rpc("storage.get", { key: key });
      },
      set: function (key, value) {
        return rpc("storage.set", { key: key, value: value });
      },
      remove: function (key) {
        return rpc("storage.remove", { key: key });
      },
      keys: function () {
        return rpc("storage.keys", {});
      },
    },
    openUrl: function (url, filename) {
      // open a link, or download a file the server returns (host-mediated)
      send({ type: "open", url: url, filename: filename });
    },
    copy: function (text) {
      send({ type: "copy", value: String(text) });
    },
    toast: function (message) {
      send({ type: "toast", value: String(message) });
    },
    setTitle: function (text) {
      send({ type: "title", value: String(text) });
    },
    resize: function (px) {
      send({ type: "resize", value: px });
    },
    close: function () {
      send({ type: "close" });
    },
  };

  /* ---------- message handling ---------- */
  window.addEventListener("message", function (ev) {
    if (ev.source !== HOST) return; // only the host frame
    var d = ev.data;
    if (!d || d.channel !== "detool") return;

    if (d.type === "init") {
      token = d.token; // adopt the host's per-instance token
      bootTool(d);
      return;
    }
    if (d.token !== token) return; // everything else must carry the token
    if (d.type === "rpc:result") {
      var entry = pending.get(d.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(d.id);
      if (d.ok) entry.resolve(d.result);
      else entry.reject(new Error(d.error || "DeTool request failed"));
    }
  });

  function applyTheme(theme) {
    if (!theme) return;
    var el = document.documentElement;
    for (var k in theme) {
      if (k === "color-scheme") el.style.colorScheme = theme[k];
      else if (theme[k]) el.style.setProperty(k, theme[k]);
    }
  }

  function bootTool(d) {
    var tool = d.tool || {};
    DeTool.origin = d.origin || "";
    applyTheme(d.theme);

    // Reset for reloads.
    root.innerHTML = "";
    var prev = document.getElementById("dt-tool-style");
    if (prev) prev.remove();

    // Inject CSS.
    if (tool.css) {
      var style = document.createElement("style");
      style.id = "dt-tool-style";
      style.textContent = tool.css;
      document.head.appendChild(style);
    }
    // Inject HTML (scripts in innerHTML never execute — logic comes from `js`).
    if (tool.html) root.innerHTML = tool.html;

    if (document.title !== tool.name && tool.name) document.title = tool.name;

    // Execute logic. Wrapping in an async IIFE supports await at top level
    // and lets us catch async failures.
    if (tool.js) {
      var runner;
      try {
        runner = new Function(
          "DeTool",
          "root",
          '"use strict";\nreturn (async function(){\n' + tool.js + "\n})();"
        );
      } catch (e) {
        return crash("Syntax error in tool code", e);
      }
      var result;
      try {
        result = runner(DeTool, root);
      } catch (e) {
        return crash("Tool threw on start", e);
      }
      if (result && typeof result.catch === "function") {
        result.catch(function (e) {
          crash("Tool failed", e);
        });
      }
    }
    booted = true;
  }

  function crash(title, err) {
    var msg = (err && (err.message || err)) + "";
    var stack = (err && err.stack) || "";
    send({ type: "error", value: { message: title + ": " + msg, stack: stack } });
    var box = document.createElement("div");
    box.className = "dt-crash";
    var b = document.createElement("b");
    b.textContent = "⚠ " + title;
    var pre = document.createElement("pre");
    pre.textContent = msg + (stack ? "\n\n" + stack : "");
    box.appendChild(b);
    box.appendChild(pre);
    root.appendChild(box);
  }

  /* ---------- surface uncaught errors ---------- */
  window.addEventListener("error", function (e) {
    if (booted) send({ type: "error", value: { message: String(e.message), stack: "" } });
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    send({ type: "error", value: { message: "Unhandled: " + (r && r.message ? r.message : r), stack: (r && r.stack) || "" } });
  });

  // Forward console output to the host for debugging.
  ["log", "warn", "error"].forEach(function (level) {
    var orig = console[level];
    console[level] = function () {
      try {
        var args = Array.prototype.map.call(arguments, function (a) {
          try { return typeof a === "string" ? a : JSON.stringify(a); } catch (_) { return String(a); }
        });
        send({ type: "log", level: level, args: args });
      } catch (_) {}
      orig.apply(console, arguments);
    };
  });

  // Announce readiness (host replies with init). Re-announced after reload.
  send({ type: "ready" });
})();
