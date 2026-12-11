// Shared storage for the supplier allocation page (Netlify Functions + Netlify Blobs).
// GET  /api/state            -> the whole shared document
// GET  /api/state?history=1  -> the change history (oldest first)
// POST /api/state            -> merge changed records (newest updatedAt wins per line/user),
//                               append any history entries, and return the document
// Optional: set an ACCESS_CODE environment variable in Netlify to require a shared code.
import { getStore } from "@netlify/blobs";

const KEY = "doc";
const HKEY = "history";
const HMAX = 50000;
const empty = () => ({ lines: {}, users: {}, settings: null });
const newer = (cur, inc) => !cur || (inc && (inc.updatedAt || 0) > (cur.updatedAt || 0));
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function merge(doc, patch) {
  doc.lines = doc.lines || {};
  doc.users = doc.users || {};
  for (const k of ["lines", "users"]) {
    for (const [id, rec] of Object.entries(patch[k] || {})) {
      if (!rec || typeof rec !== "object" || id.length > 64) continue;
      if (newer(doc[k][id], rec)) doc[k][id] = rec;
    }
  }
  if (patch.settings && typeof patch.settings === "object" && newer(doc.settings, patch.settings)) doc.settings = patch.settings;
  return doc;
}

const clip = (v, n = 300) => String(v ?? "").slice(0, n);
async function appendHistory(store, entries) {
  const now = Date.now();
  const clean = entries.slice(0, 5000).map((e, i) => ({
    at: now + i / 1000, by: clip(e.by, 80), action: clip(e.action, 40), item: clip(e.item, 200),
    field: clip(e.field, 40), from: clip(e.from), to: clip(e.to),
  }));
  for (let i = 0; i < 8; i++) {
    const cur = await store.getWithMetadata(HKEY, { type: "json" });
    let list = (cur && Array.isArray(cur.data) ? cur.data : []).concat(clean);
    if (list.length > HMAX) list = list.slice(list.length - HMAX);
    const res = cur
      ? await store.setJSON(HKEY, list, { onlyIfMatch: cur.etag })
      : await store.setJSON(HKEY, list, { onlyIfNew: true });
    if (res.modified) return;
    await new Promise((r) => setTimeout(r, 40 * (i + 1) + Math.random() * 40));
  }
}

export default async (req) => {
  const code = process.env.ACCESS_CODE;
  if (code && req.headers.get("x-access-code") !== code) return json({ error: "locked" }, 401);

  const store = getStore({ name: "supplier-allocation", consistency: "strong" });

  if (req.method === "GET") {
    if (new URL(req.url).searchParams.get("history")) {
      return json((await store.get(HKEY, { type: "json" })) || []);
    }
    const doc = await store.get(KEY, { type: "json" });
    return json(doc || empty());
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  const text = await req.text();
  if (text.length > 2_000_000) return json({ error: "too large" }, 413);
  let patch;
  try { patch = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }

  // Read, merge, write only if nobody else wrote in between; retry if they did.
  for (let i = 0; i < 8; i++) {
    const cur = await store.getWithMetadata(KEY, { type: "json" });
    const doc = merge(cur ? cur.data : empty(), patch);
    const res = cur
      ? await store.setJSON(KEY, doc, { onlyIfMatch: cur.etag })
      : await store.setJSON(KEY, doc, { onlyIfNew: true });
    if (res.modified) {
      if (Array.isArray(patch.history) && patch.history.length) await appendHistory(store, patch.history);
      return json(doc);
    }
    await new Promise((r) => setTimeout(r, 40 * (i + 1) + Math.random() * 40));
  }
  return json({ error: "busy" }, 409);
};

export const config = { path: "/api/state" };
