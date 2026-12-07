/* ============================================================
   db.js — IndexedDB persistence (runs in the trusted host page only).
   Three stores:
     tools     — the tool blueprints (keyPath "id")
     tooldata  — per-tool key/value storage exposed via DeTool.storage
     settings  — app settings, env vars, server allowlist (keyPath "key")
   Sandboxed tools never touch this directly; they go through the bridge.
   ============================================================ */

const DB_NAME = "detool";
const DB_VERSION = 1;

let _dbPromise = null;

function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("tools")) {
        const s = db.createObjectStore("tools", { keyPath: "id" });
        s.createIndex("order", "order");
      }
      if (!db.objectStoreNames.contains("tooldata")) {
        // composite key: [toolId, key]
        db.createObjectStore("tooldata", { keyPath: ["toolId", "key"] });
      }
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const os = t.objectStore(store);
        let result;
        Promise.resolve(fn(os, t)).then((r) => (result = r));
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

const asPromise = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/* ---------- tools ---------- */

export const Tools = {
  async all() {
    const list = await tx("tools", "readonly", (os) => asPromise(os.getAll()));
    return list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  },
  get(id) {
    return tx("tools", "readonly", (os) => asPromise(os.get(id)));
  },
  async put(tool) {
    // Assign an order to brand-new tools so the grid stays stable.
    if (tool.order == null) {
      const all = await this.all();
      tool.order = all.length ? Math.max(...all.map((t) => t.order ?? 0)) + 1 : 0;
    }
    await tx("tools", "readwrite", (os) => os.put(tool));
    return tool;
  },
  async delete(id) {
    await tx("tools", "readwrite", (os) => os.delete(id));
    // Drop any per-tool data too.
    await tx("tooldata", "readwrite", (os) => {
      const range = IDBKeyRange.bound([id, ""], [id, "￿"]);
      const cur = os.openCursor(range);
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          c.delete();
          c.continue();
        }
      };
    });
  },
  async reorder(idsInOrder) {
    await tx("tools", "readwrite", async (os) => {
      for (let i = 0; i < idsInOrder.length; i++) {
        const t = await asPromise(os.get(idsInOrder[i]));
        if (t) {
          t.order = i;
          os.put(t);
        }
      }
    });
  },
  async clear() {
    await tx("tools", "readwrite", (os) => os.clear());
    await tx("tooldata", "readwrite", (os) => os.clear());
  },
};

/* ---------- per-tool storage (DeTool.storage) ---------- */

export const ToolData = {
  get(toolId, key) {
    return tx("tooldata", "readonly", (os) =>
      asPromise(os.get([toolId, key])).then((r) => (r ? r.value : null))
    );
  },
  async set(toolId, key, value) {
    await tx("tooldata", "readwrite", (os) => os.put({ toolId, key, value }));
    return true;
  },
  async remove(toolId, key) {
    await tx("tooldata", "readwrite", (os) => os.delete([toolId, key]));
    return true;
  },
  async keys(toolId) {
    return tx("tooldata", "readonly", (os) => {
      const range = IDBKeyRange.bound([toolId, ""], [toolId, "￿"]);
      return asPromise(os.getAll(range)).then((rows) => rows.map((r) => r.key));
    });
  },
};

/* ---------- settings ---------- */

export const Settings = {
  get(key, fallback = null) {
    return tx("settings", "readonly", (os) =>
      asPromise(os.get(key)).then((r) => (r ? r.value : fallback))
    );
  },
  async set(key, value) {
    await tx("settings", "readwrite", (os) => os.put({ key, value }));
    return value;
  },
};
