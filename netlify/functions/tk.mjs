/**
 * Time Keeper (CCP classroom exit) — Netlify Function.
 *
 * A CCP teacher opens Classroom exit; one student device (tablet / Chromebook / phone) scans the
 * printed QR code (/timekeeper/) and becomes the class Time Keeper: it marks students out and back.
 *
 * Every class has its own Time Keeper: its own QR code (/timekeeper/?c=7G), its own device, its own list of who is out.
 *   GET  /api/tk?c=7G&device=<id>[&pair=1]   student device: opening the page (pair=1) claims the class's free slot; then names + who is out
 *   POST /api/tk { c, device, action, k }    student device: action "out" | "back" for student key k
 *   GET  /api/tk?c=7G        (signed in)     teacher: that class's picture (with S-numbers) for the teacher's own screen
 *   POST /api/tk { action, className } (signed in)  teacher: "session" (open for the class), "reset" (free its device), "out" | "back" (sid)
 *
 * The student device never receives S-numbers or anything else from the BMS: only first-to-last names,
 * opaque keys, and the timers. Only ONE device per class can be Time Keeper until a teacher presses Reset device.
 * A return is written to the student's points record (weeks[week].exits[id]) exactly like the teacher's own.
 */
import { getStore } from "@netlify/blobs";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";

const STORE_NAME = "g8-discipline-tracker", KEY = "timekeeper2"; // { classes: { [className]: { device, session, outs, backs } } }
const TAKEN = "Another device is already assigned for Time Keeper. Please reset from class deck.";
const CLS_RE = /^[0-9][A-Za-z]{1,2}$/;
const blank = () => ({ device: null, session: null, outs: {}, backs: [] });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
function deepMerge(target, src) {
  const out = isObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(src)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
  return out;
}
function env(name, fallback) {
  try { if (globalThis.Netlify && Netlify.env) { const v = Netlify.env.get(name); if (v) return v; } } catch (e) {}
  return process.env[name] || fallback;
}
function verify(token, secret) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const good = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== good.length || !timingSafeEqual(given, good)) return null;
  try { const p = JSON.parse(Buffer.from(body, "base64url").toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
async function signingSecret(store) {
  const fromEnv = env("ACCESS_KEY");
  if (fromEnv) return fromEnv;
  let s = await store.get("_signing_key", { type: "text" });
  if (!s) { await store.set("_signing_key", randomBytes(32).toString("hex"), { onlyIfNew: true }); s = await store.get("_signing_key", { type: "text" }); }
  return s;
}
/** Today in Riyadh, YYYY-MM-DD (a session only lasts the school day). */
const todayRiyadh = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const lostFor = (sec, allowMin) => (sec > allowMin * 60 ? sec / 60 : 0);

/** Read-modify-write the Time Keeper blob safely (compare-and-swap, retried). fn returns { state, reply } or { reply } to leave it unchanged. */
async function mutate(store, cls, fn) {
  for (let i = 0; i < 12; i++) {
    const cur = await store.getWithMetadata(KEY, { type: "json" });
    const all = (cur && cur.data) || { classes: {} };
    const st = { ...blank(), ...((all.classes || {})[cls] || {}) };
    const r = await fn(st);
    if (!r.state) return r.reply;
    const next = { ...all, classes: { ...(all.classes || {}), [cls]: r.state } };
    const res = await store.setJSON(KEY, next, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (!res || res.modified !== false) return r.reply;
    await new Promise(z => setTimeout(z, 40 + Math.random() * 120));
  }
  return json({ error: "Busy, please try again." }, 409);
}
async function readClass(store, cls) { const all = (await store.get(KEY, { type: "json" })) || {}; return { ...blank(), ...((all.classes || {})[cls] || {}) }; }
/** Merge into a student's points document (creates it if needed); bumps the collection so every device syncs it. */
async function mergePoints(store, id, data) {
  for (let i = 0; i < 12; i++) {
    const cur = await store.getWithMetadata("points", { type: "json" });
    const d = (cur && cur.data) || {};
    const docs = { ...(d.docs || {}) }, rev = { ...(d.rev || {}) }, del = { ...(d.del || {}) }, seq = (d.seq || 1) + 1;
    docs[id] = deepMerge(docs[id] || {}, data); rev[id] = seq; delete del[id];
    const res = await store.setJSON("points", { docs, rev, del, seq }, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (!res || res.modified !== false) return true;
    await new Promise(z => setTimeout(z, 40 + Math.random() * 120));
  }
  return false;
}
const keyFor = (secret, sid) => createHmac("sha256", secret).update("tk:" + sid).digest("base64url").slice(0, 12);
const live = st => st.session && st.session.date === todayRiyadh();

/** What the student device may see: names, opaque keys and timers. No S-numbers, no scores, nothing else. */
function deviceView(st, secret) {
  const s = st.session, outs = st.outs || {};
  const students = s.students.map(x => ({ k: keyFor(secret, x.sid), name: x.name, absent: !!x.absent, allow: (outs[x.sid] && outs[x.sid].allowMin) || x.allow || s.allowDefault, out: outs[x.sid] ? outs[x.sid].out : null }));
  return { ok: true, now: Date.now(), className: s.className, maxOut: s.maxOut, students,
    backs: (st.backs || []).filter(b => b.date === s.date && b.cls === s.className).slice(0, 8).map(b => ({ name: b.name, seconds: b.seconds, lost: b.lost })) };
}
function doOut(st, sid, by) {
  const s = st.session, x = s.students.find(y => y.sid === sid);
  if (!x) return { error: "Not in this class." };
  if (x.absent) return { error: "Marked absent today." };
  st.outs = st.outs || {};
  if (st.outs[sid]) return { error: "Already out." };
  const n = Object.values(st.outs).filter(o => o.cls === s.className).length;
  if (n >= s.maxOut) return { error: "Only " + s.maxOut + " can be out at once." };
  st.outs[sid] = { name: x.name, cls: s.className, out: Date.now(), allowMin: x.allow || s.allowDefault, by };
  return { ok: true };
}
async function doBack(store, st, sid, by) {
  const o = (st.outs || {})[sid]; if (!o) return { error: "Not out." };
  const s = st.session, now = Date.now(), seconds = Math.round((now - o.out) / 10) / 100;
  delete st.outs[sid];
  if (seconds < 5) return { ok: true, cancelled: true };
  const id = "tk" + o.out.toString(36) + "_" + sid.replace(/[^A-Za-z0-9]/g, ""); // same id if this save is retried, so never counted twice
  const e = { id, out: new Date(o.out).toISOString(), back: new Date(now).toISOString(), time: new Date(now).toISOString(), date: s.date, seconds, allowMin: o.allowMin,
    className: o.cls, subject: s.subject, teacherId: s.teacherId, teacherName: s.teacherName, by };
  const ok = await mergePoints(store, sid, { weeks: { [s.weekId]: { exits: { [id]: e } } } });
  if (!ok) return { error: "Busy, please try again." };
  st.backs = [{ sid, name: o.name, cls: o.cls, date: s.date, seconds, lost: Math.round(lostFor(seconds, o.allowMin) * 100) / 100, at: now, by }].concat(st.backs || []).slice(0, 40);
  return { ok: true };
}

export default async (req) => {
  const store = getStore({ name: STORE_NAME, consistency: "strong" });
  const secret = await signingSecret(store);
  const url = new URL(req.url);
  const auth = verify((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""), secret);
  let body = {};
  if (req.method === "POST") { try { body = await req.json(); } catch (e) { return json({ error: "Bad JSON" }, 400); } }

  // ---------------- teacher (signed in) ----------------
  if (auth) {
    if (req.method === "GET") {
      const cls = String(url.searchParams.get("c") || "");
      if (!CLS_RE.test(cls)) return json({ error: "Missing class" }, 400);
      const st = await readClass(store, cls);
      return json({ cls, ok: true, now: Date.now(), session: live(st) ? st.session : null, device: st.device ? { pairedAt: st.device.pairedAt } : null,
        outs: st.outs || {}, backs: (st.backs || []).filter(b => b.date === todayRiyadh()) });
    }
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const a = body.action, tcls = String(body.className || "");
    if (!CLS_RE.test(tcls)) return json({ error: "Missing class" }, 400);
    if (a === "reset") return mutate(store, tcls, st => ({ state: { ...st, device: null }, reply: json({ ok: true }) }));
    if (a === "session") {
      const students = Array.isArray(body.students) ? body.students.slice(0, 60).map(x => ({ sid: String(x.sid), name: String(x.name || "").slice(0, 80), absent: !!x.absent, allow: +x.allow || null })) : [];
      if (!students.length) return json({ error: "Missing class" }, 400);
      const session = { teacherId: auth.sid, teacherName: String(body.teacherName || "").slice(0, 80), className: String(body.className), subject: String(body.subject || "CCP"),
        weekId: String(body.weekId || ""), date: todayRiyadh(), allowDefault: Math.min(60, Math.max(1, +body.allowDefault || 5)), maxOut: Math.min(10, Math.max(1, +body.maxOut || 2)), students, at: Date.now() };
      return mutate(store, tcls, st => ({ state: { ...st, session }, reply: json({ ok: true }) }));
    }
    if (a === "out" || a === "back") {
      return mutate(store, tcls, async st => {
        if (!live(st)) return { reply: json({ error: "No Time Keeper session today." }, 400) };
        const r = a === "out" ? doOut(st, String(body.sid), "teacher") : await doBack(store, st, String(body.sid), "teacher");
        return r.error ? { reply: json({ error: r.error }, 400) } : { state: st, reply: json(r) };
      });
    }
    return json({ error: "Bad action" }, 400);
  }

  // ---------------- student Time Keeper device (no sign-in) ----------------
  const device = String((req.method === "GET" ? url.searchParams.get("device") : body.device) || "");
  const dcls = String((req.method === "GET" ? url.searchParams.get("c") : body.c) || "");
  if (!CLS_RE.test(dcls)) return json({ error: "Scan your class's Time Keeper QR code." }, 400);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(device)) return json({ error: "Open this page by scanning the Time Keeper QR code." }, 400);
  if (req.method === "GET") {
    return mutate(store, dcls, st => {
      if (st.device && st.device.id !== device) return { reply: json({ error: "taken", message: TAKEN }, 409) };
      // Only opening the page (a scan) can claim a free slot; an old device that is still open just polls and is told it was reset.
      if (!st.device && url.searchParams.get("pair") !== "1") return { reply: json({ error: "unpaired", message: "This device is no longer the Time Keeper. Scan the QR code to use it again." }, 409) };
      const pair = !st.device ? { ...st, device: { id: device, pairedAt: Date.now() } } : null;
      const view = live(pair || st) ? deviceView(pair || st, secret) : { ok: true, idle: true };
      return pair ? { state: pair, reply: json(view) } : { reply: json(view) };
    });
  }
  if (req.method === "POST") {
    const a = body.action;
    if (a !== "out" && a !== "back") return json({ error: "Bad action" }, 400);
    return mutate(store, dcls, async st => {
      if (!st.device || st.device.id !== device) return { reply: json({ error: "taken", message: TAKEN }, 409) };
      if (!live(st)) return { reply: json({ error: "Waiting for the teacher to open Classroom exit." }, 400) };
      const x = st.session.students.find(y => keyFor(secret, y.sid) === String(body.k));
      if (!x) return { reply: json({ error: "Student not found." }, 400) };
      const r = a === "out" ? doOut(st, x.sid, "timekeeper") : await doBack(store, st, x.sid, "timekeeper");
      return r.error ? { reply: json({ error: r.error }, 400) } : { state: st, reply: json({ ok: true, cancelled: !!r.cancelled }) };
    });
  }
  return json({ error: "Method not allowed" }, 405);
};

export const config = { path: "/api/tk" };
