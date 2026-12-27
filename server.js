import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import nodemailer from "nodemailer";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, "data");
const MEDIA_DIR = path.resolve(DATA_DIR, "media");
const STORE_FILE = path.resolve(DATA_DIR, "store.json");
const MAX_SSE_CLIENTS = 200;

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const APP_URL = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "sarvathdairy@gmail.com").trim().toLowerCase();
const ADMIN_PASSCODE = (process.env.ADMIN_PASSCODE || "").trim();
function normalizeApiKey(raw) {
  let val = String(raw || "").trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(val)) {
    val = val.replace(/^bearer\s+/i, "").trim();
  }
  return val;
}

const BREVO_API_KEY = normalizeApiKey(process.env.BREVO_API_KEY);
const BREVO_SENDER_EMAIL = String(process.env.BREVO_SENDER_EMAIL || ADMIN_EMAIL).trim().replace(/^["']|["']$/g, "");
const MAIL_USERNAME = (process.env.MAIL_USERNAME || "").trim();
const MAIL_PASSWORD = (process.env.MAIL_PASSWORD || "").trim();
const GMAIL_SMTP_CONFIGURED = Boolean(MAIL_USERNAME && MAIL_PASSWORD);
const EMAIL_VERIFICATION_AVAILABLE = Boolean(BREVO_API_KEY || GMAIL_SMTP_CONFIGURED);
const GMAIL_INBOX_URL = "https://mail.google.com/mail/u/0/#inbox";
const SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 10;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 5;
const AUTH_LOCKOUT_MS = 15 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_CONFIRMS = 20;
const MIN_ADMIN_PASSWORD_LEN = 10;
const MAX_ADMIN_PASSWORD_LEN = 128;

const ALLOWED_ORDER_STATUSES = [
  "RECEIVED",
  "CONFIRMED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
];

// --- In-memory data stores (mocking original MySQL/JPA repositories) ---
let nextProductId = 1;
const products = new Map();

function seedProducts() {
  const initial = [
    {
      name: "Sarvath Pure Farm Milk (A2)",
      category: "Milk",
      price: 70.0,
      volume: "1 Litre",
      description: "Fresh, unprocessed organic cow milk delivered within 4 hours of milking.",
      imageUrl: "https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=600&q=80",
      imageUrls: null,
      featured: false,
      active: true,
      sortOrder: 0,
    },
    {
      name: "Sarvath Desi Danedar Ghee",
      category: "Ghee",
      price: 650.0,
      volume: "500 ml",
      description: "Traditional bilona churned ghee from grass-fed cows.",
      imageUrl: "https://images.unsplash.com/photo-1631451095765-2c91616fc9e6?auto=format&fit=crop&w=600&q=80",
      imageUrls: null,
      featured: false,
      active: true,
      sortOrder: 0,
    },
    {
      name: "Sarvath Malai Paneer",
      category: "Dairy",
      price: 120.0,
      volume: "200 gm",
      description: "Ultra-soft, protein-rich cottage cheese made from fresh whole milk.",
      imageUrl: "https://images.unsplash.com/photo-1589301760014-d929f3979dbc?auto=format&fit=crop&w=600&q=80",
      imageUrls: null,
      featured: false,
      active: true,
      sortOrder: 0,
    },
    {
      name: "Sarvath Set Dahi (Curd)",
      category: "Curd",
      price: 45.0,
      volume: "400 gm",
      description: "Naturally cultured thick artisan curd without any artificial thickeners.",
      imageUrl: "https://images.unsplash.com/photo-1488477181946-6428a0291777?auto=format&fit=crop&w=600&q=80",
      imageUrls: null,
      featured: false,
      active: true,
      sortOrder: 0,
    },
  ];
  for (const item of initial) {
    const id = nextProductId++;
    products.set(id, { id, ...item });
  }
}

seedProducts();

let siteSettings = {
  id: 1,
  phone: "9618965566",
  email: "sarvathdairy@gmail.com",
  location: "Bijinapally",
  youtubeUrl: "https://www.youtube.com/@Sarvath-CS",
  whatsappUrl: "",
  appLink: "",
  founderName: "Yashwanth Kumar",
  founderPhotoUrl: "",
  logoUrl: "",
};

let nextOrderDbId = 1;
const customerOrders = [];

let nextInquiryId = 1;
const orderInquiries = [];

// Hero banner ads (images & videos)
let nextAdId = 1;
const heroAds = [];

// Uploaded media assets (stored safely in-memory with strict MIME/size checks)
const uploadedMedia = new Map();
const MAX_MEDIA_ITEMS = 30;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const ALLOWED_VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 18 * 1024 * 1024;

// In-memory OTP codes, pending email confirmation links, hashed sessions, rate limiter state, and first-run admin password hash
const adminCodes = new Map(); // purpose ("login" | "setup") -> { codeHash, expiresAt, attempts, sentAt }
const pendingConfirmations = new Map(); // sha256(emailToken) -> { purpose, pollHash, pendingPasswordHash, expiresAt, sentAt }
const confirmationPollStates = new Map(); // sha256(pollToken) -> { purpose, status, token, expiresAt, message }
const confirmEmailCooldowns = new Map(); // purpose -> lastSentAtMs
const adminSessions = new Map(); // sha256(token) -> { createdAt, lastSeenAt, expiresAt }
const authAttempts = new Map(); // key -> { count, windowStart, lockedUntil }
let adminPasswordHash = null; // format: "saltHex:scryptHex"
let storeVersion = 1;

// --- Real-time SSE broadcast hub (server-authoritative live sync) ---
const sseClients = new Set();

function broadcastEvent(type, payload = {}) {
  storeVersion += 1;
  const data = JSON.stringify({ type, version: storeVersion, ...payload });
  const frame = `event: ${type}\ndata: ${data}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

// --- Safe persistent store (survives restarts; media confined to MEDIA_DIR) ---
function ensureDataDirs() {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

function resolveMediaPath(id) {
  if (!/^[0-9a-f-]{36}$/.test(String(id || ""))) return null;
  const resolved = path.resolve(MEDIA_DIR, id);
  if (!resolved.startsWith(MEDIA_DIR + path.sep)) return null;
  return resolved;
}

function savePersistedStore() {
  try {
    ensureDataDirs();
    const mediaMeta = {};
    for (const [id, item] of uploadedMedia.entries()) {
      mediaMeta[id] = { mimeType: item.mimeType, size: item.size, createdAt: item.createdAt };
    }
    const snapshot = {
      version: storeVersion,
      nextProductId,
      products: Array.from(products.values()),
      siteSettings,
      nextOrderDbId,
      customerOrders,
      nextInquiryId,
      orderInquiries,
      nextAdId,
      heroAds,
      mediaMeta,
      adminPasswordHash,
    };
    const tmpFile = `${STORE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2), "utf8");
    fs.renameSync(tmpFile, STORE_FILE);
  } catch (err) {
    console.error("Could not persist store:", err?.message || err);
  }
}

function loadPersistedStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    if (!raw || typeof raw !== "object") return;

    if (Array.isArray(raw.products)) {
      products.clear();
      for (const p of raw.products) {
        if (p && Number.isFinite(Number(p.id))) {
          products.set(Number(p.id), { ...p, id: Number(p.id) });
        }
      }
      if (Number.isFinite(Number(raw.nextProductId))) {
        nextProductId = Math.max(1, Number(raw.nextProductId));
      } else {
        nextProductId = Math.max(0, ...Array.from(products.keys())) + 1;
      }
    }
    if (raw.siteSettings && typeof raw.siteSettings === "object") {
      siteSettings = { ...siteSettings, ...raw.siteSettings };
    }
    if (Array.isArray(raw.customerOrders)) {
      customerOrders.length = 0;
      customerOrders.push(...raw.customerOrders);
      nextOrderDbId = Number.isFinite(Number(raw.nextOrderDbId))
        ? Math.max(1, Number(raw.nextOrderDbId))
        : customerOrders.length + 1;
    }
    if (Array.isArray(raw.orderInquiries)) {
      orderInquiries.length = 0;
      orderInquiries.push(...raw.orderInquiries);
      nextInquiryId = Number.isFinite(Number(raw.nextInquiryId))
        ? Math.max(1, Number(raw.nextInquiryId))
        : orderInquiries.length + 1;
    }
    if (Array.isArray(raw.heroAds)) {
      heroAds.length = 0;
      heroAds.push(...raw.heroAds);
      nextAdId = Number.isFinite(Number(raw.nextAdId))
        ? Math.max(1, Number(raw.nextAdId))
        : Math.max(0, ...heroAds.map((a) => Number(a.id) || 0)) + 1;
    }
    if (raw.mediaMeta && typeof raw.mediaMeta === "object") {
      uploadedMedia.clear();
      for (const [id, meta] of Object.entries(raw.mediaMeta)) {
        const mediaPath = resolveMediaPath(id);
        if (!mediaPath || !meta || typeof meta.mimeType !== "string") continue;
        if (!ALLOWED_IMAGE_TYPES.has(meta.mimeType) && !ALLOWED_VIDEO_TYPES.has(meta.mimeType)) continue;
        if (fs.existsSync(mediaPath)) {
          uploadedMedia.set(id, {
            mimeType: meta.mimeType,
            size: Number(meta.size) || fs.statSync(mediaPath).size,
            createdAt: Number(meta.createdAt) || Date.now(),
          });
        }
      }
    }
    if (typeof raw.adminPasswordHash === "string" && raw.adminPasswordHash.includes(":")) {
      adminPasswordHash = raw.adminPasswordHash;
    }
    if (Number.isFinite(Number(raw.version))) {
      storeVersion = Math.max(1, Number(raw.version));
    }
  } catch (err) {
    console.error("Could not load persisted store:", err?.message || err);
  }
}

loadPersistedStore();

// --- Helpers ---
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return "";
  if (val.startsWith("/") && !val.startsWith("//")) return val;
  try {
    const parsed = new URL(val);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function parseYoutubeEmbed(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return "";
  try {
    const parsed = new URL(val);
    const host = parsed.hostname.toLowerCase();
    let videoId = "";
    if (host === "youtu.be") {
      videoId = parsed.pathname.slice(1).split("/")[0];
    } else if (host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com") {
      if (parsed.pathname === "/watch") {
        videoId = parsed.searchParams.get("v") || "";
      } else if (parsed.pathname.startsWith("/embed/")) {
        videoId = parsed.pathname.split("/")[2] || "";
      } else if (parsed.pathname.startsWith("/shorts/")) {
        videoId = parsed.pathname.split("/")[2] || "";
      }
    }
    if (/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return `https://www.youtube.com/embed/${videoId}?rel=0&modestbranding=1&autoplay=1&mute=1&loop=1&playlist=${videoId}`;
    }
    return "";
  } catch {
    return "";
  }
}

function matchesMagicBytes(buf, mimeType) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (mimeType === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mimeType === "image/png") {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mimeType === "image/gif") {
    return buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a";
  }
  if (mimeType === "image/webp") {
    return buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
  }
  if (mimeType === "video/mp4" || mimeType === "video/quicktime") {
    return buf.subarray(4, 8).toString("ascii") === "ftyp";
  }
  if (mimeType === "video/webm") {
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  return false;
}

function normalizeAdPayload(body, existing = null) {
  const base = existing || {
    type: "image",
    mediaUrl: "",
    embedUrl: "",
    title: "",
    subtitle: "",
    linkUrl: "",
    active: true,
    sortOrder: 0,
  };
  const type = body.type === "video" ? "video" : body.type === "image" ? "image" : base.type;
  const mediaUrl = body.mediaUrl !== undefined ? sanitizeUrl(body.mediaUrl) : base.mediaUrl;
  const embedUrl = type === "video" ? parseYoutubeEmbed(mediaUrl) : "";
  return {
    ...base,
    type,
    mediaUrl,
    embedUrl,
    title: body.title !== undefined ? String(body.title).trim().slice(0, 120) : base.title,
    subtitle: body.subtitle !== undefined ? String(body.subtitle).trim().slice(0, 240) : base.subtitle,
    linkUrl: body.linkUrl !== undefined ? sanitizeUrl(body.linkUrl) : base.linkUrl,
    active: body.active !== undefined ? Boolean(body.active) : base.active,
    sortOrder: body.sortOrder !== undefined ? Number(body.sortOrder) || 0 : base.sortOrder,
  };
}

function sha256Buf(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function timingSafeEqualStr(a, b) {
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384 }).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPasswordHash(password, stored) {
  if (!stored || !stored.includes(":") || typeof password !== "string" || password.length > MAX_ADMIN_PASSWORD_LEN) {
    return false;
  }
  const [salt, hexHash] = stored.split(":");
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384 });
  const expected = Buffer.from(hexHash, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function verifyEnvPasscode(supplied) {
  if (!ADMIN_PASSCODE || typeof supplied !== "string" || supplied.length > MAX_ADMIN_PASSWORD_LEN) {
    return false;
  }
  return timingSafeEqualStr(supplied, ADMIN_PASSCODE);
}

function isStrongPassword(password) {
  if (typeof password !== "string") return false;
  if (password.length < MIN_ADMIN_PASSWORD_LEN || password.length > MAX_ADMIN_PASSWORD_LEN) return false;
  return /[a-zA-Z]/.test(password) && /\d/.test(password);
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim().length === 0;
}

function pruneExpiredSessions() {
  const now = Date.now();
  for (const [tokenHash, session] of adminSessions.entries()) {
    if (!session || now > session.expiresAt || now - session.lastSeenAt > SESSION_IDLE_MS) {
      adminSessions.delete(tokenHash);
    }
  }
}

function createAdminSession() {
  pruneExpiredSessions();
  while (adminSessions.size >= MAX_ACTIVE_SESSIONS) {
    const oldestKey = adminSessions.keys().next().value;
    if (oldestKey) adminSessions.delete(oldestKey);
    else break;
  }
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  adminSessions.set(hashSessionToken(token), {
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + SESSION_MAX_AGE_MS,
  });
  return token;
}

function extractAdminToken(req) {
  const authHeader = req.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  return (req.get("X-Admin-Token") || "").trim();
}

function isValidAdminToken(token) {
  if (!token || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return false;
  const tokenHash = hashSessionToken(token);
  const session = adminSessions.get(tokenHash);
  const now = Date.now();
  if (!session || now > session.expiresAt || now - session.lastSeenAt > SESSION_IDLE_MS) {
    adminSessions.delete(tokenHash);
    return false;
  }
  session.lastSeenAt = now;
  return true;
}

function requireAdmin(req, res, next) {
  const token = extractAdminToken(req);
  if (!isValidAdminToken(token)) {
    return res.status(401).json({ message: "Admin session expired. Please sign in again." });
  }
  next();
}

function getRateKey(req, bucket) {
  return `${bucket}:${req.ip || "unknown"}`;
}

function checkRateLimit(req, bucket) {
  const now = Date.now();
  if (authAttempts.size > 500) {
    for (const [k, v] of authAttempts.entries()) {
      if (now > v.lockedUntil && now - v.windowStart > AUTH_WINDOW_MS) {
        authAttempts.delete(k);
      }
    }
  }
  const key = getRateKey(req, bucket);
  const entry = authAttempts.get(key);
  if (!entry) return { blocked: false, retryAfterSec: 0 };
  if (entry.lockedUntil && now < entry.lockedUntil) {
    return { blocked: true, retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000) };
  }
  if (now - entry.windowStart > AUTH_WINDOW_MS) {
    authAttempts.delete(key);
    return { blocked: false, retryAfterSec: 0 };
  }
  return { blocked: false, retryAfterSec: 0 };
}

function recordAuthFailure(req, bucket) {
  const now = Date.now();
  const key = getRateKey(req, bucket);
  let entry = authAttempts.get(key);
  if (!entry || now - entry.windowStart > AUTH_WINDOW_MS) {
    entry = { count: 1, windowStart: now, lockedUntil: 0 };
    authAttempts.set(key, entry);
  } else {
    entry.count += 1;
  }
  const locked = entry.count >= AUTH_MAX_ATTEMPTS;
  if (locked) {
    entry.lockedUntil = now + AUTH_LOCKOUT_MS;
  }
  return {
    attemptsUsed: entry.count,
    maxAttempts: AUTH_MAX_ATTEMPTS,
    attemptsRemaining: Math.max(0, AUTH_MAX_ATTEMPTS - entry.count),
    locked,
    retryAfterSec: locked ? Math.ceil(AUTH_LOCKOUT_MS / 1000) : 0,
  };
}

function clearAuthFailures(req, bucket) {
  authAttempts.delete(getRateKey(req, bucket));
}

function sendRateLimited(res, retryAfterSec) {
  res.setHeader("Retry-After", String(Math.max(1, retryAfterSec)));
  return res.status(429).json({
    message: "Too many failed attempts. Access temporarily paused for security. Please try again later.",
  });
}

let smtpTransporter = null;
function getSmtpTransporter() {
  if (!GMAIL_SMTP_CONFIGURED) return null;
  if (!smtpTransporter) {
    smtpTransporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: MAIL_USERNAME,
        pass: MAIL_PASSWORD,
      },
    });
  }
  return smtpTransporter;
}

async function readBrevoError(resp) {
  try {
    const body = await resp.json();
    const parts = [body?.code, body?.message]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim());
    let detail = parts.join(" - ").slice(0, 220);
    if (BREVO_API_KEY && detail.includes(BREVO_API_KEY)) {
      detail = detail.split(BREVO_API_KEY).join("[redacted]");
    }
    return detail;
  } catch {
    return "";
  }
}

function buildBrevoUserError(status, detail) {
  const lower = String(detail || "").toLowerCase();
  if (BREVO_API_KEY.startsWith("xsmtpsib-")) {
    return "Your BREVO_API_KEY is a Brevo SMTP key (starts with xsmtpsib-). Replace it in Settings -> Secrets with a Brevo API v3 key (starts with xkeysib-) from Brevo -> SMTP & API -> API Keys.";
  }
  if (status === 401) {
    if (lower.includes("ip")) {
      const ipMatch = String(detail || "").match(/ip address\s+([0-9a-fA-F:.]{3,45})/i);
      const ipNote = ipMatch ? ` (${ipMatch[1].replace(/\.+$/, "")})` : "";
      return `Brevo blocked this server's IP address${ipNote}. Add it or turn off IP blocking at https://app.brevo.com/security/authorised_ip (or set MAIL_USERNAME + MAIL_PASSWORD for Gmail SMTP).`;
    }
    return "Brevo rejected BREVO_API_KEY (HTTP 401 unauthorized). Create or copy a valid Brevo API v3 key (starts with xkeysib-) in Brevo -> SMTP & API -> API Keys, update BREVO_API_KEY in Settings -> Secrets, and restart the app.";
  }
  if (status === 400 && (lower.includes("sender") || lower.includes("email"))) {
    return "Brevo rejected the sender email. Verify your sender address in Brevo -> Senders & IP and set BREVO_SENDER_EMAIL in Settings -> Secrets.";
  }
  return "Could not deliver reset email via Brevo. Please verify BREVO_API_KEY and BREVO_SENDER_EMAIL in Settings -> Secrets.";
}

async function deliverAdminEmail({ subject, htmlContent }) {
  let lastError = "";
  let lastStatus = 502;

  if (BREVO_API_KEY) {
    if (BREVO_API_KEY.startsWith("xsmtpsib-")) {
      console.error("Brevo admin email failed: BREVO_API_KEY is an SMTP key (xsmtpsib-); expected a REST API v3 key (xkeysib-).");
      lastError = buildBrevoUserError(401, "smtp key provided");
      lastStatus = 401;
    } else {
      const resp = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": BREVO_API_KEY,
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sender: { name: "Sarvath Dairy Security", email: BREVO_SENDER_EMAIL },
          to: [{ email: ADMIN_EMAIL, name: "Sarvath Admin" }],
          subject,
          htmlContent,
        }),
      });
      if (resp.ok) {
        return { ok: true };
      }
      const errInfo = await readBrevoError(resp);
      console.error(`Brevo admin email failed (HTTP ${resp.status})${errInfo ? ": " + errInfo : ""}`);
      lastStatus = resp.status;
      lastError = buildBrevoUserError(resp.status, errInfo);
    }
  }

  const transporter = getSmtpTransporter();
  if (transporter) {
    await transporter.sendMail({
      from: `"Sarvath Dairy Security" <${MAIL_USERNAME}>`,
      to: ADMIN_EMAIL,
      subject,
      html: htmlContent,
    });
    return { ok: true };
  }

  return {
    ok: false,
    status: lastStatus,
    error: lastError || "No email provider configured. Add a valid Brevo API v3 key (BREVO_API_KEY) or Gmail SMTP credentials in Settings -> Secrets.",
  };
}

function buildConfirmBaseUrl(req) {
  if (APP_URL) {
    try {
      const parsed = new URL(APP_URL);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // fall through to request-derived host check
    }
  }
  const rawHost = String(req.get("X-Forwarded-Host") || req.get("Host") || "").split(",")[0].trim();
  if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
    return `http://127.0.0.1:${PORT}`;
  }
  const isLocal = rawHost.startsWith("localhost") || rawHost.startsWith("127.0.0.1");
  const rawProto = String(req.get("X-Forwarded-Proto") || req.protocol || "").split(",")[0].trim().toLowerCase();
  const proto = rawProto === "https" || rawProto === "http" ? rawProto : isLocal ? "http" : "https";
  return `${proto}://${rawHost}`;
}

function prunePendingConfirmations() {
  const now = Date.now();
  for (const [k, v] of pendingConfirmations.entries()) {
    if (!v || now > v.expiresAt) pendingConfirmations.delete(k);
  }
  while (pendingConfirmations.size >= MAX_PENDING_CONFIRMS) {
    const oldest = pendingConfirmations.keys().next().value;
    if (oldest) pendingConfirmations.delete(oldest);
    else break;
  }
}

function renderResetPasswordHtml({ title, heading, message, formToken = "", error = "", isSuccess = false }) {
  const accent = isSuccess ? "#087b55" : formToken ? "#174f3a" : "#b42318";
  const errBlock = error
    ? `<p style="margin:12px 0 0;padding:10px 12px;border-radius:10px;background:#fef3f2;color:#b42318;font-size:13px;font-weight:600;">${escapeHtml(error)}</p>`
    : "";
  const formBlock = formToken
    ? `<form method="POST" action="/api/admin/reset-password" style="margin-top:18px;text-align:left;">
         <input type="hidden" name="token" value="${escapeHtml(formToken)}">
         <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin:10px 0 4px;">New password</label>
         <input name="password" type="password" autocomplete="new-password" required minlength="10" maxlength="128" placeholder="10+ characters, letters &amp; numbers" style="width:100%;box-sizing:border-box;padding:11px 12px;border-radius:10px;border:1px solid #cbd5e1;font-size:14px;">
         <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin:12px 0 4px;">Confirm new password</label>
         <input name="confirmPassword" type="password" autocomplete="new-password" required minlength="10" maxlength="128" placeholder="Re-enter new password" style="width:100%;box-sizing:border-box;padding:11px 12px;border-radius:10px;border:1px solid #cbd5e1;font-size:14px;">
         <button type="submit" style="width:100%;margin-top:16px;background:#087b55;color:#fff;border:0;border-radius:12px;padding:13px 20px;font-size:15px;font-weight:700;cursor:pointer;">Save New Password</button>
       </form>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#f4f7f1;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#142b22;">
  <div style="width:100%;max-width:440px;background:#fff;border:1px solid #d9e5dc;border-radius:20px;padding:32px;text-align:center;box-shadow:0 16px 36px rgba(18,77,58,.1);">
    <div style="width:48px;height:48px;border-radius:14px;background:${accent};color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:20px;margin-bottom:14px;">S</div>
    <h1 style="margin:0 0 10px;font-size:22px;color:${accent};">${escapeHtml(heading)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.55;color:#4f6356;">${escapeHtml(message)}</p>
    ${errBlock}
    ${formBlock}
  </div>
</body>
</html>`;
}

async function sendAdminVerificationEmail(code, purpose) {
  if (!EMAIL_VERIFICATION_AVAILABLE) return false;
  const isSetup = purpose === "setup";
  const subject = isSetup
    ? "Sarvath Dairy Admin Setup Verification Code"
    : "Sarvath Dairy Admin Sign-In Code";
  const heading = isSetup ? "Verify Admin Setup" : "Admin Sign-In Verification";
  const htmlContent = `
    <div style="font-family: Arial, sans-serif; max-width: 520px; margin: auto; border: 1px solid #e0e0e0; padding: 24px; border-radius: 10px;">
      <h2 style="color: #174f3a; margin-top: 0;">${heading}</h2>
      <p>Use this one-time verification code to continue:</p>
      <div style="font-size: 28px; font-weight: 800; letter-spacing: 6px; padding: 14px; text-align: center; background: #eef6f0; color: #124d3a; border-radius: 8px;">${escapeHtml(code)}</div>
      <p style="font-size: 13px; color: #4f6356; margin-top: 16px;">This code expires in 10 minutes and can only be used once. If you did not request this, you can safely ignore this email.</p>
    </div>
  `;
  const result = await deliverAdminEmail({ subject, htmlContent });
  return result.ok;
}

function verifyOtpCode(purpose, supplied) {
  const entry = adminCodes.get(purpose);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    adminCodes.delete(purpose);
    return false;
  }
  const cleanCode = String(supplied || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    entry.attempts += 1;
    if (entry.attempts >= OTP_MAX_ATTEMPTS) adminCodes.delete(purpose);
    return false;
  }
  const match =
    /^[0-9a-f]{64}$/.test(entry.codeHash) &&
    crypto.timingSafeEqual(sha256Buf(cleanCode), Buffer.from(entry.codeHash, "hex"));
  if (!match) {
    entry.attempts += 1;
    if (entry.attempts >= OTP_MAX_ATTEMPTS) adminCodes.delete(purpose);
    return false;
  }
  adminCodes.delete(purpose);
  return true;
}

function matchesBuiltInAdminEmail(supplied) {
  if (supplied === undefined || supplied === null || String(supplied).trim() === "") {
    return true;
  }
  return timingSafeEqualStr(String(supplied).trim().toLowerCase(), ADMIN_EMAIL);
}

function normalizeProductPayload(body, existing = null) {
  const base = existing || {
    name: "",
    category: "Dairy",
    price: 0,
    volume: "1 Litre",
    description: "",
    imageUrl: "",
    imageUrls: null,
    featured: false,
    active: true,
    sortOrder: 0,
  };
  return {
    ...base,
    name: body.name !== undefined ? String(body.name) : base.name,
    category: body.category !== undefined ? String(body.category) : base.category,
    price: body.price !== undefined ? Number(body.price) : base.price,
    volume: body.volume !== undefined ? String(body.volume) : base.volume,
    description: body.description !== undefined ? String(body.description) : base.description,
    imageUrl: body.imageUrl !== undefined ? sanitizeUrl(body.imageUrl) : base.imageUrl,
    imageUrls:
      body.imageUrls !== undefined
        ? (() => {
            try {
              const parsed =
                typeof body.imageUrls === "string"
                  ? JSON.parse(body.imageUrls)
                  : body.imageUrls;
              if (Array.isArray(parsed)) {
                return JSON.stringify(parsed.map(sanitizeUrl).filter(Boolean));
              }
              return "[]";
            } catch {
              return "[]";
            }
          })()
        : base.imageUrls,
    featured: body.featured !== undefined ? Boolean(body.featured) : base.featured,
    active: body.active !== undefined ? Boolean(body.active) : base.active,
    sortOrder: body.sortOrder !== undefined ? Number(body.sortOrder) || 0 : base.sortOrder,
  };
}

// --- Email service stubs (Brevo / SMTP fallback to console logs) ---
async function sendOrderConfirmationEmail(orderRequest, orderId) {
  const items = Array.isArray(orderRequest.items) ? orderRequest.items : [];
  const itemsHtml = items
    .map(
      (item) =>
        `<li>${escapeHtml(item.name)} (${escapeHtml(item.quantity)}) - &#8377;${escapeHtml(item.price)}</li>`
    )
    .join("");

  const htmlContent = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #e0e0e0; padding: 20px; border-radius: 8px;">
      <h2 style="color: #2e7d32;">SARVATH DAIRY - ORDER CONFIRMED!</h2>
      <p>Hello <strong>${escapeHtml(orderRequest.customerName)}</strong>,</p>
      <p>Thank you for choosing 100% Pure &amp; Fresh Dairy! Your order <strong>#${escapeHtml(orderId)}</strong> has been received.</p>
      <h3>Order Summary:</h3>
      <ul>${itemsHtml}</ul>
      <p><strong>Total Amount:</strong> &#8377;${Number(orderRequest.totalAmount || 0).toFixed(2)}</p>
      <p><strong>Delivery Slot:</strong> ${escapeHtml(orderRequest.deliverySlot)}</p>
      <p><strong>Delivery Address:</strong> ${escapeHtml(orderRequest.address)}</p>
      <p><strong>Phone:</strong> ${escapeHtml(orderRequest.phone)}</p>
      <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
      <p style="font-size: 12px; color: #777;">Fresh from our farm to your doorstep.</p>
    </div>
  `;

  if (!BREVO_API_KEY) {
    console.log(`[EMAIL SIMULATED] Order confirmation #${orderId} -> ${orderRequest.customerEmail} (and admin copy -> ${ADMIN_EMAIL})`);
    return;
  }

  if (BREVO_API_KEY.startsWith("xsmtpsib-")) {
    console.error("Brevo order email skipped: BREVO_API_KEY is an SMTP key (xsmtpsib-); expected a REST API v3 key (xkeysib-).");
    return;
  }

  try {
    const custResp = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: { name: "Sarvath Dairy", email: BREVO_SENDER_EMAIL },
        to: [{ email: orderRequest.customerEmail, name: orderRequest.customerName }],
        subject: `Sarvath Dairy Order Confirmed (#${orderId})`,
        htmlContent,
      }),
    });
    if (!custResp.ok) {
      const errInfo = await readBrevoError(custResp);
      console.error(`Brevo customer email failed (HTTP ${custResp.status})${errInfo ? ": " + errInfo : ""}`);
    }
  } catch (err) {
    console.error("Brevo customer email error:", err?.message || err);
  }

  try {
    const adminResp = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: { name: "Sarvath Dairy Orders", email: BREVO_SENDER_EMAIL },
        to: [{ email: ADMIN_EMAIL, name: "Sarvath Admin" }],
        subject: `NEW ORDER RECEIVED #${orderId} (${orderRequest.customerName})`,
        htmlContent,
      }),
    });
    if (!adminResp.ok) {
      const errInfo = await readBrevoError(adminResp);
      console.error(`Brevo admin order email failed (HTTP ${adminResp.status})${errInfo ? ": " + errInfo : ""}`);
    }
  } catch (err) {
    console.error("Brevo admin email error:", err?.message || err);
  }
}

function sendInquiryNotifications(inquiry) {
  console.log(`[EMAIL SIMULATED] To: ${inquiry.email} | Order Inquiry #${inquiry.id}`);
  console.log(`[EMAIL SIMULATED] To Admin (${ADMIN_EMAIL}): New Inquiry Received for Order #${inquiry.id}`);
}

// --- Express App ---
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

// Baseline HTTP security headers (iframe-safe: no X-Frame-Options)
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  if (req.path.startsWith("/api/admin")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

const defaultJson = express.json({ limit: "1mb" });
const uploadJson = express.json({ limit: "26mb" });
const confirmForm = express.urlencoded({ extended: false, limit: "16kb" });
app.use((req, res, next) => {
  if (req.path === "/api/admin/upload") return uploadJson(req, res, next);
  if (req.path === "/api/admin/reset-password" && req.is("application/x-www-form-urlencoded")) {
    return confirmForm(req, res, next);
  }
  return defaultJson(req, res, next);
});

// CORS headers: avoid wildcard CORS on authenticated admin endpoints
app.use((req, res, next) => {
  const isAdminRoute = req.path.startsWith("/api/admin");
  const isTokenResetRoute = req.path === "/api/admin/reset-password";
  const origin = req.get("Origin");
  const allowedHosts = new Set();
  String(req.get("X-Forwarded-Host") || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .forEach((h) => allowedHosts.add(h));
  const rawHost = String(req.get("Host") || "").trim().toLowerCase();
  if (rawHost) allowedHosts.add(rawHost);
  if (APP_URL) {
    try {
      allowedHosts.add(new URL(APP_URL).host.toLowerCase());
    } catch {
      // ignore invalid APP_URL
    }
  }

  if (!isAdminRoute) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (isTokenResetRoute) {
    // Password reset page is opened directly from email/phone/new tab (may have no Origin or Origin: null)
    // and is protected by a single-use 256-bit cryptographic token rather than cookies/sessions.
    if (origin && origin !== "null") {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        if (allowedHosts.has(originHost)) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Vary", "Origin");
        }
      } catch {
        // ignore malformed Origin on token-gated reset page
      }
    }
  } else if (origin) {
    if (origin === "null") {
      return res.status(403).json({ message: "Cross-origin admin request blocked." });
    }
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (allowedHosts.has(originHost)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      } else {
        return res.status(403).json({ message: "Cross-origin admin request blocked." });
      }
    } catch {
      return res.status(403).json({ message: "Invalid request origin." });
    }
  }

  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Admin-Token");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// --- Real-time updates stream (SSE) ---
app.get("/api/events", (req, res) => {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    return res.status(503).end();
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  sseClients.add(res);
  res.write(`: connected\nevent: sync\ndata: ${JSON.stringify({ version: storeVersion })}\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// --- Public Dairy Endpoints (DairyController) ---
app.get("/api/products", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const activeProducts = Array.from(products.values())
    .filter((p) => p.active !== false)
    .sort((a, b) => {
      if (Boolean(b.featured) !== Boolean(a.featured)) {
        return b.featured ? 1 : -1;
      }
      return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
    });
  res.json(activeProducts);
});

app.get("/api/settings", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(siteSettings);
});

app.get("/api/ads", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const activeAds = heroAds
    .filter((ad) => ad.active !== false && ad.mediaUrl)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id);
  res.json(activeAds);
});

app.get("/api/media/:id", (req, res) => {
  const id = String(req.params.id || "");
  const mediaPath = resolveMediaPath(id);
  if (!mediaPath) return res.sendStatus(404);
  const asset = uploadedMedia.get(id);
  if (!asset) return res.sendStatus(404);
  res.setHeader("Content-Type", asset.mimeType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "public, max-age=3600");
  if (asset.buffer) return res.send(asset.buffer);
  if (!fs.existsSync(mediaPath)) return res.sendStatus(404);
  return res.sendFile(mediaPath);
});

app.post("/api/inquiry", (req, res) => {
  const body = req.body || {};
  const saved = {
    id: nextInquiryId++,
    customerName: String(body.customerName || ""),
    email: String(body.email || ""),
    phone: String(body.phone || ""),
    productName: String(body.productName || ""),
    message: String(body.message || ""),
  };
  orderInquiries.push(saved);
  savePersistedStore();
  sendInquiryNotifications(saved);
  res
    .status(200)
    .send(`Order #${saved.id} placed successfully! Confirmation email sent to ${saved.email}`);
});

// --- Order Endpoints (OrderController) ---
app.post("/api/orders", (req, res) => {
  const request = req.body;
  if (
    !request ||
    isBlank(request.customerId) ||
    isBlank(request.customerName) ||
    isBlank(request.customerEmail) ||
    isBlank(request.phone) ||
    isBlank(request.address) ||
    !Array.isArray(request.items) ||
    request.items.length === 0
  ) {
    return res.status(400).json({
      status: "error",
      message: "Please provide customer details, address and at least one item.",
    });
  }

  const scheduledTime = Date.parse(request.deliveryAt);
  if (!request.deliveryAt || Number.isNaN(scheduledTime)) {
    return res.status(400).json({
      status: "error",
      message: "A valid delivery time is required.",
    });
  }
  const eightHoursMs = 8 * 60 * 60 * 1000;
  if (scheduledTime - Date.now() < eightHoursMs) {
    return res.status(400).json({
      status: "error",
      message: "Delivery must be scheduled at least 8 hours after placing the order.",
    });
  }

  const orderId = "SAR-ORD-" + crypto.randomUUID().slice(0, 8).toUpperCase();
  const saved = {
    id: nextOrderDbId++,
    orderId,
    customerId: String(request.customerId),
    customerName: String(request.customerName),
    customerEmail: String(request.customerEmail),
    phone: String(request.phone),
    deliverySlot: String(request.deliverySlot || ""),
    deliveryAt: String(request.deliveryAt),
    address: String(request.address),
    itemsJson: JSON.stringify(request.items),
    totalAmount: Number(request.totalAmount) || 0,
    status: "RECEIVED",
    createdAt: new Date().toISOString(),
  };

  customerOrders.push(saved);
  savePersistedStore();
  broadcastEvent("orders:updated");
  void sendOrderConfirmationEmail(request, orderId);

  return res.json({
    status: "success",
    orderId,
    message: "Order saved successfully",
  });
});

app.get("/api/orders/history/:customerId", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const customerId = req.params.customerId;
  const rows = customerOrders
    .filter((o) => o.customerId === customerId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  res.json(rows);
});

// --- Admin Endpoints (AdminController) ---
app.get("/api/admin/status", (req, res) => {
  const token = extractAdminToken(req);
  const setupRequired = !ADMIN_PASSCODE && !adminPasswordHash;
  res.json({
    setupRequired,
    passcodeConfigured: Boolean(ADMIN_PASSCODE),
    emailResetAvailable: EMAIL_VERIFICATION_AVAILABLE,
    maxAttempts: AUTH_MAX_ATTEMPTS,
    gmailUrl: GMAIL_INBOX_URL,
    authenticated: isValidAdminToken(token),
  });
});

app.post("/api/admin/setup", (req, res) => {
  const limit = checkRateLimit(req, "admin-auth");
  if (limit.blocked) return sendRateLimited(res, limit.retryAfterSec);

  if (ADMIN_PASSCODE || adminPasswordHash) {
    return res.status(403).json({ message: "Admin setup has already been completed." });
  }
  if (!matchesBuiltInAdminEmail(req.body?.email)) {
    recordAuthFailure(req, "admin-auth");
    return res.status(401).json({ message: "Unable to verify admin request." });
  }
  const password = String(req.body?.password || "");
  if (!isStrongPassword(password)) {
    return res.status(400).json({
      message: "Password must be at least 10 characters and include both letters and numbers.",
    });
  }

  adminPasswordHash = hashPassword(password);
  savePersistedStore();
  clearAuthFailures(req, "admin-auth");
  const token = createAdminSession();
  return res.json({
    token,
    expiresIn: Math.floor(SESSION_MAX_AGE_MS / 1000),
    message: "Admin password saved and signed in.",
  });
});

app.post("/api/admin/login", (req, res) => {
  const limit = checkRateLimit(req, "admin-auth");
  if (limit.blocked) return sendRateLimited(res, limit.retryAfterSec);

  if (!ADMIN_PASSCODE && !adminPasswordHash) {
    return res.status(409).json({ message: "Admin password is not set up yet. Please set it first." });
  }
  const emailOk = matchesBuiltInAdminEmail(req.body?.email);
  const password = req.body?.password;
  const passwordOk =
    typeof password === "string" &&
    (adminPasswordHash
      ? verifyPasswordHash(password, adminPasswordHash)
      : verifyEnvPasscode(password));

  if (!emailOk || !passwordOk) {
    const failure = recordAuthFailure(req, "admin-auth");
    if (failure.locked) {
      res.setHeader("Retry-After", String(Math.max(1, failure.retryAfterSec)));
      return res.status(429).json({
        attemptsRemaining: 0,
        maxAttempts: failure.maxAttempts,
        message: "Too many failed attempts. Sign-in is temporarily paused for 15 minutes. Use Forgot password? below to reset via email.",
      });
    }
    const leftLabel = failure.attemptsRemaining === 1 ? "1 attempt" : `${failure.attemptsRemaining} attempts`;
    return res.status(401).json({
      attemptsRemaining: failure.attemptsRemaining,
      maxAttempts: failure.maxAttempts,
      message: `Invalid admin password. ${leftLabel} remaining.`,
    });
  }

  clearAuthFailures(req, "admin-auth");
  const token = createAdminSession();
  return res.json({ token, expiresIn: Math.floor(SESSION_MAX_AGE_MS / 1000) });
});

app.post("/api/admin/forgot-password", async (req, res) => {
  const limit = checkRateLimit(req, "admin-reset");
  if (limit.blocked) return sendRateLimited(res, limit.retryAfterSec);

  if (!EMAIL_VERIFICATION_AVAILABLE) {
    return res.status(503).json({
      message: "Add BREVO_API_KEY in Settings -> Secrets to enable password reset emails to your admin Gmail.",
    });
  }

  prunePendingConfirmations();
  const lastSent = confirmEmailCooldowns.get("reset") || 0;
  if (Date.now() - lastSent < OTP_COOLDOWN_MS) {
    const waitSec = Math.ceil((OTP_COOLDOWN_MS - (Date.now() - lastSent)) / 1000);
    return res.status(429).json({
      message: `Please wait ${waitSec}s before requesting another password reset email.`,
    });
  }

  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashSessionToken(rawToken);
  const resetUrl = `${buildConfirmBaseUrl(req)}/api/admin/reset-password?token=${encodeURIComponent(rawToken)}`;

  pendingConfirmations.set(tokenHash, {
    purpose: "reset",
    expiresAt: Date.now() + CONFIRM_TTL_MS,
    sentAt: Date.now(),
  });

  const htmlContent = `
    <div style="font-family: Arial, sans-serif; max-width: 520px; margin: auto; border: 1px solid #d9e5dc; padding: 28px; border-radius: 14px; background: #ffffff;">
      <h2 style="color: #174f3a; margin-top: 0;">Reset Sarvath Admin Password</h2>
      <p style="color: #2f4338; line-height: 1.55;">Someone clicked <strong>Forgot password?</strong> on Sarvath Dairy Admin. Click the button below to choose a new admin password.</p>
      <div style="text-align: center; margin: 24px 0;">
        <a href="${escapeHtml(resetUrl)}" style="display: inline-block; background: #087b55; color: #ffffff; text-decoration: none; font-weight: 700; padding: 14px 24px; border-radius: 10px; font-size: 15px;">Reset Admin Password</a>
      </div>
      <p style="font-size: 12px; color: #5b6d62; line-height: 1.5;">This link expires in 10 minutes and works only once. If you did not request a password reset, you can safely ignore this email.</p>
    </div>
  `;

  try {
    const result = await deliverAdminEmail({
      subject: "Reset Your Sarvath Dairy Admin Password",
      htmlContent,
    });
    if (!result.ok) {
      pendingConfirmations.delete(tokenHash);
      return res.status(502).json({
        message: result.error || "Could not deliver reset email. Please verify BREVO_API_KEY and sender email.",
      });
    }
  } catch (err) {
    pendingConfirmations.delete(tokenHash);
    console.error("Admin reset email error:", err?.message || err);
    return res.status(502).json({ message: "Could not deliver reset email. Please check your email settings." });
  }

  confirmEmailCooldowns.set("reset", Date.now());
  return res.json({
    gmailUrl: GMAIL_INBOX_URL,
    message: "Password reset link sent to your built-in admin Gmail. Open Gmail to set a new password.",
  });
});

app.get("/api/admin/reset-password", (req, res) => {
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  const limit = checkRateLimit(req, "admin-reset");
  if (limit.blocked) return sendRateLimited(res, limit.retryAfterSec);

  prunePendingConfirmations();
  const rawToken = String(req.query?.token || "").trim();
  if (!/^[0-9a-f]{64}$/.test(rawToken)) {
    return res.status(400).send(
      renderResetPasswordHtml({
        title: "Invalid Link - Sarvath Admin",
        heading: "Invalid Reset Link",
        message: "This password reset link is invalid. Please request a new one using Forgot password.",
      })
    );
  }
  const entry = pendingConfirmations.get(hashSessionToken(rawToken));
  if (!entry || entry.purpose !== "reset" || Date.now() > entry.expiresAt) {
    pendingConfirmations.delete(hashSessionToken(rawToken));
    return res.status(410).send(
      renderResetPasswordHtml({
        title: "Link Expired - Sarvath Admin",
        heading: "Reset Link Expired",
        message: "This link has expired or was already used. Please request a new one using Forgot password.",
      })
    );
  }
  return res.status(200).send(
    renderResetPasswordHtml({
      title: "Set New Admin Password - Sarvath Admin",
      heading: "Set New Admin Password",
      message: "Choose a strong new password (at least 10 characters with letters and numbers). All older sessions will be signed out.",
      formToken: rawToken,
    })
  );
});

app.post("/api/admin/reset-password", (req, res) => {
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  const limit = checkRateLimit(req, "admin-reset");
  if (limit.blocked) return sendRateLimited(res, limit.retryAfterSec);

  prunePendingConfirmations();

  const rawToken = String(req.body?.token || "").trim();
  if (!/^[0-9a-f]{64}$/.test(rawToken)) {
    recordAuthFailure(req, "admin-reset");
    return res.status(400).send(
      renderResetPasswordHtml({
        title: "Invalid Link - Sarvath Admin",
        heading: "Invalid Reset Link",
        message: "This password reset link is invalid.",
      })
    );
  }

  const tokenHash = hashSessionToken(rawToken);
  const entry = pendingConfirmations.get(tokenHash);
  if (!entry || entry.purpose !== "reset" || Date.now() > entry.expiresAt) {
    pendingConfirmations.delete(tokenHash);
    recordAuthFailure(req, "admin-reset");
    return res.status(410).send(
      renderResetPasswordHtml({
        title: "Link Expired - Sarvath Admin",
        heading: "Reset Link Expired",
        message: "This link has expired or was already used. Please request a new one.",
      })
    );
  }

  const password = String(req.body?.password || "");
  const confirmPassword = String(req.body?.confirmPassword || "");
  if (!isStrongPassword(password)) {
    return res.status(400).send(
      renderResetPasswordHtml({
        title: "Set New Admin Password - Sarvath Admin",
        heading: "Set New Admin Password",
        message: "Choose a strong new password (at least 10 characters with letters and numbers).",
        formToken: rawToken,
        error: "Password must be at least 10 characters and include both letters and numbers.",
      })
    );
  }
  if (password !== confirmPassword) {
    return res.status(400).send(
      renderResetPasswordHtml({
        title: "Set New Admin Password - Sarvath Admin",
        heading: "Set New Admin Password",
        message: "Choose a strong new password (at least 10 characters with letters and numbers).",
        formToken: rawToken,
        error: "Passwords do not match. Please try again.",
      })
    );
  }

  pendingConfirmations.delete(tokenHash);
  adminPasswordHash = hashPassword(password);
  adminSessions.clear();
  savePersistedStore();
  clearAuthFailures(req, "admin-reset");
  clearAuthFailures(req, "admin-auth");

  return res.status(200).send(
    renderResetPasswordHtml({
      title: "Password Updated - Sarvath Admin",
      heading: "Password Updated",
      message: "Your new admin password is saved and older sessions were signed out. Return to Sarvath Dairy and sign in with your new password.",
      isSuccess: true,
    })
  );
});

app.post("/api/admin/logout", (req, res) => {
  const token = extractAdminToken(req);
  if (token) adminSessions.delete(hashSessionToken(token));
  res.json({ message: "Signed out." });
});

app.get("/api/admin/products", requireAdmin, (_req, res) => {
  res.json(Array.from(products.values()));
});

app.post("/api/admin/products", requireAdmin, (req, res) => {
  const id = nextProductId++;
  const product = { id, ...normalizeProductPayload(req.body || {}) };
  products.set(id, product);
  savePersistedStore();
  broadcastEvent("products:updated");
  res.json(product);
});

app.put("/api/admin/products/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = products.get(id);
  if (!existing) return res.sendStatus(404);
  const updated = { id, ...normalizeProductPayload(req.body || {}, existing) };
  products.set(id, updated);
  savePersistedStore();
  broadcastEvent("products:updated");
  res.json(updated);
});

app.delete("/api/admin/products/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!products.has(id)) return res.sendStatus(404);
  products.delete(id);
  savePersistedStore();
  broadcastEvent("products:updated");
  res.sendStatus(204);
});

app.get("/api/admin/orders", requireAdmin, (_req, res) => {
  const sorted = [...customerOrders].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
  res.json(sorted);
});

app.put("/api/admin/orders/:orderId/status", requireAdmin, (req, res) => {
  const orderId = req.params.orderId;
  const status = String(req.body?.status || "").trim().toUpperCase();
  if (!ALLOWED_ORDER_STATUSES.includes(status)) {
    return res.status(400).json({ message: "Invalid order status." });
  }
  const order = customerOrders.find((o) => o.orderId === orderId);
  if (!order) return res.sendStatus(404);
  order.status = status;
  savePersistedStore();
  broadcastEvent("order:updated", { customerId: order.customerId, orderId });
  res.json({ status, orderId });
});

app.get("/api/admin/settings", requireAdmin, (_req, res) => {
  res.json(siteSettings);
});

app.put("/api/admin/settings", requireAdmin, (req, res) => {
  const input = req.body || {};
  siteSettings = {
    ...siteSettings,
    phone: input.phone !== undefined ? String(input.phone).trim() : siteSettings.phone,
    email: input.email !== undefined ? String(input.email).trim() : siteSettings.email,
    location: input.location !== undefined ? String(input.location).trim() : siteSettings.location,
    youtubeUrl: input.youtubeUrl !== undefined ? sanitizeUrl(input.youtubeUrl) : siteSettings.youtubeUrl,
    whatsappUrl: input.whatsappUrl !== undefined ? sanitizeUrl(input.whatsappUrl) : siteSettings.whatsappUrl,
    appLink: input.appLink !== undefined ? sanitizeUrl(input.appLink) : siteSettings.appLink,
    founderName: input.founderName !== undefined ? String(input.founderName).trim() : siteSettings.founderName,
    founderPhotoUrl:
      input.founderPhotoUrl !== undefined ? sanitizeUrl(input.founderPhotoUrl) : siteSettings.founderPhotoUrl,
    logoUrl: input.logoUrl !== undefined ? sanitizeUrl(input.logoUrl) : siteSettings.logoUrl,
  };
  savePersistedStore();
  broadcastEvent("settings:updated");
  res.json(siteSettings);
});

app.post("/api/admin/upload", requireAdmin, (req, res) => {
  const mimeType = String(req.body?.mimeType || "").trim().toLowerCase();
  const rawData = String(req.body?.data || "");
  const isImage = ALLOWED_IMAGE_TYPES.has(mimeType);
  const isVideo = ALLOWED_VIDEO_TYPES.has(mimeType);

  if (!isImage && !isVideo) {
    return res.status(400).json({
      message: "Unsupported file type. Upload JPG, PNG, WebP, GIF images or MP4, WebM, MOV videos.",
    });
  }

  const base64Part = rawData.includes(",") ? rawData.split(",").pop() : rawData;
  if (!base64Part || !/^[A-Za-z0-9+/=\s]+$/.test(base64Part)) {
    return res.status(400).json({ message: "Invalid file payload." });
  }

  const buffer = Buffer.from(base64Part.replace(/\s+/g, ""), "base64");
  const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (buffer.length === 0 || buffer.length > maxBytes) {
    return res.status(413).json({
      message: isImage ? "Image must be 5 MB or smaller." : "Video must be 18 MB or smaller.",
    });
  }

  if (!matchesMagicBytes(buffer, mimeType)) {
    return res.status(400).json({ message: "File contents do not match the declared file type." });
  }

  if (uploadedMedia.size >= MAX_MEDIA_ITEMS) {
    const oldestKey = uploadedMedia.keys().next().value;
    if (oldestKey) {
      uploadedMedia.delete(oldestKey);
      const oldPath = resolveMediaPath(oldestKey);
      if (oldPath && fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch {}
      }
    }
  }

  const id = crypto.randomUUID();
  const mediaPath = resolveMediaPath(id);
  try {
    ensureDataDirs();
    if (mediaPath) fs.writeFileSync(mediaPath, buffer);
  } catch (err) {
    console.error("Could not save uploaded media:", err?.message || err);
  }
  uploadedMedia.set(id, { buffer, mimeType, size: buffer.length, createdAt: Date.now() });
  savePersistedStore();

  res.json({
    id,
    url: `/api/media/${id}`,
    mediaType: isImage ? "image" : "video",
    mimeType,
  });
});

app.get("/api/admin/ads", requireAdmin, (_req, res) => {
  const sorted = [...heroAds].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id);
  res.json(sorted);
});

app.post("/api/admin/ads", requireAdmin, (req, res) => {
  const payload = normalizeAdPayload(req.body || {});
  if (!payload.mediaUrl) {
    return res.status(400).json({ message: "Please upload a file or provide a valid http(s) image/video URL." });
  }
  const ad = { id: nextAdId++, ...payload };
  heroAds.push(ad);
  savePersistedStore();
  broadcastEvent("ads:updated");
  res.json(ad);
});

app.put("/api/admin/ads/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const idx = heroAds.findIndex((a) => a.id === id);
  if (idx === -1) return res.sendStatus(404);
  const updated = { id, ...normalizeAdPayload(req.body || {}, heroAds[idx]) };
  if (!updated.mediaUrl) {
    return res.status(400).json({ message: "A valid image or video URL is required." });
  }
  heroAds[idx] = updated;
  savePersistedStore();
  broadcastEvent("ads:updated");
  res.json(updated);
});

app.delete("/api/admin/ads/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const idx = heroAds.findIndex((a) => a.id === id);
  if (idx === -1) return res.sendStatus(404);
  heroAds.splice(idx, 1);
  savePersistedStore();
  broadcastEvent("ads:updated");
  res.sendStatus(204);
});

// --- Static storefront & SPA fallback ---
const publicDir = path.join(__dirname, "public");
app.use(express.static(publicDir));

app.use((req, res, next) => {
  if (req.method === "GET" && !req.path.startsWith("/api/")) {
    return res.sendFile(path.join(publicDir, "index.html"));
  }
  next();
});

// Global error fallback
app.use((err, _req, res, _next) => {
  console.error("Unhandled server error:", err?.message || err);
  res.status(500).json({ message: "Internal server error." });
});

app.listen(PORT, HOST, () => {
  console.log(`Sarvath Dairy server running at http://${HOST}:${PORT}`);
});
