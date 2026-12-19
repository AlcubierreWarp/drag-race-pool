// Drag Race pool API: one Lambda function behind a public function URL (CommonJS, deployed inline by CloudFormation).
// Players join with a name and get a secret edit key. The admin key (env ADMIN_TOKEN) enters results.
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, DeleteCommand, UpdateCommand } = require("@aws-sdk/lib-dynamodb");
const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");

const TABLE = process.env.TABLE;
const ADMIN = process.env.ADMIN_TOKEN || "";
const LOCK = Date.parse(process.env.LOCK_AT || "2027-01-09T01:00:00Z"); // premiere, 8 pm ET
const WEEK = 7 * 864e5;
const MAX_PLAYERS = 60;
const IDS = ["aggy","apple","bea","eda","fabi","julie","lisa","orusha","onya","safari","tammy","jack","trudy","vanity"];
const IDSET = new Set(IDS);

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const hash = (s) => createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && timingSafeEqual(A, B); };
const key = () => randomBytes(18).toString("base64url");
const out = (statusCode, body) => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) });
const now = () => Date.now();
const cleanName = (n) => String(n ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
const cleanOrder = (o) => {
  if (!Array.isArray(o) || o.length !== IDS.length) return null;
  return new Set(o).size === IDS.length && o.every((id) => IDSET.has(id)) ? o : null;
};
const isAdmin = (a) => !!ADMIN && !!a && same(hash(a), hash(ADMIN));
const okId = (id) => /^[A-Za-z0-9_-]{4,20}$/.test(id || "");

// Episode m (0 = premiere) locks at its air time; each week off (break b <= m) pushes it a week.
const epLock = (m, breaks) => LOCK + (m + breaks.filter((b) => b <= m).length) * WEEK;
const openEp = (breaks) => { let m = 0; while (m < 40 && epLock(m, breaks) <= now()) m++; return m; };
const remaining = (rounds) => { const gone = new Set(rounds.flat()); return IDS.filter((q) => !gone.has(q)); };
const mcLock = (R) => { if (!R.top4At) return null; let m = 0; while (m < 40 && epLock(m, R.breaks) <= R.top4At) m++; return epLock(m, R.breaks); };

async function getResults() {
  const r = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: "results" } }));
  const i = r.Item || {};
  return { rounds: i.rounds || [], weeks: i.weeks || [], breaks: i.breaks || [], mc: i.mc || null, top4At: i.top4At || null };
}

async function player(id, t) {
  if (!okId(id) || !t) return null;
  const r = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: "p#" + id } }));
  return r.Item && same(r.Item.th, hash(t)) ? r.Item : null;
}

async function scanAll() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await db.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey }));
    items.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function state(q) {
  const items = await scanAll();
  const ri = items.find((i) => i.pk === "results") || {};
  const R = { rounds: ri.rounds || [], weeks: ri.weeks || [], breaks: ri.breaks || [], mc: ri.mc || null, top4At: ri.top4At || null };
  const admin = isAdmin(q.a);
  const me = await player(q.id, q.t);
  const meId = me ? me.pk.slice(2) : null;
  const t = now();
  const reveal = t >= LOCK || admin;
  const mcl = mcLock(R);
  const mcReveal = admin || !!R.mc || (mcl !== null && t >= mcl);
  const weekly = {};
  for (const i of items) {
    if (!i.pk.startsWith("w#")) continue;
    const [, pid, ms] = i.pk.split("#"), m = Number(ms);
    if (!(admin || pid === meId || t >= epLock(m, R.breaks))) continue;
    (weekly[pid] ||= {})[m] = { w: i.w || null, o: i.o || null };
  }
  const players = items.filter((i) => i.pk.startsWith("p#")).map((i) => {
    const id = i.pk.slice(2);
    return {
      id, name: i.name, drag: i.drag || "", joined: i.joined,
      entered: Array.isArray(i.order),
      order: reveal && Array.isArray(i.order) ? i.order : undefined,
      wk: weekly[id] || {},
      mc: mcReveal || id === meId ? i.mc || null : undefined,
    };
  }).sort((a, b) => a.joined - b.joined);
  const ep = openEp(R.breaks);
  return out(200, {
    now: t, lock: LOCK, admin, openEp: ep, nextLock: epLock(ep, R.breaks), mcLock: mcl,
    me: me ? { id: meId, name: me.name, drag: me.drag || "", order: me.order || null, wk: weekly[meId] || {}, mc: me.mc || null } : null,
    players, rounds: R.rounds, weeks: R.weeks, breaks: R.breaks, mc: R.mc,
  });
}

async function join(b) {
  if (now() >= LOCK) return out(403, { error: "Picks are locked" });
  const name = cleanName(b.name), drag = cleanName(b.drag);
  if (!name) return out(400, { error: "Add your name" });
  if (!drag) return out(400, { error: "Add your drag name" });
  const items = await scanAll();
  if (items.filter((i) => i.pk.startsWith("p#")).length >= MAX_PLAYERS) return out(403, { error: "The pool is full" });
  const id = randomBytes(6).toString("base64url"), t = key();
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk: "p#" + id, name, drag, th: hash(t), joined: now() }, ConditionExpression: "attribute_not_exists(pk)" }));
  return out(200, { id, t, name, drag });
}

async function picks(b) {
  const p = await player(b.id, b.t);
  if (!p) return out(403, { error: "That link isn't valid" });
  const name = now() >= LOCK ? p.name : cleanName(b.name) || p.name; // real name locks with the picks
  let order;
  if (b.order !== undefined) {
    if (now() >= LOCK) return out(403, { error: "Picks are locked" });
    order = cleanOrder(b.order);
    if (!order) return out(400, { error: "Bad order" });
  }
  const sets = ["#n = :n", "updated = :u"], vals = { ":n": name, ":u": now() };
  const names = { "#n": "name" };
  if (order) { sets.push("#o = :o"); vals[":o"] = order; names["#o"] = "order"; }
  if (b.drag !== undefined) { sets.push("#d = :d"); vals[":d"] = cleanName(b.drag) || p.drag || ""; names["#d"] = "drag"; }
  await db.send(new UpdateCommand({
    TableName: TABLE, Key: { pk: p.pk }, UpdateExpression: "SET " + sets.join(", "),
    ExpressionAttributeNames: names, ExpressionAttributeValues: vals,
  }));
  return out(200, { ok: true });
}

async function week(b) {
  const p = await player(b.id, b.t);
  if (!p) return out(403, { error: "That link isn't valid" });
  const R = await getResults();
  const m = Number(b.m);
  if (!Number.isInteger(m) || m !== openEp(R.breaks)) return out(403, { error: "That episode is locked" });
  const rem = remaining(R.rounds);
  if (rem.length <= 4) return out(403, { error: "Weekly picks are done for the season" });
  const w = b.w || null, o = b.o || null;
  if ((w && !rem.includes(w)) || (o && !rem.includes(o))) return out(400, { error: "That queen isn't in the competition" });
  if (w && o && w === o) return out(400, { error: "Pick two different queens" });
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk: `w#${p.pk.slice(2)}#${m}`, w, o, updated: now() } }));
  return out(200, { ok: true });
}

async function congeniality(b) {
  const p = await player(b.id, b.t);
  if (!p) return out(403, { error: "That link isn't valid" });
  const R = await getResults();
  const rem = remaining(R.rounds), l = mcLock(R);
  if (R.mc || rem.length > 4 || rem.length < 2 || l === null || now() >= l) return out(403, { error: "Miss Congeniality picks are closed" });
  if (b.q && !IDSET.has(b.q)) return out(400, { error: "Bad queen" });
  await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk: p.pk }, UpdateExpression: "SET mc = :q", ExpressionAttributeValues: { ":q": b.q || null } }));
  return out(200, { ok: true });
}

async function results(b) {
  if (!isAdmin(b.a)) return out(403, { error: "Admin only" });
  const prev = await getResults();
  const list = (x) => Array.isArray(x) && x.every((id) => IDSET.has(id)) && new Set(x).size === x.length;
  if (!Array.isArray(b.rounds) || !Array.isArray(b.weeks) || !Array.isArray(b.breaks)) return out(400, { error: "Bad results" });
  const seen = new Set();
  for (const r of b.rounds) {
    if (!list(r) || !r.length) return out(400, { error: "Bad round" });
    for (const id of r) { if (seen.has(id)) return out(400, { error: "A queen can only go home once" }); seen.add(id); }
  }
  if (seen.size >= IDS.length) return out(400, { error: "Someone has to win" });
  for (const w of b.weeks) if (!w || !list(w.w || []) || !list(w.o || [])) return out(400, { error: "Bad episode" });
  if (!b.breaks.every((x) => Number.isInteger(x) && x >= 0 && x < 40)) return out(400, { error: "Bad week off" });
  const mc = b.mc && IDSET.has(b.mc) ? b.mc : null;
  const rem = remaining(b.rounds);
  const top4At = rem.length <= 4 ? prev.top4At || now() : null;
  await db.send(new PutCommand({ TableName: TABLE, Item: {
    pk: "results", rounds: b.rounds, weeks: b.weeks.map((w) => ({ w: w.w || [], o: w.o || [] })),
    breaks: [...new Set(b.breaks)].sort((x, y) => x - y), mc, top4At, updated: now(),
  } }));
  return out(200, { ok: true });
}

async function remove(b) {
  if (!isAdmin(b.a)) return out(403, { error: "Admin only" });
  if (!okId(b.id)) return out(400, { error: "Bad id" });
  const items = await scanAll();
  for (const i of items) if (i.pk === "p#" + b.id || i.pk.startsWith(`w#${b.id}#`)) await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk: i.pk } }));
  return out(200, { ok: true });
}

exports.handler = async (event) => {
  try {
    const method = event.requestContext?.http?.method || "GET";
    const path = (event.rawPath || "/").replace(/\/+$/, "") || "/";
    if (method === "GET" && path === "/state") return await state(event.queryStringParameters || {});
    if (method !== "POST") return out(404, { error: "Not found" });
    let raw = event.body || "{}";
    if (event.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
    if (raw.length > 8000) return out(413, { error: "Too big" });
    let b; try { b = JSON.parse(raw); } catch { return out(400, { error: "Bad JSON" }); }
    if (path === "/join") return await join(b);
    if (path === "/picks") return await picks(b);
    if (path === "/week") return await week(b);
    if (path === "/mc") return await congeniality(b);
    if (path === "/results") return await results(b);
    if (path === "/remove") return await remove(b);
    return out(404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    return out(500, { error: "Server error" });
  }
};
