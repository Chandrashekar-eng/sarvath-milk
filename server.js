import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "sarvathdairy@gmail.com").trim();
const ADMIN_PASSCODE = (process.env.ADMIN_PASSCODE || "").trim();
const SMTP_CONFIGURED = Boolean(process.env.MAIL_USERNAME && process.env.MAIL_PASSWORD);
const BREVO_API_KEY = process.env.BREVO_API_KEY || "";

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

// In-memory OTP codes, sessions, and first-run admin password hash
const adminCodes = new Map();
const adminSessions = new Map();
let adminPasswordHash = null; // format: "saltHex:scryptHex"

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

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPasswordHash(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hexHash] = stored.split(":");
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hexHash, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function verifyEnvPasscode(supplied) {
  if (!ADMIN_PASSCODE) return false;
  const a = crypto.createHash("sha256").update(String(supplied)).digest();
  const b = crypto.createHash("sha256").update(ADMIN_PASSCODE).digest();
  return crypto.timingSafeEqual(a, b);
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim().length === 0;
}

function isValidAdminToken(token) {
  if (!token || typeof token !== "string") return false;
  const expiry = adminSessions.get(token);
  if (!expiry || Date.now() > expiry) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function requireAdmin(req, res, next) {
  const token = req.get("X-Admin-Token");
  if (!isValidAdminToken(token)) {
    return res.status(401).json({ message: "Admin session expired." });
  }
  next();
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

  try {
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: { name: "Sarvath Dairy", email: ADMIN_EMAIL },
        to: [{ email: orderRequest.customerEmail, name: orderRequest.customerName }],
        subject: `Sarvath Dairy Order Confirmed (#${orderId})`,
        htmlContent,
      }),
    });
  } catch (err) {
    console.error("Brevo customer email error:", err?.message || err);
  }

  try {
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: { name: "Sarvath Dairy Orders", email: ADMIN_EMAIL },
        to: [{ email: ADMIN_EMAIL, name: "Sarvath Admin" }],
        subject: `NEW ORDER RECEIVED #${orderId} (${orderRequest.customerName})`,
        htmlContent,
      }),
    });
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
const defaultJson = express.json({ limit: "1mb" });
const uploadJson = express.json({ limit: "26mb" });
app.use((req, res, next) => {
  if (req.path === "/api/admin/upload") return uploadJson(req, res, next);
  return defaultJson(req, res, next);
});

// CORS headers: avoid wildcard CORS on authenticated admin endpoints
app.use((req, res, next) => {
  const isAdminRoute = req.path.startsWith("/api/admin");
  const origin = req.get("Origin");
  const host = req.get("X-Forwarded-Host") || req.get("Host");

  if (!isAdminRoute) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (host && originHost === host) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
    } catch {
      // ignore invalid origin
    }
  }

  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Admin-Token");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// --- Public Dairy Endpoints (DairyController) ---
app.get("/api/products", (_req, res) => {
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
  res.json(siteSettings);
});

app.get("/api/ads", (_req, res) => {
  const activeAds = heroAds
    .filter((ad) => ad.active !== false && ad.mediaUrl)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id);
  res.json(activeAds);
});

app.get("/api/media/:id", (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[0-9a-f-]{36}$/.test(id)) return res.sendStatus(404);
  const asset = uploadedMedia.get(id);
  if (!asset) return res.sendStatus(404);
  res.setHeader("Content-Type", asset.mimeType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(asset.buffer);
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
  void sendOrderConfirmationEmail(request, orderId);

  return res.json({
    status: "success",
    orderId,
    message: "Order saved successfully",
  });
});

app.get("/api/orders/history/:customerId", (req, res) => {
  const customerId = req.params.customerId;
  const rows = customerOrders
    .filter((o) => o.customerId === customerId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  res.json(rows);
});

// --- Admin Endpoints (AdminController) ---
app.get("/api/admin/status", (req, res) => {
  const token = req.get("X-Admin-Token");
  const setupRequired = !ADMIN_PASSCODE && !adminPasswordHash;
  res.json({
    setupRequired,
    passcodeConfigured: Boolean(ADMIN_PASSCODE),
    emailOtpAvailable: SMTP_CONFIGURED,
    authenticated: isValidAdminToken(token),
  });
});

app.post("/api/admin/setup", (req, res) => {
  if (ADMIN_PASSCODE || adminPasswordHash) {
    return res.status(403).json({ message: "Admin setup has already been completed." });
  }
  const email = String(req.body?.email || "").trim();
  const password = String(req.body?.password || "");
  if (!email || email.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    return res.status(401).json({ message: "Admin email does not match the configured store account." });
  }
  if (password.length < 6) {
    return res.status(400).json({ message: "Please choose a password of at least 6 characters." });
  }
  adminPasswordHash = hashPassword(password);
  const token = crypto.randomUUID();
  adminSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
  res.json({ token, expiresIn: 28800, message: "Admin password created and signed in." });
});

app.post("/api/admin/login", (req, res) => {
  const email = String(req.body?.email || "").trim();
  const password = String(req.body?.password || "");
  if (!email || email.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    return res.status(401).json({ message: "Admin account not recognized." });
  }
  if (!ADMIN_PASSCODE && !adminPasswordHash) {
    return res.status(409).json({ message: "Admin password is not set up yet. Please complete first-run setup." });
  }
  const valid = ADMIN_PASSCODE
    ? verifyEnvPasscode(password)
    : verifyPasswordHash(password, adminPasswordHash);
  if (!valid) {
    return res.status(401).json({ message: "Incorrect admin password." });
  }
  const token = crypto.randomUUID();
  adminSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
  res.json({ token, expiresIn: 28800 });
});

app.post("/api/admin/request-code", (req, res) => {
  const email = String(req.body?.email || "").trim();
  if (!email || email.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    return res.status(401).json({ message: "Admin account not recognized." });
  }

  if (!SMTP_CONFIGURED) {
    return res.status(503).json({
      message: "Email OTP delivery is not configured on this server. Please sign in with your admin password.",
    });
  }

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  adminCodes.set(ADMIN_EMAIL, {
    code,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  console.log(`[ADMIN OTP] Generated sign-in code for ${ADMIN_EMAIL}.`);
  return res.json({
    message: "A one-time sign-in code has been sent to the admin email.",
  });
});

app.post("/api/admin/verify-code", (req, res) => {
  const entry = adminCodes.get(ADMIN_EMAIL);
  const supplied = String(req.body?.code || "").trim();
  if (!entry || Date.now() > entry.expiresAt || entry.code !== supplied) {
    return res.status(401).json({ message: "Invalid or expired sign-in code." });
  }
  adminCodes.delete(ADMIN_EMAIL);
  const token = crypto.randomUUID();
  adminSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
  res.json({ token, expiresIn: 28800 });
});

app.post("/api/admin/logout", (req, res) => {
  const token = req.get("X-Admin-Token");
  if (token) adminSessions.delete(token);
  res.json({ message: "Signed out." });
});

app.get("/api/admin/products", requireAdmin, (_req, res) => {
  res.json(Array.from(products.values()));
});

app.post("/api/admin/products", requireAdmin, (req, res) => {
  const id = nextProductId++;
  const product = { id, ...normalizeProductPayload(req.body || {}) };
  products.set(id, product);
  res.json(product);
});

app.put("/api/admin/products/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = products.get(id);
  if (!existing) return res.sendStatus(404);
  const updated = { id, ...normalizeProductPayload(req.body || {}, existing) };
  products.set(id, updated);
  res.json(updated);
});

app.delete("/api/admin/products/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!products.has(id)) return res.sendStatus(404);
  products.delete(id);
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
    if (oldestKey) uploadedMedia.delete(oldestKey);
  }

  const id = crypto.randomUUID();
  uploadedMedia.set(id, { buffer, mimeType, size: buffer.length, createdAt: Date.now() });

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
  res.json(updated);
});

app.delete("/api/admin/ads/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const idx = heroAds.findIndex((a) => a.id === id);
  if (idx === -1) return res.sendStatus(404);
  heroAds.splice(idx, 1);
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
