"use strict";
// Serveur du calendrier : sert le site (dossier public/) et l'API, sans dépendance.
//
//   GET  /api/session   -> 200 si la session (cookie) est valide, sinon 401
//   POST /api/login     -> { password } : ouvre une session (cookie HttpOnly)
//   POST /api/logout    -> ferme la session
//   POST /api/unlock    -> { code } : vérifie le code de l'atelier (200 / 403)
//   GET  /api/progress  -> progression enregistrée (ou {})
//   PUT  /api/progress  -> enregistre la progression ; le corps contient baseRev, la
//                          version sur laquelle le client s'est basé (409 + version
//                          actuelle si elle a changé entre-temps)
//
// index.html, les feuilles de style et app.js sont publics (l'écran de connexion en a besoin) ;
// les images des notices (pages/) et la progression exigent une session.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || path.join(__dirname, "..", "public"));
const normalize = (s) => String(s || "").trim().toLowerCase();
const PASSWORD = normalize(process.env.APP_PASSWORD);
const UNLOCK_CODE = normalize(process.env.UNLOCK_CODE) || PASSWORD;
const COOKIE_SECURE = process.env.COOKIE_SECURE; // "true" / "false" ; vide = selon X-Forwarded-Proto
const SESSION_DAYS = 180;
const COOKIE = "lego_advent_session";
const FILE = path.join(DATA_DIR, "progress.json");
const MAX_BODY = 64 * 1024;

if (!PASSWORD) {
  console.error("APP_PASSWORD manquant : arrêt.");
  process.exit(1);
}
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- Secret de session (persisté dans le volume) ---------- */
function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(DATA_DIR, ".session-secret");
  try { return fs.readFileSync(f, "utf8").trim(); } catch { /* à créer */ }
  const s = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}
// Le mot de passe fait partie de la clé : le changer déconnecte toutes les sessions.
const SIGN_KEY = loadSecret() + ":" + PASSWORD;
const sign = (v) => crypto.createHmac("sha256", SIGN_KEY).update(v).digest("hex");

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function hasSession(req) {
  const [exp, sig] = (parseCookies(req)[COOKIE] || "").split(".");
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return safeEqual(sig, sign(exp));
}

function isSecure(req) {
  if (COOKIE_SECURE === "true") return true;
  if (COOKIE_SECURE === "false") return false;
  return String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

function sessionCookie(req, value, maxAge) {
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${isSecure(req) ? "; Secure" : ""}`;
}

/* ---------- Limitation des essais (mot de passe et code) ---------- */
const failures = new Map(); // ip -> { count, until }
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
function clientIp(req) {
  // derrière Caddy, la vraie IP est dans X-Forwarded-For
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
}
function isBlocked(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (f.until < Date.now()) { failures.delete(ip); return false; }
  return f.count >= MAX_FAILURES;
}
function recordFailure(ip) {
  const f = failures.get(ip);
  if (!f || f.until < Date.now()) failures.set(ip, { count: 1, until: Date.now() + WINDOW_MS });
  else f.count++;
}

/* ---------- Progression ---------- */
function readProgress() {
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return {}; }
}
function writeProgress(data) {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, FILE);
}
const isDay = (n) => Number.isInteger(n) && n >= 1 && n <= 25;
// Ne garde que les champs attendus, avec des types sûrs.
function sanitize(body) {
  if (!body || typeof body !== "object") return null;
  const days = (v) => (Array.isArray(v) ? [...new Set(v.filter(isDay))].sort((a, b) => a - b) : []);
  const pages = {};
  if (body.pages && typeof body.pages === "object") {
    for (const [k, v] of Object.entries(body.pages)) {
      if ((k === "bonus" || isDay(Number(k))) && Number.isInteger(v) && v >= 0 && v < 1000) pages[k] = v;
    }
  }
  if (!Number.isInteger(body.baseRev) || body.baseRev < 0) return null;
  return {
    data: { opened: days(body.opened), done: days(body.done), pages, unlockAll: body.unlockAll === true },
    baseRev: body.baseRev,
  };
}

/* ---------- HTTP ---------- */
const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
};

function sendJson(res, status, payload, extra = {}) {
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(payload === undefined ? "" : JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { resolve(null); }
    });
    req.on("error", () => resolve(null));
  });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function handleApi(req, res, route) {
  const ip = clientIp(req);

  if (route === "session" && req.method === "GET") {
    return sendJson(res, hasSession(req) ? 200 : 401, { ok: hasSession(req) });
  }

  if (route === "login" && req.method === "POST") {
    if (isBlocked(ip)) return sendJson(res, 429, { error: "too_many_attempts" });
    const body = await readJson(req);
    if (body && safeEqual(normalize(body.password), PASSWORD)) {
      failures.delete(ip);
      const exp = String(Date.now() + SESSION_DAYS * 86400000);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, `${exp}.${sign(exp)}`, SESSION_DAYS * 86400) });
    }
    recordFailure(ip);
    await delay(800);
    return sendJson(res, 401, { error: "wrong_password" });
  }

  if (route === "logout" && req.method === "POST") {
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  if (route === "health" && req.method === "GET") return sendJson(res, 200, { ok: true });

  if (!hasSession(req)) return sendJson(res, 401, { error: "unauthorized" });

  if (route === "unlock" && req.method === "POST") {
    if (isBlocked(ip)) return sendJson(res, 429, { error: "too_many_attempts" });
    const body = await readJson(req);
    if (body && safeEqual(normalize(body.code), UNLOCK_CODE)) return sendJson(res, 200, { ok: true });
    recordFailure(ip);
    await delay(800);
    return sendJson(res, 403, { error: "wrong_code" });
  }

  if (route === "progress" && req.method === "GET") return sendJson(res, 200, readProgress());

  if (route === "progress" && req.method === "PUT") {
    const input = sanitize(await readJson(req));
    if (!input) return sendJson(res, 400, { error: "invalid" });
    const current = readProgress();
    const rev = Number(current.rev) || 0;
    // le client doit partir de la dernière version, sinon il reçoit celle du serveur
    if (input.baseRev !== rev) return sendJson(res, 409, current);
    const saved = { ...input.data, rev: rev + 1, updatedAt: Date.now() };
    writeProgress(saved);
    return sendJson(res, 200, saved);
  }

  return sendJson(res, 404, { error: "not_found" });
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webp": "image/webp",
};
const PUBLIC_FILES = new Set(["/index.html", "/style.css", "/tokens.css", "/base.css", "/app.js"]);
const PAGE_RE = /^\/pages\/p\d{3}\.webp$/;

function serveStatic(req, res, pathname) {
  if (pathname === "/") pathname = "/index.html";
  const isPage = PAGE_RE.test(pathname);
  if (!PUBLIC_FILES.has(pathname) && !isPage) return sendJson(res, 404, { error: "not_found" });
  if (isPage && !hasSession(req)) return sendJson(res, 401, { error: "unauthorized" });

  const file = path.join(STATIC_DIR, pathname);
  if (!file.startsWith(STATIC_DIR + path.sep)) return sendJson(res, 404, { error: "not_found" });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { error: "not_found" });
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      ...BASE_HEADERS,
      "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
      "ETag": etag,
      // les pages ne changent jamais ; le reste est revalidé à chaque visite
      "Cache-Control": isPage ? "private, max-age=31536000, immutable" : "no-cache",
    };
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); return res.end(); }
    headers["Content-Length"] = st.size;
    res.writeHead(200, headers);
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { return sendJson(res, 400, { error: "bad_request" }); }

  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname.slice(5)).catch((e) => {
      console.error(e);
      if (!res.headersSent) sendJson(res, 500, { error: "server_error" });
    });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method_not_allowed" });
  serveStatic(req, res, pathname);
});

server.listen(PORT, () => console.log(`Calendrier sur le port ${PORT}`));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
