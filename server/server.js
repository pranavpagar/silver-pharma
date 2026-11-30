/* =====================================================================
   Silver Pharma — payment backend (zero dependencies, Node 18+)
   - Online payment through Razorpay (UPI, cards, netbanking, wallets, EMI, Pay Later —
     whatever you have enabled in your Razorpay dashboard)
   - Cash on Delivery with a flat extra fee (COD_FEE, default Rs 50)
   - Prices are read from index.html on the server, so the browser can never change them
   Run:  cp .env.example .env  (fill keys)  →  node server.js
   ===================================================================== */
const http = require("http");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

/* ---------- env (.env file, no dotenv needed) ---------- */
try {
  fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  });
} catch (e) {}
const ENV = process.env;
const PORT = +ENV.PORT || 3000;
const KEY_ID = ENV.RAZORPAY_KEY_ID || "";
const KEY_SECRET = ENV.RAZORPAY_KEY_SECRET || "";
const WEBHOOK_SECRET = ENV.RAZORPAY_WEBHOOK_SECRET || "";
const COD_FEE = ENV.COD_FEE !== undefined ? +ENV.COD_FEE : 50;       // rupees added to Cash on Delivery orders
const COD_MAX = +ENV.COD_MAX_ORDER || 0;                              // 0 = no limit on COD order value
const ALLOWED_ORIGIN = ENV.ALLOWED_ORIGIN || "";                      // only needed if the site is hosted on another domain
const ADMIN_TOKEN = ENV.ADMIN_TOKEN || "";
const RZP_API = ENV.RAZORPAY_API_BASE || "https://api.razorpay.com/v1";
const ROOT = path.join(__dirname, "..");
const DB_FILE = path.join(__dirname, "data", "orders.json");

/* ---------- products: single source of truth = index.html ---------- */
function loadProducts() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const m = html.match(/const PRODUCTS = (\[[\s\S]*?\n\]);/);
  if (!m) throw new Error("Could not find PRODUCTS in index.html");
  const list = vm.runInNewContext("(" + m[1] + ")", {}, { timeout: 1000 });
  return new Map(list.map(p => [p.id, p]));
}
let PRODUCTS = loadProducts();

/* ---------- tiny JSON "database" ---------- */
let DB = {};
try { DB = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch (e) { DB = {}; }
const persist = () => { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); const t = DB_FILE + ".tmp"; fs.writeFileSync(t, JSON.stringify(DB, null, 2)); fs.renameSync(t, DB_FILE); };

/* ---------- helpers ---------- */
const send = (res, code, obj, extra = {}) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra }); res.end(JSON.stringify(obj)); };
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const hmac = (secret, data) => crypto.createHmac("sha256", secret).update(data).digest("hex");
const safeEq = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const ref = () => "SP" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString("hex").toUpperCase();

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) { reject(fail(413, "Request too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const hits = new Map();   // naive per-IP rate limit: 30 order requests / minute
function limited(ip) { const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60000); a.push(now); hits.set(ip, a); return a.length > 30; }

/* ---------- validate + price the cart on the server ---------- */
function priceOrder(body, method) {
  PRODUCTS = loadProducts();   // re-read so edited prices apply without restart
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length || items.length > 30) throw fail(400, "Your cart is empty.");
  const lines = []; let subtotal = 0;
  for (const it of items) {
    const p = PRODUCTS.get(+it.id), qty = Math.floor(+it.qty);
    if (!p) throw fail(400, "A product in your cart no longer exists.");
    if (p.stockStatus === "out") throw fail(400, p.name + " is out of stock.");
    if (!(qty >= 1 && qty <= 10)) throw fail(400, "Invalid quantity for " + p.name + ".");
    lines.push({ id: p.id, name: p.name, price: p.price, qty });
    subtotal += p.price * qty;
  }
  const codFee = method === "cod" ? COD_FEE : 0;
  const total = subtotal + codFee;
  if (method === "cod" && COD_MAX && subtotal > COD_MAX) throw fail(400, `Cash on Delivery is available up to ₹${COD_MAX}. Please pay online.`);

  const c = body.customer || {}, s = (v, n = 200) => String(v ?? "").trim().slice(0, n);
  const customer = { name: s(c.name, 80), phone: s(c.phone, 10), email: s(c.email, 120), addr: s(c.addr, 300), city: s(c.city, 60), state: s(c.state, 60), pin: s(c.pin, 6) };
  if (!customer.name || !customer.addr || !customer.city || !customer.state) throw fail(400, "Please fill in all delivery details.");
  if (!/^[6-9]\d{9}$/.test(customer.phone)) throw fail(400, "Enter a valid 10-digit mobile number.");
  if (!/^\S+@\S+\.\S+$/.test(customer.email)) throw fail(400, "Enter a valid email address.");
  if (!/^\d{6}$/.test(customer.pin)) throw fail(400, "Enter a valid 6-digit PIN code.");
  return { lines, subtotal, codFee, total, customer };
}

/* ---------- Razorpay REST ---------- */
async function rzp(pathname, payload) {
  if (!KEY_ID || !KEY_SECRET) throw fail(503, "Online payment is not configured yet.");
  const r = await fetch(RZP_API + pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(KEY_ID + ":" + KEY_SECRET).toString("base64") },
    body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("Razorpay error:", JSON.stringify(j)); throw fail(502, "Could not start the payment. Please try again."); }
  return j;
}

function markPaid(rzpOrderId, paymentId) {
  const o = DB[rzpOrderId];
  if (!o) return null;
  if (o.status !== "paid") { o.status = "paid"; o.paymentId = paymentId || o.paymentId || null; o.paidAt = new Date().toISOString(); persist(); console.log("PAID  ", o.ref, "₹" + o.total, o.customer.name, o.customer.phone); }
  return o;
}

/* ---------- API routes ---------- */
async function api(req, res, url, ip) {
  if (url === "/api/config" && req.method === "GET") return send(res, 200, { codFee: COD_FEE, codMax: COD_MAX, online: !!(KEY_ID && KEY_SECRET) });

  if (url === "/api/razorpay/webhook" && req.method === "POST") {      // safety net if the customer closes the tab after paying
    const raw = await readBody(req);
    if (!WEBHOOK_SECRET || !safeEq(req.headers["x-razorpay-signature"] || "", hmac(WEBHOOK_SECRET, raw))) return send(res, 400, { error: "bad signature" });
    const ev = JSON.parse(raw), pay = ev.payload && ev.payload.payment && ev.payload.payment.entity;
    if (pay && (ev.event === "payment.captured" || ev.event === "order.paid")) markPaid(pay.order_id, pay.id);
    return send(res, 200, { ok: true });
  }

  if (url === "/api/admin/orders" && req.method === "GET") {
    if (!ADMIN_TOKEN || !safeEq(req.headers.authorization || "", "Bearer " + ADMIN_TOKEN)) return send(res, 401, { error: "unauthorised" });
    return send(res, 200, Object.values(DB).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }

  if (req.method !== "POST") return send(res, 404, { error: "Not found" });
  if (limited(ip)) return send(res, 429, { error: "Too many requests. Please wait a minute." });
  let body; try { body = JSON.parse((await readBody(req)) || "{}"); } catch (e) { throw fail(400, "Invalid request."); }

  if (url === "/api/order/cod") {
    const o = priceOrder(body, "cod"), id = ref();
    DB[id] = { ref: id, method: "cod", status: "placed", ...o, createdAt: new Date().toISOString() };
    persist(); console.log("COD   ", id, "₹" + o.total, o.customer.name, o.customer.phone);
    return send(res, 200, { ref: id, total: o.total, codFee: o.codFee });
  }

  if (url === "/api/order/online") {
    const o = priceOrder(body, "online"), id = ref();
    const order = await rzp("/orders", { amount: o.total * 100, currency: "INR", receipt: id, notes: { name: o.customer.name, phone: o.customer.phone, ref: id } });
    DB[order.id] = { ref: id, method: "online", status: "created", rzpOrderId: order.id, ...o, createdAt: new Date().toISOString() };
    persist();
    return send(res, 200, { orderId: order.id, amount: order.amount, key: KEY_ID, ref: id, total: o.total });
  }

  if (url === "/api/order/verify") {
    const { razorpay_order_id: oid, razorpay_payment_id: pid, razorpay_signature: sig } = body;
    if (!oid || !pid || !sig || !DB[oid]) throw fail(400, "Unknown order.");
    if (!safeEq(sig, hmac(KEY_SECRET, oid + "|" + pid))) throw fail(400, "Payment verification failed.");
    const o = markPaid(oid, pid);
    return send(res, 200, { ref: o.ref, total: o.total });
  }
  return send(res, 404, { error: "Not found" });
}

/* ---------- static site (index.html, images/, fonts/ only) ---------- */
const MIME = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf" };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.split("?")[0]); if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(ROOT, rel));
  const ok = file === path.join(ROOT, "index.html") || file.startsWith(path.join(ROOT, "images") + path.sep) || file.startsWith(path.join(ROOT, "fonts") + path.sep);
  if (!ok || !MIME[path.extname(file).toLowerCase()]) { res.writeHead(404); return res.end("Not found"); }
  fs.readFile(file, (err, buf) => { if (err) { res.writeHead(404); return res.end("Not found"); } res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] }); res.end(buf); });
}

http.createServer(async (req, res) => {
  const url = req.url, ip = req.socket.remoteAddress;
  if (ALLOWED_ORIGIN) { res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN); res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization"); res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS"); }
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  try {
    if (url.startsWith("/api/")) return await api(req, res, url.split("?")[0], ip);
    return serveStatic(req, res, url);
  } catch (e) {
    if (!e.code) console.error(e);
    send(res, e.code || 500, { error: e.code ? e.message : "Something went wrong. Please try again." });
  }
}).listen(PORT, () => {
  console.log(`Silver Pharma server running on http://localhost:${PORT}`);
  console.log(`Razorpay: ${KEY_ID ? "configured (" + (KEY_ID.startsWith("rzp_live") ? "LIVE" : "test") + " mode)" : "NOT configured — online payment disabled, COD still works"}`);
  console.log(`COD fee: ₹${COD_FEE}`);
});
