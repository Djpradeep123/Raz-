import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pino from "pino";
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from "@whiskeysockets/baileys";

const app = express();
app.use(express.json({ limit: "256kb" }));
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || "/data";
const SESSION_DIR = path.join(DATA_DIR, "session");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const ACCESS_SECRET = process.env.WORKER_API_SECRET || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
fs.mkdirSync(SESSION_DIR, { recursive: true });

const defaults = {
  apiKeys: [],
  autoReplyEnabled: false,
  autoReplyGroups: [],
  replyPercentage: 50,
  replyLanguage: "Hindi",
  replyStyle: "Natural and friendly",
  updatedAt: null
};
function readSettings() {
  try { return { ...defaults, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) }; }
  catch { return structuredClone(defaults); }
}
let settings = readSettings();
function saveSettings() {
  settings.updatedAt = new Date().toISOString();
  const temp = SETTINGS_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(temp, SETTINGS_FILE);
}
let socket = null;
let waStatus = { connected: false, state: "disconnected", phone: null, name: null, lastError: null };
let pairing = false;
let reconnectTimer = null;
let manualDisconnect = false;
const seenMessages = new Set();
const lastReplyByGroup = new Map();
const replyInFlight = new Set();
// Coalesce rapid posts from one sender so a burst produces at most one reply.
// The short quiet window lets the worker choose the most informative post.
const senderBursts = new Map();
const senderLastBurstDispatch = new Map();
const BURST_QUIET_MS = 3500;
const BURST_COOLDOWN_MS = 12000;
function burstScore(message) {
  const text = messageText(message);
  const m = message?.message || {};
  let score = Math.min(text.length, 240) / 12;
  if (/[?？]/.test(text)) score += 5;
  if (/(शायरी|shayari|जोक|joke|quote|caption|कविता)/i.test(text)) score += 5;
  if (m.imageMessage || m.videoMessage) score += text ? 3 : 0;
  if (isForwarded(message)) score -= 100;
  return score;
}
function queueBurstMessage(message) {
  const groupId = String(message?.key?.remoteJid || "");
  const senderId = String(message?.key?.participant || "unknown");
  const key = groupId + ":" + senderId;
  const now = Date.now();
  const lastDispatch = senderLastBurstDispatch.get(key) || 0;
  if (now - lastDispatch < BURST_COOLDOWN_MS) return;
  let burst = senderBursts.get(key);
  if (!burst) burst = { messages: [], firstAt: now, timer: null };
  burst.messages.push(message);
  if (burst.messages.length > 12) burst.messages.shift();
  if (burst.timer) clearTimeout(burst.timer);
  burst.timer = setTimeout(() => {
    senderBursts.delete(key);
    const best = burst.messages
      .filter(item => item?.key?.id && !item?.key?.fromMe)
      .sort((a, b) => burstScore(b) - burstScore(a))[0];
    if (!best) return;
    senderLastBurstDispatch.set(key, Date.now());
    if (senderLastBurstDispatch.size > 1200) senderLastBurstDispatch.delete(senderLastBurstDispatch.keys().next().value);
    void handleAutoReply(best).catch(error => console.error("[Auto Reply] Burst handler failed:", error.message));
  }, BURST_QUIET_MS);
  senderBursts.set(key, burst);
}

function authorized(req, res, next) {
  if (!ACCESS_SECRET) return res.status(503).json({ error: "WORKER_API_SECRET is not configured." });
  const supplied = String(req.headers["x-raz-worker-secret"] || "");
  const a = Buffer.from(supplied), b = Buffer.from(ACCESS_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Unauthorized worker request." });
  next();
}
app.get("/health", (_req, res) => res.json({ ok: true, service: "raz-whatsapp-worker" }));
app.use(authorized);

function publicSettings() {
  return {
    autoReplyEnabled: settings.autoReplyEnabled === true,
    autoReplyGroups: settings.autoReplyGroups || [],
    replyPercentage: settings.replyPercentage,
    replyLanguage: settings.replyLanguage,
    replyStyle: settings.replyStyle,
    apiKeys: (settings.apiKeys || []).map(k => ({
      id: k.id, provider: k.provider, label: k.label, status: k.status,
      healthMessage: k.healthMessage || "", checkedAt: k.checkedAt || null
    }))
  };
}
function activeKeys() {
  return (settings.apiKeys || []).filter(k => k.secret && k.status === "active");
}
function messageText(message) {
  const m = message?.message || {};
  return String(m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || "").trim().slice(0, 3000);
}
function isForwarded(message) {
  const m = message?.message || {};
  return Boolean(m.extendedTextMessage?.contextInfo?.isForwarded || (m.extendedTextMessage?.contextInfo?.forwardingScore || 0) > 0 || m.imageMessage?.contextInfo?.isForwarded || (m.imageMessage?.contextInfo?.forwardingScore || 0) > 0 || m.videoMessage?.contextInfo?.isForwarded || (m.videoMessage?.contextInfo?.forwardingScore || 0) > 0);
}
function isBotOrSystem(message) {
  const jid = String(message?.key?.participant || message?.key?.remoteJid || "");
  return jid.endsWith("@newsletter") || jid.endsWith("@broadcast") || message?.message?.protocolMessage || message?.message?.senderKeyDistributionMessage;
}

async function callAI(prompt) {
  const keys = activeKeys();
  if (!keys.length) throw new Error("API Manager में कोई ACTIVE Gemini या OpenAI key नहीं है।");
  const failures = [];
  for (const key of keys) {
    try {
      const provider = String(key.provider).toLowerCase();
      if (provider.includes("gemini")) {
        const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(GEMINI_MODEL) + ":generateContent?key=" + encodeURIComponent(key.secret), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.55, maxOutputTokens: 240 } }),
          signal: AbortSignal.timeout(20000)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (response.status === 429) { key.status = "quota-exceeded"; key.healthMessage = "Quota limit reached"; key.checkedAt = new Date().toISOString(); saveSettings(); }
          else if (response.status === 401 || response.status === 403) { key.status = "invalid"; key.healthMessage = "Credential rejected"; key.checkedAt = new Date().toISOString(); saveSettings(); }
          throw new Error(data.error?.message || "Gemini request failed.");
        }
        const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
        if (text) return text;
        throw new Error("Gemini returned an empty response.");
      }
      if (provider.includes("openai")) {
        const response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key.secret },
          body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: "user", content: prompt }], temperature: 0.55, max_tokens: 240 }),
          signal: AbortSignal.timeout(20000)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (response.status === 429) { key.status = "quota-exceeded"; key.healthMessage = "Quota or rate limit reached"; key.checkedAt = new Date().toISOString(); saveSettings(); }
          else if (response.status === 401) { key.status = "invalid"; key.healthMessage = "Credential rejected"; key.checkedAt = new Date().toISOString(); saveSettings(); }
          throw new Error(data.error?.message || "OpenAI request failed.");
        }
        const text = data.choices?.[0]?.message?.content?.trim();
        if (text) return text;
        throw new Error("OpenAI returned an empty response.");
      }
    } catch (error) { failures.push(String(error.message || error).slice(0, 160)); }
  }
  throw new Error("All active API keys failed: " + failures.join(" | "));
}
function parseDecision(raw) {
  const cleaned = String(raw || "").replace(/^\u0060{3}(?:json)?\s*/i, "").replace(/\u0060{3}$/i, "").trim();
  const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}
async function handleAutoReply(message) {
  if (!settings.autoReplyEnabled || !waStatus.connected || !socket) return;
  if (message?.key?.fromMe || !String(message?.key?.remoteJid || "").endsWith("@g.us")) return;
  if (message?.key?.id && seenMessages.has(message.key.id)) return;
  if (isForwarded(message) || isBotOrSystem(message)) return;
  const groupId = message.key.remoteJid;
  if (!(settings.autoReplyGroups || []).includes(groupId)) return;
  // Skip replies inside another member's thread; standalone posts still qualify.
  const body = message?.message || {};
  const context = body.extendedTextMessage?.contextInfo ||
    body.imageMessage?.contextInfo || body.videoMessage?.contextInfo ||
    body.documentMessage?.contextInfo || body.stickerMessage?.contextInfo || {};
  if (context.stanzaId || context.quotedMessage) {
    const quotedAuthor = String(context.participant || "");
    const ownId = String(socket?.user?.id || "");
    const ownNumber = ownId.split("@")[0].split(":")[0].replace(/\D/g, "");
    const quotedNumber = quotedAuthor.split("@")[0].split(":")[0].replace(/\D/g, "");
    const quotedIsBot = context.quotedMessage?.key?.fromMe === true ||
      (!!ownNumber && !!quotedNumber && ownNumber === quotedNumber);
    if (!quotedIsBot) return;
  }
  const text = messageText(message);
  if (!text || text.length < 3 || /^https?:\/\//i.test(text)) return;
  if (message.key.id) {
    seenMessages.add(message.key.id);
    if (seenMessages.size > 1800) seenMessages.delete(seenMessages.values().next().value);
  }
  const now = Date.now();
  if (now - (lastReplyByGroup.get(groupId) || 0) < 60000 || replyInFlight.has(groupId)) return;
  replyInFlight.add(groupId);
  try {
    const language = ["Hindi", "Hinglish", "English"].includes(settings.replyLanguage) ? settings.replyLanguage : "Hindi";
    const prompt = [
      "You are a careful assistant participating in a WhatsApp group.",
      "Decide whether the incoming message genuinely invites a useful, relevant response from an assistant.",
      "Ignore greetings, routine chatter, forwarded content, spam, chain messages, advertisements, repeated content, and messages that do not need a response.",
      "Do not join personal conversations between members. Only respond to standalone shared content or a message clearly directed to this bot.",
      "Do not respond merely because a message contains a question; it should be clearly seeking help, information, or a useful contribution.",
      "If unsure, set should_reply to false. Never disclose private credentials, phone numbers, pairing codes, session data, or internal configuration.",
      "If eligible, write one concise, natural reply. No fabricated facts. Avoid repetitive or excessive replies.",
      "Return ONLY JSON: {\"should_reply\":true|false,\"reply\":\"...\"}.",
      "Preferred language: " + language + ". Style: " + String(settings.replyStyle || "Natural and friendly") + ".",
      "Incoming group message: " + text
    ].join("\n");
    const decision = parseDecision(await callAI(prompt));
    if (!decision || decision.should_reply !== true || typeof decision.reply !== "string") return;
    const percentage = Math.max(0, Math.min(100, Number(settings.replyPercentage ?? 50)));
    if (percentage === 0 || Math.random() * 100 >= percentage) return;
    const reply = decision.reply.trim().slice(0, 900);
    if (!reply) return;
    await socket.sendMessage(groupId, { text: reply }, { quoted: message });
    lastReplyByGroup.set(groupId, Date.now());
  } catch (error) {
    console.error("[Auto Reply]", error.message);
  } finally {
    replyInFlight.delete(groupId);
  }
}
function attachSocketEvents(sock, saveCreds) {
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", async ({ type, messages }) => {
    if (type !== "notify") return;
    for (const message of messages || []) queueBurstMessage(message);
  });
  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      socket = sock;
      const raw = String(sock.user?.id || "");
      waStatus = { connected: true, state: "connected", phone: raw.split("@")[0].split(":")[0], name: sock.user?.name || sock.user?.verifiedName || "WhatsApp account", lastError: null };
      console.log("[WhatsApp] Connected.");
    } else if (connection === "close") {
      if (socket === sock) socket = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || "Connection closed";
      const loggedOut = code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden;
      waStatus = { connected: false, state: loggedOut ? "disconnected" : "reconnecting", phone: waStatus.phone, name: null, lastError: reason };
      if (!manualDisconnect && !loggedOut) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => restoreSession().catch(e => console.error("[WhatsApp] Reconnect failed:", e.message)), 5000);
      }
    }
  });
}
async function makeSocket(state) {
  const { version } = await fetchLatestBaileysVersion();
  return makeWASocket({
    version, auth: state, logger: pino({ level: "silent" }),
    printQRInTerminal: false, browser: ["RAZ BOT", "Chrome", "1.0.0"],
    connectTimeoutMs: 60000, defaultQueryTimeoutMs: 60000, keepAliveIntervalMs: 25000
  });
}
async function restoreSession() {
  if (socket || pairing) return;
  const auth = await useMultiFileAuthState(SESSION_DIR);
  if (!auth.state.creds.registered) {
    waStatus = { connected: false, state: "disconnected", phone: null, name: null, lastError: null };
    return;
  }
  manualDisconnect = false;
  const sock = await makeSocket(auth.state);
  socket = sock;
  attachSocketEvents(sock, auth.saveCreds);
}
async function requestPairingCode(phone) {
  if (pairing) throw new Error("A pairing request is already in progress.");
  if (waStatus.connected) throw new Error("A WhatsApp account is already connected.");
  pairing = true;
  manualDisconnect = false;
  waStatus = { connected: false, state: "connecting", phone, name: null, lastError: null };
  try {
    const auth = await useMultiFileAuthState(SESSION_DIR);
    if (auth.state.creds.registered) throw new Error("A saved WhatsApp session already exists. Disconnect it before pairing another number.");
    const sock = await makeSocket(auth.state);
    socket = sock;
    attachSocketEvents(sock, auth.saveCreds);
    await new Promise(resolve => setTimeout(resolve, 1200));
    const code = await Promise.race([
      sock.requestPairingCode(phone),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Pairing code timed out. Please retry.")), 25000))
    ]);
    waStatus = { connected: false, state: "pairing", phone, name: null, lastError: null };
    return code;
  } catch (error) {
    if (socket) { try { socket.end(error); } catch {} socket = null; }
    waStatus = { connected: false, state: "error", phone: null, name: null, lastError: error.message };
    throw error;
  } finally { pairing = false; }
}

app.get("/status", (_req, res) => res.json(waStatus));
app.get("/settings", (_req, res) => res.json(publicSettings()));
app.put("/settings", (req, res) => {
  const percentage = Number(req.body?.replyPercentage);
  if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) return res.status(400).json({ error: "Reply percentage must be 0–100." });
  const groups = Array.isArray(req.body?.autoReplyGroups) ? [...new Set(req.body.autoReplyGroups.filter(x => typeof x === "string").slice(0, 300))] : settings.autoReplyGroups;
  settings.autoReplyEnabled = req.body?.autoReplyEnabled === true;
  settings.autoReplyGroups = groups;
  settings.replyPercentage = percentage;
  settings.replyLanguage = ["Hindi", "Hinglish", "English"].includes(req.body?.replyLanguage) ? req.body.replyLanguage : "Hindi";
  settings.replyStyle = ["Natural and friendly", "Professional", "Casual"].includes(req.body?.replyStyle) ? req.body.replyStyle : "Natural and friendly";
  saveSettings();
  res.json({ ok: true, settings: publicSettings() });
});
app.get("/groups", async (_req, res) => {
  if (!waStatus.connected || !socket) return res.status(409).json({ error: "Connect WhatsApp first to load groups." });
  try {
    const groups = await socket.groupFetchAllParticipating();
    const list = Object.entries(groups).map(([id, g]) => ({ id, name: g.subject || "Unnamed group", participants: Array.isArray(g.participants) ? g.participants.length : 0 })).sort((a, b) => a.name.localeCompare(b.name));
    res.json({ groups: list });
  } catch (error) { res.status(500).json({ error: error.message }); }
});
app.post("/pair", async (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  if (phone.length < 8 || phone.length > 15) return res.status(400).json({ error: "Country code सहित सही phone number डालें।" });
  try {
    const code = await requestPairingCode(phone);
    res.json({ ok: true, code, message: "WhatsApp में Linked devices → Link a device → Link with phone number खोलकर code दर्ज करें।" });
  } catch (error) { res.status(409).json({ error: error.message }); }
});
app.post("/disconnect", async (_req, res) => {
  manualDisconnect = true;
  clearTimeout(reconnectTimer);
  try {
    if (socket) { try { await socket.logout(); } catch {} try { socket.end(new Error("Disconnected by dashboard")); } catch {} socket = null; }
    await fs.promises.rm(SESSION_DIR, { recursive: true, force: true });
    await fs.promises.mkdir(SESSION_DIR, { recursive: true });
    waStatus = { connected: false, state: "disconnected", phone: null, name: null, lastError: null };
    res.json({ ok: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

async function verifyKey(provider, secret) {
  const name = provider.toLowerCase();
  if (name.includes("gemini")) {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(GEMINI_MODEL) + ":generateContent?key=" + encodeURIComponent(secret), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: "Reply with OK only." }] }], generationConfig: { maxOutputTokens: 4, temperature: 0 } }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error(data.error?.message || "Gemini verification failed."); error.status = response.status; throw error; }
    return "active";
  }
  if (name.includes("openai")) {
    const response = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: "Bearer " + secret }, signal: AbortSignal.timeout(15000) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error(data.error?.message || "OpenAI verification failed."); error.status = response.status; throw error; }
    return "active";
  }
  throw new Error("Only Gemini and OpenAI keys are supported.");
}
app.post("/keys", async (req, res) => {
  const provider = String(req.body?.provider || "").trim();
  const secret = String(req.body?.secret || "").trim();
  if (!/^(gemini|openai)$/i.test(provider) || secret.length < 10 || secret.length > 500) return res.status(400).json({ error: "Valid Gemini/OpenAI provider and API key required." });
  if (settings.apiKeys.some(k => k.provider.toLowerCase() === provider.toLowerCase() && k.secret === secret)) return res.status(409).json({ error: "This API key is already added." });
  const key = { id: crypto.randomUUID(), provider, label: provider + " " + (settings.apiKeys.filter(k => k.provider.toLowerCase() === provider.toLowerCase()).length + 1), secret, status: "checking", healthMessage: "", checkedAt: new Date().toISOString() };
  settings.apiKeys.push(key);
  try { key.status = await verifyKey(provider, secret); key.healthMessage = ""; }
  catch (error) { key.status = error.status === 429 ? "quota-exceeded" : "invalid"; key.healthMessage = String(error.message || error).slice(0, 180); }
  key.checkedAt = new Date().toISOString();
  saveSettings();
  res.json({ ok: true, key: { id: key.id, provider: key.provider, label: key.label, status: key.status, healthMessage: key.healthMessage } });
});
app.post("/keys/:id/check", async (req, res) => {
  const key = settings.apiKeys.find(k => k.id === req.params.id);
  if (!key) return res.status(404).json({ error: "API key not found." });
  try { key.status = await verifyKey(key.provider, key.secret); key.healthMessage = ""; }
  catch (error) { key.status = error.status === 429 ? "quota-exceeded" : "invalid"; key.healthMessage = String(error.message || error).slice(0, 180); }
  key.checkedAt = new Date().toISOString();
  saveSettings();
  res.json({ ok: true, key: { id: key.id, provider: key.provider, label: key.label, status: key.status, healthMessage: key.healthMessage } });
});
app.delete("/keys/:id", (req, res) => {
  const before = settings.apiKeys.length;
  settings.apiKeys = settings.apiKeys.filter(k => k.id !== req.params.id);
  if (before === settings.apiKeys.length) return res.status(404).json({ error: "API key not found." });
  saveSettings();
  res.json({ ok: true });
});
app.listen(PORT, "0.0.0.0", () => {
  console.log("RAZ BOT persistent worker listening on " + PORT);
  restoreSession().catch(error => console.error("[WhatsApp] Restore failed:", error.message));
});
