/* ============================================================
   schema.js — the DeTool tool format: tolerant parsing + validation.
   The "custom syntax" the user pastes is a single JSON object.
   We accept slightly messy AI output (code fences, leading prose)
   and normalize field aliases.
   ============================================================ */

export const LIMITS = {
  name: 60,
  description: 240,
  icon: 24_000, // an inline SVG can be a few KB
  code: 400_000, // html / css / js each
  total: 900_000,
};

export const newId = () =>
  (crypto.randomUUID && crypto.randomUUID()) ||
  "t_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/**
 * Pull a JSON object out of arbitrary text.
 * Handles: pure JSON, ```json fenced blocks, and prose-wrapped objects.
 * @returns {{ok:true,value:object} | {ok:false,error:string}}
 */
export function extractJson(text) {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, error: "Nothing to parse — paste the JSON the AI returned." };
  }
  // Strip BOM + zero-width characters that copy/paste loves to inject.
  let s = text.replace(/^﻿/, "").replace(/[​-‍⁠]/g, "").trim();

  // 1) Prefer a fenced code block if present.
  const fence = s.match(/```(?:json|javascript|js)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();

  // 2) Try a straight parse.
  const direct = tryParse(s);
  if (direct.ok) return direct;

  // 3) Carve out the outermost {...} (brace-aware, string-aware).
  const carved = carveObject(s);
  if (carved != null) {
    const p = tryParse(carved);
    if (p.ok) return p;
  }

  // 4) Last resort: some chat clients curl straight quotes into “smart” ones,
  //    which breaks JSON. Normalize them and retry the carve.
  const straight = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  if (straight !== s) {
    const c2 = carveObject(straight) || straight;
    const p2 = tryParse(c2);
    if (p2.ok) return p2;
  }
  return {
    ok: false,
    error:
      "Couldn't read valid JSON. Make sure you copied the whole { … } block, including both braces.",
  };
}

function tryParse(s) {
  try {
    const v = JSON.parse(s);
    if (v && typeof v === "object" && !Array.isArray(v)) return { ok: true, value: v };
    return { ok: false, error: "Expected a JSON object." };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** Return the first balanced {...} substring, ignoring braces inside strings. */
function carveObject(s) {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0,
    inStr = false,
    quote = "",
    esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
    } else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

/**
 * Validate + normalize a parsed object into a stored tool.
 * @returns {{ok:true,tool:object} | {ok:false,errors:string[]}}
 */
export function validateTool(obj, { id } = {}) {
  const errors = [];
  if (!obj || typeof obj !== "object") return { ok: false, errors: ["Not a JSON object."] };

  // field aliases — be forgiving about what the AI named things
  const name = str(obj.toolName ?? obj.name ?? obj.title).trim();
  const icon = str(obj.icon ?? obj.emoji ?? "").trim();
  const description = str(obj.description ?? obj.desc ?? "").trim();
  const html = str(obj.html ?? obj.markup ?? "");
  const css = str(obj.css ?? obj.styles ?? obj.style ?? "");
  const js = str(obj.javascript ?? obj.js ?? obj.script ?? obj.code ?? "");

  if (!name) errors.push("Missing “toolName”.");
  if (name.length > LIMITS.name) errors.push(`“toolName” is too long (max ${LIMITS.name}).`);
  if (!html && !js) errors.push("A tool needs at least “html” or “javascript”.");
  if (description.length > LIMITS.description)
    errors.push(`“description” is too long (max ${LIMITS.description}).`);
  if (icon.length > LIMITS.icon) errors.push("“icon” is unreasonably large.");
  for (const [k, v] of [["html", html], ["css", css], ["javascript", js]]) {
    if (v.length > LIMITS.code) errors.push(`“${k}” exceeds ${Math.round(LIMITS.code / 1000)}KB.`);
  }
  if (html.length + css.length + js.length > LIMITS.total)
    errors.push("Tool is too large overall.");

  // optional declared permissions (advisory; the allowlist is the real gate)
  const perms = obj.permissions && typeof obj.permissions === "object" ? obj.permissions : {};
  const network = Array.isArray(perms.network) ? perms.network.map(str) : [];
  const envNeeded = Array.isArray(perms.env) ? perms.env.map(str) : [];

  if (errors.length) return { ok: false, errors };

  const now = Date.now();
  const tool = {
    id: id || newId(),
    name,
    icon,
    description,
    html,
    css,
    js,
    permissions: { network, env: envNeeded },
    usesNetwork: network.length > 0 || /DeTool\.fetch|\bfetch\s*\(/.test(js),
    createdAt: now,
    updatedAt: now,
  };
  return { ok: true, tool };
}

/**
 * Parse the paste-proof "@@DETOOL@@" block format.
 * Code lives raw between @@CSS@@ / @@HTML@@ / @@JS@@ markers — no escaping,
 * so it survives copy/paste through chat UIs (unlike JSON with quotes).
 * Returns a tool-shaped object, or null if the text isn't block format.
 */
function parseBlock(text) {
  const raw = String(text).replace(/\r\n?/g, "\n").split("\n")
    .filter((l) => !/^\s*```/.test(l)); // drop surrounding markdown fences
  const codeMarkers = ["@@CSS@@", "@@HTML@@", "@@JS@@", "@@JAVASCRIPT@@"];
  if (!raw.some((l) => codeMarkers.includes(l.trim().toUpperCase()))) return null;

  const buf = { HEAD: [], CSS: [], HTML: [], JS: [] };
  let cur = "HEAD";
  for (const line of raw) {
    const t = line.trim().toUpperCase();
    if (t === "@@DETOOL@@") { cur = "HEAD"; continue; }
    if (t === "@@CSS@@") { cur = "CSS"; continue; }
    if (t === "@@HTML@@") { cur = "HTML"; continue; }
    if (t === "@@JS@@" || t === "@@JAVASCRIPT@@") { cur = "JS"; continue; }
    if (t === "@@END@@") { cur = "DONE"; continue; }
    if (cur !== "DONE") buf[cur].push(line);
  }
  const head = {};
  for (const l of buf.HEAD) {
    const m = l.match(/^\s*([A-Za-z][A-Za-z]+)\s*:\s*(.*)$/);
    if (m) head[m[1].toLowerCase()] = m[2].trim();
  }
  return {
    toolName: head.name || head.toolname || head.tool || head.title || "",
    icon: head.icon || "",
    description: head.description || head.desc || "",
    css: buf.CSS.join("\n").trim(),
    html: buf.HTML.join("\n").trim(),
    javascript: buf.JS.join("\n").trim(),
  };
}

/** Parse + validate raw pasted text (block format first, then JSON). */
export function toolFromText(text, opts) {
  const block = parseBlock(text);
  if (block) return validateTool(block, opts);
  const parsed = extractJson(text);
  if (!parsed.ok) return { ok: false, errors: [parsed.error] };
  return validateTool(parsed.value, opts);
}

/** Convert a stored tool back to the clean export/import schema. */
export function toolToExport(tool) {
  const out = {
    toolName: tool.name,
    icon: tool.icon || "",
    description: tool.description || "",
    html: tool.html || "",
    css: tool.css || "",
    javascript: tool.js || "",
  };
  if (tool.permissions && (tool.permissions.network?.length || tool.permissions.env?.length)) {
    out.permissions = {
      network: tool.permissions.network || [],
      env: tool.permissions.env || [],
    };
  }
  return out;
}
