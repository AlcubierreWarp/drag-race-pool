// Drag Race pool API: one Lambda function behind a public function URL.
// Players join with a name and get a secret edit key. The admin key (env ADMIN_TOKEN) enters results.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const TABLE = process.env.TABLE;
const ADMIN = process.env.ADMIN_TOKEN || "";
const LOCK = Date.parse(process.env.LOCK_AT || "2027-01-09T01:00:00Z");
const MAX_PLAYERS = 60;
const IDS = new Set(["aggy","apple","bea","eda","fabi","julie","lisa","orusha","onya","safari","tammy","jack","trudy","vanity"]);

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const hash = (s) => createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && timingSafeEqual(A, B); };
const key = () => randomBytes(18).toString("base64url");
const out = (statusCode, body) => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) });
const locked = () => Date.now() >= LOCK;
const cleanName = (n) => String(n ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
const cleanOrder = (o) => {
  if (!Array.isArray(o) || o.length !== IDS.size) return null;
  const s = new Set(o);
  return s.size === IDS.size && o.every((id) => IDS.has(id)) ? o : null;
};
const isAdmin = (a) => !!ADMIN && !!a && same(hash(a), hash(ADMIN));

async function player(id, t) {
  if (!id || !t || !/^[A-Za-z0-9_-]{4,20}$/.test(id)) return null;
  const r = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: "p#" + id } }));
  return r.Item && same(r.Item.th, hash(t)) ? r.Item : null;
}

async function state(q) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await db.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey }));
    items.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  const admin = isAdmin(q.a);
  const me = await player(q.id, q.t);
  const reveal = locked() || admin;
  const players = items.filter((i) => i.pk.startsWith("p#")).map((i) => ({
    id: i.pk.slice(2),
    name: i.name,
    entered: Array.isArray(i.order),
    order: reveal && Array.isArray(i.order) ? i.order : undefined,
    joined: i.joined,
  })).sort((a, b) => a.joined - b.joined);
  const res = items.find((i) => i.pk === "results");
  return out(200, {
    now: Date.now(), lock: LOCK, admin,
    me: me ? { id: me.pk.slice(2), name: me.name, order: me.order || null } : null,
    players, rounds: res?.rounds || [],
  });
}

async function join(b) {
  if (locked()) return out(403, { error: "Picks are locked" });
  const name = cleanName(b.name);
  if (!name) return out(400, { error: "Add a name" });
  const c = await db.send(new ScanCommand({ TableName: TABLE, Select: "COUNT" }));
  if ((c.Count || 0) > MAX_PLAYERS) return out(403, { error: "The pool is full" });
  const id = randomBytes(6).toString("base64url"), t = key();
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk: "p#" + id, name, th: hash(t), joined: Date.now() }, ConditionExpression: "attribute_not_exists(pk)" }));
  return out(200, { id, t, name });
}

async function picks(b) {
  const p = await player(b.id, b.t);
  if (!p) return out(403, { error: "That link isn't valid" });
  if (locked()) return out(403, { error: "Picks are locked" });
  const name = cleanName(b.name) || p.name;
  const order = b.order === undefined ? undefined : cleanOrder(b.order);
  if (b.order !== undefined && !order) return out(400, { error: "Bad order" });
  const sets = ["#n = :n", "updated = :u"], vals = { ":n": name, ":u": Date.now() };
  if (order) { sets.push("#o = :o"); vals[":o"] = order; }
  await db.send(new UpdateCommand({
    TableName: TABLE, Key: { pk: p.pk }, UpdateExpression: "SET " + sets.join(", "),
    ExpressionAttributeNames: { "#n": "name", ...(order ? { "#o": "order" } : {}) }, ExpressionAttributeValues: vals,
  }));
  return out(200, { ok: true });
}

async function results(b) {
  if (!isAdmin(b.a)) return out(403, { error: "Admin only" });
  if (!Array.isArray(b.rounds)) return out(400, { error: "Bad rounds" });
  const seen = new Set(), rounds = [];
  for (const r of b.rounds) {
    if (!Array.isArray(r) || !r.length) return out(400, { error: "Bad round" });
    for (const id of r) { if (!IDS.has(id) || seen.has(id)) return out(400, { error: "Bad queen" }); seen.add(id); }
    rounds.push(r);
  }
  if (seen.size >= IDS.size) return out(400, { error: "Someone has to win" });
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk: "results", rounds, updated: Date.now() } }));
  return out(200, { ok: true });
}

async function remove(b) {
  if (!isAdmin(b.a)) return out(403, { error: "Admin only" });
  if (!/^[A-Za-z0-9_-]{4,20}$/.test(b.id || "")) return out(400, { error: "Bad id" });
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk: "p#" + b.id } }));
  return out(200, { ok: true });
}

export const handler = async (event) => {
  try {
    const method = event.requestContext?.http?.method || "GET";
    const path = (event.rawPath || "/").replace(/\/+$/, "") || "/";
    if (method === "GET" && path === "/state") return await state(event.queryStringParameters || {});
    if (method !== "POST") return out(404, { error: "Not found" });
    let raw = event.body || "{}";
    if (event.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
    if (raw.length > 4000) return out(413, { error: "Too big" });
    let b; try { b = JSON.parse(raw); } catch { return out(400, { error: "Bad JSON" }); }
    if (path === "/join") return await join(b);
    if (path === "/picks") return await picks(b);
    if (path === "/results") return await results(b);
    if (path === "/remove") return await remove(b);
    return out(404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    return out(500, { error: "Server error" });
  }
};
