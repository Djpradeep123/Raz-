import crypto from "node:crypto";

const cookieName = "raz_session";
const secret = () => process.env.DASHBOARD_PASSWORD || "";
const workerUrl = () => (process.env.WORKER_URL || "").replace(/\/$/, "");
const workerSecret = () => process.env.WORKER_API_SECRET || "";

function sign(value) {
  return crypto.createHmac("sha256", secret()).update(value).digest("hex");
}
function makeSession() {
  const value = crypto.randomBytes(24).toString("hex");
  return value + "." + sign(value);
}
function validSession(req) {
  const raw = String(req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  if (!raw) return false;
  const [value, mac] = decodeURIComponent(raw).split(".");
  if (!value || !mac) return false;
  const expected = sign(value);
  return mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
}
function send(res, status, data, extra = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
  res.end(JSON.stringify(data));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

export default async function handler(req, res) {
  const path = new URL(req.url, "https://raz.invalid").pathname.replace(/^\/api\/?/, "");
  if (path === "login" && req.method === "POST") {
    if (!secret()) return send(res, 503, { error: "DASHBOARD_PASSWORD is not configured in Vercel." });
    let body;
    try { body = await readBody(req); } catch { return send(res, 400, { error: "Invalid request." }); }
    const supplied = String(body.password || "");
    const expected = secret();
    const a = Buffer.from(supplied), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return send(res, 401, { error: "Incorrect dashboard password." });
    const token = makeSession();
    return send(res, 200, { ok: true }, { "Set-Cookie": cookieName + "=" + encodeURIComponent(token) + "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200" });
  }
  if (path === "logout" && req.method === "POST") {
    return send(res, 200, { ok: true }, { "Set-Cookie": cookieName + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0" });
  }
  if (!validSession(req)) return send(res, 401, { error: "Please sign in to the RAZ BOT dashboard." });
  if (!workerUrl() || !workerSecret()) return send(res, 503, { error: "WhatsApp worker is not configured. Set WORKER_URL and WORKER_API_SECRET in Vercel." });
  const target = workerUrl() + "/" + path + (new URL(req.url, "https://raz.invalid").search || "");
  try {
    const headers = { "x-raz-worker-secret": workerSecret(), "accept": "application/json" };
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    const init = { method: req.method, headers };
    if (!["GET", "HEAD"].includes(req.method)) init.body = await readBody(req).then(x => JSON.stringify(x));
    const upstream = await fetch(target, { ...init, signal: AbortSignal.timeout(25000) });
    const text = await upstream.text();
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(text || "{}");
  } catch (error) {
    send(res, 502, { error: "Worker request failed: " + String(error.message || error).slice(0, 180) });
  }
}
