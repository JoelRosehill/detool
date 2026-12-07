/* ============================================================
   app.js — the trusted new-tab controller. Owns the UI, storage,
   dialogs and the tool runner. AI/user-supplied strings (names,
   descriptions, icons) are rendered with textContent or via <img>
   data-URLs, never innerHTML, so a malicious tool can't script the
   trusted page.
   ============================================================ */

import { Tools, Settings } from "./db.js";
import * as Store from "./store.js";
import { buildPrompt, PLACEHOLDER_TASK } from "./prompt.js";
import { toolFromText, toolToExport, validateTool, newId } from "./schema.js";
import { runTool } from "./bridge-host.js";
import { SAMPLES } from "./samples.js";

/* ---------- tiny DOM helpers ---------- */
const $ = (sel, r = document) => r.querySelector(sel);
const $$ = (sel, r = document) => Array.from(r.querySelectorAll(sel));

const DEFAULT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="width:60%;height:60%"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4l-6 6a1.4 1.4 0 0 0 2 2l6-6a4 4 0 0 0 5.4-5.4l-2.3 2.3-2-2 2.3-2.3Z"/></svg>`;

/** Render an icon (emoji, inline SVG, or nothing) safely into a container. */
function renderIcon(container, icon) {
  container.textContent = "";
  const s = (icon || "").trim();
  if (s.startsWith("<svg")) {
    // Render arbitrary SVG as an <img> data-URL: scripts inside never run.
    const img = document.createElement("img");
    img.alt = "";
    img.src = "data:image/svg+xml;utf8," + encodeURIComponent(s);
    img.onerror = () => {
      container.innerHTML = DEFAULT_ICON;
    };
    container.appendChild(img);
  } else if (s) {
    container.textContent = [...s].slice(0, 2).join(""); // emoji / short glyph
  } else {
    container.innerHTML = DEFAULT_ICON; // trusted constant
  }
}

/* ---------- toasts ---------- */
function toast(msg, type = "ok") {
  const t = document.createElement("div");
  t.className = "toast toast--" + type;
  t.setAttribute("data-enter", "");
  const dot = document.createElement("span");
  dot.className = "toast__dot";
  const span = document.createElement("span");
  span.textContent = msg;
  t.append(dot, span);
  $("#toasts").appendChild(t);
  requestAnimationFrame(() => t.removeAttribute("data-enter"));
  setTimeout(() => {
    t.setAttribute("data-enter", "");
    setTimeout(() => t.remove(), 240);
  }, 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {}
    ta.remove();
    return ok;
  }
}

/* ============================================================
   Clock + greeting
   ============================================================ */
function tickClock() {
  const now = new Date();
  $("#clock").textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  $("#date").textContent = now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  const h = now.getHours();
  $("#greeting").textContent = h < 5 ? "Working late" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

/* ============================================================
   Theme
   ============================================================ */
async function applyTheme(setting) {
  document.documentElement.setAttribute("data-theme", Store.resolveTheme(setting));
  $$("[data-theme-opt]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeOpt === setting)));
}
async function initTheme() {
  const setting = await Store.getTheme();
  applyTheme(setting);
  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", async () => {
    if ((await Store.getTheme()) === "system") applyTheme("system");
  });
}

/* ============================================================
   Tools grid
   ============================================================ */
let toolsCache = [];

async function loadTools() {
  toolsCache = await Tools.all();
  renderGrid();
}

function renderGrid() {
  const grid = $("#tools");
  grid.textContent = "";
  const tpl = $("#tpl-card");
  if (!toolsCache.length) {
    $("#empty").hidden = false;
    grid.hidden = true;
    return;
  }
  $("#empty").hidden = true;
  grid.hidden = false;

  for (const tool of toolsCache) {
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.dataset.id = tool.id;
    node.setAttribute("aria-label", "Run " + tool.name);
    renderIcon($(".card__icon", node), tool.icon);
    $(".card__name", node).textContent = tool.name;
    const desc = $(".card__desc", node);
    if (tool.description) desc.textContent = tool.description;
    else desc.remove();
    grid.appendChild(node);
  }
  filterGrid($("#search").value);
}

function filterGrid(query) {
  const q = query.trim().toLowerCase();
  for (const card of $$(".card")) {
    const tool = toolsCache.find((t) => t.id === card.dataset.id);
    if (!tool) continue;
    const hit = !q || (tool.name + " " + (tool.description || "")).toLowerCase().includes(q);
    card.classList.toggle("is-hidden", !hit);
  }
}

/* ============================================================
   Prompt builder dialog
   ============================================================ */
function refreshPrompt() {
  $("#prompt-out").textContent = buildPrompt($("#prompt-task").value);
}
function openPrompt() {
  const ta = $("#prompt-task");
  if (!ta.value) ta.value = "";
  ta.placeholder = PLACEHOLDER_TASK;
  refreshPrompt();
  $("#dlg-prompt").showModal();
  ta.focus();
}

/* ============================================================
   Add / edit dialog
   ============================================================ */
let editingId = null;
let pendingTool = null;

function openAdd({ prefill = "", title = "Add tool", id = null } = {}) {
  editingId = id;
  pendingTool = null;
  $("#add-title").textContent = title;
  $("#add-json").value = prefill;
  $("#add-feedback").hidden = true;
  $("#add-preview").hidden = true;
  $("#add-save").disabled = true;
  $("#dlg-add").showModal();
  $("#add-json").focus();
}

function validateAddInput() {
  const text = $("#add-json").value;
  const fb = $("#add-feedback");
  const pv = $("#add-preview");
  const res = toolFromText(text, { id: editingId || undefined });
  if (!res.ok) {
    pendingTool = null;
    $("#add-save").disabled = true;
    pv.hidden = true;
    fb.hidden = false;
    fb.className = "feedback feedback--err";
    fb.textContent = "";
    const head = document.createElement("div");
    head.textContent = "Couldn't add this tool:";
    const ul = document.createElement("ul");
    res.errors.forEach((e) => {
      const li = document.createElement("li");
      li.textContent = e;
      ul.appendChild(li);
    });
    fb.append(head, ul);
    return;
  }
  pendingTool = res.tool;
  $("#add-save").disabled = false;
  fb.hidden = true;
  // preview
  pv.hidden = false;
  pv.textContent = "";
  const ic = document.createElement("div");
  ic.className = "preview__icon";
  renderIcon(ic, pendingTool.icon);
  const meta = document.createElement("div");
  const nm = document.createElement("div");
  nm.className = "preview__name";
  nm.textContent = pendingTool.name;
  meta.appendChild(nm);
  if (pendingTool.description) {
    const d = document.createElement("div");
    d.className = "preview__desc";
    d.textContent = pendingTool.description;
    meta.appendChild(d);
  }
  const tags = document.createElement("div");
  tags.className = "preview__tags";
  const sizeKb = Math.max(1, Math.round((pendingTool.html.length + pendingTool.css.length + pendingTool.js.length) / 1024));
  const addTag = (txt) => {
    const s = document.createElement("span");
    s.className = "tag";
    s.textContent = txt;
    tags.appendChild(s);
  };
  addTag(sizeKb + " KB");
  if (pendingTool.usesNetwork) addTag("network");
  (pendingTool.permissions.env || []).forEach((e) => addTag("{{" + e + "}}"));
  meta.appendChild(tags);
  pv.append(ic, meta);
}

async function saveTool() {
  if (!pendingTool) return;
  let tool = pendingTool;
  if (editingId) {
    const existing = await Tools.get(editingId);
    if (existing) {
      tool = { ...existing, ...tool, id: editingId, order: existing.order, createdAt: existing.createdAt, updatedAt: Date.now() };
    }
  }
  await Tools.put(tool);
  await loadTools();
  $("#dlg-add").close();
  toast(editingId ? "Tool updated" : `Added “${tool.name}”`);
  editingId = null;
}

/* ============================================================
   Tool runner
   ============================================================ */
let activeRunner = null;
let runningToolId = null;

async function openRunner(id) {
  const tool = await Tools.get(id);
  if (!tool) return;
  runningToolId = id;
  const dlg = $("#runner");
  $("#runner-name").textContent = tool.name;
  renderIcon($("#runner-icon"), tool.icon);
  $("#runner-badge").hidden = !tool.usesNetwork;
  const status = $("#runner-status");
  status.hidden = true;
  status.textContent = "";
  const mount = $("#runner-mount");
  mount.textContent = "";

  if (activeRunner) activeRunner.destroy();
  activeRunner = runTool(tool, mount, {
    onTitle: (t) => ($("#runner-name").textContent = t || tool.name),
    onToast: (m) => toast(m),
    onClose: () => closeRunner(),
    onError: (err) => {
      status.hidden = false;
      status.textContent = "⚠ " + (err?.message || "Tool error");
    },
    onNetwork: (origin, method) => {
      $("#runner-badge").hidden = false;
      $("#runner-badge").textContent = method + " " + origin.replace(/^https?:\/\//, "");
    },
  });

  if (!dlg.open) dlg.showModal();
}

function closeRunner() {
  if (activeRunner) {
    activeRunner.destroy();
    activeRunner = null;
  }
  runningToolId = null;
  const dlg = $("#runner");
  if (dlg.open) dlg.close();
}

/* ============================================================
   Context menu
   ============================================================ */
let ctxToolId = null;
function openCtx(x, y, id) {
  ctxToolId = id;
  const ctx = $("#ctx");
  ctx.hidden = false;
  const w = ctx.offsetWidth || 180;
  const h = ctx.offsetHeight || 180;
  ctx.style.left = Math.min(x, window.innerWidth - w - 8) + "px";
  ctx.style.top = Math.min(y, window.innerHeight - h - 8) + "px";
}
function closeCtx() {
  $("#ctx").hidden = true;
  ctxToolId = null;
}

async function ctxAction(action) {
  const id = ctxToolId;
  closeCtx();
  if (!id) return;
  const tool = await Tools.get(id);
  if (!tool) return;
  if (action === "run") return openRunner(id);
  if (action === "edit") return openAdd({ prefill: JSON.stringify(toolToExport(tool), null, 2), title: "Edit tool", id });
  if (action === "export") {
    const ok = await copyText(JSON.stringify(toolToExport(tool), null, 2));
    return toast(ok ? "Tool JSON copied" : "Copy failed", ok ? "ok" : "err");
  }
  if (action === "delete") {
    if (confirm(`Delete “${tool.name}”? This can't be undone.`)) {
      await Tools.delete(id);
      await loadTools();
      toast("Tool deleted");
    }
  }
}

/* ============================================================
   Settings
   ============================================================ */
async function openSettings() {
  await renderEnv();
  await renderServers();
  const setting = await Store.getTheme();
  $$("[data-theme-opt]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeOpt === setting)));
  $("#dlg-settings").showModal();
}

async function renderEnv() {
  const list = $("#env-list");
  list.textContent = "";
  const env = await Store.getEnv();
  if (!env.length) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No variables yet.";
    list.appendChild(p);
    return;
  }
  for (const e of env) {
    const row = document.createElement("div");
    row.className = "kv-row";
    const name = document.createElement("span");
    name.className = "kv-row__name";
    name.textContent = e.name;
    row.appendChild(name);
    if (e.secret) {
      const b = document.createElement("span");
      b.className = "kv-row__badge";
      b.textContent = "secret";
      row.appendChild(b);
    }
    const val = document.createElement("span");
    val.className = "kv-row__val";
    val.textContent = e.secret ? "••••••••" : e.value;
    row.appendChild(val);
    const del = mkDelete(async () => {
      await Store.removeEnv(e.name);
      renderEnv();
    });
    row.appendChild(del);
    list.appendChild(row);
  }
}

async function renderServers() {
  const list = $("#server-list");
  list.textContent = "";
  const servers = await Store.getAllowlist();
  if (!servers.length) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No servers allowed yet.";
    list.appendChild(p);
    return;
  }
  for (const origin of servers) {
    const row = document.createElement("div");
    row.className = "kv-row";
    const name = document.createElement("span");
    name.className = "kv-row__name";
    name.textContent = origin;
    row.appendChild(name);
    const del = mkDelete(async () => {
      await Store.disallowServer(origin);
      renderServers();
    });
    row.appendChild(del);
    list.appendChild(row);
  }
}

function mkDelete(onClick) {
  const btn = document.createElement("button");
  btn.className = "icon-btn icon-btn--sm";
  btn.style.marginLeft = "auto";
  btn.title = "Remove";
  btn.setAttribute("aria-label", "Remove");
  btn.innerHTML = `<svg class="i" viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>`;
  btn.addEventListener("click", onClick);
  return btn;
}

/* ---------- data export / import ---------- */
async function exportAll() {
  const tools = await Tools.all();
  const payload = { detool: 1, exportedAt: new Date().toISOString(), tools: tools.map(toolToExport) };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `detool-tools-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast(`Exported ${tools.length} tool${tools.length === 1 ? "" : "s"}`);
}

async function importAll(file) {
  const text = await file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return toast("That file isn't valid JSON", "err");
  }
  const arr = Array.isArray(data) ? data : Array.isArray(data.tools) ? data.tools : [data];
  let added = 0;
  for (const raw of arr) {
    const res = validateTool(raw, { id: newId() });
    if (res.ok) {
      await Tools.put(res.tool);
      added++;
    }
  }
  await loadTools();
  toast(added ? `Imported ${added} tool${added === 1 ? "" : "s"}` : "No valid tools found", added ? "ok" : "err");
}

async function loadSamples() {
  let added = 0;
  for (const raw of SAMPLES) {
    const res = validateTool(raw, { id: newId() });
    if (res.ok) {
      await Tools.put(res.tool);
      added++;
    }
  }
  await loadTools();
  toast(`Loaded ${added} example tools`);
}

async function resetAll() {
  if (!confirm("Delete ALL tools and data? This cannot be undone.")) return;
  await Tools.clear();
  await loadTools();
  toast("Everything reset");
}

/* ============================================================
   Wire-up
   ============================================================ */
function wire() {
  // clock
  tickClock();
  setInterval(tickClock, 1000 * 15);

  // theme buttons
  $("#btn-theme").addEventListener("click", async () => {
    const cur = await Store.getTheme();
    const next = Store.resolveTheme(cur) === "dark" ? "light" : "dark";
    await Store.setTheme(next);
    applyTheme(next);
  });
  $$("[data-theme-opt]").forEach((b) =>
    b.addEventListener("click", async () => {
      await Store.setTheme(b.dataset.themeOpt);
      applyTheme(b.dataset.themeOpt);
    })
  );

  // command bar
  $("#btn-settings").addEventListener("click", openSettings);
  $("#btn-prompt").addEventListener("click", openPrompt);
  $("#btn-add").addEventListener("click", () => openAdd());
  const search = $("#search");
  search.addEventListener("input", () => filterGrid(search.value));

  // empty-state actions (delegated)
  $("#empty").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "prompt") openPrompt();
    if (btn.dataset.action === "add") openAdd();
    if (btn.dataset.action === "load-samples") loadSamples();
  });

  // grid interactions (delegated)
  const grid = $("#tools");
  grid.addEventListener("click", (e) => {
    const menuBtn = e.target.closest(".card__menu");
    const card = e.target.closest(".card");
    if (!card) return;
    if (menuBtn) {
      e.stopPropagation();
      const r = menuBtn.getBoundingClientRect();
      openCtx(r.right - 4, r.bottom + 4, card.dataset.id);
      return;
    }
    openRunner(card.dataset.id);
  });
  grid.addEventListener("keydown", (e) => {
    const card = e.target.closest(".card");
    if (!card) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openRunner(card.dataset.id);
    }
  });
  grid.addEventListener("contextmenu", (e) => {
    const card = e.target.closest(".card");
    if (!card) return;
    e.preventDefault();
    openCtx(e.clientX, e.clientY, card.dataset.id);
  });

  // context menu
  $("#ctx").addEventListener("click", (e) => {
    const item = e.target.closest("[data-ctx]");
    if (item) ctxAction(item.dataset.ctx);
  });
  window.addEventListener("click", (e) => {
    if (!$("#ctx").hidden && !e.target.closest("#ctx")) closeCtx();
  });
  window.addEventListener("scroll", closeCtx, true);

  // prompt dialog
  $("#prompt-task").addEventListener("input", refreshPrompt);
  $("#prompt-copy").addEventListener("click", async () => {
    const ok = await copyText(buildPrompt($("#prompt-task").value));
    toast(ok ? "Prompt copied — paste it into your AI" : "Copy failed", ok ? "ok" : "err");
  });
  $("#prompt-to-add").addEventListener("click", () => {
    $("#dlg-prompt").close();
    openAdd();
  });
  // AI deep-links: copy first, then the anchor opens the site
  const links = { "open-claude": "https://claude.ai/new", "open-chatgpt": "https://chatgpt.com/", "open-gemini": "https://gemini.google.com/app" };
  for (const [id, href] of Object.entries(links)) {
    const a = $("#" + id);
    a.href = href;
    a.addEventListener("click", () => copyText(buildPrompt($("#prompt-task").value)).then((ok) => ok && toast("Prompt copied")));
  }

  // add dialog
  $("#add-json").addEventListener("input", validateAddInput);
  $("#add-validate").addEventListener("click", validateAddInput);
  $("#add-save").addEventListener("click", saveTool);

  // runner controls
  $("#runner-close").addEventListener("click", closeRunner);
  $("#runner-reload").addEventListener("click", () => activeRunner && activeRunner.reload());
  $("#runner-edit").addEventListener("click", async () => {
    const id = runningToolId;
    const tool = id && (await Tools.get(id));
    closeRunner();
    if (tool) openAdd({ prefill: JSON.stringify(toolToExport(tool), null, 2), title: "Edit tool", id });
  });
  $("#runner").addEventListener("close", () => {
    if (activeRunner) {
      activeRunner.destroy();
      activeRunner = null;
    }
    runningToolId = null;
  });

  // settings: env + servers + data
  $("#env-add").addEventListener("click", async () => {
    try {
      await Store.upsertEnv($("#env-name").value, $("#env-value").value, $("#env-secret").checked);
      $("#env-name").value = $("#env-value").value = "";
      $("#env-secret").checked = false;
      renderEnv();
      toast("Variable saved");
    } catch (e) {
      toast(e.message, "err");
    }
  });
  $("#server-add").addEventListener("click", async () => {
    try {
      const { origin } = await Store.allowServer($("#server-origin").value);
      $("#server-origin").value = "";
      renderServers();
      toast("Allowed " + origin);
    } catch (e) {
      toast(e.message, "err");
    }
  });
  $("#data-export").addEventListener("click", exportAll);
  $("#data-import").addEventListener("click", () => $("#data-file").click());
  $("#data-file").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (f) importAll(f);
    e.target.value = "";
  });
  $("#data-reset").addEventListener("click", resetAll);

  // global keyboard
  window.addEventListener("keydown", (e) => {
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if (e.key === "/" && !typing && !anyDialogOpen()) {
      e.preventDefault();
      search.focus();
    } else if (e.key === "Escape" && !$("#ctx").hidden) {
      closeCtx();
    }
  });
}

const anyDialogOpen = () => $$("dialog").some((d) => d.open);

/* ---------- built-in tools (version-aware seeding) ----------
   Built-ins use a stable id so shipping a fix re-installs the latest copy.
   Bump SEED_VERSION whenever a built-in's code changes. */
const SEED_VERSION = 2;
const BUILTINS = [{ id: "builtin-youtube", name: "YouTube Downloader" }];

async function seedBuiltins() {
  if ((await Settings.get("seedVersion", 0)) >= SEED_VERSION) return;
  const all = await Tools.all();
  for (const b of BUILTINS) {
    const src = SAMPLES.find((s) => s.toolName === b.name);
    if (!src) continue;
    // remove any earlier copy that was seeded with a random id
    for (const t of all) if (t.name === b.name && t.id !== b.id) await Tools.delete(t.id);
    const res = validateTool(src, { id: b.id });
    if (!res.ok) continue;
    const existing = await Tools.get(b.id);
    if (existing) {
      res.tool.order = existing.order;
      res.tool.createdAt = existing.createdAt;
    }
    await Tools.put(res.tool);
  }
  await Settings.set("seedVersion", SEED_VERSION);
}

/* ---------- boot ---------- */
(async function boot() {
  await initTheme();
  wire();
  await seedBuiltins();
  await loadTools();
})();
