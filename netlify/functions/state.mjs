// Shared storage and sign-in for the Spend by supplier page.
// Runs as a Netlify Function and keeps everything in Netlify Blobs.
//
// People sign in with their email and a password. An admin adds a person and sends them a
// one-time invite link to set their password; the same kind of link resets a forgotten one.
// Passwords are stored as scrypt hashes; session and invite tokens only as SHA-256 hashes.
//
// GET  /api/state                     -> shared document + `me` + `status` (who has a password)
// GET  /api/state?history=1           -> change history (oldest first)
// POST /api/state                     -> save changes (lines: everyone; people and settings: admins)
// POST {op:"login", email, password}  -> session token
// POST {op:"logout"}                  -> ends this session
// POST {op:"peek", invite}            -> name and email for an invite link
// POST {op:"setpw", invite, password} -> sets the password, signs in (other sessions end)
// POST {op:"password", current, password} -> change own password
// POST {op:"invite", userId}          -> admin: one-time link to set or reset a password (signs them out everywhere)
// POST {op:"setup", key, name, email, password} -> set up or recover an admin with the ADMIN_KEY env variable
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const DOC = "doc", HKEY = "history", TKEY = "tokens", CKEY = "creds", HMAX = 50000;
const DAY = 864e5, SESSION_DAYS = 30, INVITE_DAYS = 14, MIN_PW = 10;
const empty = () => ({ lines: {}, users: {}, settings: null });
const sha = (t) => createHash("sha256").update(String(t)).digest("hex");
const clip = (v, n = 300) => String(v ?? "").slice(0, n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newer = (cur, inc) => !cur || (inc && (inc.updatedAt || 0) > (cur.updatedAt || 0));
const active = (u) => u && !u.deleted;
const lc = (v) => String(v || "").trim().toLowerCase();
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

// ---- tokens: { sha(token): { userId, kind: "session" | "invite", exp } } ----
async function editTokens(store, fn) {
  return update(store, TKEY, () => ({}), (map) => {
    const now = Date.now();
    for (const [h, t] of Object.entries(map)) if (!t.exp || t.exp < now) delete map[h];
    fn(map);
    return map;
  });
}
async function newToken(store, userId, kind, { dropKinds = [] } = {}) {
  const token = randomBytes(24).toString("base64url");
  await editTokens(store, (map) => {
    for (const [h, t] of Object.entries(map)) if (t.userId === userId && dropKinds.includes(t.kind)) delete map[h];
    map[sha(token)] = { userId, kind, exp: Date.now() + (kind === "invite" ? INVITE_DAYS : SESSION_DAYS) * DAY };
  });
  return token;
}
async function findToken(store, token, kind) {
  if (!token) return null;
  const map = (await store.get(TKEY, { type: "json" })) || {};
  const t = map[sha(token)];
  return t && t.kind === kind && t.exp > Date.now() ? t : null;
}

// ---- passwords: creds = { userId: { salt, hash, setAt, lastLogin, fails: [times] } } ----
const pwHash = (pw, salt) => scryptSync(String(pw), salt, 64).toString("hex");
function pwOk(pw, c) {
  if (!c || !c.hash) { pwHash(pw, "dummy-salt-for-timing"); return false; }
  return timingSafeEqual(Buffer.from(pwHash(pw, c.salt), "hex"), Buffer.from(c.hash, "hex"));
}
const pwProblem = (pw) => (String(pw || "").length < MIN_PW ? `Passwords need at least ${MIN_PW} characters.` : "");
async function setPassword(store, userId, pw) {
  const salt = randomBytes(16).toString("hex");
  await update(store, CKEY, () => ({}), (c) => { c[userId] = { ...(c[userId] || {}), salt, hash: pwHash(pw, salt), setAt: Date.now(), fails: [] }; return c; });
}

function keyMatches(given) {
  // Ignore stray spaces, line breaks and wrapping quotes from copy-pasting
  const tidy = (v) => String(v || "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const want = tidy(process.env.ADMIN_KEY);
  return want.length > 0 && timingSafeEqual(Buffer.from(sha(tidy(given))), Buffer.from(sha(want)));
}

export default async (req) => {
  const store = getStore({ name: "supplier-allocation", consistency: "strong" });
  const body = req.method === "POST" ? await req.text() : "";
  if (body.length > 2_000_000) return json({ error: "too large" }, 413);
  let patch = {};
  if (body) { try { patch = JSON.parse(body); } catch { return json({ error: "bad json" }, 400); } }
  const op = patch.op;
  let doc = (await store.get(DOC, { type: "json" })) || empty();
  doc.users = doc.users || {};
  const byEmail = (email) => Object.values(doc.users).find((u) => active(u) && u.email && lc(u.email) === lc(email));

  // ---------- Signed-out operations ----------
  if (op === "login") {
    const u = byEmail(patch.email);
    const creds = (await store.get(CKEY, { type: "json" })) || {};
    const c = u ? creds[u.id] : null;
    const recent = (c && c.fails || []).filter((t) => t > Date.now() - 15 * 60e3);
    if (recent.length >= 8) { await sleep(600); return json({ error: "locked" }, 429); }
    if (!u || !pwOk(patch.password, c)) {
      if (u && c) await update(store, CKEY, () => ({}), (x) => { if (x[u.id]) x[u.id].fails = (x[u.id].fails || []).filter((t) => t > Date.now() - 15 * 60e3).concat(Date.now()); return x; });
      await sleep(600);
      return json({ error: u && !c ? "nopassword" : "wrong" }, 401);
    }
    await update(store, CKEY, () => ({}), (x) => { if (x[u.id]) { x[u.id].fails = []; x[u.id].lastLogin = Date.now(); } return x; });
    return json({ token: await newToken(store, u.id, "session") });
  }

  if (op === "peek" || op === "setpw") {
    const t = await findToken(store, patch.invite, "invite");
    const u = t && active(doc.users[t.userId]) ? doc.users[t.userId] : null;
    if (!u) return json({ error: "badinvite" }, 404);
    if (op === "peek") return json({ name: u.name, email: u.email || "" });
    const problem = pwProblem(patch.password);
    if (problem) return json({ error: "weak", message: problem }, 400);
    await setPassword(store, u.id, patch.password);
    await editTokens(store, (map) => { for (const [h, x] of Object.entries(map)) if (x.userId === u.id) delete map[h]; });
    await addHistory(store, u.name, [{ action: "Set password", item: u.name }]);
    return json({ token: await newToken(store, u.id, "session") });
  }

  if (op === "setup") {
    if (!String(process.env.ADMIN_KEY || "").trim()) return json({ error: "nokey" }, 403);
    if (!keyMatches(patch.key)) { await sleep(800); return json({ error: "badkey" }, 403); }
    const name = clip(patch.name, 80).trim(), email = clip(patch.email, 120).trim();
    if (!name || !email.includes("@")) return json({ error: "noname" }, 400);
    const problem = pwProblem(patch.password);
    if (problem) return json({ error: "weak", message: problem }, 400);
    let userId;
    doc = await update(store, DOC, empty, (d) => {
      d.users = d.users || {};
      const found = Object.values(d.users).find((u) => active(u) && ((u.email && lc(u.email) === lc(email)) || lc(u.name) === lc(name)));
      const u = found ? { ...found } : { id: "u" + randomBytes(6).toString("hex"), name, department: "", role: "" };
      Object.assign(u, { email, access: "admin", updatedAt: Date.now() });
      d.users[u.id] = u; userId = u.id;
      return d;
    });
    await setPassword(store, userId, patch.password);
    await addHistory(store, name, [{ action: "Admin set up", item: name }]);
    return json({ token: await newToken(store, userId, "session") });
  }

  // ---------- Everything else needs a signed-in session ----------
  const token = req.headers.get("x-token") || "";
  const sess = await findToken(store, token, "session");
  const me = sess && active(doc.users[sess.userId]) ? doc.users[sess.userId] : null;
  if (!me) return json({ error: "signin", canSetup: !!String(process.env.ADMIN_KEY || "").trim() }, 401);
  const isAdmin = me.access === "admin";
  const status = async () => {
    const c = (await store.get(CKEY, { type: "json" })) || {};
    return Object.fromEntries(Object.entries(c).map(([id, x]) => [id, { pw: !!x.hash, lastLogin: x.lastLogin || null }]));
  };
  const reply = async (extra = {}) => json({ ...doc, me: me.id, status: await status(), ...extra });

  if (req.method === "GET") {
    if (new URL(req.url).searchParams.get("history")) return json((await store.get(HKEY, { type: "json" })) || []);
    return reply();
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  if (op === "logout") {
    await editTokens(store, (map) => { delete map[sha(token)]; });
    return json({ ok: true });
  }

  if (op === "password") {
    const creds = (await store.get(CKEY, { type: "json" })) || {};
    if (!pwOk(patch.current, creds[me.id])) { await sleep(600); return json({ error: "wrong" }, 403); }
    const problem = pwProblem(patch.password);
    if (problem) return json({ error: "weak", message: problem }, 400);
    await setPassword(store, me.id, patch.password);
    // keep this session, end the others
    await editTokens(store, (map) => { for (const [h, x] of Object.entries(map)) if (x.userId === me.id && h !== sha(token)) delete map[h]; });
    await addHistory(store, me.name, [{ action: "Changed password", item: me.name }]);
    return json({ ok: true });
  }

  if (op === "invite") {
    if (!isAdmin) return json({ error: "admins only" }, 403);
    const target = doc.users[patch.userId];
    if (!active(target)) return json({ error: "no such person" }, 404);
    const self = target.id === me.id;
    const inv = await newToken(store, target.id, "invite", { dropKinds: self ? ["invite"] : ["invite", "session"] });
    doc = await update(store, DOC, empty, (d) => {
      if (d.users[target.id]) d.users[target.id] = { ...d.users[target.id], invitedAt: Date.now(), updatedAt: Date.now() };
      return d;
    });
    const hadPw = !!(((await store.get(CKEY, { type: "json" })) || {})[target.id] || {}).hash;
    await addHistory(store, me.name, [{ action: hadPw ? "Created reset link" : "Created invite link", item: target.name }]);
    return reply({ invite: inv });
  }

  // ---------- Save changes ----------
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
        const r = { ...rec, id, name: clip(rec.name, 80), email: clip(rec.email, 120).trim(), access: rec.access === "admin" ? "admin" : "member", invitedAt: prev.invitedAt || null };
        if (newer(d.users[id], r)) d.users[id] = r;
      }
      const live = Object.values(d.users).filter(active);
      const emails = live.map((u) => lc(u.email)).filter(Boolean);
      if (!live.some((u) => u.access === "admin")) { d.users = JSON.parse(before); warning = "lastadmin"; }
      else if (new Set(emails).size !== emails.length) { d.users = JSON.parse(before); warning = "dupemail"; }
      if (patch.settings && typeof patch.settings === "object" && newer(d.settings, patch.settings)) d.settings = patch.settings;
    }
    return d;
  });
  const hist = (Array.isArray(patch.history) ? patch.history : []).filter((h) =>
    (isAdmin || !/person|department|setting|backup/i.test(String(h.action || ""))) && !(warning && /person/i.test(String(h.action))));
  await addHistory(store, me.name, hist);
  return reply({ warning });
};

export const config = { path: "/api/state" };
