// Shared storage and invite-only access for the Spend by supplier page.
// Runs as a Netlify Function and keeps everything in Netlify Blobs.
//
// Every request must carry a personal invite token (header x-token), except admin set-up.
// Tokens are stored only as SHA-256 hashes. Creating a new link for someone revokes their old one,
// and deleting a person stops their link working straight away.
//
// GET  /api/state            -> the shared document plus `me` (the signed-in person's id)
// GET  /api/state?history=1  -> the change history (oldest first)
// POST /api/state            -> save changes (lines for everyone; people and settings for admins only)
// POST /api/state {op:"invite", userId}       -> admin: new personal link for that person
// POST /api/state {op:"setup", key, name}     -> set up or recover an admin, using the ADMIN_KEY env variable
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const DOC = "doc", HKEY = "history", TKEY = "tokens", HMAX = 50000;
const empty = () => ({ lines: {}, users: {}, settings: null });
const sha = (t) => createHash("sha256").update(String(t)).digest("hex");
const clip = (v, n = 300) => String(v ?? "").slice(0, n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newer = (cur, inc) => !cur || (inc && (inc.updatedAt || 0) > (cur.updatedAt || 0));
const active = (u) => u && !u.deleted;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Read-modify-write that only lands if nobody else wrote in between.
async function update(store, key, fallback, fn) {
  for (let i = 0; i < 8; i++) {
    const cur = await store.getWithMetadata(key, { type: "json" });
    const data = fn(cur && cur.data ? cur.data : fallback());
    const res = cur ? await store.setJSON(key, data, { onlyIfMatch: cur.etag }) : await store.setJSON(key, data, { onlyIfNew: true });
    if (res.modified) return data;
    await sleep(40 * (i + 1) + Math.random() * 40);
  }
  throw new Error("busy");
}

async function addHistory(store, by, entries) {
  if (!entries.length) return;
  const now = Date.now();
  const clean = entries.slice(0, 5000).map((e, i) => ({
    at: now + i / 1000, by: clip(by, 80), action: clip(e.action, 40), item: clip(e.item, 200),
    field: clip(e.field, 40), from: clip(e.from), to: clip(e.to),
  }));
  await update(store, HKEY, () => [], (list) => {
    list = (Array.isArray(list) ? list : []).concat(clean);
    return list.length > HMAX ? list.slice(list.length - HMAX) : list;
  });
}

async function issueToken(store, userId) {
  const token = randomBytes(24).toString("base64url");
  await update(store, TKEY, () => ({}), (map) => {
    for (const [h, t] of Object.entries(map)) if (t.userId === userId) delete map[h];
    map[sha(token)] = { userId, createdAt: Date.now() };
    return map;
  });
  return token;
}

function keyMatches(given) {
  // Ignore stray spaces, line breaks and wrapping quotes from copy-pasting
  const tidy = (v) => String(v || "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const want = tidy(process.env.ADMIN_KEY);
  given = tidy(given);
  const a = Buffer.from(sha(given)), b = Buffer.from(sha(want));
  return want.length > 0 && timingSafeEqual(a, b);
}

export default async (req) => {
  const store = getStore({ name: "supplier-allocation", consistency: "strong" });
  const body = req.method === "POST" ? await req.text() : "";
  if (body.length > 2_000_000) return json({ error: "too large" }, 413);
  let patch = {};
  if (body) { try { patch = JSON.parse(body); } catch { return json({ error: "bad json" }, 400); } }

  // ---- Admin set-up / recovery (no token needed, ADMIN_KEY required) ----
  if (req.method === "POST" && patch.op === "setup") {
    if (!String(process.env.ADMIN_KEY || "").trim()) return json({ error: "nokey" }, 403);
    if (!keyMatches(String(patch.key || ""))) { await sleep(800); return json({ error: "badkey" }, 403); }
    const name = clip(patch.name, 80).trim();
    if (!name) return json({ error: "noname" }, 400);
    let userId;
    await update(store, DOC, empty, (doc) => {
      const found = Object.values(doc.users || {}).find((u) => active(u) && u.name.toLowerCase() === name.toLowerCase());
      const u = found ? { ...found } : { id: "u" + randomBytes(6).toString("hex"), name, department: "", role: "" };
      u.access = "admin"; u.invitedAt = Date.now(); u.updatedAt = Date.now();
      if (patch.email) u.email = clip(patch.email, 120);
      doc.users = doc.users || {}; doc.users[u.id] = u; userId = u.id;
      return doc;
    });
    const token = await issueToken(store, userId);
    await addHistory(store, name, [{ action: "Admin set up", item: name }]);
    return json({ token });
  }

  // ---- Everyone else needs a valid personal link ----
  const token = req.headers.get("x-token") || "";
  const tokens = token ? (await store.get(TKEY, { type: "json" })) || {} : {};
  const t = token ? tokens[sha(token)] : null;
  let doc = (await store.get(DOC, { type: "json" })) || empty();
  const me = t && doc.users && active(doc.users[t.userId]) ? doc.users[t.userId] : null;
  if (!me) return json({ error: "invite", canSetup: !!process.env.ADMIN_KEY }, 401);
  const isAdmin = me.access === "admin";

  if (req.method === "GET") {
    if (new URL(req.url).searchParams.get("history")) return json((await store.get(HKEY, { type: "json" })) || []);
    return json({ ...doc, me: me.id });
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  // ---- New invite link ----
  if (patch.op === "invite") {
    if (!isAdmin) return json({ error: "admins only" }, 403);
    const target = doc.users[patch.userId];
    if (!active(target)) return json({ error: "no such person" }, 404);
    const tok = await issueToken(store, target.id);
    doc = await update(store, DOC, empty, (d) => {
      if (d.users[target.id]) d.users[target.id] = { ...d.users[target.id], invitedAt: Date.now(), updatedAt: Date.now() };
      return d;
    });
    await addHistory(store, me.name, [{ action: "Created invite link", item: target.name }]);
    return json({ token: tok, doc: { ...doc, me: me.id } });
  }

  // ---- Save changes ----
  let warning = "";
  doc = await update(store, DOC, empty, (d) => {
    d.lines = d.lines || {}; d.users = d.users || {};
    for (const [id, rec] of Object.entries(patch.lines || {})) {
      if (!/^s\d{1,5}$/.test(id) || !rec || typeof rec !== "object") continue;
      const r = { ...rec, updatedBy: me.name };
      if (newer(d.lines[id], r)) d.lines[id] = r;
    }
    if (isAdmin) {
      const before = JSON.stringify(d.users);
      for (const [id, rec] of Object.entries(patch.users || {})) {
        if (!/^u[\w-]{1,40}$/.test(id) || !rec || typeof rec !== "object") continue;
        const prev = d.users[id] || {};
        const r = { ...rec, id, name: clip(rec.name, 80), access: rec.access === "admin" ? "admin" : "member", invitedAt: prev.invitedAt || null };
        if (newer(d.users[id], r)) d.users[id] = r;
      }
      if (!Object.values(d.users).some((u) => active(u) && u.access === "admin")) {
        d.users = JSON.parse(before);
        warning = "lastadmin";
      }
      if (patch.settings && typeof patch.settings === "object" && newer(d.settings, patch.settings)) d.settings = patch.settings;
    }
    return d;
  });
  const hist = (Array.isArray(patch.history) ? patch.history : []).filter((h) =>
    isAdmin || !/person|department|setting|backup/i.test(String(h.action || "")));
  await addHistory(store, me.name, warning ? hist.filter((h) => !/person/i.test(String(h.action))) : hist);
  return json({ ...doc, me: me.id, warning });
};

export const config = { path: "/api/state" };
