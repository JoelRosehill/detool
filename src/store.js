/* ============================================================
   store.js — app settings on top of db.js:
     • theme
     • environment variables (with secret flag)
     • home-server allowlist (backed by optional host permissions)
   ============================================================ */

import { Settings } from "./db.js";

/* ---------- theme ---------- */

export async function getTheme() {
  return (await Settings.get("theme", "dark")) || "dark";
}
export async function setTheme(theme) {
  return Settings.set("theme", theme);
}
/** Resolve "system" to a concrete theme for the <html data-theme>. */
export function resolveTheme(theme) {
  if (theme === "system") {
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return theme === "light" ? "light" : "dark";
}

/* ---------- environment variables ----------
   Shape: [{ name, value, secret }]
   - public vars are handed to the sandbox (DeTool.env.get)
   - secret vars are never sent; they're only substituted host-side
     into DeTool.fetch via {{NAME}} placeholders.
*/

export async function getEnv() {
  const list = await Settings.get("env", []);
  return Array.isArray(list) ? list : [];
}
export async function setEnv(list) {
  return Settings.set("env", list);
}
export async function upsertEnv(name, value, secret) {
  name = String(name || "").trim();
  if (!name) throw new Error("Variable name is required");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new Error("Use letters, numbers and underscores; must not start with a digit");
  const list = await getEnv();
  const i = list.findIndex((e) => e.name === name);
  const entry = { name, value: String(value ?? ""), secret: !!secret };
  if (i >= 0) list[i] = entry;
  else list.push(entry);
  await setEnv(list);
  return list;
}
export async function removeEnv(name) {
  const list = (await getEnv()).filter((e) => e.name !== name);
  await setEnv(list);
  return list;
}

/** name→value for ALL vars (used for {{NAME}} substitution host-side). */
export async function envMap() {
  const m = {};
  for (const e of await getEnv()) m[e.name] = e.value;
  return m;
}
/** name→value for non-secret vars only (safe to expose to tool code). */
export async function publicEnvMap() {
  const m = {};
  for (const e of await getEnv()) if (!e.secret) m[e.name] = e.value;
  return m;
}

/* ---------- server allowlist + host permissions ---------- */

/** Normalize a user-typed address to a clean origin, or null if invalid. */
export function normalizeOrigin(input) {
  let s = String(input || "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  try {
    const u = new URL(s);
    return u.origin; // protocol + host + port, no trailing slash
  } catch {
    return null;
  }
}

const matchPattern = (origin) => origin.replace(/\/$/, "") + "/*";

export async function getAllowlist() {
  const list = await Settings.get("allowlist", []);
  return Array.isArray(list) ? list : [];
}

/** Add an origin: request the host permission, then persist on success. */
export async function allowServer(input) {
  const origin = normalizeOrigin(input);
  if (!origin) throw new Error("That doesn't look like a valid http(s) address");
  const granted = await requestOriginPermission(origin);
  if (!granted) throw new Error("Permission was denied for " + origin);
  const list = await getAllowlist();
  if (!list.includes(origin)) {
    list.push(origin);
    await Settings.set("allowlist", list);
  }
  return { origin, list };
}

export async function disallowServer(origin) {
  const list = (await getAllowlist()).filter((o) => o !== origin);
  await Settings.set("allowlist", list);
  if (hasChromePerms()) {
    try {
      await chrome.permissions.remove({ origins: [matchPattern(origin)] });
    } catch {
      /* permission may be covered by a broader grant; ignore */
    }
  }
  return list;
}

export async function isOriginAllowed(origin) {
  const list = await getAllowlist();
  if (!list.includes(origin)) return false;
  // Confirm the browser still grants it (user may have revoked in chrome://extensions).
  return hasOriginPermission(origin);
}

/* ---------- chrome.permissions wrappers ----------
   When running as a self-hosted web app (no extension), there is no
   chrome.permissions API. In that mode the allow-list is just a stored
   list; same-origin calls to your own server need no permission at all.
*/

const hasChromePerms = () =>
  typeof chrome !== "undefined" && chrome.permissions && typeof chrome.permissions.request === "function";

function requestOriginPermission(origin) {
  if (!hasChromePerms()) return Promise.resolve(true); // hosted mode: just allow + store
  return new Promise((resolve) => {
    try {
      chrome.permissions.request({ origins: [matchPattern(origin)] }, (granted) => resolve(!!granted));
    } catch (e) {
      resolve(false);
    }
  });
}
function hasOriginPermission(origin) {
  if (!hasChromePerms()) return Promise.resolve(true);
  return new Promise((resolve) => {
    try {
      chrome.permissions.contains({ origins: [matchPattern(origin)] }, (has) => resolve(!!has));
    } catch {
      resolve(false);
    }
  });
}
