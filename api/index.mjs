// serverApp.ts
import express from "express";
import crypto from "node:crypto";
import process from "node:process";
import nodemailer from "nodemailer";

// studentList.ts
var PRE_REGISTERED_STUDENTS = [];

// utils/passwordPolicy.ts
function validateSignupPassword(password) {
  const value = typeof password === "string" ? password : "";
  const checks = {
    minLength: value.length >= 8,
    uppercase: /[A-Z]/.test(value),
    lowercase: /[a-z]/.test(value),
    number: /[0-9]/.test(value),
    symbol: /[^A-Za-z0-9\s]/.test(value)
  };
  const missing = [];
  if (!checks.minLength) missing.push("at least 8 characters");
  if (!checks.uppercase) missing.push("an uppercase letter (A-Z)");
  if (!checks.lowercase) missing.push("a lowercase letter (a-z)");
  if (!checks.number) missing.push("a number (0-9)");
  if (!checks.symbol) missing.push("a symbol/special character (e.g. !@#$%)");
  return {
    valid: missing.length === 0,
    checks,
    errorMessage: missing.length > 0 ? `Password must include ${missing.join(", ")}.` : null
  };
}

// utils/qrSecurity.ts
var QR_SECURITY_BLOCK_DURATION_MS = 120 * 1e3;
var SHARED_UA_RULES = [
  { pattern: /\bwhatsapp\b/i, platform: "WhatsApp" },
  { pattern: /\btelegram\b/i, platform: "Telegram" },
  { pattern: /\b(?:fban|fbav|fb_iab|fb4a|fbsv)\b/i, platform: "Facebook" },
  { pattern: /\b(?:messenger|orca)\b/i, platform: "Messenger" },
  { pattern: /\binstagram\b/i, platform: "Instagram" },
  { pattern: /\b(?:tiktok|bytedancewebview|musical_ly|trill)\b/i, platform: "TikTok" },
  { pattern: /\bsnapchat\b/i, platform: "Snapchat" },
  { pattern: /\bline\//i, platform: "LINE" },
  { pattern: /\b(?:micromessenger|wechat)\b/i, platform: "WeChat" },
  { pattern: /\b(?:twitter|twitterandroid)\b/i, platform: "X (Twitter)" },
  { pattern: /\bdiscord\b/i, platform: "Discord" },
  { pattern: /\bslack\b/i, platform: "Slack" },
  { pattern: /\bteams\//i, platform: "Microsoft Teams" },
  { pattern: /\blinkedinapp\b/i, platform: "LinkedIn" },
  { pattern: /\bpinterest\b/i, platform: "Pinterest" },
  { pattern: /\bviber\b/i, platform: "Viber" },
  { pattern: /\bkakaotalk\b/i, platform: "KakaoTalk" },
  { pattern: /\bqq\//i, platform: "QQ" }
];
var SHARED_HOST_RULES = [
  { pattern: /(^|\.)wa\.me$|(^|\.)whatsapp\.com$/i, platform: "WhatsApp" },
  { pattern: /(^|\.)t\.me$|(^|\.)telegram\.org$|(^|\.)telegram\.me$/i, platform: "Telegram" },
  { pattern: /(^|\.)instagram\.com$/i, platform: "Instagram" },
  { pattern: /(^|\.)facebook\.com$|(^|\.)fb\.com$|(^|\.)fb\.me$/i, platform: "Facebook" },
  { pattern: /(^|\.)m\.me$|(^|\.)messenger\.com$/i, platform: "Messenger" },
  { pattern: /(^|\.)discord\.com$|(^|\.)discordapp\.com$/i, platform: "Discord" },
  { pattern: /(^|\.)slack\.com$/i, platform: "Slack" },
  { pattern: /(^|\.)teams\.microsoft\.com$/i, platform: "Microsoft Teams" },
  { pattern: /(^|\.)mail\.google\.com$|(^|\.)outlook\.live\.com$|(^|\.)outlook\.office\.com$/i, platform: "Email" },
  { pattern: /(^|\.)line\.me$/i, platform: "LINE" },
  { pattern: /(^|\.)wechat\.com$/i, platform: "WeChat" },
  { pattern: /(^|\.)snapchat\.com$/i, platform: "Snapchat" },
  { pattern: /(^|\.)tiktok\.com$/i, platform: "TikTok" },
  { pattern: /(^|\.)x\.com$|(^|\.)t\.co$|(^|\.)twitter\.com$/i, platform: "X (Twitter)" },
  { pattern: /(^|\.)reddit\.com$/i, platform: "Reddit" },
  { pattern: /(^|\.)linkedin\.com$/i, platform: "LinkedIn" },
  { pattern: /(^|\.)pinterest\.com$/i, platform: "Pinterest" },
  { pattern: /(^|\.)photos\.google\.com$|(^|\.)drive\.google\.com$|(^|\.)dropbox\.com$|(^|\.)onedrive\.live\.com$/i, platform: "Cloud / Photo Share" }
];
function detectSharedPlatformFromMetadata(params) {
  const ua = String(params.userAgent || "");
  for (const rule of SHARED_UA_RULES) {
    if (rule.pattern.test(ua)) {
      return {
        blocked: true,
        platform: rule.platform,
        reason: `Blocked: Attendance QR cannot be opened inside ${rule.platform}. Scan the live QR code directly in class using your browser.`
      };
    }
  }
  const ref = String(params.referer || "").trim();
  if (ref) {
    try {
      const refHost = new URL(ref).hostname.toLowerCase();
      for (const rule of SHARED_HOST_RULES) {
        if (rule.pattern.test(refHost)) {
          return {
            blocked: true,
            platform: rule.platform,
            reason: `Blocked: Attendance QR links shared via ${rule.platform} are not permitted. Scan the live QR code directly in class.`
          };
        }
      }
    } catch {
    }
  }
  const search = String(params.urlSearch || "").trim();
  if (search) {
    try {
      const qs = new URLSearchParams(search);
      const utmSource = (qs.get("utm_source") || "").trim().toLowerCase();
      if (qs.has("fbclid") || qs.has("igshid") || qs.has("ttclid") || qs.has("twclid")) {
        return {
          blocked: true,
          platform: "Social Platform",
          reason: "Blocked: Shared social media links are not permitted. Scan the live QR code directly in class."
        };
      }
      if (/^(whatsapp|telegram|facebook|instagram|messenger|discord|tiktok|snapchat|line|wechat|twitter|x|slack|teams)$/i.test(
        utmSource
      )) {
        return {
          blocked: true,
          platform: utmSource,
          reason: `Blocked: Links shared from ${utmSource} are not permitted. Scan the live QR code directly in class.`
        };
      }
    } catch {
    }
  }
  return { blocked: false };
}

// utils/dateFormat.ts
function formatDateDDMMYYYY(input) {
  if (input === null || input === void 0 || input === "") return "-";
  if (typeof input === "string") {
    const trimmed = input.trim();
    const isoDateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoDateOnly) {
      return `${isoDateOnly[3]}/${isoDateOnly[2]}/${isoDateOnly[1]}`;
    }
    const alreadyDdMmYyyy = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (alreadyDdMmYyyy) {
      return trimmed;
    }
  }
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return typeof input === "string" ? input : "-";
  }
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}
function formatDateTimeDDMMYYYY(input, options) {
  if (input === null || input === void 0 || input === "") return "-";
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return typeof input === "string" ? input : "-";
  }
  const datePart = formatDateDDMMYYYY(date);
  const timePart = date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...options?.includeSeconds ? { second: "2-digit" } : {},
    ...options?.hour12 !== void 0 ? { hour12: options.hour12 } : {}
  });
  return `${datePart}, ${timePart}`;
}

// serverApp.ts
var SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var SESSION_COOKIE_NAME = "sa_session";
var ACTIVATION_PIN_EXPIRY_MS = 24 * 60 * 60 * 1e3;
var loadLocalEnvIfPresent = () => {
  const loader = process.loadEnvFile;
  if (typeof loader !== "function") return;
  for (const envPath of [".env.local", ".env"]) {
    try {
      loader(envPath);
    } catch {
    }
  }
};
loadLocalEnvIfPresent();
var normalizeEnvString = (raw) => (raw || "").trim().replace(/^["']|["']$/g, "").trim();
var getFirebaseDbUrlOptional = () => normalizeEnvString(
  process.env.FIREBASE_DATABASE_URL || process.env.FIREBASE_DB_URL
).replace(/\.json$/i, "").replace(/\/+$/, "");
var getFirebaseDbUrl = () => {
  const configured = getFirebaseDbUrlOptional();
  if (!configured) {
    throw new DatabaseHttpError("config", 500, "FIREBASE_DATABASE_URL is not configured.");
  }
  return configured;
};
var getFirebaseDbSecret = () => normalizeEnvString(
  process.env.FIREBASE_DATABASE_SECRET || process.env.FIREBASE_DB_SECRET || process.env.DATABASE_SECRET || process.env.FIREBASE_SECRET
);
var resolvedAuthSecret = null;
var authSecretPromise = null;
var ENV_ADMIN_DEFAULT_PASSWORD = normalizeEnvString(process.env.ADMIN_DEFAULT_PASSWORD);
var HAS_CUSTOM_ADMIN_DEFAULT_PASSWORD = Boolean(ENV_ADMIN_DEFAULT_PASSWORD) && validateSignupPassword(ENV_ADMIN_DEFAULT_PASSWORD).valid;
var CONFIGURED_DEFAULT_SCRIPT_URL = normalizeEnvString(
  process.env.APPS_SCRIPT_URL || process.env.GOOGLE_SCRIPT_URL
);
var isConfiguredScriptUrl = (url) => {
  const clean = String(url || "").trim();
  return Boolean(
    clean && clean.startsWith("https://script.google.com/") && !clean.endsWith("/dev")
  );
};
var MAX_PIN_FAILED_ATTEMPTS = 5;
var RESET_PIN_EXPIRY_MS = 15 * 60 * 1e3;
var RESET_RESEND_COOLDOWN_MS = 60 * 1e3;
var MAX_RESET_FAILED_ATTEMPTS = 5;
var ALLOWED_ATTENDANCE_STATUSES = /* @__PURE__ */ new Set(["P", "A", "M", "E", "L"]);
var generateActivationPin = () => crypto.randomInt(1e5, 1e6).toString();
var hashResetPin = (userId, pin) => crypto.createHash("sha256").update(`${userId}:${pin}`).digest("hex");
var hashActivationPin = (userId, pin) => crypto.createHash("sha256").update(`act:${userId}:${pin}`).digest("hex");
var isValidRouteId = (val) => typeof val === "string" && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/.test(val.trim()) && !val.includes("..");
function assertSafeFirebasePath(dbPath) {
  const cleanPath = String(dbPath || "").replace(/^\/+|\/+$/g, "");
  if (!cleanPath || cleanPath.length > 512) {
    throw new DatabaseHttpError("path", 400, "Invalid database path.");
  }
  const segments = cleanPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("..") || /[\s?#[\]]/.test(seg)) {
      throw new DatabaseHttpError("path", 400, "Invalid database path segment.");
    }
  }
  return cleanPath;
}
function getDistanceFromLatLonInM(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const dPhi = (lat2 - lat1) * Math.PI / 180;
  const dLambda = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dPhi / 2) * Math.sin(dPhi / 2) + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}
var toFirebaseKey = (raw) => raw.replace(/[^a-zA-Z0-9_-]/g, "_");
var normalizeStudentId = (val) => val.trim().replace(/\s+/g, "").toUpperCase();
var toStudentFirebaseKey = (studentId) => toFirebaseKey(normalizeStudentId(studentId));
var toCourseKey = (name) => {
  const clean = name.trim();
  return clean ? clean.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase() : "GENERAL_SESSION";
};
var normalizeCourseNameKey = (name) => name.replace(/\s+/g, " ").trim().toUpperCase();
var isSameCourse = (course, cleanName) => {
  if (!cleanName) return false;
  if (normalizeCourseNameKey(course.courseName) === normalizeCourseNameKey(cleanName)) return true;
  if (course.id === toCourseKey(cleanName)) return true;
  return false;
};
var sanitizeCoursePath = (str) => str.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
var getSessionDateId = () => (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
var buildDbUrl = (dbPath) => {
  const cleanPath = assertSafeFirebasePath(dbPath);
  const params = new URLSearchParams();
  const dbSecret = getFirebaseDbSecret();
  if (dbSecret) {
    params.set("auth", dbSecret);
  }
  params.set("_ts", String(Date.now()));
  return `${getFirebaseDbUrl()}/${cleanPath}.json?${params.toString()}`;
};
async function getAuthSecret() {
  const envAuthSecret = normalizeEnvString(process.env.AUTH_SECRET);
  if (envAuthSecret) {
    resolvedAuthSecret = envAuthSecret;
    return envAuthSecret;
  }
  if (resolvedAuthSecret) return resolvedAuthSecret;
  if (authSecretPromise) return authSecretPromise;
  authSecretPromise = (async () => {
    try {
      const stored = await fbGet("app_config/_auth_hmac_secret");
      if (typeof stored === "string" && stored.trim().length >= 32) {
        resolvedAuthSecret = stored.trim();
        return resolvedAuthSecret;
      }
    } catch {
    }
    const generated = crypto.randomBytes(32).toString("hex");
    resolvedAuthSecret = generated;
    await fbPut("app_config/_auth_hmac_secret", generated).catch(() => {
    });
    return generated;
  })();
  try {
    return await authSecretPromise;
  } finally {
    authSecretPromise = null;
  }
}
var DatabaseHttpError = class extends Error {
  status;
  operation;
  constructor(operation, status, message) {
    super(message || `Database ${operation} failed (${status})`);
    this.name = "DatabaseHttpError";
    this.status = status;
    this.operation = operation;
  }
};
function formatAuthServerError(err, fallbackMessage) {
  const errMsg = err instanceof Error ? err.message : String(err);
  console.error("[Auth Error]", errMsg);
  if (err instanceof DatabaseHttpError) {
    if (err.status === 401 || err.status === 403) {
      if (!getFirebaseDbSecret()) {
        return {
          status: 500,
          message: "Database authentication is not configured on this server (missing FIREBASE_DATABASE_SECRET). Add FIREBASE_DATABASE_SECRET and FIREBASE_DATABASE_URL in your deployment environment variables and redeploy."
        };
      }
      return {
        status: 500,
        message: "Database authentication was rejected (HTTP 401/403). Verify FIREBASE_DATABASE_SECRET and FIREBASE_DATABASE_URL in your deployment environment variables."
      };
    }
    if (err.status === 404) {
      return {
        status: 500,
        message: "Database endpoint returned 404. Verify FIREBASE_DATABASE_URL in your deployment environment variables."
      };
    }
  }
  return { status: 500, message: fallbackMessage };
}
async function fbGet(dbPath) {
  const res = await fetch(buildDbUrl(dbPath), { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new DatabaseHttpError("read", res.status);
  }
  return await res.json();
}
async function fbPut(dbPath, payload) {
  const res = await fetch(buildDbUrl(dbPath), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    throw new DatabaseHttpError("write", res.status);
  }
}
async function fbPatch(dbPath, payload) {
  const res = await fetch(buildDbUrl(dbPath), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    throw new DatabaseHttpError("update", res.status);
  }
}
async function fbDelete(dbPath) {
  const res = await fetch(buildDbUrl(dbPath), { method: "DELETE" });
  if (!res.ok && res.status !== 404) {
    throw new DatabaseHttpError("delete", res.status);
  }
}
function listStoredUsers(usersObj) {
  if (!usersObj || typeof usersObj !== "object") return [];
  const result = [];
  for (const [key, raw] of Object.entries(usersObj)) {
    if (!raw || typeof raw !== "object") continue;
    const cleanUsername = typeof raw.username === "string" ? raw.username.trim() : "";
    if (!cleanUsername) continue;
    const cleanId = typeof raw.id === "string" && raw.id.trim() || key;
    const cleanEmail = typeof raw.email === "string" ? raw.email.trim() : "";
    result.push({
      ...raw,
      id: cleanId,
      ownerId: typeof raw.ownerId === "string" && raw.ownerId.trim() || cleanId,
      username: cleanUsername,
      email: cleanEmail,
      dbKey: key
    });
  }
  return result;
}
async function findStoredUserById(userId) {
  const cleanId = userId.trim();
  if (!cleanId) return null;
  const direct = await fbGet(`app_users/${cleanId}`);
  if (direct && typeof direct === "object" && typeof direct.username === "string" && direct.username.trim()) {
    return {
      ...direct,
      id: typeof direct.id === "string" && direct.id.trim() || cleanId,
      ownerId: typeof direct.ownerId === "string" && direct.ownerId.trim() || cleanId,
      username: direct.username.trim(),
      email: typeof direct.email === "string" ? direct.email.trim() : "",
      dbKey: cleanId
    };
  }
  const usersObj = await fbGet("app_users");
  return listStoredUsers(usersObj).find((u) => u.id === cleanId || u.dbKey === cleanId) || null;
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}
function verifyPasswordHash(password, storedHash) {
  try {
    const parts = storedHash.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") return false;
    const [, salt, hashHex] = parts;
    if (!salt || !hashHex) return false;
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    const expectedBuf = Buffer.from(hashHex, "hex");
    if (derivedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}
function timingSafeStringEqual(a, b) {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}
async function verifyAndUpgradeUserPassword(user, plainPassword) {
  const dbKey = user.dbKey || user.id;
  if (typeof user.passwordHash === "string" && user.passwordHash.startsWith("scrypt$")) {
    return verifyPasswordHash(plainPassword, user.passwordHash);
  }
  if (typeof user.password === "string" && user.password.length > 0) {
    const matched = timingSafeStringEqual(plainPassword, user.password);
    if (matched) {
      const upgradedHash = hashPassword(plainPassword);
      await fbPatch(`app_users/${dbKey}`, {
        passwordHash: upgradedHash,
        password: null
      }).catch(() => {
      });
    }
    return matched;
  }
  return false;
}
async function signSessionToken(payload) {
  const secret = await getAuthSecret();
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  return `${encodedPayload}.${signature}`;
}
async function verifySessionToken(token) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  if (!timingSafeStringEqual(signature, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (!parsed || !parsed.uid || !parsed.username || !parsed.role || !parsed.exp) return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}
var PIN_CHALLENGE_TTL_MS = 15 * 60 * 1e3;
async function signPinChallengeToken(uid) {
  const now = Date.now();
  const payload = {
    purpose: "pin_activation",
    uid,
    iat: now,
    exp: now + PIN_CHALLENGE_TTL_MS
  };
  const secret = await getAuthSecret();
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  return `${encodedPayload}.${signature}`;
}
async function verifyPinChallengeToken(token) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  if (!timingSafeStringEqual(signature, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (!parsed || parsed.purpose !== "pin_activation" || !parsed.uid || !parsed.exp) return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}
var QR_TOKEN_VALIDITY_MS = 60 * 1e3;
var CHECKIN_GRANT_VALIDITY_MS = 10 * 60 * 1e3;
var PIN_CACHE_TTL_MS = 3e3;
var ROSTER_CACHE_TTL_MS = 30 * 1e3;
function computeClientDeviceHash(deviceNonce, userAgent) {
  const cleanNonce = typeof deviceNonce === "string" ? deviceNonce.trim() : "";
  if (!cleanNonce || cleanNonce.length < 16) return "";
  const ua = typeof userAgent === "string" ? userAgent.trim() : "";
  return crypto.createHash("sha256").update(`${cleanNonce}|${ua}`).digest("hex").slice(0, 32);
}
var readOwnedExpiryMs = (raw) => {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === "object" && typeof raw.exp === "number") {
    return raw.exp;
  }
  return 0;
};
var activePinCache = /* @__PURE__ */ new Map();
var courseRosterCache = /* @__PURE__ */ new Map();
var usedScanNonces = /* @__PURE__ */ new Map();
var checkinGrantPinFailures = /* @__PURE__ */ new Map();
var checkinGrantLookupCounts = /* @__PURE__ */ new Map();
var revokedSessionsCache = /* @__PURE__ */ new Map();
var lastDbMaintenanceAt = 0;
async function revokeSessionRecord(sessionId, expMs = Date.now() + SESSION_TTL_MS, ownerId = "admin") {
  const cleanSid = String(sessionId || "").trim();
  if (!isValidRouteId(cleanSid)) return;
  const cleanOwnerId = String(ownerId || "").trim() || "admin";
  revokedSessionsCache.set(cleanSid, expMs);
  await fbPut(`revoked_sessions/${cleanSid}`, { ownerId: cleanOwnerId, exp: expMs }).catch(() => {
  });
}
async function isSessionRevoked(sessionId) {
  const cleanSid = String(sessionId || "").trim();
  if (!cleanSid || !isValidRouteId(cleanSid)) return true;
  const cachedExp = revokedSessionsCache.get(cleanSid);
  if (cachedExp !== void 0) {
    if (Date.now() <= cachedExp) return true;
    revokedSessionsCache.delete(cleanSid);
  }
  const remoteRaw = await fbGet(`revoked_sessions/${cleanSid}`).catch(() => null);
  const remoteExp = readOwnedExpiryMs(remoteRaw);
  if (remoteExp > 0) {
    revokedSessionsCache.set(cleanSid, remoteExp);
    return true;
  }
  return false;
}
function pruneUsedScanNonces(now) {
  if (usedScanNonces.size >= 200) {
    for (const [nonce, exp] of usedScanNonces.entries()) {
      if (now > exp) {
        usedScanNonces.delete(nonce);
        checkinGrantPinFailures.delete(nonce);
      }
    }
  }
  if (revokedSessionsCache.size >= 200) {
    for (const [sid, exp] of revokedSessionsCache.entries()) {
      if (now > exp) {
        revokedSessionsCache.delete(sid);
      }
    }
  }
  if (now - lastDbMaintenanceAt > 10 * 60 * 1e3) {
    lastDbMaintenanceAt = now;
    const todayPrefix = `${getSessionDateId()}_`;
    void (async () => {
      try {
        const [noncesObj, pinsObj, revokedObj] = await Promise.all([
          fbGet("used_qr_nonces"),
          fbGet("classroom_pins"),
          fbGet("revoked_sessions")
        ]);
        if (noncesObj && typeof noncesObj === "object") {
          const expiredPatch = {};
          for (const [k, rawVal] of Object.entries(noncesObj)) {
            const exp = readOwnedExpiryMs(rawVal);
            if (exp > 0 && now > exp) {
              expiredPatch[k] = null;
            }
          }
          if (Object.keys(expiredPatch).length > 0) {
            await fbPatch("used_qr_nonces", expiredPatch).catch(() => {
            });
          }
        }
        if (pinsObj && typeof pinsObj === "object") {
          const oldPinPatch = {};
          for (const k of Object.keys(pinsObj)) {
            if (/^\d{4}-\d{2}-\d{2}_/.test(k) && !k.startsWith(todayPrefix)) {
              oldPinPatch[k] = null;
              activePinCache.delete(k);
            }
          }
          if (Object.keys(oldPinPatch).length > 0) {
            await fbPatch("classroom_pins", oldPinPatch).catch(() => {
            });
          }
        }
        if (revokedObj && typeof revokedObj === "object") {
          const expiredRevoked = {};
          for (const [k, rawVal] of Object.entries(revokedObj)) {
            const exp = readOwnedExpiryMs(rawVal);
            if (exp > 0 && now > exp) {
              expiredRevoked[k] = null;
              revokedSessionsCache.delete(k);
            }
          }
          if (Object.keys(expiredRevoked).length > 0) {
            await fbPatch("revoked_sessions", expiredRevoked).catch(() => {
            });
          }
        }
      } catch {
      }
    })();
  }
}
function generateClassroomPin() {
  return String(crypto.randomInt(1e3, 1e4));
}
function buildCourseSessionSegment(params) {
  const course = params.matchedCourse || null;
  if (course) {
    const baseKey = toCourseKey(course.courseName);
    return course.id && course.id !== baseKey ? sanitizeCoursePath(course.id) : sanitizeCoursePath(course.courseName);
  }
  const cleanId = String(params.courseId || "").trim();
  if (cleanId) {
    return sanitizeCoursePath(cleanId);
  }
  const cleanName = String(params.courseName || "").trim();
  return cleanName ? sanitizeCoursePath(cleanName) : "";
}
function buildPinSessionKey(params) {
  const seg = buildCourseSessionSegment(params) || sanitizeCoursePath("General Session");
  return toFirebaseKey(`${getSessionDateId()}_${seg}`);
}
function buildLiveSessionPath(params) {
  const seg = buildCourseSessionSegment(params);
  return seg ? `${getSessionDateId()}_${seg}` : getSessionDateId();
}
async function readPinConfig(sessionKey) {
  const cached = activePinCache.get(sessionKey);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < PIN_CACHE_TTL_MS) {
    return cached.config;
  }
  try {
    const remote = await fbGet(`classroom_pins/${sessionKey}`);
    if (remote && typeof remote === "object" && typeof remote.pin === "string") {
      activePinCache.set(sessionKey, { config: remote, fetchedAt: now });
      return remote;
    }
  } catch {
  }
  return cached?.config || null;
}
async function getOrUpdatePinConfig(params) {
  const existing = await readPinConfig(params.sessionKey);
  const now = Date.now();
  const nextEnabled = params.requirePin !== void 0 ? Boolean(params.requirePin) : existing ? existing.enabled : true;
  const needNewPin = Boolean(params.rotatePin) || !existing || !/^\d{4}$/.test(existing.pin);
  const nextOwnerId = String(params.ownerId || existing?.ownerId || "").trim() || "admin";
  if (!existing || nextEnabled !== existing.enabled || needNewPin || !existing.ownerId) {
    const nextConfig = {
      enabled: nextEnabled,
      pin: needNewPin ? generateClassroomPin() : existing.pin,
      courseName: params.courseName,
      week: params.week,
      ownerId: nextOwnerId,
      updatedAt: now,
      updatedBy: params.updatedBy || existing?.updatedBy
    };
    activePinCache.set(params.sessionKey, { config: nextConfig, fetchedAt: now });
    await fbPut(`classroom_pins/${params.sessionKey}`, nextConfig).catch(() => {
    });
    return nextConfig;
  }
  return existing;
}
async function signQrToken(payload) {
  const secret = await getAuthSecret();
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`qr:${encoded}`).digest("base64url");
  return `${encoded}.${sig}`;
}
async function verifyQrToken(token) {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac("sha256", secret).update(`qr:${encoded}`).digest("base64url");
  if (!timingSafeStringEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || parsed.v !== 1 || !parsed.iat || !parsed.exp || !parsed.sessionKey) return null;
    return parsed;
  } catch {
    return null;
  }
}
async function signCheckinGrant(payload) {
  const secret = await getAuthSecret();
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`grant:${encoded}`).digest("base64url");
  return `${encoded}.${sig}`;
}
async function verifyCheckinGrant(token) {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac("sha256", secret).update(`grant:${encoded}`).digest("base64url");
  if (!timingSafeStringEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || parsed.v !== 1 || !parsed.nonce || !parsed.exp || !parsed.sessionKey) return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}
function sanitizeUser(user) {
  const rest = { ...user };
  delete rest.password;
  delete rest.passwordHash;
  delete rest.activationPin;
  delete rest.activationPinHash;
  delete rest.activationToken;
  delete rest.resetPinHash;
  delete rest.sessionsRevokedBefore;
  return {
    ...rest,
    role: rest.username?.toLowerCase() === "admin" ? "admin" : rest.role || "lecturer",
    status: rest.status || "active",
    email: rest.email || "",
    createdAt: rest.createdAt || 0
  };
}
function normalizeCourse(raw) {
  return {
    ...raw,
    selectedWeek: raw.selectedWeek || "W1",
    students: Array.isArray(raw.students) ? raw.students : [],
    sharedWith: Array.isArray(raw.sharedWith) ? raw.sharedWith : []
  };
}
function normalizeStudentsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = /* @__PURE__ */ new Set();
  const normalized = [];
  for (const item of rawList) {
    const rec = item;
    const id = String(rec?.id || "").trim().toUpperCase();
    const name = String(rec?.name || "").trim().toUpperCase();
    if (id && name && !seen.has(id)) {
      seen.add(id);
      normalized.push({ id, name });
    }
  }
  return normalized;
}
function areStudentRostersEqual(a = [], b = []) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (String(sa?.id || "").trim().toUpperCase() !== String(sb?.id || "").trim().toUpperCase() || String(sa?.name || "").trim().toUpperCase() !== String(sb?.name || "").trim().toUpperCase()) {
      return false;
    }
  }
  return true;
}
function canAccessCourse(course, auth) {
  if (auth.role === "admin") return true;
  if (course.ownerId && course.ownerId === auth.uid) return true;
  if (!course.ownerId && course.createdBy && course.createdBy.toLowerCase() === auth.username.toLowerCase()) {
    return true;
  }
  if (Array.isArray(course.sharedWith) && (course.sharedWith.includes(auth.uid) || course.sharedWith.some((entry) => entry.toLowerCase() === auth.username.toLowerCase()))) {
    return true;
  }
  return false;
}
function findCoursesMatching(coursesObj, params) {
  if (!coursesObj || typeof coursesObj !== "object") return [];
  const allCourses = Object.values(coursesObj).filter((c) => Boolean(c && c.id && c.courseName)).map(normalizeCourse);
  const cleanId = String(params.courseId || "").trim();
  if (cleanId) {
    const byId = allCourses.find((c) => c.id === cleanId);
    if (byId) return [byId];
  }
  const cleanName = String(params.courseName || "").trim();
  if (cleanName) {
    return allCourses.filter((c) => isSameCourse(c, cleanName));
  }
  return [];
}
function resolveCourseAccess(params) {
  const matches = findCoursesMatching(params.coursesObj, {
    courseId: params.courseId,
    courseName: params.courseName
  });
  if (matches.length === 0) {
    return { allowed: params.auth.role === "admin", course: null };
  }
  const accessible = matches.find((c) => canAccessCourse(c, params.auth)) || null;
  if (!accessible) {
    return { allowed: false, course: matches[0] };
  }
  return { allowed: true, course: accessible };
}
function isDirectOwnerOrShared(course, auth) {
  if (course.ownerId && course.ownerId === auth.uid) return true;
  if (!course.ownerId && course.createdBy && course.createdBy.toLowerCase() === auth.username.toLowerCase()) {
    return true;
  }
  if (!course.ownerId && !course.createdBy && auth.role === "admin") {
    return true;
  }
  if (Array.isArray(course.sharedWith) && (course.sharedWith.includes(auth.uid) || course.sharedWith.some((entry) => entry.toLowerCase() === auth.username.toLowerCase()))) {
    return true;
  }
  return false;
}
function sanitizeSharedWithIds(rawIds, allUsers, excludeOwnerId) {
  if (!Array.isArray(rawIds)) return [];
  const validIds = new Set(allUsers.filter((u) => u && u.id && (u.status || "active") === "active").map((u) => u.id));
  const seen = /* @__PURE__ */ new Set();
  const cleaned = [];
  for (const item of rawIds) {
    const id = String(item || "").trim();
    if (!id || id === excludeOwnerId || !validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
  }
  return cleaned;
}
function parseOwnerTokens(rawOwner) {
  return String(rawOwner || "").split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
}
function resolveSheetTabOwner(rawOwner, ownerExplicit, allUsers) {
  const tokens = parseOwnerTokens(rawOwner);
  if (tokens.length === 0) {
    return { recognized: false, tokens: [], matchedUsers: [], displayLabel: "" };
  }
  const matchedUsers = [];
  const seenIds = /* @__PURE__ */ new Set();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const user = allUsers.find(
      (u) => u.username?.trim().toLowerCase() === lower || u.email && u.email.trim().toLowerCase() === lower
    );
    if (user && !seenIds.has(user.id)) {
      seenIds.add(user.id);
      matchedUsers.push(user);
    }
  }
  const looksLikeEmail = tokens.some((t) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t));
  const recognized = ownerExplicit || matchedUsers.length > 0 || looksLikeEmail;
  const displayLabel = matchedUsers.length > 0 ? matchedUsers.map((u) => u.username).join(", ") : tokens.join(", ");
  return { recognized, tokens, matchedUsers, displayLabel };
}
function doesAuthMatchSheetOwner(tokens, auth, authUser) {
  const authUsername = auth.username.trim().toLowerCase();
  const authEmail = (authUser?.email || "").trim().toLowerCase();
  return tokens.some((token) => {
    const lower = token.toLowerCase();
    return lower === authUsername || authEmail !== "" && lower === authEmail;
  });
}
function getDeviceLabel(ua) {
  let os = "Desktop";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";
  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";
  return `${browser} \u2022 ${os}`;
}
function sanitizePublicAppUrl(_rawUrl, req) {
  const configuredPublic = normalizeEnvString(process.env.PUBLIC_APP_URL);
  if (configuredPublic && /^https?:\/\//i.test(configuredPublic)) {
    return configuredPublic.split("?")[0].split("#")[0].replace(/\/?$/, "/");
  }
  const protoHeader = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const safeProto = /^https?$/i.test(protoHeader) ? protoHeader.toLowerCase() : "https";
  const hostHeader = String(req.headers["x-forwarded-host"] || req.get("host") || "localhost:3000").split(",")[0].trim();
  const cleanHost = /^[A-Za-z0-9.:-]+$/.test(hostHeader) ? hostHeader : "localhost:3000";
  return `${safeProto}://${cleanHost}/`.replace(/^https:\/\/ais-dev-/i, "https://ais-pre-");
}
async function ensureAdminUserExists() {
  const existing = await fbGet("app_users/admin");
  if (existing && existing.id) {
    if (!existing.passwordHash) {
      if (typeof existing.password === "string" && existing.password.length > 0) {
        const hash = hashPassword(existing.password);
        await fbPatch("app_users/admin", {
          passwordHash: hash,
          password: null,
          role: "admin",
          status: "active",
          ownerId: "admin"
        });
        return { ...existing, passwordHash: hash, role: "admin", status: "active", ownerId: "admin" };
      }
      if (HAS_CUSTOM_ADMIN_DEFAULT_PASSWORD) {
        const hash = hashPassword(ENV_ADMIN_DEFAULT_PASSWORD);
        await fbPatch("app_users/admin", {
          passwordHash: hash,
          password: null,
          role: "admin",
          status: "active",
          ownerId: "admin"
        });
        return { ...existing, passwordHash: hash, role: "admin", status: "active", ownerId: "admin" };
      }
      return null;
    }
    const patchAdmin = {};
    if (existing.password) patchAdmin.password = null;
    if (!existing.ownerId) patchAdmin.ownerId = "admin";
    if (Object.keys(patchAdmin).length > 0) {
      await fbPatch("app_users/admin", patchAdmin).catch(() => {
      });
    }
    return { ...existing, ownerId: existing.ownerId || "admin" };
  }
  if (!HAS_CUSTOM_ADMIN_DEFAULT_PASSWORD) {
    return null;
  }
  const adminUser = {
    id: "admin",
    ownerId: "admin",
    username: "admin",
    email: "",
    passwordHash: hashPassword(ENV_ADMIN_DEFAULT_PASSWORD),
    role: "admin",
    status: "active",
    createdAt: 0
  };
  await fbPut("app_users/admin", adminUser);
  return adminUser;
}
async function getAppConfig() {
  const cfg = await fbGet("app_config") || {};
  const scriptUrl = typeof cfg.script_url === "string" && cfg.script_url.trim().startsWith("https://script.google.com/") ? cfg.script_url.trim() : CONFIGURED_DEFAULT_SCRIPT_URL;
  const envSecret = (process.env.APPS_SCRIPT_SECRET || process.env.GOOGLE_SCRIPT_SECRET || "").trim();
  const dbSecret = typeof cfg.script_secret === "string" ? cfg.script_secret.trim() : "";
  const scriptSecret = envSecret || dbSecret;
  const integrationType = cfg.integration_type === "google_sheets" || cfg.integration_type === "airtable" || cfg.integration_type === "firebase" ? cfg.integration_type : "google_sheets";
  const adminEmail = typeof cfg.admin_email === "string" ? cfg.admin_email.trim() : "";
  const envAirtableToken = normalizeEnvString(process.env.AIRTABLE_TOKEN);
  const dbAirtableToken = typeof cfg.airtable_token === "string" ? cfg.airtable_token.trim() : "";
  const airtableToken = envAirtableToken || dbAirtableToken;
  const envAirtableBaseId = normalizeEnvString(process.env.AIRTABLE_BASE_ID);
  const dbAirtableBaseId = typeof cfg.airtable_base_id === "string" ? cfg.airtable_base_id.trim() : "";
  const airtableBaseId = envAirtableBaseId || dbAirtableBaseId;
  const envAirtableTableName = normalizeEnvString(process.env.AIRTABLE_TABLE_NAME);
  const dbAirtableTableName = typeof cfg.airtable_table_name === "string" ? cfg.airtable_table_name.trim() : "";
  const airtableTableName = envAirtableTableName || dbAirtableTableName || "Attendance";
  const knownStudentsV2 = Array.isArray(cfg.known_students_v2) ? cfg.known_students_v2 : PRE_REGISTERED_STUDENTS;
  return {
    scriptUrl,
    scriptSecret,
    scriptSecretFromEnv: Boolean(envSecret),
    integrationType,
    adminEmail,
    airtableToken,
    airtableFromEnv: Boolean(envAirtableToken),
    airtableBaseId,
    airtableTableName,
    knownStudentsV2
  };
}
function buildGoogleScriptUrl(scriptUrl, queryParams, scriptSecret) {
  const url = new URL(scriptUrl.trim());
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== void 0 && v !== "") {
      url.searchParams.set(k, v);
    }
  }
  const cleanSecret = (scriptSecret || "").trim();
  if (cleanSecret) {
    url.searchParams.set("key", cleanSecret);
  }
  return url.toString();
}
function formatCloudPayload(r, fallbackWeek = "W1") {
  const targetWeek = r.week || fallbackWeek || "W1";
  return {
    "Student ID": r.studentId,
    Name: r.name,
    "Course Name": r.courseName || "General Session",
    Week: targetWeek,
    Status: r.status,
    "[Course Name Here]": r.courseName || "General Session",
    "[Date Here 1]": formatDateDDMMYYYY(r.timestamp),
    "[Status Here]": r.status,
    [targetWeek]: r.status,
    Reason: r.absenceReason || "",
    Timestamp: new Date(r.timestamp).toISOString()
  };
}
function toAttendanceHistoryKey(rec) {
  return toFirebaseKey(`${normalizeStudentId(rec.studentId || "")}__${rec.timestamp}`);
}
async function readAttendanceHistoryEntries() {
  const histRaw = await fbGet("attendance_history");
  if (!histRaw) return [];
  const entries = Array.isArray(histRaw) ? histRaw.map((record, idx) => [String(idx), record]) : typeof histRaw === "object" ? Object.entries(histRaw) : [];
  return entries.filter((entry) => Boolean(entry[1] && entry[1].studentId && entry[1].timestamp)).map(([key, record]) => ({ key, record }));
}
async function upsertAttendanceHistory(incoming, fallbackOwnerId = "admin") {
  if (!Array.isArray(incoming) || incoming.length === 0) return;
  const patchMap = {};
  for (const rec of incoming) {
    if (!rec || !rec.studentId || !rec.timestamp) continue;
    patchMap[toAttendanceHistoryKey(rec)] = {
      ...rec,
      ownerId: rec.ownerId || fallbackOwnerId || "admin"
    };
  }
  if (Object.keys(patchMap).length === 0) return;
  await fbPatch("attendance_history", patchMap).catch(() => {
  });
}
async function postToGoogleScript(scriptUrl, bodyPayload, scriptSecret) {
  const cleanUrl = scriptUrl.trim();
  if (!isConfiguredScriptUrl(cleanUrl)) {
    return {
      ok: false,
      error: "Google Apps Script /exec URL is not configured or points to a /dev test URL."
    };
  }
  try {
    let effectiveSecret = (scriptSecret ?? "").trim();
    if (scriptSecret === void 0) {
      const envSecret = (process.env.APPS_SCRIPT_SECRET || process.env.GOOGLE_SCRIPT_SECRET || "").trim();
      if (envSecret) {
        effectiveSecret = envSecret;
      } else {
        const dbSecret = await fbGet("app_config/script_secret").catch(() => null);
        effectiveSecret = typeof dbSecret === "string" ? dbSecret.trim() : "";
      }
    }
    const targetUrl = buildGoogleScriptUrl(cleanUrl, {}, effectiveSecret);
    const res = await fetch(targetUrl, {
      method: "POST",
      redirect: "follow",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(bodyPayload)
    });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith("<")) {
      return {
        ok: false,
        error: `Apps Script returned HTTP ${res.status} or HTML instead of JSON. Check Web App access = Anyone.`
      };
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.success === false && typeof parsed.error === "string") {
        return { ok: false, json: parsed, error: parsed.error };
      }
      return { ok: true, json: parsed };
    } catch {
      return { ok: true };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to reach Google Apps Script URL."
    };
  }
}
async function syncRecordsToAirtable(cfg, records, fallbackWeek = "W1") {
  const cleanToken = cfg.airtableToken.trim();
  const cleanBase = cfg.airtableBaseId.trim();
  const cleanTable = cfg.airtableTableName.trim() || "Attendance";
  if (!cleanToken || !cleanBase) {
    return { ok: false, error: "Airtable Personal Access Token and Base ID are not configured." };
  }
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(cleanBase)) {
    return { ok: false, error: "Invalid Airtable Base ID." };
  }
  try {
    for (let idx = 0; idx < records.length; idx += 10) {
      const chunk = records.slice(idx, idx + 10);
      const airtableRecords = chunk.map((r) => ({
        fields: formatCloudPayload(r, r.week || fallbackWeek)
      }));
      const res = await fetch(
        `https://api.airtable.com/v0/${encodeURIComponent(cleanBase)}/${encodeURIComponent(cleanTable)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cleanToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ records: airtableRecords })
        }
      );
      if (!res.ok) {
        return { ok: false, error: `Airtable returned HTTP ${res.status}.` };
      }
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to reach Airtable API."
    };
  }
}
function createRateLimiter(options) {
  const hits = /* @__PURE__ */ new Map();
  return (req, res, next) => {
    if (options.skip?.(req)) {
      next();
      return;
    }
    const now = Date.now();
    const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const ip = fwd || req.ip || req.socket?.remoteAddress || "unknown";
    const suffix = options.keySuffix ? options.keySuffix(req) : ip;
    if (!suffix) {
      next();
      return;
    }
    const key = `${options.keyPrefix}:${suffix}`;
    const cutoff = now - options.windowMs;
    const recent = (hits.get(key) || []).filter((ts) => ts > cutoff);
    if (recent.length >= options.max) {
      hits.set(key, recent);
      res.status(429).json({
        success: false,
        code: "RATE_LIMITED",
        message: "Too many requests. Please wait a few moments and try again.",
        error: "Too many requests. Please wait a few moments and try again."
      });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 4e3) {
      for (const [entryKey, timestamps] of hits.entries()) {
        if (!timestamps.some((ts) => ts > cutoff)) {
          hits.delete(entryKey);
        }
      }
    }
    next();
  };
}
function escapeHtml(raw) {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function getEmailDeliveryStatus(scriptUrl) {
  const resendKey = (process.env.RESEND_API_KEY || "").trim();
  const smtpUrl = (process.env.SMTP_URL || "").trim();
  const smtpHost = (process.env.SMTP_HOST || "").trim();
  const smtpUser = (process.env.SMTP_USER || "").trim();
  const smtpPass = (process.env.SMTP_PASS || "").trim();
  const emailFrom = (process.env.EMAIL_FROM || "").trim();
  if (resendKey) {
    return {
      provider: "resend",
      label: "Built-in Resend API",
      configured: true,
      fromAddress: emailFrom || "Smart Attendance <onboarding@resend.dev>"
    };
  }
  if (smtpUrl || smtpHost && smtpUser && smtpPass) {
    return {
      provider: "smtp",
      label: "Built-in SMTP Server",
      configured: true,
      fromAddress: emailFrom || (smtpUser ? `Smart Attendance <${smtpUser}>` : "Smart Attendance")
    };
  }
  const cleanScript = (scriptUrl || "").trim();
  if (isConfiguredScriptUrl(cleanScript)) {
    return {
      provider: "apps_script",
      label: "Google Apps Script (MailApp)",
      configured: true
    };
  }
  return {
    provider: "none",
    label: "Not Configured",
    configured: false
  };
}
async function sendDirectEmail(params) {
  const recipient = params.to.trim();
  if (!recipient) {
    return { ok: false, provider: "none", error: "Recipient email address is empty." };
  }
  const resendKey = (process.env.RESEND_API_KEY || "").trim();
  const emailFrom = (process.env.EMAIL_FROM || "").trim();
  if (resendKey) {
    const fromAddr = emailFrom || "Smart Attendance <onboarding@resend.dev>";
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: fromAddr,
          to: [recipient],
          subject: params.subject,
          text: params.text,
          html: params.html
        })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          provider: "resend",
          error: body?.message || body?.error?.message || `Resend API error (${res.status})`
        };
      }
      return { ok: true, provider: "resend" };
    } catch (err) {
      return {
        ok: false,
        provider: "resend",
        error: err instanceof Error ? err.message : "Failed to reach Resend API."
      };
    }
  }
  const smtpUrl = (process.env.SMTP_URL || "").trim();
  const smtpHost = (process.env.SMTP_HOST || "").trim();
  const smtpUser = (process.env.SMTP_USER || "").trim();
  const smtpPass = (process.env.SMTP_PASS || "").trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpSecure = String(process.env.SMTP_SECURE || "").toLowerCase() === "true" || smtpPort === 465;
  if (smtpUrl || smtpHost && smtpUser && smtpPass) {
    const fromAddr = emailFrom || (smtpUser ? `Smart Attendance <${smtpUser}>` : "no-reply@localhost");
    try {
      const transporter = smtpUrl ? nodemailer.createTransport(smtpUrl) : nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        auth: { user: smtpUser, pass: smtpPass }
      });
      await transporter.sendMail({
        from: fromAddr,
        to: recipient,
        subject: params.subject,
        text: params.text,
        html: params.html
      });
      return { ok: true, provider: "smtp" };
    } catch (err) {
      return {
        ok: false,
        provider: "smtp",
        error: err instanceof Error ? err.message : "SMTP delivery failed."
      };
    }
  }
  return { ok: false, provider: "none", error: "No built-in email provider configured." };
}
async function dispatchSignupApprovalEmails(params) {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  if (status.provider === "resend" || status.provider === "smtp") {
    const safeUser = escapeHtml(params.username);
    const safeEmail = escapeHtml(params.toEmail);
    let adminEmailSent = false;
    if (params.cfg.adminEmail) {
      const adminRes = await sendDirectEmail({
        to: params.cfg.adminEmail,
        subject: `[Smart Attendance] Approval Needed: New User Signup (${params.username})`,
        text: `A new user signed up on the Smart QR Attendance System and is waiting for Admin approval.

Username: ${params.username}
Email: ${params.toEmail}
Status: Pending Admin Approval

Open the Admin Control Center -> Users tab to approve and activate this account.
`,
        html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;"><h3 style="color:#111827;margin:0 0 8px;">New User Signup \u2014 Approval Needed</h3><p style="color:#374151;font-size:14px;"><strong>Username:</strong> ${safeUser}<br/><strong>Email:</strong> ${safeEmail}<br/><strong>Status:</strong> Pending Admin Approval</p><p style="color:#6b7280;font-size:12px;">Open the Admin Control Center &rarr; Users tab in Smart Attendance to approve and activate this account.</p></div>`
      }).catch(() => ({ ok: false, provider: status.provider, error: "Failed to notify admin" }));
      adminEmailSent = Boolean(adminRes.ok);
    }
    const userRes = await sendDirectEmail({
      to: params.toEmail,
      subject: "Smart Attendance Registration Received (Pending Admin Approval)",
      text: `Hello ${params.username},

Thank you for signing up for the Smart QR Attendance System.

Your account has been created and is waiting for Administrator approval before it can be used.
You will receive another confirmation email once the Administrator approves and activates your account.
`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;"><h2 style="color:#111827;margin:0 0 10px;">Registration Pending Approval</h2><p style="color:#4b5563;font-size:14px;">Hello <strong>${safeUser}</strong>,</p><p style="color:#4b5563;font-size:14px;">Thank you for signing up for the Smart QR Attendance System. Your account is currently <strong>pending Administrator approval</strong> and cannot be used until it is approved.</p><p style="color:#6b7280;font-size:12px;">You will receive a confirmation email once the Administrator activates your account.</p></div>`
    }).catch(() => ({ ok: false, provider: status.provider, error: "Failed to notify user" }));
    return {
      emailSent: Boolean(userRes.ok || adminEmailSent),
      provider: status.provider,
      error: userRes.error || (!adminEmailSent ? "Could not deliver signup approval emails." : void 0)
    };
  }
  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: "SEND_ACTIVATION_EMAIL",
    toEmail: params.toEmail,
    username: params.username,
    activationUrl: "",
    expiresAtText: "",
    adminEmail: params.cfg.adminEmail
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok ? typeof emailRes.json?.error === "string" ? emailRes.json.error : emailRes.error || "Apps Script email failed." : void 0
  };
}
async function dispatchDeleteRequestEmail(params) {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  if (status.provider === "resend" || status.provider === "smtp") {
    const targetAdmin = params.cfg.adminEmail || (process.env.EMAIL_FROM || "").trim() || (process.env.SMTP_USER || "").trim();
    if (!targetAdmin) {
      return { emailSent: false, provider: status.provider, error: "Admin notification email address is not set." };
    }
    const safeUser = escapeHtml(params.username);
    const safeEmail = escapeHtml(params.userEmail || "N/A");
    const safeReason = escapeHtml(params.reason);
    const res = await sendDirectEmail({
      to: targetAdmin,
      subject: `[Smart Attendance] Account Deletion Request: ${params.username}`,
      text: `A user submitted an account deletion request from the Smart QR Attendance app.

Username: ${params.username}
Email: ${params.userEmail}
Reason: ${params.reason}

Open the Admin Control Center to review and remove this account.`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;"><h3 style="color:#991b1b;margin:0 0 8px;">Account Deletion Request</h3><p style="color:#374151;font-size:14px;"><strong>Username:</strong> ${safeUser}<br/><strong>Email:</strong> ${safeEmail}<br/><strong>Reason:</strong> ${safeReason}</p><p style="color:#6b7280;font-size:12px;">Open the Admin Control Center in the app to review and remove this account.</p></div>`
    });
    return { emailSent: res.ok, provider: res.provider, error: res.error };
  }
  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: "SEND_DELETE_REQUEST_EMAIL",
    username: params.username,
    userEmail: params.userEmail,
    reason: params.reason,
    adminEmail: params.cfg.adminEmail
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok ? typeof emailRes.json?.error === "string" ? emailRes.json.error : emailRes.error || "Apps Script delete request email failed." : void 0
  };
}
async function dispatchApprovalPinEmail(params) {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  const expiryLine = params.expiresAtText ? `This Activation PIN expires in 24 hours (${params.expiresAtText}).` : "This Activation PIN expires within 24 hours.";
  if (status.provider === "resend" || status.provider === "smtp") {
    const safeUser = escapeHtml(params.username);
    const safePin = escapeHtml(params.pin);
    const safeExpiry = escapeHtml(expiryLine);
    const res = await sendDirectEmail({
      to: params.toEmail,
      subject: "Your Smart Attendance Account Is Approved \u2014 Activation PIN",
      text: `Hello ${params.username},

Good news! Your Smart QR Attendance account has been approved by the Administrator.

Your 6-digit Activation PIN is: ${params.pin}

How to complete activation:
1. Open the Smart Attendance Sign In page and log in with your User Name and Password first.
2. Key in this 6-digit Activation PIN when prompted to complete activation and start using your account.

${expiryLine}
`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;"><h2 style="color:#111827;margin:0 0 10px;">Account Approved \u2014 Activation PIN</h2><p style="color:#4b5563;font-size:14px;">Hello <strong>${safeUser}</strong>,</p><p style="color:#4b5563;font-size:14px;">Your Smart QR Attendance account has been approved by the Administrator. Sign in with your User Name and Password first, then key in this 6-digit Activation PIN when prompted to complete activation and access your account:</p><div style="margin:20px 0;padding:14px 20px;background:#eef2ff;border:2px solid #c7d2fe;border-radius:12px;text-align:center;font-family:monospace;font-size:28px;font-weight:900;letter-spacing:0.25em;color:#3730a3;">${safePin}</div><p style="color:#92400e;background:#fffbeb;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;font-size:12px;font-weight:bold;">${safeExpiry}</p></div>`
    }).catch(() => ({ ok: false, provider: status.provider, error: "Failed to send PIN email" }));
    return {
      emailSent: Boolean(res.ok),
      provider: status.provider,
      error: res.error
    };
  }
  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: "SEND_ACTIVATION_EMAIL",
    toEmail: params.toEmail,
    username: params.username,
    activationPin: params.pin,
    activationUrl: "",
    expiresAtText: params.expiresAtText,
    adminEmail: params.cfg.adminEmail
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok ? typeof emailRes.json?.error === "string" ? emailRes.json.error : emailRes.error || "Apps Script PIN email failed." : void 0
  };
}
async function dispatchPasswordResetPinEmail(params) {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  const expiryLine = params.expiresAtText ? `This Password Reset PIN expires in 15 minutes (${params.expiresAtText}).` : "This Password Reset PIN expires in 15 minutes.";
  if (status.provider === "resend" || status.provider === "smtp") {
    const safeUser = escapeHtml(params.username);
    const safePin = escapeHtml(params.pin);
    const safeExpiry = escapeHtml(expiryLine);
    const res = await sendDirectEmail({
      to: params.toEmail,
      subject: "Smart Attendance \u2014 Password Reset Verification PIN",
      text: `Hello ${params.username},

We received a request to reset your Smart QR Attendance password.

Your 6-digit Password Reset PIN is: ${params.pin}

Enter this PIN along with your new strong password on the Forgot Password screen.

${expiryLine}

If you did not request a password reset, you can safely ignore this email.
`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;"><h2 style="color:#111827;margin:0 0 10px;">Password Reset Verification PIN</h2><p style="color:#4b5563;font-size:14px;">Hello <strong>${safeUser}</strong>,</p><p style="color:#4b5563;font-size:14px;">Use this 6-digit Password Reset PIN on the Smart Attendance Forgot Password screen to set a new password:</p><div style="margin:20px 0;padding:14px 20px;background:#eef2ff;border:2px solid #c7d2fe;border-radius:12px;text-align:center;font-family:monospace;font-size:28px;font-weight:900;letter-spacing:0.25em;color:#3730a3;">${safePin}</div><p style="color:#92400e;background:#fffbeb;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;font-size:12px;font-weight:bold;">${safeExpiry}</p><p style="color:#6b7280;font-size:12px;margin-top:12px;">If you did not request this reset, you can safely ignore this message.</p></div>`
    }).catch(() => ({ ok: false, provider: status.provider, error: "Failed to send password reset PIN email" }));
    return {
      emailSent: Boolean(res.ok),
      provider: status.provider,
      error: res.error
    };
  }
  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: "SEND_PASSWORD_RESET_EMAIL",
    toEmail: params.toEmail,
    username: params.username,
    resetPin: params.pin,
    expiresAtText: params.expiresAtText,
    adminEmail: params.cfg.adminEmail
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok ? typeof emailRes.json?.error === "string" ? emailRes.json.error : emailRes.error || "Apps Script password reset email failed." : void 0
  };
}
async function createUserSystemNotification(params) {
  const cleanUid = String(params.userId || "").trim();
  if (!cleanUid) return null;
  const now = Date.now();
  const notifId = `unotif_${now}_${crypto.randomBytes(3).toString("hex")}`;
  const notif = {
    id: notifId,
    userId: cleanUid,
    ownerId: cleanUid,
    type: params.type,
    title: params.title,
    message: params.message,
    createdAt: now,
    read: false,
    ...params.courseName ? { courseName: params.courseName } : {}
  };
  await fbPut(`user_notifications/${cleanUid}/${notifId}`, notif).catch(() => {
  });
  return notif;
}
async function createAdminAlertNotification(params) {
  const now = Date.now();
  const notifId = `admalert_${now}_${crypto.randomBytes(3).toString("hex")}`;
  const notif = {
    id: notifId,
    ownerId: "admin",
    type: params.type,
    userId: params.userId || "system",
    username: params.username || "System",
    email: params.email || "",
    createdAt: now,
    read: false,
    emailSent: Boolean(params.emailSent),
    message: params.message,
    ...params.reason ? { reason: params.reason } : {},
    ...params.courseName ? { courseName: params.courseName } : {}
  };
  await fbPut(`admin_notifications/${notifId}`, notif).catch(() => {
  });
  return notif;
}
async function createEmailDeliveryFailureAlert(params) {
  const providerLabel = params.provider === "resend" ? "Resend API" : params.provider === "smtp" ? "SMTP" : params.provider === "apps_script" ? "Google Apps Script" : "Unconfigured Provider";
  const targetLabel = params.targetEmail ? ` to ${params.targetEmail}` : "";
  const detail = params.error ? ` \u2014 ${params.error}` : "";
  return createAdminAlertNotification({
    type: "email_delivery_failure",
    userId: params.userId || "system",
    username: params.username || "System",
    email: params.targetEmail || "",
    emailSent: false,
    reason: params.error || `Failed via ${providerLabel}`,
    message: `Email delivery failed (${params.context}${targetLabel}) via ${providerLabel}${detail}`
  });
}
function resolveCourseSharedUserIds(entries, allUsers) {
  if (!Array.isArray(entries)) return [];
  const resolved = [];
  const seen = /* @__PURE__ */ new Set();
  for (const raw of entries) {
    const token = String(raw || "").trim();
    if (!token) continue;
    const matched = allUsers.find(
      (u) => u && u.id && (u.id === token || u.username.toLowerCase() === token.toLowerCase())
    );
    const finalId = matched ? matched.id : token;
    if (!seen.has(finalId)) {
      seen.add(finalId);
      resolved.push(finalId);
    }
  }
  return resolved;
}
async function createActivationNotifications(userRecord, activatedBy) {
  const now = Date.now();
  const suffix = crypto.randomBytes(2).toString("hex");
  const adminNotifId = `activated_${now}_${suffix}`;
  const userNotifId = `user_activated_${now}_${suffix}`;
  const [cfg, existingAdminNotifs] = await Promise.all([
    getAppConfig(),
    fbGet("admin_notifications").catch(() => null)
  ]);
  if (existingAdminNotifs && typeof existingAdminNotifs === "object") {
    await Promise.all(
      Object.values(existingAdminNotifs).filter((n) => n && !n.read && n.type === "user_signup" && n.userId === userRecord.id).map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }).catch(() => {
      }))
    );
  }
  let emailSent = false;
  try {
    const status = getEmailDeliveryStatus(cfg.scriptUrl);
    if (status.provider === "resend" || status.provider === "smtp") {
      const safeUser = escapeHtml(userRecord.username);
      const actorText = activatedBy === "email_pin" ? "with your Activation PIN after Admin approval" : "by the Administrator";
      if (userRecord.email) {
        const userEmailRes = await sendDirectEmail({
          to: userRecord.email,
          subject: "Your Smart Attendance Account Is Now Active",
          text: `Hello ${userRecord.username},

Your lecturer account on the Smart Attendance system is now active (${actorText}).
You can sign in and manage your attendance sessions anytime.
`,
          html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;"><h2 style="color:#065f46;margin:0 0 10px;">Account Activated</h2><p style="color:#374151;font-size:14px;">Hello <strong>${safeUser}</strong>,</p><p style="color:#374151;font-size:14px;">Your Smart Attendance lecturer account is now active and ready to use.</p></div>`
        });
        if (userEmailRes.ok) {
          emailSent = true;
        } else {
          await createEmailDeliveryFailureAlert({
            context: "Account Activated Confirmation Email",
            targetEmail: userRecord.email,
            username: userRecord.username,
            userId: userRecord.id,
            provider: status.provider,
            error: userEmailRes.error || "Failed to send activation confirmation email."
          });
        }
      }
    }
  } catch (err) {
    await createEmailDeliveryFailureAlert({
      context: "Account Activated Confirmation Email",
      targetEmail: userRecord.email,
      username: userRecord.username,
      userId: userRecord.id,
      error: err instanceof Error ? err.message : "Unexpected email transport error."
    }).catch(() => {
    });
  }
  const adminNotification = {
    id: adminNotifId,
    ownerId: "admin",
    type: "account_activated",
    userId: userRecord.id,
    username: userRecord.username,
    email: userRecord.email || "",
    createdAt: now,
    read: false,
    emailSent,
    message: activatedBy === "email_pin" ? `${userRecord.username} (${userRecord.email || "no email"}) entered their Activation PIN and is now active.` : `${userRecord.username} (${userRecord.email || "no email"}) account has been activated by Admin.`
  };
  const userNotification = {
    id: userNotifId,
    userId: userRecord.id,
    ownerId: userRecord.id,
    type: "account_activated",
    title: "Account Activated",
    message: `Your lecturer account (${userRecord.username}) is now active and ready to use.`,
    createdAt: now,
    read: false
  };
  await Promise.all([
    fbPut(`admin_notifications/${adminNotifId}`, adminNotification),
    fbPut(`user_notifications/${userRecord.id}/${userNotifId}`, userNotification)
  ]);
  return { adminNotification, userNotification };
}
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}
function isHttpsRequest(req) {
  const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return Boolean(req.secure || fwdProto === "https");
}
function setSessionCookie(req, res, token) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1e3);
  const base = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly`;
  const cookieValue = isHttpsRequest(req) ? `${base}; Secure; SameSite=None; Partitioned` : `${base}; SameSite=Lax`;
  res.append("Set-Cookie", cookieValue);
}
function clearSessionCookie(req, res) {
  const base = `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly`;
  const cookieValue = isHttpsRequest(req) ? `${base}; Secure; SameSite=None; Partitioned` : `${base}; SameSite=Lax`;
  res.append("Set-Cookie", cookieValue);
}
function isValidCookieMutationRequest(req) {
  const xRequestedWith = String(req.headers["x-requested-with"] || "").trim();
  if (xRequestedWith !== "SmartAttendance") {
    return false;
  }
  const expectedHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
  const origin = String(req.headers.origin || "").trim();
  if (origin) {
    if (origin === "null") return false;
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (expectedHost && originHost !== expectedHost) return false;
    } catch {
      return false;
    }
  } else {
    const referer = String(req.headers.referer || req.headers.referrer || "").trim();
    if (referer) {
      try {
        const refHost = new URL(referer).host.toLowerCase();
        if (expectedHost && refHost !== expectedHost) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}
async function verifySessionTokenWithRecord(token) {
  if (!token) {
    return { auth: void 0, errorStatus: 401, errorMessage: "Authentication required." };
  }
  const payload = await verifySessionToken(token);
  if (!payload || !isValidRouteId(payload.uid) || !payload.sid || !isValidRouteId(payload.sid)) {
    return {
      auth: void 0,
      errorStatus: 401,
      errorMessage: "Session expired or invalid. Please sign in again."
    };
  }
  try {
    const [userRecord, sessionRecord, revoked] = await Promise.all([
      findStoredUserById(payload.uid),
      fbGet(`admin_logins/${payload.sid}`),
      isSessionRevoked(payload.sid)
    ]);
    if (!userRecord || !userRecord.id) {
      return {
        auth: void 0,
        errorStatus: 401,
        errorMessage: "Your account access was removed by the Administrator."
      };
    }
    const effectiveStatus = userRecord.status || "active";
    if (userRecord.role !== "admin" && effectiveStatus !== "active") {
      return {
        auth: void 0,
        errorStatus: 401,
        errorMessage: "Your account is deactivated. Contact the Administrator."
      };
    }
    if (revoked || sessionRecord && sessionRecord.status === "signed_out") {
      return {
        auth: void 0,
        errorStatus: 401,
        errorMessage: "Your session was signed out or revoked."
      };
    }
    if (sessionRecord && sessionRecord.ownerId && sessionRecord.ownerId !== payload.uid) {
      return {
        auth: void 0,
        errorStatus: 401,
        errorMessage: "Session ownership mismatch."
      };
    }
    if (typeof userRecord.sessionsRevokedBefore === "number" && payload.iat < userRecord.sessionsRevokedBefore) {
      return {
        auth: void 0,
        errorStatus: 401,
        errorMessage: "Your session was invalidated after a security update. Please sign in again."
      };
    }
    return {
      auth: {
        ...payload,
        role: userRecord.username.toLowerCase() === "admin" ? "admin" : userRecord.role || payload.role
      },
      userRecord,
      sessionRecord
    };
  } catch {
    return {
      auth: void 0,
      errorStatus: 500,
      errorMessage: "Unable to verify authentication session."
    };
  }
}
async function verifySessionRequest(req) {
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    const res2 = await verifySessionTokenWithRecord(authHeader.slice(7).trim());
    return { ...res2, viaCookie: false };
  }
  const cookies = parseCookies(String(req.headers.cookie || ""));
  const cookieToken = cookies[SESSION_COOKIE_NAME] || "";
  if (!cookieToken) {
    return {
      auth: void 0,
      viaCookie: false,
      errorStatus: 401,
      errorMessage: "Authentication required."
    };
  }
  const res = await verifySessionTokenWithRecord(cookieToken);
  return { ...res, viaCookie: true };
}
async function requireAuth(req, res, next) {
  const verified = await verifySessionRequest(req);
  if (verified.errorStatus || !verified.auth) {
    if (verified.viaCookie && verified.errorStatus === 401) {
      clearSessionCookie(req, res);
    }
    res.status(verified.errorStatus || 401).json({ error: verified.errorMessage || "Authentication required." });
    return;
  }
  if (verified.viaCookie && !["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase()) && !isValidCookieMutationRequest(req)) {
    res.status(403).json({ error: "Cross-origin cookie request blocked." });
    return;
  }
  req.auth = verified.auth;
  next();
}
function requireAdmin(req, res, next) {
  if (!req.auth || req.auth.role !== "admin") {
    res.status(403).json({ error: "Administrator privileges required." });
    return;
  }
  next();
}
async function resolveRosterForCourse(params) {
  const cleanCourse = (params.courseName || "").trim();
  const cleanId = (params.courseId || "").trim();
  const cfg = await getAppConfig();
  const coursesObj = await fbGet("courses");
  const allCourses = coursesObj && typeof coursesObj === "object" ? Object.values(coursesObj).filter((c) => Boolean(c && c.id && c.courseName)).map(normalizeCourse) : [];
  const matchedById = cleanId ? allCourses.find((c) => c.id === cleanId) || null : null;
  const effectiveCourseName = matchedById?.sheetName || matchedById?.courseName || cleanCourse;
  const hasOtherCourseWithSameName = Boolean(
    matchedById && allCourses.some((c) => c.id !== matchedById.id && isSameCourse(c, matchedById.courseName))
  );
  const skipSharedSheetLookup = Boolean(
    matchedById && !matchedById.sheetName && hasOtherCourseWithSameName
  );
  if (skipSharedSheetLookup && matchedById) {
    return Array.isArray(matchedById.students) ? matchedById.students : [];
  }
  let sheetTabMatched = false;
  if (cfg.integrationType === "google_sheets" && isConfiguredScriptUrl(cfg.scriptUrl)) {
    try {
      const sheetUrl = buildGoogleScriptUrl(
        cfg.scriptUrl,
        {
          action: "getCourse",
          course: effectiveCourseName || void 0,
          t: String(Date.now())
        },
        cfg.scriptSecret
      );
      const res = await fetch(sheetUrl, { method: "GET", redirect: "follow" });
      const rawText = await res.text();
      if (res.ok && !rawText.trim().startsWith("<")) {
        const data = JSON.parse(rawText);
        if (data?.success) {
          const sheetsArr = Array.isArray(data.sheets) ? data.sheets : [];
          const targetNorm = normalizeCourseNameKey(effectiveCourseName);
          const matchedTab = targetNorm ? sheetsArr.find((s) => normalizeCourseNameKey(String(s?.courseName || "")) === targetNorm) : void 0;
          if (matchedTab) sheetTabMatched = true;
          const rawStudents = targetNorm && sheetsArr.length > 0 ? matchedTab && Array.isArray(matchedTab.students) ? matchedTab.students : [] : Array.isArray(data.students) ? data.students : [];
          if (rawStudents.length > 0) {
            const normalized = normalizeStudentsList(rawStudents);
            if (normalized.length > 0) return normalized;
          }
          if (matchedTab && Array.isArray(matchedTab.students)) {
            return [];
          }
        }
      }
    } catch {
    }
  }
  if (matchedById) {
    return Array.isArray(matchedById.students) ? matchedById.students : [];
  }
  if (coursesObj && typeof coursesObj === "object") {
    const matches = findCoursesMatching(coursesObj, { courseId: cleanId, courseName: cleanCourse });
    if (matches.length > 0) {
      const preferred = matches.find((c) => Array.isArray(c.students) && c.students.length > 0) || matches[0];
      return Array.isArray(preferred.students) ? preferred.students : [];
    }
  }
  if (sheetTabMatched) {
    return [];
  }
  if (cleanCourse && normalizeCourseNameKey(cleanCourse) !== normalizeCourseNameKey("General Session")) {
    return [];
  }
  return cfg.knownStudentsV2;
}
async function resolveRosterForCourseCached(params) {
  const cleanCourse = normalizeCourseNameKey(String(params.courseName || ""));
  const cleanId = String(params.courseId || "").trim();
  const cacheKey = `${cleanId}|${cleanCourse}`;
  const now = Date.now();
  const cached = courseRosterCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < ROSTER_CACHE_TTL_MS) {
    return cached.students;
  }
  const students = await resolveRosterForCourse(params);
  courseRosterCache.set(cacheKey, { students, fetchedAt: now });
  if (courseRosterCache.size > 200) {
    for (const [k, v] of courseRosterCache.entries()) {
      if (now - v.fetchedAt >= ROSTER_CACHE_TTL_MS) {
        courseRosterCache.delete(k);
      }
    }
  }
  return students;
}
function createApiApp() {
  const app2 = express();
  app2.set("trust proxy", 1);
  app2.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(self), geolocation=(self), microphone=()");
    const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (req.secure || fwdProto === "https") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    const rawReq = req;
    if (req.body !== void 0 && rawReq._body === void 0) {
      rawReq._body = true;
    }
    next();
  });
  app2.use(express.json({ limit: "5mb" }));
  const authLimiter = createRateLimiter({ windowMs: 5 * 60 * 1e3, max: 15, keyPrefix: "auth" });
  const supportLimiter = createRateLimiter({ windowMs: 5 * 60 * 1e3, max: 10, keyPrefix: "support" });
  const qrIpLimiter = createRateLimiter({ windowMs: 60 * 1e3, max: 3e3, keyPrefix: "qr-ip" });
  const qrDeviceLimiter = createRateLimiter({
    windowMs: 60 * 1e3,
    max: 60,
    keyPrefix: "qr-dev",
    skip: (req) => {
      if (String(req.headers.authorization || "").startsWith("Bearer ") || req.body?.kioskMode === true) {
        return true;
      }
      const nonce = typeof req.body?.deviceNonce === "string" ? req.body.deviceNonce.trim() : "";
      return nonce.length < 16;
    },
    keySuffix: (req) => {
      const nonce = typeof req.body?.deviceNonce === "string" ? req.body.deviceNonce.trim() : "";
      return nonce ? crypto.createHash("sha256").update(nonce).digest("hex").slice(0, 24) : "";
    }
  });
  void getAuthSecret().catch(() => {
  });
  void ensureAdminUserExists().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("Could not initialize admin record on boot:", msg);
  });
  app2.get("/api/config/public", async (_req, res) => {
    try {
      const [cfg, adminUser] = await Promise.all([
        getAppConfig(),
        ensureAdminUserExists()
      ]);
      res.json({
        integrationType: cfg.integrationType,
        adminEmailConfigured: Boolean(cfg.adminEmail),
        needsAdminSetup: !adminUser || !adminUser.passwordHash && !adminUser.password
      });
    } catch {
      res.json({
        integrationType: "google_sheets",
        adminEmailConfigured: false,
        needsAdminSetup: false
      });
    }
  });
  app2.get("/api/auth/session", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const verified = await verifySessionRequest(req);
    if (verified.errorStatus || !verified.auth || !verified.userRecord) {
      if (verified.viaCookie && verified.errorStatus === 401) {
        clearSessionCookie(req, res);
      }
      res.json({ authenticated: false });
      return;
    }
    res.json({
      authenticated: true,
      user: sanitizeUser({ ...verified.userRecord, role: verified.auth.role }),
      session: verified.sessionRecord || null
    });
  });
  app2.post("/api/auth/setup-admin", authLimiter, async (req, res) => {
    try {
      const cleanEmail = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ success: false, message: "Please enter a valid admin email address." });
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        res.status(400).json({
          success: false,
          message: passwordCheck.errorMessage || "Password does not meet security requirements."
        });
        return;
      }
      const existing = await fbGet("app_users/admin");
      if (existing && (existing.passwordHash || existing.password)) {
        res.status(409).json({
          success: false,
          message: "Administrator account is already configured. Please sign in normally."
        });
        return;
      }
      const now = Date.now();
      const adminUser = {
        id: "admin",
        ownerId: "admin",
        username: "admin",
        email: cleanEmail || existing?.email || "",
        passwordHash: hashPassword(password),
        role: "admin",
        status: "active",
        createdAt: existing?.createdAt || now,
        lastLoginAt: now
      };
      await fbPut("app_users/admin", adminUser);
      await fbPut("app_config/owner_id", "admin").catch(() => {
      });
      if (cleanEmail) {
        await fbPut("app_config/admin_email", cleanEmail).catch(() => {
        });
      }
      const sessionId = `admin_${now}`;
      const device = getDeviceLabel(String(req.headers["user-agent"] || ""));
      const newSession = {
        id: sessionId,
        ownerId: "admin",
        adminName: "admin",
        email: adminUser.email || "",
        device,
        date: new Date(now).toISOString().slice(0, 10),
        loginTime: now,
        lastActiveTime: now,
        status: "active",
        currentAction: "Dashboard"
      };
      await fbPut(`admin_logins/${sessionId}`, newSession);
      const token = await signSessionToken({
        uid: "admin",
        username: "admin",
        role: "admin",
        sid: sessionId,
        iat: now,
        exp: now + SESSION_TTL_MS
      });
      setSessionCookie(req, res, token);
      res.json({
        success: true,
        token,
        user: sanitizeUser(adminUser),
        session: newSession
      });
    } catch (err) {
      const formatted = formatAuthServerError(err, "Failed to initialize Administrator account.");
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });
  app2.post("/api/auth/login", authLimiter, async (req, res) => {
    try {
      const usernameOrEmail = String(req.body?.usernameOrEmail || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      if (!usernameOrEmail || !password) {
        res.status(400).json({ success: false, message: "Username/Email and Password are required." });
        return;
      }
      await ensureAdminUserExists();
      const usersObj = await fbGet("app_users") || {};
      const allUsers = listStoredUsers(usersObj);
      const matched = allUsers.find(
        (u) => u.username.toLowerCase() === usernameOrEmail || u.email && u.email.toLowerCase() === usernameOrEmail
      );
      if (!matched) {
        res.status(401).json({ success: false, message: "Invalid User Name / Email or Password." });
        return;
      }
      const passwordOk = await verifyAndUpgradeUserPassword(matched, password);
      if (!passwordOk) {
        res.status(401).json({ success: false, message: "Invalid User Name / Email or Password." });
        return;
      }
      const role = matched.username.toLowerCase() === "admin" ? "admin" : matched.role || "lecturer";
      const effectiveStatus = matched.status || "active";
      if (effectiveStatus === "pending" && role !== "admin") {
        res.status(403).json({
          success: false,
          message: "Your account is waiting for Admin approval. An activation PIN will be emailed to you once approved."
        });
        return;
      }
      if (effectiveStatus === "approved_pending_pin" && role !== "admin") {
        const challengeToken = await signPinChallengeToken(matched.id);
        res.status(403).json({
          success: false,
          requiresActivationPin: true,
          username: matched.username,
          challengeToken,
          message: "Your account has been approved! Enter the 6-digit Activation PIN sent to your email to complete activation."
        });
        return;
      }
      if (effectiveStatus !== "active" && role !== "admin") {
        res.status(403).json({
          success: false,
          message: "Your account is currently deactivated. Contact the Administrator."
        });
        return;
      }
      const now = Date.now();
      const sessionId = `${toFirebaseKey(matched.username.toLowerCase())}_${now}`;
      const device = getDeviceLabel(String(req.headers["user-agent"] || ""));
      const newSession = {
        id: sessionId,
        ownerId: matched.id,
        adminName: matched.username,
        email: matched.email || "",
        device,
        date: new Date(now).toISOString().slice(0, 10),
        loginTime: now,
        lastActiveTime: now,
        status: "active",
        currentAction: "Dashboard"
      };
      await Promise.all([
        fbPut(`admin_logins/${sessionId}`, newSession),
        fbPatch(`app_users/${matched.dbKey}`, {
          lastLoginAt: now,
          ownerId: matched.ownerId || matched.id,
          ...matched.status ? {} : { status: "active" },
          ...matched.id ? { id: matched.id } : {}
        })
      ]);
      const token = await signSessionToken({
        uid: matched.id,
        username: matched.username,
        role,
        sid: sessionId,
        iat: now,
        exp: now + SESSION_TTL_MS
      });
      setSessionCookie(req, res, token);
      res.json({
        success: true,
        token,
        user: sanitizeUser({ ...matched, role }),
        session: newSession
      });
    } catch (err) {
      const formatted = formatAuthServerError(err, "Server error during sign in.");
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });
  app2.post("/api/auth/signup", authLimiter, async (req, res) => {
    try {
      const cleanUser = String(req.body?.username || "").trim();
      const cleanEmail = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      if (!cleanUser || !cleanEmail || !password) {
        res.status(400).json({ success: false, message: "All fields are required." });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ success: false, message: "Please enter a valid email address." });
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        res.status(400).json({
          success: false,
          message: passwordCheck.errorMessage || "Password does not meet security requirements."
        });
        return;
      }
      if (cleanUser.toLowerCase() === "admin") {
        res.status(409).json({ success: false, message: 'Username "admin" is reserved.' });
        return;
      }
      await ensureAdminUserExists();
      const usersObj = await fbGet("app_users") || {};
      const latestUsers = listStoredUsers(usersObj);
      if (latestUsers.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
        res.status(409).json({ success: false, message: "Username already exists." });
        return;
      }
      if (latestUsers.some((u) => u.email && u.email.toLowerCase() === cleanEmail)) {
        res.status(409).json({ success: false, message: "Email address is already registered." });
        return;
      }
      const now = Date.now();
      const userId = `${toFirebaseKey(cleanUser.toLowerCase())}_${now.toString(36)}`;
      const newUser = {
        id: userId,
        ownerId: userId,
        username: cleanUser,
        email: cleanEmail,
        passwordHash: hashPassword(password),
        role: "lecturer",
        status: "pending",
        createdAt: now
      };
      await fbPut(`app_users/${userId}`, newUser);
      const cfg = await getAppConfig();
      const signupEmailRes = await dispatchSignupApprovalEmails({
        toEmail: cleanEmail,
        username: cleanUser,
        cfg
      });
      const notifId = `notif_${now}_${crypto.randomBytes(2).toString("hex")}`;
      const notif = {
        id: notifId,
        ownerId: "admin",
        type: "user_signup",
        userId,
        username: cleanUser,
        email: cleanEmail,
        createdAt: now,
        read: false,
        emailSent: signupEmailRes.emailSent,
        message: `${cleanUser} (${cleanEmail}) signed up and is waiting for Admin approval.`
      };
      await fbPut(`admin_notifications/${notifId}`, notif).catch(() => {
      });
      if (!signupEmailRes.emailSent) {
        await createEmailDeliveryFailureAlert({
          context: "New Signup Notification Email",
          targetEmail: cleanEmail,
          username: cleanUser,
          userId,
          provider: signupEmailRes.provider,
          error: signupEmailRes.error
        });
      }
      res.json({
        success: true,
        message: "Account created! Once Admin approves your request, a 6-digit Activation PIN will be emailed to you to complete activation."
      });
    } catch (err) {
      const formatted = formatAuthServerError(err, "Failed to save user registration to cloud.");
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });
  app2.post("/api/auth/activate", authLimiter, async (req, res) => {
    try {
      const lookup = String(req.body?.usernameOrEmail || "").trim().toLowerCase();
      const rawPin = String(req.body?.pin || "").trim().replace(/\D/g, "");
      const challengeToken = String(req.body?.challengeToken || "").trim();
      if (!lookup || rawPin.length !== 6) {
        res.status(400).json({
          success: false,
          message: "Please enter your User Name or Email and the 6-digit Activation PIN."
        });
        return;
      }
      const usersObj = await fbGet("app_users") || {};
      const userRecord = listStoredUsers(usersObj).find(
        (u) => u.username.toLowerCase() === lookup || u.email && u.email.toLowerCase() === lookup
      );
      if (!userRecord || !userRecord.id) {
        res.status(404).json({
          success: false,
          message: "Account not found. Please sign up first or check your username/email."
        });
        return;
      }
      if (userRecord.status === "active") {
        res.json({
          success: true,
          message: `Account "${userRecord.username}" is already active. You can sign in below.`
        });
        return;
      }
      if (userRecord.status === "pending") {
        res.status(403).json({
          success: false,
          message: "Your account is still waiting for Admin approval. You will receive an email with your Activation PIN once approved."
        });
        return;
      }
      if ((userRecord.pinFailedAttempts || 0) >= MAX_PIN_FAILED_ATTEMPTS) {
        res.status(429).json({
          success: false,
          message: "Too many invalid PIN attempts. Ask the Administrator to resend a new Activation PIN."
        });
        return;
      }
      const hasPinHash = Boolean(userRecord.activationPinHash);
      const pinMatches = hasPinHash ? timingSafeStringEqual(hashActivationPin(userRecord.id, rawPin), userRecord.activationPinHash) : Boolean(userRecord.activationPin && timingSafeStringEqual(rawPin, userRecord.activationPin));
      if (!pinMatches) {
        const nextAttempts = (userRecord.pinFailedAttempts || 0) + 1;
        if (nextAttempts >= MAX_PIN_FAILED_ATTEMPTS) {
          await fbPatch(`app_users/${userRecord.dbKey}`, {
            pinFailedAttempts: nextAttempts,
            activationPin: null,
            activationPinHash: null,
            activationExpiresAt: null
          }).catch(() => {
          });
          res.status(429).json({
            success: false,
            message: "Too many invalid PIN attempts. This PIN has been invalidated; ask Admin to resend a new PIN."
          });
          return;
        }
        await fbPatch(`app_users/${userRecord.dbKey}`, {
          pinFailedAttempts: nextAttempts
        }).catch(() => {
        });
        res.status(403).json({
          success: false,
          message: "Invalid Activation PIN. Please check the 6-digit PIN sent to your email."
        });
        return;
      }
      if (userRecord.activationExpiresAt && Date.now() > userRecord.activationExpiresAt) {
        res.status(410).json({
          success: false,
          message: "This Activation PIN has expired. Please ask Admin to resend a new PIN."
        });
        return;
      }
      const now = Date.now();
      const challenge = challengeToken ? await verifyPinChallengeToken(challengeToken) : null;
      const canAutoSignIn = Boolean(challenge && challenge.uid === userRecord.id);
      await fbPatch(`app_users/${userRecord.dbKey}`, {
        status: "active",
        activatedAt: now,
        activationPin: null,
        activationPinHash: null,
        activationExpiresAt: null,
        pinFailedAttempts: null,
        ...canAutoSignIn ? { lastLoginAt: now } : {}
      });
      await createActivationNotifications(userRecord, "email_pin").catch(() => {
      });
      if (canAutoSignIn) {
        const role = userRecord.username.toLowerCase() === "admin" ? "admin" : userRecord.role || "lecturer";
        const sessionId = `${toFirebaseKey(userRecord.username.toLowerCase())}_${now}`;
        const device = getDeviceLabel(String(req.headers["user-agent"] || ""));
        const newSession = {
          id: sessionId,
          ownerId: userRecord.id,
          adminName: userRecord.username,
          email: userRecord.email || "",
          device,
          date: new Date(now).toISOString().slice(0, 10),
          loginTime: now,
          lastActiveTime: now,
          status: "active",
          currentAction: "Dashboard"
        };
        await fbPut(`admin_logins/${sessionId}`, newSession);
        const token = await signSessionToken({
          uid: userRecord.id,
          username: userRecord.username,
          role,
          sid: sessionId,
          iat: now,
          exp: now + SESSION_TTL_MS
        });
        setSessionCookie(req, res, token);
        res.json({
          success: true,
          token,
          user: sanitizeUser({ ...userRecord, status: "active", activatedAt: now, role }),
          session: newSession,
          message: `Account "${userRecord.username}" activated and ready to use!`
        });
        return;
      }
      res.json({
        success: true,
        message: `Account "${userRecord.username}" activated! You can now sign in.`
      });
    } catch (err) {
      const formatted = formatAuthServerError(err, "Server error while verifying activation PIN.");
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });
  app2.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
    try {
      const lookup = String(req.body?.usernameOrEmail || "").trim().toLowerCase();
      if (!lookup) {
        res.status(400).json({
          success: false,
          message: "Please enter your User Name or Email address."
        });
        return;
      }
      const genericMsg = "If an active account matches that username or email, a 6-digit password reset PIN has been sent.";
      await ensureAdminUserExists();
      const [usersObj, cfg] = await Promise.all([
        fbGet("app_users"),
        getAppConfig()
      ]);
      const allUsers = listStoredUsers(usersObj);
      let matched = allUsers.find(
        (u) => u.username.toLowerCase() === lookup || u.email && u.email.toLowerCase() === lookup
      );
      if (!matched && cfg.adminEmail && cfg.adminEmail.toLowerCase() === lookup) {
        matched = allUsers.find((u) => u.username.toLowerCase() === "admin" || u.role === "admin");
      }
      if (!matched || !matched.id) {
        res.json({ success: true, message: genericMsg });
        return;
      }
      const role = matched.username.toLowerCase() === "admin" ? "admin" : matched.role || "lecturer";
      const effectiveStatus = matched.status || "active";
      if (effectiveStatus !== "active" && role !== "admin") {
        res.json({ success: true, message: genericMsg });
        return;
      }
      const now = Date.now();
      if (matched.resetRequestedAt && now - matched.resetRequestedAt < RESET_RESEND_COOLDOWN_MS) {
        res.json({ success: true, message: genericMsg });
        return;
      }
      const targetEmail = (matched.email || (role === "admin" ? cfg.adminEmail : "")).trim();
      if (!targetEmail) {
        await createEmailDeliveryFailureAlert({
          context: "Password Reset Request",
          username: matched.username,
          userId: matched.id,
          error: role === "admin" ? "No email address or Admin Notification Email configured for admin recovery." : "No email address configured on this user account."
        }).catch(() => {
        });
        res.json({ success: true, message: genericMsg });
        return;
      }
      const pin = generateActivationPin();
      const resetExpiresAt = now + RESET_PIN_EXPIRY_MS;
      const expiresAtText = formatDateTimeDDMMYYYY(resetExpiresAt);
      await fbPatch(`app_users/${matched.dbKey}`, {
        resetPinHash: hashResetPin(matched.id, pin),
        resetExpiresAt,
        resetRequestedAt: now,
        resetFailedAttempts: 0
      });
      const emailRes = await dispatchPasswordResetPinEmail({
        toEmail: targetEmail,
        username: matched.username,
        pin,
        expiresAtText,
        cfg
      });
      if (!emailRes.emailSent) {
        await createEmailDeliveryFailureAlert({
          context: "Password Reset PIN Email",
          targetEmail,
          username: matched.username,
          userId: matched.id,
          provider: emailRes.provider,
          error: emailRes.error
        }).catch(() => {
        });
      }
      res.json({ success: true, message: genericMsg });
    } catch (err) {
      const formatted = formatAuthServerError(err, "Server error while requesting password reset.");
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });
  app2.post("/api/auth/reset-password", authLimiter, async (req, res) => {
    try {
      const lookup = String(req.body?.usernameOrEmail || "").trim().toLowerCase();
      const rawPin = String(req.body?.pin || "").trim().replace(/\D/g, "");
      const newPassword = String(req.body?.newPassword || "");
      if (!lookup || rawPin.length !== 6) {
        res.status(400).json({
          success: false,
          message: "Please enter your User Name or Email and the 6-digit Reset PIN."
        });
        return;
      }
      const passwordCheck = validateSignupPassword(newPassword);
      if (!passwordCheck.valid) {
        res.status(400).json({
          success: false,
          message: passwordCheck.errorMessage || "Password does not meet security requirements."
        });
        return;
      }
      await ensureAdminUserExists();
      const [usersObj, cfg] = await Promise.all([
        fbGet("app_users"),
        getAppConfig()
      ]);
      const allUsers = listStoredUsers(usersObj);
      let matched = allUsers.find(
        (u) => u.username.toLowerCase() === lookup || u.email && u.email.toLowerCase() === lookup
      );
      if (!matched && cfg.adminEmail && cfg.adminEmail.toLowerCase() === lookup) {
        matched = allUsers.find((u) => u.username.toLowerCase() === "admin" || u.role === "admin");
      }
      if (!matched || !matched.id) {
        res.status(400).json({
          success: false,
          message: "Invalid or expired Password Reset PIN."
        });
        return;
      }
      const role = matched.username.toLowerCase() === "admin" ? "admin" : matched.role || "lecturer";
      const effectiveStatus = matched.status || "active";
      if (effectiveStatus !== "active" && role !== "admin") {
        res.status(403).json({
          success: false,
          message: "Your account is not active. Contact the Administrator."
        });
        return;
      }
      if ((matched.resetFailedAttempts || 0) >= MAX_RESET_FAILED_ATTEMPTS) {
        res.status(429).json({
          success: false,
          message: "Too many invalid reset PIN attempts. Please request a new reset PIN."
        });
        return;
      }
      if (!matched.resetPinHash) {
        res.status(400).json({
          success: false,
          message: "Invalid or expired Password Reset PIN. Please request a new reset PIN."
        });
        return;
      }
      const now = Date.now();
      if (matched.resetExpiresAt && now > matched.resetExpiresAt) {
        await fbPatch(`app_users/${matched.dbKey}`, {
          resetPinHash: null,
          resetExpiresAt: null,
          resetFailedAttempts: null
        }).catch(() => {
        });
        res.status(410).json({
          success: false,
          message: "This Password Reset PIN has expired. Please request a new PIN."
        });
        return;
      }
      const candidateHash = hashResetPin(matched.id, rawPin);
      if (!timingSafeStringEqual(candidateHash, matched.resetPinHash)) {
        const nextAttempts = (matched.resetFailedAttempts || 0) + 1;
        if (nextAttempts >= MAX_RESET_FAILED_ATTEMPTS) {
          await fbPatch(`app_users/${matched.dbKey}`, {
            resetFailedAttempts: nextAttempts,
            resetPinHash: null,
            resetExpiresAt: null
          }).catch(() => {
          });
          res.status(429).json({
            success: false,
            message: "Too many invalid reset PIN attempts. This PIN has been invalidated; please request a new one."
          });
          return;
        }
        await fbPatch(`app_users/${matched.dbKey}`, {
          resetFailedAttempts: nextAttempts
        }).catch(() => {
        });
        res.status(403).json({
          success: false,
          message: "Invalid Password Reset PIN. Please check the 6-digit PIN sent to your email."
        });
        return;
      }
      await fbPatch(`app_users/${matched.dbKey}`, {
        passwordHash: hashPassword(newPassword),
        password: null,
        resetPinHash: null,
        resetExpiresAt: null,
        resetRequestedAt: null,
        resetFailedAttempts: null,
        sessionsRevokedBefore: now
      });
      const sessionsObj = await fbGet("admin_logins") || {};
      const activeUserSessions = Object.values(sessionsObj).filter(
        (s) => s && isValidRouteId(s.id) && (s.ownerId ? s.ownerId === matched.id : s.adminName?.toLowerCase() === matched.username.toLowerCase()) && s.status !== "signed_out"
      );
      if (activeUserSessions.length > 0) {
        await Promise.all(
          activeUserSessions.flatMap((s) => [
            revokeSessionRecord(s.id, now + SESSION_TTL_MS, matched.id),
            fbPatch(`admin_logins/${s.id}`, {
              status: "signed_out",
              lastActiveTime: now,
              currentAction: "Password Reset"
            }).catch(() => {
            })
          ])
        );
      }
      await createUserSystemNotification({
        userId: matched.id,
        type: "system_update",
        title: "Password Updated",
        message: "Your password was reset via email PIN and all previous active sessions were signed out."
      }).catch(() => {
      });
      res.json({
        success: true,
        message: "Password updated! Please sign in with your new password."
      });
    } catch (err) {
      const formatted = formatAuthServerError(err, "Server error while resetting password.");
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });
  app2.post("/api/auth/delete-request", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const reason = String(req.body?.reason || "Requested via app").trim();
      const requestedLookup = String(req.body?.usernameOrEmail || "").trim().toLowerCase();
      const matched = await findStoredUserById(auth.uid);
      if (!matched || !matched.id || matched.role === "admin" || matched.username.toLowerCase() === "admin") {
        res.status(403).json({
          success: false,
          message: "Only lecturer accounts can submit a deletion request."
        });
        return;
      }
      if (requestedLookup && requestedLookup !== matched.username.toLowerCase() && (!matched.email || requestedLookup !== matched.email.toLowerCase())) {
        res.status(403).json({
          success: false,
          message: "You can only request deletion for your own account."
        });
        return;
      }
      const now = Date.now();
      await fbPatch(`app_users/${matched.dbKey}`, {
        deletionRequestedAt: now,
        deletionReason: reason
      });
      const cfg = await getAppConfig();
      const delEmailRes = await dispatchDeleteRequestEmail({
        username: matched.username,
        userEmail: matched.email || "",
        reason,
        cfg
      });
      const notifId = `delreq_${now}_${crypto.randomBytes(2).toString("hex")}`;
      const notif = {
        id: notifId,
        ownerId: "admin",
        type: "delete_request",
        userId: matched.id,
        username: matched.username,
        email: matched.email || "",
        createdAt: now,
        read: false,
        emailSent: delEmailRes.emailSent,
        reason,
        message: `${matched.username} (${matched.email || "no email"}) requested account deletion: ${reason}`
      };
      await fbPut(`admin_notifications/${notifId}`, notif);
      if (!delEmailRes.emailSent) {
        await createEmailDeliveryFailureAlert({
          context: "Account Deletion Request Email",
          targetEmail: cfg.adminEmail || matched.email || "",
          username: matched.username,
          userId: matched.id,
          provider: delEmailRes.provider,
          error: delEmailRes.error
        });
      }
      res.json({
        success: true,
        message: "Deletion request sent to the Administrator for review."
      });
    } catch {
      res.status(500).json({ success: false, message: "Could not submit deletion request." });
    }
  });
  app2.post("/api/auth/logout", requireAuth, async (req, res) => {
    const sid = req.auth?.sid;
    if (sid) {
      await Promise.all([
        revokeSessionRecord(sid, req.auth?.exp || Date.now() + SESSION_TTL_MS, req.auth?.uid || "admin"),
        fbPatch(`admin_logins/${sid}`, {
          status: "signed_out",
          lastActiveTime: Date.now(),
          currentAction: "Signed Out"
        }).catch(() => {
        })
      ]);
    }
    clearSessionCookie(req, res);
    res.json({ success: true });
  });
  app2.post("/api/auth/heartbeat", requireAuth, async (req, res) => {
    const auth = req.auth;
    if (!auth.sid) {
      res.json({ success: true });
      return;
    }
    const now = Date.now();
    const currentAction = String(req.body?.currentAction || "Dashboard").slice(0, 60);
    await fbPatch(`admin_logins/${auth.sid}`, {
      id: auth.sid,
      ownerId: auth.uid,
      adminName: auth.username,
      device: getDeviceLabel(String(req.headers["user-agent"] || "")),
      date: new Date(now).toISOString().slice(0, 10),
      lastActiveTime: now,
      status: "active",
      currentAction
    }).catch(() => {
    });
    res.json({ success: true });
  });
  app2.get("/api/student/roster", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseName = String(req.query.course || "").trim();
      const courseId = String(req.query.courseId || "").trim();
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (auth.role !== "admin" && !access.allowed) {
        res.status(403).json({ success: false, error: "Access denied for this subject roster." });
        return;
      }
      const students = await resolveRosterForCourse({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || (auth.role === "admin" ? courseId : "")
      });
      res.json({ success: true, students });
    } catch {
      res.status(500).json({ success: false, error: "Failed to load student roster." });
    }
  });
  app2.post("/api/student/lookup-id", qrIpLimiter, qrDeviceLimiter, async (req, res) => {
    try {
      const cleanId = normalizeStudentId(String(req.body?.studentId || ""));
      if (cleanId.length < 2) {
        res.json({ success: true, found: false });
        return;
      }
      const authHeader = String(req.headers.authorization || "");
      let lookupCourseName = String(req.body?.courseName || "General Session").trim();
      let lookupCourseId = String(req.body?.courseId || "").trim();
      if (authHeader.startsWith("Bearer ") || req.body?.kioskMode === true) {
        const verified = await verifySessionRequest(req);
        if (verified.errorStatus || !verified.auth) {
          res.status(verified.errorStatus || 401).json({
            success: false,
            message: verified.errorMessage || "Session expired or revoked."
          });
          return;
        }
        if (verified.viaCookie && !isValidCookieMutationRequest(req)) {
          res.status(403).json({ success: false, message: "Cross-origin cookie request blocked." });
          return;
        }
        const coursesObj = await fbGet("courses") || {};
        const access = resolveCourseAccess({
          coursesObj,
          courseId: lookupCourseId,
          courseName: lookupCourseName,
          auth: verified.auth
        });
        if (verified.auth.role !== "admin" && !access.allowed) {
          res.status(403).json({ success: false, message: "Access denied for this subject." });
          return;
        }
        lookupCourseName = access.course?.courseName || lookupCourseName;
        lookupCourseId = access.course?.id || (verified.auth.role === "admin" ? lookupCourseId : "");
      } else {
        const platformCheck = detectSharedPlatformFromMetadata({
          userAgent: String(req.headers["user-agent"] || ""),
          referer: String(req.headers.referer || req.headers.referrer || "")
        });
        if (platformCheck.blocked) {
          res.status(403).json({
            success: false,
            code: "QR_SHARED_PLATFORM_BLOCKED",
            message: platformCheck.reason || "QR access blocked on shared messaging or social platforms."
          });
          return;
        }
        const checkinToken = String(req.body?.checkinToken || "").trim();
        const verifiedGrant = await verifyCheckinGrant(checkinToken);
        if (!verifiedGrant) {
          res.status(401).json({
            success: false,
            code: "GRANT_EXPIRED",
            message: "QR verification expired. Please scan the live QR code again."
          });
          return;
        }
        const requestDeviceHash = computeClientDeviceHash(
          req.body?.deviceNonce,
          req.headers["user-agent"]
        );
        if (!verifiedGrant.deviceHash || !requestDeviceHash || !timingSafeStringEqual(requestDeviceHash, verifiedGrant.deviceHash)) {
          res.status(403).json({
            success: false,
            code: "QR_DEVICE_MISMATCH",
            message: "Device verification mismatch."
          });
          return;
        }
        const now = Date.now();
        pruneUsedScanNonces(now);
        if (usedScanNonces.has(verifiedGrant.nonce)) {
          res.status(409).json({
            success: false,
            code: "QR_ALREADY_USED",
            message: "This QR scan has already been used."
          });
          return;
        }
        const prevLookups = checkinGrantLookupCounts.get(verifiedGrant.nonce) || 0;
        if (prevLookups >= 25) {
          res.status(429).json({
            success: false,
            code: "RATE_LIMITED",
            message: "Too many ID lookup attempts for this scan."
          });
          return;
        }
        checkinGrantLookupCounts.set(verifiedGrant.nonce, prevLookups + 1);
        lookupCourseName = verifiedGrant.courseName || "General Session";
        lookupCourseId = verifiedGrant.courseId || "";
      }
      const roster = await resolveRosterForCourseCached({
        courseName: lookupCourseName,
        courseId: lookupCourseId
      });
      const match = roster.find((s) => normalizeStudentId(s.id || "") === cleanId);
      if (!match) {
        res.json({ success: true, found: false });
        return;
      }
      res.json({
        success: true,
        found: true,
        studentId: String(match.id).trim().toUpperCase(),
        name: String(match.name).trim().toUpperCase()
      });
    } catch {
      res.status(500).json({ success: false, found: false });
    }
  });
  app2.post("/api/qr/token", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseName = String(req.body?.courseName || "General Session").trim() || "General Session";
      const courseId = String(req.body?.courseId || "").trim();
      const week = String(req.body?.week || "W1").trim().toUpperCase() || "W1";
      const requirePin = typeof req.body?.requirePin === "boolean" ? req.body.requirePin : void 0;
      const rotatePin = Boolean(req.body?.rotatePin);
      const isOfflineMode = Boolean(req.body?.offline);
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: "You do not have permission to generate a QR for this subject." });
        return;
      }
      const resolvedCourseName = access.course?.courseName || courseName;
      const resolvedCourseId = access.course?.id || "";
      const resolvedOwnerId = access.course?.ownerId && access.course.ownerId.trim() || auth.uid;
      const sessionKey = buildPinSessionKey({
        courseName: resolvedCourseName,
        courseId: resolvedCourseId,
        matchedCourse: access.course
      });
      const pinConfig = await getOrUpdatePinConfig({
        sessionKey,
        courseName: resolvedCourseName,
        week,
        ownerId: resolvedOwnerId,
        requirePin,
        rotatePin,
        updatedBy: auth.username
      });
      const rawGeoLat = Number(req.body?.geoLat);
      const rawGeoLng = Number(req.body?.geoLng);
      const rawGeoRad = Number(req.body?.geoRad);
      const hasValidGeo = Number.isFinite(rawGeoLat) && Number.isFinite(rawGeoLng) && Math.abs(rawGeoLat) <= 90 && Math.abs(rawGeoLng) <= 180;
      const iat = Date.now();
      pruneUsedScanNonces(iat);
      const exp = iat + QR_TOKEN_VALIDITY_MS;
      const qrToken = await signQrToken({
        v: 1,
        iat,
        exp,
        courseName: resolvedCourseName,
        courseId: resolvedCourseId,
        ownerId: resolvedOwnerId,
        week,
        sessionKey,
        pinRequired: pinConfig.enabled,
        ...isOfflineMode ? { offline: true } : {},
        ...hasValidGeo ? {
          geoLat: Number(rawGeoLat.toFixed(6)),
          geoLng: Number(rawGeoLng.toFixed(6)),
          geoRad: Number.isFinite(rawGeoRad) && rawGeoRad > 0 ? Math.min(rawGeoRad, 1e3) : 150
        } : {}
      });
      res.json({
        success: true,
        qrToken,
        iat,
        exp,
        ttlMs: QR_TOKEN_VALIDITY_MS,
        pinRequired: pinConfig.enabled,
        pin: pinConfig.pin
      });
    } catch {
      res.status(500).json({ success: false, message: "Failed to issue signed QR token." });
    }
  });
  app2.post("/api/qr/verify", qrIpLimiter, qrDeviceLimiter, async (req, res) => {
    try {
      const platformCheck = detectSharedPlatformFromMetadata({
        userAgent: String(req.headers["user-agent"] || ""),
        referer: String(req.headers.referer || req.headers.referrer || "")
      });
      if (platformCheck.blocked) {
        res.status(403).json({
          success: false,
          code: "QR_SHARED_PLATFORM_BLOCKED",
          message: platformCheck.reason || "QR access blocked on shared messaging or social platforms."
        });
        return;
      }
      if (req.body?.platformBlockedReason) {
        res.status(403).json({
          success: false,
          code: "QR_SECURITY_BLOCKED",
          message: String(req.body.platformBlockedReason)
        });
        return;
      }
      const sig = String(req.body?.sig || "").trim();
      if (!sig) {
        res.status(403).json({
          success: false,
          code: "QR_UNVERIFIED",
          message: "Unverified or outdated QR code. Please scan the live attendance QR code in class."
        });
        return;
      }
      const payload = await verifyQrToken(sig);
      if (!payload) {
        res.status(403).json({
          success: false,
          code: "QR_INVALID",
          message: "Invalid or tampered QR code. Please scan the live QR code in class."
        });
        return;
      }
      const now = Date.now();
      if (now > payload.exp) {
        res.status(410).json({
          success: false,
          code: "QR_EXPIRED",
          message: "QR Code expired (60s scan window). Photos or shared codes cannot be used\u2014scan the newest live QR in class."
        });
        return;
      }
      const deviceHash = computeClientDeviceHash(req.body?.deviceNonce, req.headers["user-agent"]);
      if (!deviceHash) {
        res.status(403).json({
          success: false,
          code: "QR_DEVICE_REQUIRED",
          message: "Device verification token missing or invalid. Please use a standard mobile browser and scan again."
        });
        return;
      }
      const latestPinConfig = await readPinConfig(payload.sessionKey);
      const pinRequired = latestPinConfig ? latestPinConfig.enabled : payload.pinRequired;
      const signedGeo = typeof payload.geoLat === "number" && typeof payload.geoLng === "number" ? {
        lat: payload.geoLat,
        lng: payload.geoLng,
        radius: typeof payload.geoRad === "number" && payload.geoRad > 0 ? payload.geoRad : 150
      } : void 0;
      const grantExp = now + CHECKIN_GRANT_VALIDITY_MS;
      const checkinToken = await signCheckinGrant({
        v: 1,
        nonce: crypto.randomBytes(12).toString("hex"),
        iat: now,
        exp: grantExp,
        courseName: payload.courseName,
        courseId: payload.courseId,
        ...payload.ownerId ? { ownerId: payload.ownerId } : {},
        week: payload.week,
        sessionKey: payload.sessionKey,
        pinRequired,
        deviceHash,
        ...signedGeo ? {
          geoLat: signedGeo.lat,
          geoLng: signedGeo.lng,
          geoRad: signedGeo.radius
        } : {}
      });
      res.json({
        success: true,
        checkinToken,
        expiresAt: grantExp,
        pinRequired,
        offlineMode: Boolean(payload.offline),
        courseName: payload.courseName,
        courseId: payload.courseId,
        week: payload.week,
        ...signedGeo ? { geoConstraints: signedGeo } : {}
      });
    } catch {
      res.status(500).json({ success: false, message: "Could not verify QR code. Please try again." });
    }
  });
  app2.post("/api/student/checkin", qrIpLimiter, qrDeviceLimiter, async (req, res) => {
    try {
      const name = String(req.body?.name || "").trim();
      const studentId = String(req.body?.studentId || "").trim();
      const rawStatus = String(req.body?.status || "P").trim().toUpperCase();
      let courseName = String(req.body?.courseName || "General Session").trim();
      let courseId = String(req.body?.courseId || "").trim();
      let week = String(req.body?.week || "W1").trim().toUpperCase();
      if (!name || !studentId) {
        res.status(400).json({ success: false, message: "Name and Student ID are required." });
        return;
      }
      let kioskAuth = null;
      const authHeader = String(req.headers.authorization || "");
      const wantsKioskSession = authHeader.startsWith("Bearer ") || req.body?.kioskMode === true;
      if (wantsKioskSession) {
        const verified = await verifySessionRequest(req);
        if (verified.errorStatus || !verified.auth) {
          res.status(verified.errorStatus || 401).json({
            success: false,
            message: verified.errorMessage || "Session expired or revoked."
          });
          return;
        }
        if (verified.viaCookie && !isValidCookieMutationRequest(req)) {
          res.status(403).json({
            success: false,
            message: "Cross-origin cookie request blocked."
          });
          return;
        }
        kioskAuth = verified.auth;
      }
      if (kioskAuth && !ALLOWED_ATTENDANCE_STATUSES.has(rawStatus)) {
        res.status(400).json({ success: false, message: "Invalid attendance status code." });
        return;
      }
      const effectiveStatus = kioskAuth ? rawStatus : "P";
      const coursesObj = await fbGet("courses") || {};
      let verifiedGrant = null;
      if (!kioskAuth) {
        const platformCheck = detectSharedPlatformFromMetadata({
          userAgent: String(req.headers["user-agent"] || ""),
          referer: String(req.headers.referer || req.headers.referrer || "")
        });
        if (platformCheck.blocked) {
          res.status(403).json({
            success: false,
            code: "QR_SHARED_PLATFORM_BLOCKED",
            message: platformCheck.reason || "QR check-in blocked on shared messaging or social platforms."
          });
          return;
        }
        const checkinToken = String(req.body?.checkinToken || "").trim();
        verifiedGrant = await verifyCheckinGrant(checkinToken);
        if (!verifiedGrant) {
          res.status(401).json({
            success: false,
            code: "GRANT_EXPIRED",
            message: "QR verification expired. Please scan the live QR code again."
          });
          return;
        }
        const requestDeviceHash = computeClientDeviceHash(
          req.body?.deviceNonce,
          req.headers["user-agent"]
        );
        if (!verifiedGrant.deviceHash || !requestDeviceHash || !timingSafeStringEqual(requestDeviceHash, verifiedGrant.deviceHash)) {
          res.status(403).json({
            success: false,
            code: "QR_DEVICE_MISMATCH",
            message: "QR check-in blocked: this verification token was shared from another device or platform."
          });
          return;
        }
        const now = Date.now();
        pruneUsedScanNonces(now);
        const alreadyUsedMem = usedScanNonces.has(verifiedGrant.nonce);
        const alreadyUsedDb = !alreadyUsedMem ? await fbGet(`used_qr_nonces/${verifiedGrant.nonce}`).catch(() => null) : 1;
        if (alreadyUsedMem || alreadyUsedDb) {
          res.status(409).json({
            success: false,
            code: "QR_ALREADY_USED",
            message: "This QR scan has already been used. Please scan the live QR code again."
          });
          return;
        }
        courseName = verifiedGrant.courseName || "General Session";
        courseId = verifiedGrant.courseId || "";
        week = verifiedGrant.week || "W1";
        if (typeof verifiedGrant.geoLat === "number" && typeof verifiedGrant.geoLng === "number") {
          const studentLat = Number(req.body?.studentLat);
          const studentLng = Number(req.body?.studentLng);
          const rawAccuracy = Number(req.body?.studentAccuracy);
          if (!Number.isFinite(studentLat) || !Number.isFinite(studentLng) || Math.abs(studentLat) > 90 || Math.abs(studentLng) > 180) {
            res.status(403).json({
              success: false,
              code: "GPS_REQUIRED",
              message: "GPS location verification is required for this classroom session."
            });
            return;
          }
          const cappedAccuracy = Number.isFinite(rawAccuracy) && rawAccuracy >= 0 ? Math.min(rawAccuracy, 75) : 0;
          const allowedRadius = typeof verifiedGrant.geoRad === "number" && verifiedGrant.geoRad > 0 ? verifiedGrant.geoRad : 150;
          const dist = getDistanceFromLatLonInM(
            verifiedGrant.geoLat,
            verifiedGrant.geoLng,
            studentLat,
            studentLng
          );
          if (dist - cappedAccuracy > allowedRadius) {
            res.status(403).json({
              success: false,
              code: "GPS_OUT_OF_RANGE",
              message: `Location Mismatch: ${Math.round(dist)}m away. Move closer to the classroom.`
            });
            return;
          }
        }
        const pinConfig = await readPinConfig(verifiedGrant.sessionKey);
        const pinMustMatch = pinConfig ? pinConfig.enabled : verifiedGrant.pinRequired;
        if (pinMustMatch) {
          const submittedPin = String(req.body?.pin || "").trim();
          if (!submittedPin || !pinConfig || !timingSafeStringEqual(submittedPin, pinConfig.pin)) {
            const failCount = (checkinGrantPinFailures.get(verifiedGrant.nonce) || 0) + 1;
            checkinGrantPinFailures.set(verifiedGrant.nonce, failCount);
            if (failCount >= 5) {
              usedScanNonces.set(verifiedGrant.nonce, verifiedGrant.exp);
              void fbPut(`used_qr_nonces/${verifiedGrant.nonce}`, {
                ownerId: verifiedGrant.ownerId || "admin",
                exp: verifiedGrant.exp
              }).catch(() => {
              });
              res.status(429).json({
                success: false,
                code: "GRANT_EXPIRED",
                message: "Too many invalid Classroom PIN attempts. Please scan the live QR code again."
              });
              return;
            }
            res.status(403).json({
              success: false,
              code: "INVALID_PIN",
              message: "Invalid Classroom PIN. Ask your lecturer for the current 4-digit PIN."
            });
            return;
          }
        }
      }
      let resolvedCourse = null;
      if (kioskAuth) {
        const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth: kioskAuth });
        if (kioskAuth.role !== "admin" && !access.allowed) {
          res.status(403).json({ success: false, message: "Access denied for this subject." });
          return;
        }
        resolvedCourse = access.course;
        if (resolvedCourse) {
          courseName = resolvedCourse.courseName;
          courseId = resolvedCourse.id;
        } else if (kioskAuth.role !== "admin") {
          courseId = "";
        }
      } else {
        const matchedCourses = findCoursesMatching(coursesObj, { courseId, courseName });
        resolvedCourse = matchedCourses[0] || null;
      }
      const roster = await resolveRosterForCourse({ courseName, courseId: resolvedCourse?.id || courseId });
      const normalizeRegName = (val) => val.trim().replace(/\s+/g, " ").toUpperCase();
      const normalizeRegId = (val) => val.trim().replace(/\s+/g, "").toUpperCase();
      const cleanSubmittedName = normalizeRegName(name);
      const cleanSubmittedId = normalizeRegId(studentId);
      const nameMatches = roster.filter((s) => normalizeRegName(s.name) === cleanSubmittedName);
      if (nameMatches.length === 0) {
        res.status(403).json({
          success: false,
          message: "Your name is not registered in the system. Please consult with your Lecturer."
        });
        return;
      }
      if (!nameMatches.some((s) => normalizeRegId(s.id) === cleanSubmittedId)) {
        res.status(403).json({
          success: false,
          message: "Warning: Student ID does not match the registered student name."
        });
        return;
      }
      const sessionPath = verifiedGrant?.sessionKey ? verifiedGrant.sessionKey : buildLiveSessionPath({ courseName, courseId, matchedCourse: resolvedCourse });
      const studentKey = toStudentFirebaseKey(cleanSubmittedId);
      const liveSessionMap = await fbGet(`live_sessions/${sessionPath}`);
      const existingData = liveSessionMap && typeof liveSessionMap === "object" ? liveSessionMap[studentKey] || Object.values(liveSessionMap).find(
        (s) => s && normalizeStudentId(s.studentId || "") === cleanSubmittedId
      ) : null;
      if (existingData && existingData.status === "P" && effectiveStatus === "P" && (existingData.week || "W1").trim().toUpperCase() === week) {
        res.status(409).json({ success: false, message: "You have already checked in for this session." });
        return;
      }
      const resolvedCourseId = resolvedCourse?.id || courseId || void 0;
      const rowOwnerId = resolvedCourse?.ownerId && resolvedCourse.ownerId.trim() || verifiedGrant?.ownerId || kioskAuth?.uid || "admin";
      const timestamp = Date.now();
      const defaultEmail = `${cleanSubmittedId}@student.edu.my`;
      const effectiveEmail = kioskAuth && typeof req.body?.email === "string" && req.body.email.trim() ? req.body.email.trim() : defaultEmail;
      const studentData = {
        name: cleanSubmittedName,
        studentId: cleanSubmittedId,
        email: effectiveEmail,
        status: effectiveStatus,
        timestamp,
        courseName,
        ...resolvedCourseId ? { courseId: resolvedCourseId } : {},
        week,
        ownerId: rowOwnerId
      };
      const pendingKey = toFirebaseKey(`${resolvedCourseId || toCourseKey(courseName)}__${studentKey}`);
      await Promise.all([
        fbPut(`pending/${pendingKey}`, studentData),
        fbPut(`live_sessions/${sessionPath}/${studentKey}`, studentData),
        upsertAttendanceHistory([studentData], rowOwnerId)
      ]);
      if (verifiedGrant) {
        checkinGrantPinFailures.delete(verifiedGrant.nonce);
        usedScanNonces.set(verifiedGrant.nonce, verifiedGrant.exp);
        void fbPut(`used_qr_nonces/${verifiedGrant.nonce}`, {
          ownerId: rowOwnerId,
          exp: verifiedGrant.exp
        }).catch(() => {
        });
      }
      const cfg = await getAppConfig();
      if (cfg.integrationType === "google_sheets" && cfg.scriptUrl) {
        void postToGoogleScript(cfg.scriptUrl, formatCloudPayload(studentData, week)).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return fbDelete(`pending/${pendingKey}`).catch(() => {
            });
          }
        }).catch(() => {
        });
      } else if (cfg.integrationType === "airtable" && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, [studentData], week).then((r) => {
          if (r.ok) {
            return fbDelete(`pending/${pendingKey}`).catch(() => {
            });
          }
        }).catch(() => {
        });
      }
      res.json({ success: true, message: "Record submitted successfully.", record: studentData });
    } catch {
      res.status(500).json({ success: false, message: "Connection lost. Please try again." });
    }
  });
  app2.get("/api/dashboard/sync", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const [cfg, coursesObj, userPref, historyRaw, usersObj, sessionsObj, notifsObj, userNotifsObj, supportInquiriesObj] = await Promise.all([
        getAppConfig(),
        fbGet("courses"),
        fbGet(`user_preferences/${auth.uid}`),
        fbGet("attendance_history"),
        fbGet("app_users"),
        auth.role === "admin" ? fbGet("admin_logins") : Promise.resolve(null),
        auth.role === "admin" ? fbGet("admin_notifications") : Promise.resolve(null),
        fbGet(`user_notifications/${auth.uid}`),
        auth.role === "admin" ? fbGet("support_inquiries") : Promise.resolve(null)
      ]);
      const allCourses = coursesObj && typeof coursesObj === "object" ? Object.values(coursesObj).filter((c) => c && c.id && c.courseName).map(normalizeCourse) : [];
      const scopedCourses = allCourses.filter((c) => canAccessCourse(c, auth)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      const ownedCourseIds = new Set(scopedCourses.map((c) => c.id));
      const ownedCourseNames = new Set(scopedCourses.map((c) => normalizeCourseNameKey(c.courseName)));
      const otherCourseNames = new Set(
        allCourses.filter((c) => !canAccessCourse(c, auth)).map((c) => normalizeCourseNameKey(c.courseName))
      );
      const allHistory = Array.isArray(historyRaw) ? historyRaw.filter((h) => h && h.studentId && h.timestamp) : historyRaw && typeof historyRaw === "object" ? Object.values(historyRaw).filter((h) => h && h.studentId && h.timestamp) : [];
      const scopedHistory = (auth.role === "admin" ? allHistory : allHistory.filter((h) => {
        if (h.courseId) {
          return ownedCourseIds.has(h.courseId);
        }
        if (h.ownerId) {
          return h.ownerId === auth.uid;
        }
        const nameKey = normalizeCourseNameKey(h.courseName || "");
        return ownedCourseNames.has(nameKey) && !otherCourseNames.has(nameKey);
      })).sort((a, b) => b.timestamp - a.timestamp);
      const allUserRecords = listStoredUsers(usersObj);
      const coLecturerOptions = allUserRecords.filter((u) => (u.status || "active") === "active").map((u) => ({
        id: u.id,
        username: u.username,
        role: u.username.toLowerCase() === "admin" ? "admin" : u.role || "lecturer"
      })).sort((a, b) => {
        if (a.role === "admin" && b.role !== "admin") return -1;
        if (b.role === "admin" && a.role !== "admin") return 1;
        return a.username.localeCompare(b.username);
      });
      const sanitizedUsers = auth.role === "admin" ? allUserRecords.map(sanitizeUser).sort((a, b) => {
        if (a.role === "admin") return -1;
        if (b.role === "admin") return 1;
        return (b.createdAt || 0) - (a.createdAt || 0);
      }) : [];
      const sessions = auth.role === "admin" && sessionsObj && typeof sessionsObj === "object" ? Object.values(sessionsObj).filter((s) => s && s.id && s.adminName).sort((a, b) => (b.lastActiveTime || b.loginTime || 0) - (a.lastActiveTime || a.loginTime || 0)) : [];
      const notifications = auth.role === "admin" && notifsObj && typeof notifsObj === "object" ? Object.values(notifsObj).filter((n) => n && n.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) : [];
      const userNotifications = userNotifsObj && typeof userNotifsObj === "object" ? Object.values(userNotifsObj).filter((n) => n && n.id && (!n.ownerId || n.ownerId === auth.uid) && (!n.userId || n.userId === auth.uid)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) : [];
      const supportInquiries = auth.role === "admin" && supportInquiriesObj && typeof supportInquiriesObj === "object" ? Object.values(supportInquiriesObj).filter((item) => item && item.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) : [];
      const rawUserPref = userPref;
      const scopedUserPref = rawUserPref && (!rawUserPref.ownerId || rawUserPref.ownerId === auth.uid) ? rawUserPref : null;
      res.json({
        success: true,
        currentSessionId: auth.sid || "",
        user: { id: auth.uid, username: auth.username, role: auth.role },
        config: {
          scriptUrl: auth.role === "admin" ? cfg.scriptUrl : "",
          scriptConfigured: isConfiguredScriptUrl(cfg.scriptUrl),
          scriptSecret: "",
          scriptSecretConfigured: Boolean(cfg.scriptSecret),
          scriptSecretFromEnv: auth.role === "admin" ? cfg.scriptSecretFromEnv : false,
          databaseUrl: "",
          firebaseConfigured: auth.role === "admin" ? Boolean(getFirebaseDbUrlOptional()) : false,
          integrationType: cfg.integrationType,
          adminEmail: auth.role === "admin" ? cfg.adminEmail : "",
          airtableConfigured: auth.role === "admin" ? Boolean(cfg.airtableToken && cfg.airtableBaseId) : false,
          airtableFromEnv: auth.role === "admin" ? cfg.airtableFromEnv : false,
          airtableBaseId: auth.role === "admin" ? cfg.airtableBaseId : "",
          airtableTableName: auth.role === "admin" ? cfg.airtableTableName : "Attendance",
          emailDelivery: auth.role === "admin" ? getEmailDeliveryStatus(cfg.scriptUrl) : void 0
        },
        courses: scopedCourses,
        userPref: scopedUserPref,
        history: scopedHistory,
        users: sanitizedUsers,
        coLecturerOptions,
        sessions,
        notifications,
        userNotifications,
        supportInquiries
      });
    } catch {
      res.status(500).json({ success: false, error: "Failed to sync dashboard state." });
    }
  });
  app2.get("/api/courses/sheet-tabs", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseQuery = String(req.query.course || "").trim();
      const cfg = await getAppConfig();
      if (cfg.integrationType !== "google_sheets") {
        res.status(400).json({ success: false, error: "Google Sheets integration is not active." });
        return;
      }
      if (!cfg.scriptUrl) {
        res.status(400).json({ success: false, error: "Configure Google Sheets Apps Script URL in Settings first." });
        return;
      }
      if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
        res.status(400).json({ success: false, error: "Apps Script URL uses /dev or is invalid. Deploy as Web App and paste the /exec URL in Settings." });
        return;
      }
      const sheetUrl = buildGoogleScriptUrl(
        cfg.scriptUrl,
        {
          action: "getCourse",
          course: courseQuery || void 0,
          t: String(Date.now())
        },
        cfg.scriptSecret
      );
      const sheetRes = await fetch(sheetUrl, { method: "GET", redirect: "follow" });
      const rawText = await sheetRes.text();
      if (sheetRes.status === 404 || rawText.trim().startsWith("<")) {
        res.status(502).json({
          success: false,
          error: sheetRes.status === 404 ? "Apps Script URL returned 404. Paste your deployed /exec URL in Settings." : 'Apps Script returned HTML instead of JSON. Set Web App access to "Anyone" and use the /exec URL.'
        });
        return;
      }
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        res.status(502).json({ success: false, error: "Apps Script returned invalid JSON." });
        return;
      }
      if (!data || !data.success) {
        res.status(502).json({
          success: false,
          error: data?.error ? `Sheet error: ${data.error}` : "Could not read Course Name from Google Sheet."
        });
        return;
      }
      const [coursesObj, usersObj] = await Promise.all([
        fbGet("courses"),
        fbGet("app_users")
      ]);
      const allCourses = coursesObj && typeof coursesObj === "object" ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse) : [];
      const allUsers = usersObj && typeof usersObj === "object" ? Object.values(usersObj).filter((u) => u && u.id) : [];
      const authUser = allUsers.find((u) => u.id === auth.uid) || null;
      const rawSheets = Array.isArray(data.sheets) ? data.sheets : [];
      const seenCourses = /* @__PURE__ */ new Set();
      const sanitizedSheets = [];
      const updatedCourses = [];
      const now = Date.now();
      for (const tab of rawSheets) {
        if (!tab) continue;
        const cleanCourse = String(tab.courseName || "").trim();
        if (!cleanCourse) continue;
        const key = normalizeCourseNameKey(cleanCourse);
        if (seenCourses.has(key)) continue;
        seenCourses.add(key);
        const hasStudentsArray = Array.isArray(tab.students);
        const normalizedStudents = normalizeStudentsList(tab.students);
        const cleanSheetName = String(tab.sheetName || "").trim();
        const rawOwnerStr = typeof tab.owner === "string" ? tab.owner.trim() : "";
        const ownerExplicit = Boolean(tab.ownerExplicit);
        const matchingCourses = allCourses.filter((c) => isSameCourse(c, cleanCourse));
        const directMine = matchingCourses.find((c) => isDirectOwnerOrShared(c, auth));
        const otherCourse = matchingCourses.find((c) => !isDirectOwnerOrShared(c, auth));
        const sheetOwner = resolveSheetTabOwner(rawOwnerStr, ownerExplicit, allUsers);
        const ownedByOtherInSheet = auth.role !== "admin" && !directMine && (Boolean(otherCourse) || sheetOwner.recognized && !doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser));
        if (hasStudentsArray && !ownedByOtherInSheet && matchingCourses.length > 0) {
          const accessibleMatches = matchingCourses.filter((c) => canAccessCourse(c, auth));
          for (const existingCourse of accessibleMatches) {
            if (sheetOwner.recognized && auth.role !== "admin" && !doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser) && !isDirectOwnerOrShared(existingCourse, auth)) {
              continue;
            }
            const currentStudents = normalizeStudentsList(existingCourse.students);
            const studentsChanged = !areStudentRostersEqual(currentStudents, normalizedStudents);
            const sheetNameChanged = Boolean(
              cleanSheetName && cleanSheetName !== String(existingCourse.sheetName || "").trim()
            );
            if (studentsChanged || sheetNameChanged) {
              const updatedCourse = {
                ...existingCourse,
                sheetName: cleanSheetName || existingCourse.sheetName || "",
                students: normalizedStudents,
                updatedAt: now
              };
              await fbPut(`courses/${updatedCourse.id}`, updatedCourse);
              updatedCourses.push(updatedCourse);
            }
          }
        }
        if (auth.role === "admin") {
          sanitizedSheets.push({
            sheetName: cleanSheetName,
            courseName: cleanCourse,
            owner: rawOwnerStr,
            ownerExplicit,
            students: normalizedStudents
          });
          continue;
        }
        if (ownedByOtherInSheet) {
          continue;
        } else {
          sanitizedSheets.push({
            sheetName: cleanSheetName,
            courseName: cleanCourse,
            owner: rawOwnerStr,
            ownerExplicit,
            students: normalizedStudents
          });
        }
      }
      res.json({ success: true, sheets: sanitizedSheets, updatedCourses });
    } catch {
      res.status(502).json({
        success: false,
        error: "Could not read Google Sheet. Check Settings \u2192 Apps Script URL."
      });
    }
  });
  app2.patch("/api/user/notifications/:id/read", requireAuth, async (req, res) => {
    const auth = req.auth;
    const notifId = String(req.params.id || "").trim();
    if (!isValidRouteId(notifId)) {
      res.status(400).json({ success: false, error: "Valid Notification ID is required." });
      return;
    }
    await fbPatch(`user_notifications/${auth.uid}/${notifId}`, { read: true, ownerId: auth.uid });
    res.json({ success: true });
  });
  app2.post("/api/user/notifications/read-all", requireAuth, async (req, res) => {
    const auth = req.auth;
    const notifsObj = await fbGet(`user_notifications/${auth.uid}`) || {};
    await Promise.all(
      Object.values(notifsObj).filter((n) => n && !n.read && isValidRouteId(n.id)).map((n) => fbPatch(`user_notifications/${auth.uid}/${n.id}`, { read: true, ownerId: auth.uid }))
    );
    res.json({ success: true });
  });
  app2.delete("/api/user/notifications", requireAuth, async (req, res) => {
    const auth = req.auth;
    await fbDelete(`user_notifications/${auth.uid}`);
    res.json({ success: true });
  });
  app2.put("/api/user/preferences", requireAuth, async (req, res) => {
    const auth = req.auth;
    const activeCourse = String(req.body?.activeCourse || "").trim();
    const selectedWeek = String(req.body?.selectedWeek || "W1").trim();
    await fbPatch(`user_preferences/${auth.uid}`, {
      ownerId: auth.uid,
      activeCourse,
      selectedWeek,
      updatedAt: Date.now()
    });
    res.json({ success: true });
  });
  app2.post("/api/courses", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const cleanName = String(req.body?.courseName || "").trim();
      const initialStudents = normalizeStudentsList(req.body?.students);
      const selectedWeek = String(req.body?.selectedWeek || "W1").trim() || "W1";
      const requestedOwnerId = auth.role === "admin" && typeof req.body?.ownerId === "string" ? req.body.ownerId.trim() : "";
      if (!cleanName) {
        res.status(400).json({ success: false, error: "Course name is required." });
        return;
      }
      const [coursesObj, usersObj] = await Promise.all([
        fbGet("courses"),
        fbGet("app_users")
      ]);
      const allCourses = coursesObj && typeof coursesObj === "object" ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse) : [];
      const allUsers = usersObj && typeof usersObj === "object" ? Object.values(usersObj).filter((u) => u && u.id) : [];
      const requestedOwnerUser = requestedOwnerId ? allUsers.find((u) => u.id === requestedOwnerId) || null : null;
      let targetOwnerId = auth.uid;
      let targetCreatedBy = auth.username;
      if (auth.role === "admin" && requestedOwnerUser) {
        targetOwnerId = requestedOwnerUser.id;
        targetCreatedBy = requestedOwnerUser.username;
      }
      const targetSharedWith = sanitizeSharedWithIds(req.body?.sharedWith, allUsers, targetOwnerId);
      const existingOwned = allCourses.find(
        (c) => canAccessCourse(c, auth) && isSameCourse(c, cleanName)
      );
      if (existingOwned) {
        res.json({ success: true, course: existingOwned });
        return;
      }
      const baseId = toCourseKey(cleanName);
      const idTakenByOther = Boolean(
        coursesObj && coursesObj[baseId] && !canAccessCourse(normalizeCourse(coursesObj[baseId]), auth)
      );
      const finalId = idTakenByOther ? `${baseId}__${toFirebaseKey(targetOwnerId)}` : baseId;
      const now = Date.now();
      const newCourse = {
        id: finalId,
        courseName: cleanName,
        selectedWeek,
        students: initialStudents,
        ownerId: targetOwnerId,
        createdBy: targetCreatedBy,
        sharedWith: targetSharedWith,
        createdAt: now,
        updatedAt: now
      };
      await fbPut(`courses/${finalId}`, newCourse);
      await fbPatch(`user_preferences/${auth.uid}`, {
        ownerId: auth.uid,
        activeCourse: newCourse.courseName,
        selectedWeek: newCourse.selectedWeek,
        updatedAt: now
      });
      const notifTasks = [];
      const assignedToLecturer = auth.role === "admin" && Boolean(requestedOwnerUser) && targetOwnerId !== auth.uid;
      if (assignedToLecturer) {
        notifTasks.push(
          createUserSystemNotification({
            userId: targetOwnerId,
            type: "course_assigned",
            title: "Subject Assigned",
            courseName: newCourse.courseName,
            message: `Administrator (${auth.username}) assigned the subject "${newCourse.courseName}" to you.`
          })
        );
      }
      const addedCoNames = [];
      for (const coId of targetSharedWith) {
        const coUser = allUsers.find((u) => u.id === coId);
        if (coUser) addedCoNames.push(coUser.username);
        if (coId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: coId,
              type: "co_lecturer_added",
              title: "Co-Lecturer Added",
              courseName: newCourse.courseName,
              message: `${auth.username} added you as a co-lecturer for "${newCourse.courseName}".`
            })
          );
        }
      }
      if (assignedToLecturer || addedCoNames.length > 0) {
        const parts = [];
        if (assignedToLecturer) parts.push(`owner assigned to ${targetCreatedBy}`);
        if (addedCoNames.length > 0) parts.push(`co-lecturers: ${addedCoNames.join(", ")}`);
        notifTasks.push(
          createAdminAlertNotification({
            type: "course_ownership_changed",
            userId: auth.uid,
            username: auth.username,
            courseName: newCourse.courseName,
            message: `Subject "${newCourse.courseName}" created by ${auth.username} (${parts.join("; ")}).`
          })
        );
      }
      if (notifTasks.length > 0) {
        await Promise.all(notifTasks).catch(() => {
        });
      }
      res.json({ success: true, course: newCourse });
    } catch {
      res.status(500).json({ success: false, error: "Failed to create course." });
    }
  });
  app2.put("/api/courses/:id", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseId = String(req.params.id || "").trim();
      if (!isValidRouteId(courseId)) {
        res.status(400).json({ success: false, error: "Valid Course ID is required." });
        return;
      }
      const existing = await fbGet(`courses/${courseId}`);
      if (existing) {
        const normalized = normalizeCourse(existing);
        if (!canAccessCourse(normalized, auth)) {
          res.status(403).json({ success: false, error: "You do not have permission to edit this subject." });
          return;
        }
        const updated = {
          ...normalized,
          courseName: typeof req.body?.courseName === "string" && req.body.courseName.trim() ? req.body.courseName.trim() : normalized.courseName,
          selectedWeek: typeof req.body?.selectedWeek === "string" && req.body.selectedWeek.trim() ? req.body.selectedWeek.trim() : normalized.selectedWeek,
          students: Array.isArray(req.body?.students) ? normalizeStudentsList(req.body.students) : normalized.students,
          sheetName: typeof req.body?.sheetName === "string" ? req.body.sheetName : normalized.sheetName,
          ownerId: normalized.ownerId || auth.uid,
          createdBy: normalized.createdBy || auth.username,
          updatedAt: Date.now()
        };
        await fbPut(`courses/${courseId}`, updated);
        res.json({ success: true, course: updated });
        return;
      }
      const cleanName = String(req.body?.courseName || "").trim();
      if (!cleanName) {
        res.status(404).json({ success: false, error: "Course not found." });
        return;
      }
      const expectedKey = toCourseKey(cleanName);
      if (auth.role !== "admin" && courseId !== expectedKey && !courseId.startsWith(`${expectedKey}__`)) {
        res.status(400).json({ success: false, error: "Invalid Course ID for subject name." });
        return;
      }
      const now = Date.now();
      const created = {
        id: courseId,
        courseName: cleanName,
        selectedWeek: String(req.body?.selectedWeek || "W1").trim() || "W1",
        students: normalizeStudentsList(req.body?.students),
        ownerId: auth.uid,
        createdBy: auth.username,
        sharedWith: [],
        createdAt: now,
        updatedAt: now
      };
      await fbPut(`courses/${courseId}`, created);
      res.json({ success: true, course: created });
    } catch {
      res.status(500).json({ success: false, error: "Failed to update course." });
    }
  });
  app2.delete("/api/courses/:id", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseId = String(req.params.id || "").trim();
      if (!isValidRouteId(courseId)) {
        res.status(400).json({ success: false, error: "Valid Course ID is required." });
        return;
      }
      const existing = await fbGet(`courses/${courseId}`);
      if (!existing) {
        res.json({ success: true });
        return;
      }
      if (!canAccessCourse(normalizeCourse(existing), auth)) {
        res.status(403).json({ success: false, error: "You do not have permission to delete this subject." });
        return;
      }
      await fbDelete(`courses/${courseId}`);
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: "Failed to delete course." });
    }
  });
  app2.post("/api/courses/check-tab-ownership", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const tabs = Array.isArray(req.body?.tabs) ? req.body.tabs : [];
      if (tabs.length === 0) {
        res.json({ success: true, results: [] });
        return;
      }
      const [coursesObj, usersObj] = await Promise.all([
        fbGet("courses"),
        fbGet("app_users")
      ]);
      const allCourses = coursesObj && typeof coursesObj === "object" ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse) : [];
      const allUsers = usersObj && typeof usersObj === "object" ? Object.values(usersObj).filter((u) => u && u.id) : [];
      const authUser = allUsers.find((u) => u.id === auth.uid) || null;
      const results = [];
      const seenCheckKeys = /* @__PURE__ */ new Set();
      for (const tab of tabs) {
        const cleanName = String(tab?.courseName || "").trim();
        if (!cleanName) continue;
        const normKey = normalizeCourseNameKey(cleanName);
        if (seenCheckKeys.has(normKey)) continue;
        seenCheckKeys.add(normKey);
        const matchingCourses = allCourses.filter((c) => isSameCourse(c, cleanName));
        const directMine = matchingCourses.find((c) => isDirectOwnerOrShared(c, auth));
        const otherCourse = matchingCourses.find((c) => !isDirectOwnerOrShared(c, auth));
        const sheetOwner = resolveSheetTabOwner(tab?.owner, Boolean(tab?.ownerExplicit), allUsers);
        const isCoLecturerOnMine = Boolean(
          directMine && directMine.ownerId && directMine.ownerId !== auth.uid && Array.isArray(directMine.sharedWith) && (directMine.sharedWith.includes(auth.uid) || directMine.sharedWith.some((entry) => entry.toLowerCase() === auth.username.toLowerCase()))
        );
        if (directMine) {
          results.push({
            courseName: cleanName,
            status: "mine",
            alreadySynced: true,
            ownerId: directMine.ownerId || auth.uid,
            ownerLabel: directMine.createdBy || auth.username,
            sharedWith: directMine.sharedWith || [],
            sharedBy: isCoLecturerOnMine ? directMine.createdBy || "Owner" : void 0
          });
          continue;
        }
        if (otherCourse) {
          const ownerName = auth.role === "admin" ? otherCourse.createdBy || "another lecturer" : "Another Lecturer";
          results.push({
            courseName: cleanName,
            status: auth.role === "admin" ? "other_managed" : "other",
            alreadySynced: true,
            ownerId: auth.role === "admin" ? otherCourse.ownerId : void 0,
            ownerLabel: ownerName,
            sharedWith: auth.role === "admin" ? otherCourse.sharedWith || [] : void 0,
            reason: auth.role === "admin" ? `Already synced (Owner: ${ownerName})` : "Owned by another lecturer"
          });
          continue;
        }
        if (sheetOwner.recognized) {
          const matchesCaller = doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser);
          if (!matchesCaller) {
            if (auth.role !== "admin") {
              results.push({
                courseName: cleanName,
                status: "other",
                alreadySynced: false,
                ownerLabel: "Another Lecturer",
                reason: "Assigned to another lecturer in Google Sheet"
              });
            } else {
              results.push({
                courseName: cleanName,
                status: "other_managed",
                alreadySynced: false,
                ownerId: sheetOwner.matchedUsers[0]?.id,
                ownerLabel: sheetOwner.displayLabel,
                sharedWith: [],
                reason: `Assigned to ${sheetOwner.displayLabel} in Google Sheet`
              });
            }
          } else {
            results.push({
              courseName: cleanName,
              status: "assigned_to_me",
              alreadySynced: false,
              ownerId: auth.uid,
              ownerLabel: auth.username,
              sharedWith: []
            });
          }
          continue;
        }
        results.push({
          courseName: cleanName,
          status: "unclaimed",
          alreadySynced: false
        });
      }
      res.json({ success: true, results });
    } catch {
      res.status(500).json({ success: false, error: "Failed to check sheet tab ownership." });
    }
  });
  app2.post("/api/courses/sync-tabs", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const tabs = Array.isArray(req.body?.tabs) ? req.body.tabs : [];
      if (tabs.length === 0) {
        res.json({ success: true, courses: [], skippedCourses: [] });
        return;
      }
      const [coursesObj, usersObj] = await Promise.all([
        fbGet("courses"),
        fbGet("app_users")
      ]);
      const allCourses = coursesObj && typeof coursesObj === "object" ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse) : [];
      const allUsers = usersObj && typeof usersObj === "object" ? Object.values(usersObj).filter((u) => u && u.id) : [];
      const authUser = allUsers.find((u) => u.id === auth.uid) || null;
      const allowUpdateExisting = Boolean(req.body?.allowUpdateExisting);
      const now = Date.now();
      const synced = [];
      const skippedCourses = [];
      const seenSyncKeys = /* @__PURE__ */ new Set();
      const mutableCoursesMap = coursesObj && typeof coursesObj === "object" ? { ...coursesObj } : {};
      for (const tab of tabs) {
        const cleanName = String(tab.courseName || "").trim();
        if (!cleanName) continue;
        const normKey = normalizeCourseNameKey(cleanName);
        if (seenSyncKeys.has(normKey)) continue;
        seenSyncKeys.add(normKey);
        const students = normalizeStudentsList(tab.students);
        const sheetOwner = resolveSheetTabOwner(tab.owner, Boolean(tab.ownerExplicit), allUsers);
        const existingCourse = allCourses.find((c) => isSameCourse(c, cleanName));
        if (existingCourse) {
          if (!allowUpdateExisting) {
            const canViewOwner = auth.role === "admin" || canAccessCourse(existingCourse, auth);
            const ownerName = canViewOwner ? existingCourse.createdBy || "another lecturer" : "Another Lecturer";
            skippedCourses.push({
              courseName: cleanName,
              owner: ownerName,
              reason: canAccessCourse(existingCourse, auth) ? "Already exists in Subjects (not re-synced)" : canViewOwner ? `Already owned by ${ownerName}` : "Owned by another lecturer"
            });
            continue;
          }
          if (!canAccessCourse(existingCourse, auth)) {
            const ownerName = auth.role === "admin" ? existingCourse.createdBy || "another lecturer" : "Another Lecturer";
            skippedCourses.push({
              courseName: cleanName,
              owner: ownerName,
              reason: auth.role === "admin" ? `Already owned by ${ownerName}` : "Owned by another lecturer"
            });
            continue;
          }
          if (sheetOwner.recognized && auth.role !== "admin") {
            if (!doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser) && !isDirectOwnerOrShared(existingCourse, auth)) {
              skippedCourses.push({
                courseName: cleanName,
                owner: "Another Lecturer",
                reason: "Assigned to another lecturer in Google Sheet"
              });
              continue;
            }
          }
          const cleanSheetName = typeof tab.sheetName === "string" ? tab.sheetName.trim() : "";
          const updated = {
            ...existingCourse,
            ownerId: existingCourse.ownerId || auth.uid,
            sheetName: cleanSheetName || existingCourse.sheetName,
            students,
            updatedAt: now
          };
          await fbPut(`courses/${updated.id}`, updated);
          synced.push(updated);
          continue;
        }
        if (sheetOwner.recognized && auth.role !== "admin") {
          if (!doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser)) {
            skippedCourses.push({
              courseName: cleanName,
              owner: "Another Lecturer",
              reason: "Assigned to another lecturer in Google Sheet"
            });
            continue;
          }
        }
        const requestedTabOwner = auth.role === "admin" && typeof tab.ownerId === "string" && tab.ownerId.trim() ? allUsers.find((u) => u.id === tab.ownerId.trim()) || null : null;
        let targetOwnerId = auth.uid;
        let targetCreatedBy = auth.username;
        let targetSharedWith = [];
        if (requestedTabOwner) {
          targetOwnerId = requestedTabOwner.id;
          targetCreatedBy = requestedTabOwner.username;
        } else if (auth.role === "admin" && sheetOwner.recognized && sheetOwner.matchedUsers.length > 0) {
          targetOwnerId = sheetOwner.matchedUsers[0].id;
          targetCreatedBy = sheetOwner.matchedUsers[0].username;
          if (sheetOwner.matchedUsers.length > 1) {
            targetSharedWith = sheetOwner.matchedUsers.slice(1).map((u) => u.id);
          }
        }
        if (auth.role === "admin" && Array.isArray(tab.sharedWith)) {
          targetSharedWith = sanitizeSharedWithIds(tab.sharedWith, allUsers, targetOwnerId);
        }
        const baseId = toCourseKey(cleanName);
        const idTaken = Boolean(mutableCoursesMap[baseId]);
        const finalId = idTaken ? `${baseId}__${toFirebaseKey(targetOwnerId)}` : baseId;
        const created = {
          id: finalId,
          courseName: cleanName,
          sheetName: tab.sheetName || "",
          selectedWeek: "W1",
          students,
          ownerId: targetOwnerId,
          createdBy: targetCreatedBy,
          sharedWith: targetSharedWith,
          createdAt: now,
          updatedAt: now
        };
        await fbPut(`courses/${finalId}`, created);
        mutableCoursesMap[finalId] = created;
        allCourses.push(created);
        synced.push(created);
        const syncCourseNotifs = [];
        const assignedToOtherOwner = auth.role === "admin" && targetOwnerId !== auth.uid;
        if (assignedToOtherOwner) {
          syncCourseNotifs.push(
            createUserSystemNotification({
              userId: targetOwnerId,
              type: "course_assigned",
              title: "Subject Assigned",
              courseName: created.courseName,
              message: `Administrator (${auth.username}) synced and assigned "${created.courseName}" to you.`
            })
          );
        }
        const syncedCoNames = [];
        for (const coId of targetSharedWith) {
          const coUser = allUsers.find((u) => u.id === coId);
          if (coUser) syncedCoNames.push(coUser.username);
          if (coId !== auth.uid) {
            syncCourseNotifs.push(
              createUserSystemNotification({
                userId: coId,
                type: "co_lecturer_added",
                title: "Co-Lecturer Added",
                courseName: created.courseName,
                message: `${auth.username} added you as a co-lecturer for "${created.courseName}" during Google Sheet sync.`
              })
            );
          }
        }
        if (assignedToOtherOwner || syncedCoNames.length > 0 || sheetOwner.recognized) {
          const detailParts = [`owner: ${targetCreatedBy}`];
          if (syncedCoNames.length > 0) detailParts.push(`co-lecturers: ${syncedCoNames.join(", ")}`);
          syncCourseNotifs.push(
            createAdminAlertNotification({
              type: "course_ownership_changed",
              userId: auth.uid,
              username: auth.username,
              courseName: created.courseName,
              message: `Google Sheet tab "${created.courseName}" synced by ${auth.username} (${detailParts.join("; ")}).`
            })
          );
        }
        if (syncCourseNotifs.length > 0) {
          await Promise.all(syncCourseNotifs).catch(() => {
          });
        }
      }
      if (skippedCourses.length > 0) {
        const preview = skippedCourses.slice(0, 4).map((item) => `${item.courseName} (${item.reason})`).join("; ");
        const extra = skippedCourses.length > 4 ? ` +${skippedCourses.length - 4} more` : "";
        await createAdminAlertNotification({
          type: "sheet_sync_skipped",
          userId: auth.uid,
          username: auth.username,
          courseName: skippedCourses.map((s) => s.courseName).join(", "),
          reason: preview,
          message: `Google Sheet sync by ${auth.username} skipped ${skippedCourses.length} tab${skippedCourses.length === 1 ? "" : "s"}: ${preview}${extra}.`
        }).catch(() => {
        });
      }
      res.json({ success: true, courses: synced, skippedCourses });
    } catch {
      res.status(500).json({ success: false, error: "Failed to sync sheet tabs." });
    }
  });
  app2.patch("/api/courses/:id/owner", requireAuth, requireAdmin, async (req, res) => {
    try {
      const auth = req.auth;
      const courseId = String(req.params.id || "").trim();
      const newOwnerId = String(req.body?.ownerId || "").trim();
      const sharedWith = Array.isArray(req.body?.sharedWith) ? req.body.sharedWith.map(String) : void 0;
      if (!isValidRouteId(courseId) || newOwnerId && !isValidRouteId(newOwnerId)) {
        res.status(400).json({ success: false, error: "Valid Course ID and Owner ID are required." });
        return;
      }
      const [existingRaw, usersObj] = await Promise.all([
        fbGet(`courses/${courseId}`),
        fbGet("app_users")
      ]);
      if (!existingRaw) {
        res.status(404).json({ success: false, error: "Course not found." });
        return;
      }
      const existing = normalizeCourse(existingRaw);
      const allUsers = usersObj && typeof usersObj === "object" ? Object.values(usersObj) : [];
      let nextCreatedBy = existing.createdBy || "admin";
      if (newOwnerId) {
        const ownerUser = allUsers.find((u) => u && u.id === newOwnerId) || await findStoredUserById(newOwnerId);
        if (!ownerUser) {
          res.status(404).json({ success: false, error: "Selected owner account not found." });
          return;
        }
        nextCreatedBy = ownerUser.username;
      }
      const prevOwnerId = existing.ownerId || "";
      const prevOwnerLabel = existing.createdBy || "Unassigned";
      const prevSharedIds = resolveCourseSharedUserIds(existing.sharedWith, allUsers);
      const effectiveOwnerId = newOwnerId || existing.ownerId;
      const patchPayload = {
        updatedAt: Date.now()
      };
      if (newOwnerId) {
        patchPayload.ownerId = newOwnerId;
        patchPayload.createdBy = nextCreatedBy;
      }
      if (sharedWith !== void 0) {
        patchPayload.sharedWith = sanitizeSharedWithIds(sharedWith, allUsers, effectiveOwnerId);
      } else if (newOwnerId && Array.isArray(existing.sharedWith)) {
        patchPayload.sharedWith = existing.sharedWith.filter((id) => id !== newOwnerId);
      }
      await fbPatch(`courses/${courseId}`, patchPayload);
      const updated = normalizeCourse({ ...existing, ...patchPayload });
      const nextSharedIds = resolveCourseSharedUserIds(updated.sharedWith, allUsers);
      const notifTasks = [];
      const ownerChanged = Boolean(newOwnerId && newOwnerId !== prevOwnerId);
      if (ownerChanged) {
        if (newOwnerId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: newOwnerId,
              type: "course_assigned",
              title: "Subject Assigned",
              courseName: updated.courseName,
              message: `Administrator (${auth.username}) assigned the subject "${updated.courseName}" to you.`
            })
          );
        }
        if (prevOwnerId && prevOwnerId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: prevOwnerId,
              type: "system_update",
              title: "Subject Reassigned",
              courseName: updated.courseName,
              message: `Administrator (${auth.username}) reassigned "${updated.courseName}" to ${nextCreatedBy}.`
            })
          );
        }
        notifTasks.push(
          createAdminAlertNotification({
            type: "course_ownership_changed",
            userId: auth.uid,
            username: auth.username,
            courseName: updated.courseName,
            message: `Subject "${updated.courseName}" ownership changed from ${prevOwnerLabel} to ${nextCreatedBy} (by ${auth.username}).`
          })
        );
      }
      if (sharedWith !== void 0) {
        const addedIds = nextSharedIds.filter((id) => !prevSharedIds.includes(id));
        const removedIds = prevSharedIds.filter((id) => !nextSharedIds.includes(id) && id !== effectiveOwnerId);
        for (const coId of addedIds) {
          if (coId !== auth.uid) {
            notifTasks.push(
              createUserSystemNotification({
                userId: coId,
                type: "co_lecturer_added",
                title: "Co-Lecturer Added",
                courseName: updated.courseName,
                message: `Administrator (${auth.username}) added you as a co-lecturer for "${updated.courseName}".`
              })
            );
          }
        }
        for (const coId of removedIds) {
          if (coId !== auth.uid) {
            notifTasks.push(
              createUserSystemNotification({
                userId: coId,
                type: "co_lecturer_removed",
                title: "Co-Lecturer Removed",
                courseName: updated.courseName,
                message: `Administrator (${auth.username}) removed your co-lecturer access for "${updated.courseName}".`
              })
            );
          }
        }
        if (!ownerChanged && (addedIds.length > 0 || removedIds.length > 0)) {
          const resolveNames = (ids) => ids.map((id) => allUsers.find((u) => u.id === id)?.username || id).join(", ");
          const changes = [];
          if (addedIds.length > 0) changes.push(`added ${resolveNames(addedIds)}`);
          if (removedIds.length > 0) changes.push(`removed ${resolveNames(removedIds)}`);
          notifTasks.push(
            createAdminAlertNotification({
              type: "course_ownership_changed",
              userId: auth.uid,
              username: auth.username,
              courseName: updated.courseName,
              message: `Co-lecturer sharing updated for "${updated.courseName}" by ${auth.username}: ${changes.join("; ")}.`
            })
          );
        }
      }
      if (notifTasks.length > 0) {
        await Promise.all(notifTasks).catch(() => {
        });
      }
      res.json({ success: true, course: updated });
    } catch {
      res.status(500).json({ success: false, error: "Failed to update course ownership." });
    }
  });
  app2.patch("/api/courses/:id/co-lecturers", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseId = String(req.params.id || "").trim();
      if (!isValidRouteId(courseId)) {
        res.status(400).json({ success: false, error: "Valid Course ID is required." });
        return;
      }
      const [existingRaw, usersObj] = await Promise.all([
        fbGet(`courses/${courseId}`),
        fbGet("app_users")
      ]);
      if (!existingRaw) {
        res.status(404).json({ success: false, error: "Subject not found." });
        return;
      }
      const existing = normalizeCourse(existingRaw);
      const isPrimaryOwner = auth.role === "admin" || existing.ownerId && existing.ownerId === auth.uid || !existing.ownerId && existing.createdBy && existing.createdBy.toLowerCase() === auth.username.toLowerCase();
      if (!isPrimaryOwner) {
        res.status(403).json({ success: false, error: "Only the subject owner or Administrator can manage co-lecturers." });
        return;
      }
      const allUsers = usersObj && typeof usersObj === "object" ? Object.values(usersObj) : [];
      const prevSharedIds = resolveCourseSharedUserIds(existing.sharedWith, allUsers);
      const cleanedSharedWith = sanitizeSharedWithIds(req.body?.sharedWith, allUsers, existing.ownerId);
      const patchPayload = {
        sharedWith: cleanedSharedWith,
        updatedAt: Date.now()
      };
      await fbPatch(`courses/${courseId}`, patchPayload);
      const updated = normalizeCourse({ ...existing, ...patchPayload });
      const addedIds = cleanedSharedWith.filter((id) => !prevSharedIds.includes(id));
      const removedIds = prevSharedIds.filter(
        (id) => !cleanedSharedWith.includes(id) && id !== existing.ownerId
      );
      const notifTasks = [];
      for (const coId of addedIds) {
        if (coId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: coId,
              type: "co_lecturer_added",
              title: "Co-Lecturer Added",
              courseName: updated.courseName,
              message: `${auth.username} added you as a co-lecturer for "${updated.courseName}".`
            })
          );
        }
      }
      for (const coId of removedIds) {
        if (coId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: coId,
              type: "co_lecturer_removed",
              title: "Co-Lecturer Removed",
              courseName: updated.courseName,
              message: `${auth.username} removed your co-lecturer access for "${updated.courseName}".`
            })
          );
        }
      }
      if (addedIds.length > 0 || removedIds.length > 0) {
        const resolveNames = (ids) => ids.map((id) => allUsers.find((u) => u.id === id)?.username || id).join(", ");
        const changes = [];
        if (addedIds.length > 0) changes.push(`added ${resolveNames(addedIds)}`);
        if (removedIds.length > 0) changes.push(`removed ${resolveNames(removedIds)}`);
        notifTasks.push(
          createAdminAlertNotification({
            type: "course_ownership_changed",
            userId: auth.uid,
            username: auth.username,
            courseName: updated.courseName,
            message: `Co-lecturer sharing updated for "${updated.courseName}" by ${auth.username}: ${changes.join("; ")}.`
          })
        );
      }
      if (notifTasks.length > 0) {
        await Promise.all(notifTasks).catch(() => {
        });
      }
      res.json({ success: true, course: updated });
    } catch {
      res.status(500).json({ success: false, error: "Failed to update co-lecturers." });
    }
  });
  app2.get("/api/attendance/live", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseName = String(req.query.course || "").trim();
      const courseId = String(req.query.courseId || "").trim();
      if (!courseName && !courseId && auth.role !== "admin") {
        res.status(400).json({ success: false, error: "Subject is required." });
        return;
      }
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: "Access denied for this subject." });
        return;
      }
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course
      });
      const data = await fbGet(`live_sessions/${sessionPath}`);
      const accessibleCourseIds = new Set(
        Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse).filter((c) => canAccessCourse(c, auth)).map((c) => c.id)
      );
      const rawStudents = data && typeof data === "object" ? Object.values(data) : [];
      const students = (auth.role === "admin" ? rawStudents : rawStudents.filter((s) => {
        if (!s) return false;
        if (s.courseId && !accessibleCourseIds.has(s.courseId)) return false;
        if (!s.courseId && s.ownerId && s.ownerId !== auth.uid) return false;
        return true;
      })).sort((a, b) => b.timestamp - a.timestamp);
      res.json({ success: true, students });
    } catch {
      res.status(500).json({ success: false, error: "Failed to fetch live attendance." });
    }
  });
  app2.post("/api/attendance/manual", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const name = String(req.body?.name || "").trim();
      const studentId = String(req.body?.studentId || "").trim();
      const status = String(req.body?.status || "P").trim().toUpperCase();
      const courseName = String(req.body?.courseName || "General Session").trim();
      const courseId = String(req.body?.courseId || "").trim();
      const absenceReason = typeof req.body?.absenceReason === "string" ? req.body.absenceReason : void 0;
      const week = String(req.body?.week || "W1").trim().toUpperCase();
      const overrideTimestamp = typeof req.body?.overrideTimestamp === "number" ? req.body.overrideTimestamp : void 0;
      if (!name || !studentId) {
        res.status(400).json({ success: false, message: "Name and Student ID are required." });
        return;
      }
      if (!ALLOWED_ATTENDANCE_STATUSES.has(status)) {
        res.status(400).json({ success: false, message: "Invalid attendance status code." });
        return;
      }
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, message: "You do not have permission to edit attendance for this subject." });
        return;
      }
      const cleanStudentId = normalizeStudentId(studentId);
      const studentKey = toStudentFirebaseKey(cleanStudentId);
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course
      });
      if (status === "P") {
        const liveSessionMap = await fbGet(`live_sessions/${sessionPath}`);
        const existingData = liveSessionMap && typeof liveSessionMap === "object" ? liveSessionMap[studentKey] || Object.values(liveSessionMap).find(
          (s) => s && normalizeStudentId(s.studentId || "") === cleanStudentId
        ) : null;
        if (existingData && existingData.status === "P" && (existingData.week || "W1").trim().toUpperCase() === week) {
          res.status(409).json({ success: false, message: "You have already checked in for this session." });
          return;
        }
      }
      const resolvedCourseId = access.course?.id || courseId || void 0;
      const rowOwnerId = access.course?.ownerId && access.course.ownerId.trim() || auth.uid;
      const timestamp = overrideTimestamp || Date.now();
      const studentData = {
        name,
        studentId: cleanStudentId,
        email: req.body?.email ? String(req.body.email).trim() : `${cleanStudentId}@student.edu.my`,
        status,
        timestamp,
        courseName: access.course?.courseName || courseName,
        ...resolvedCourseId ? { courseId: resolvedCourseId } : {},
        absenceReason,
        week,
        ownerId: rowOwnerId
      };
      const pendingKey = toFirebaseKey(`${resolvedCourseId || toCourseKey(studentData.courseName)}__${studentKey}`);
      await Promise.all([
        fbPut(`pending/${pendingKey}`, studentData),
        fbPut(`live_sessions/${sessionPath}/${studentKey}`, studentData),
        upsertAttendanceHistory([studentData], rowOwnerId)
      ]);
      const cfg = await getAppConfig();
      if (cfg.integrationType === "google_sheets" && cfg.scriptUrl) {
        void postToGoogleScript(cfg.scriptUrl, formatCloudPayload(studentData, week)).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return fbDelete(`pending/${pendingKey}`).catch(() => {
            });
          }
        }).catch(() => {
        });
      } else if (cfg.integrationType === "airtable" && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, [studentData], week).then((r) => {
          if (r.ok) {
            return fbDelete(`pending/${pendingKey}`).catch(() => {
            });
          }
        }).catch(() => {
        });
      }
      res.json({ success: true, message: "Record submitted successfully.", record: studentData });
    } catch {
      res.status(500).json({ success: false, message: "Connection lost. Please try again." });
    }
  });
  app2.post("/api/attendance/bulk", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const records = Array.isArray(req.body?.records) ? req.body.records : [];
      const courseName = String(req.body?.courseName || "").trim();
      const courseId = String(req.body?.courseId || "").trim();
      const week = String(req.body?.week || "W1").trim().toUpperCase();
      if (records.length === 0) {
        res.json({ success: true });
        return;
      }
      for (const rec of records) {
        const st = String(rec?.status || "P").trim().toUpperCase();
        if (!ALLOWED_ATTENDANCE_STATUSES.has(st)) {
          res.status(400).json({ success: false, error: "Invalid attendance status code in bulk update." });
          return;
        }
      }
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({
        coursesObj,
        courseId,
        courseName: courseName || String(records[0]?.courseName || ""),
        auth
      });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: "You do not have permission to update attendance for this subject." });
        return;
      }
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course
      });
      const resolvedBulkCourseId = access.course?.id || (auth.role === "admin" ? courseId : "") || void 0;
      const enrichedRecords = [];
      for (const r of records) {
        const recAccess = resolveCourseAccess({
          coursesObj,
          courseId: String(r?.courseId || courseId || "").trim(),
          courseName: String(r?.courseName || courseName || "").trim(),
          auth
        });
        if (!recAccess.allowed || auth.role !== "admin" && !recAccess.course) {
          res.status(403).json({ success: false, error: "You do not have permission to update attendance for one or more subjects." });
          return;
        }
        const cleanSid = normalizeStudentId(String(r?.studentId || ""));
        if (!cleanSid) continue;
        const st = String(r?.status || "P").trim().toUpperCase();
        const recCourseId = recAccess.course?.id || resolvedBulkCourseId;
        const recCourseName = recAccess.course?.courseName || String(r?.courseName || courseName || "General Session").trim();
        const recOwnerId = recAccess.course?.ownerId && recAccess.course.ownerId.trim() || auth.uid;
        const recWeek = String(r?.week || week || "W1").trim().toUpperCase() || "W1";
        const recTimestamp = Number.isFinite(Number(r?.timestamp)) ? Number(r.timestamp) : Date.now();
        enrichedRecords.push({
          name: String(r?.name || "Unknown").trim().toUpperCase() || "UNKNOWN",
          studentId: cleanSid,
          email: typeof r?.email === "string" && r.email.trim() ? r.email.trim() : `${cleanSid}@student.edu.my`,
          status: st,
          timestamp: recTimestamp,
          courseName: recCourseName,
          ...recCourseId ? { courseId: recCourseId } : {},
          ...st === "P" ? { absenceReason: "" } : typeof r?.absenceReason === "string" && r.absenceReason.trim() ? { absenceReason: r.absenceReason.trim() } : {},
          week: recWeek,
          ownerId: recOwnerId
        });
      }
      if (enrichedRecords.length === 0) {
        res.json({ success: true });
        return;
      }
      const pendingKeys = enrichedRecords.map((r) => {
        const sk = toStudentFirebaseKey(r.studentId || "");
        return sk ? toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${sk}`) : "";
      }).filter(Boolean);
      await Promise.all([
        ...enrichedRecords.flatMap((r) => {
          const key = toStudentFirebaseKey(r.studentId || "");
          const pKey = toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${key}`);
          return [
            fbPut(`pending/${pKey}`, r),
            fbPut(`live_sessions/${sessionPath}/${key}`, r)
          ];
        }),
        upsertAttendanceHistory(enrichedRecords, auth.uid)
      ]);
      const cfg = await getAppConfig();
      if (cfg.integrationType === "google_sheets" && cfg.scriptUrl) {
        void postToGoogleScript(
          cfg.scriptUrl,
          enrichedRecords.map((r) => formatCloudPayload(r, week))
        ).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => {
            })));
          }
        }).catch(() => {
        });
      } else if (cfg.integrationType === "airtable" && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, enrichedRecords, week).then((r) => {
          if (r.ok) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => {
            })));
          }
        }).catch(() => {
        });
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: "Bulk update failed." });
    }
  });
  app2.post("/api/attendance/remove", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const removals = Array.isArray(req.body?.removals) ? req.body.removals : [];
      const courseName = String(req.body?.courseName || "").trim();
      const courseId = String(req.body?.courseId || "").trim();
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({
        coursesObj,
        courseId,
        courseName: courseName || String(removals[0]?.courseName || ""),
        auth
      });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: "You do not have permission to remove students from this subject." });
        return;
      }
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course
      });
      const resolvedRemoveCourseId = access.course?.id || (auth.role === "admin" ? courseId : "") || void 0;
      const enrichedRemovals = [];
      for (const r of removals) {
        const recAccess = resolveCourseAccess({
          coursesObj,
          courseId: String(r?.courseId || courseId || "").trim(),
          courseName: String(r?.courseName || courseName || "").trim(),
          auth
        });
        if (!recAccess.allowed || auth.role !== "admin" && !recAccess.course) {
          res.status(403).json({ success: false, error: "You do not have permission to modify one or more subjects." });
          return;
        }
        const rawId = String(r?.studentId || "").trim();
        const cleanSid = normalizeStudentId(rawId);
        if (!cleanSid) continue;
        const recCourseId = recAccess.course?.id || resolvedRemoveCourseId;
        const recCourseName = recAccess.course?.courseName || String(r?.courseName || courseName || "General Session").trim();
        const recOwnerId = recAccess.course?.ownerId && recAccess.course.ownerId.trim() || auth.uid;
        const recTimestamp = Number.isFinite(Number(r?.timestamp)) ? Number(r.timestamp) : Date.now();
        enrichedRemovals.push({
          name: String(r?.name || "Unknown").trim().toUpperCase() || "UNKNOWN",
          studentId: cleanSid,
          email: typeof r?.email === "string" && r.email.trim() ? r.email.trim() : `${cleanSid}@student.edu.my`,
          status: "A",
          timestamp: recTimestamp,
          courseName: recCourseName,
          ...recCourseId ? { courseId: recCourseId } : {},
          absenceReason: typeof r?.absenceReason === "string" && r.absenceReason.trim() ? r.absenceReason.trim() : "Lecturer Override",
          week: String(r?.week || "W1").trim().toUpperCase() || "W1",
          ownerId: recOwnerId
        });
      }
      const pendingKeys = enrichedRemovals.map((r) => {
        const sk = toStudentFirebaseKey(r.studentId || "");
        return sk ? toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${sk}`) : "";
      }).filter(Boolean);
      await Promise.all([
        ...enrichedRemovals.flatMap((r) => {
          const rawId = String(r.studentId || "").trim();
          const key = toStudentFirebaseKey(rawId);
          const pKey = toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${key}`);
          const tasks = [
            fbPut(`pending/${pKey}`, r),
            fbDelete(`live_sessions/${sessionPath}/${key}`)
          ];
          if (rawId && rawId !== key) {
            tasks.push(fbDelete(`live_sessions/${sessionPath}/${rawId}`));
          }
          return tasks;
        }),
        upsertAttendanceHistory(enrichedRemovals, auth.uid)
      ]);
      const cfg = await getAppConfig();
      if (cfg.integrationType === "google_sheets" && cfg.scriptUrl) {
        void postToGoogleScript(
          cfg.scriptUrl,
          enrichedRemovals.map((r) => formatCloudPayload(r, r.week || "W1"))
        ).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => {
            })));
          }
        }).catch(() => {
        });
      } else if (cfg.integrationType === "airtable" && cfg.airtableToken && cfg.airtableBaseId && enrichedRemovals.length > 0) {
        void syncRecordsToAirtable(cfg, enrichedRemovals, "W1").then((r) => {
          if (r.ok) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => {
            })));
          }
        }).catch(() => {
        });
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: "Failed to remove students." });
    }
  });
  app2.put("/api/attendance/matrix-cell", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const rawStudentId = String(req.body?.studentId || "").trim();
      const studentId = normalizeStudentId(rawStudentId);
      const studentKey = toStudentFirebaseKey(studentId);
      const name = String(req.body?.name || "").trim();
      const courseName = String(req.body?.courseName || "General Session").trim();
      const courseId = String(req.body?.courseId || "").trim();
      const week = String(req.body?.week || "W1").trim().toUpperCase();
      const status = String(req.body?.status || "P").trim().toUpperCase();
      const absenceReason = typeof req.body?.absenceReason === "string" ? req.body.absenceReason.trim() : "";
      const updateLiveSession = Boolean(req.body?.updateLiveSession);
      if (!studentId || !name || !/^W([1-9]|1[0-4])$/.test(week) || !ALLOWED_ATTENDANCE_STATUSES.has(status)) {
        res.status(400).json({ success: false, error: "Valid Student ID, Name, Status, and Week (W1\u2013W14) are required." });
        return;
      }
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: "You do not have permission to edit this subject." });
        return;
      }
      const resolvedMatrixCourseId = access.course?.id || courseId || void 0;
      const rowOwnerId = access.course?.ownerId && access.course.ownerId.trim() || auth.uid;
      const timestamp = Date.now();
      const record = {
        studentId,
        name,
        email: `${studentId}@student.edu.my`,
        status,
        timestamp,
        courseName: access.course?.courseName || courseName,
        ...resolvedMatrixCourseId ? { courseId: resolvedMatrixCourseId } : {},
        absenceReason: status === "P" ? "" : absenceReason || void 0,
        week,
        ownerId: rowOwnerId
      };
      const pendingKey = toFirebaseKey(`${resolvedMatrixCourseId || toCourseKey(record.courseName)}__${studentKey}`);
      const writes = [
        fbPut(`pending/${pendingKey}`, record),
        upsertAttendanceHistory([record], rowOwnerId)
      ];
      if (updateLiveSession) {
        const sessionPath = buildLiveSessionPath({
          courseName: access.course?.courseName || courseName,
          courseId: access.course?.id || courseId,
          matchedCourse: access.course
        });
        writes.push(fbPut(`live_sessions/${sessionPath}/${studentKey}`, record));
      }
      await Promise.all(writes);
      const cfg = await getAppConfig();
      if (cfg.integrationType === "google_sheets" && cfg.scriptUrl) {
        void postToGoogleScript(cfg.scriptUrl, formatCloudPayload(record, week)).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return fbDelete(`pending/${pendingKey}`).catch(() => {
            });
          }
        }).catch(() => {
        });
      } else if (cfg.integrationType === "airtable" && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, [record], week).then((r) => {
          if (r.ok) {
            return fbDelete(`pending/${pendingKey}`).catch(() => {
            });
          }
        }).catch(() => {
        });
      }
      res.json({ success: true, record });
    } catch {
      res.status(500).json({ success: false, error: "Failed to update matrix cell." });
    }
  });
  app2.delete("/api/attendance/session", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseName = String(req.query.course || "").trim();
      const courseId = String(req.query.courseId || "").trim();
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: "You do not have permission to clear this subject session." });
        return;
      }
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course
      });
      await fbDelete(`live_sessions/${sessionPath}`);
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: "Failed to clear session." });
    }
  });
  app2.delete("/api/history/item", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const timestamp = Number(req.query.timestamp);
      const studentId = String(req.query.studentId || "").trim();
      const normId = normalizeStudentId(studentId);
      const entries = await readAttendanceHistoryEntries();
      let allowedCourseIds = null;
      let allowedCourses = null;
      let otherCourses = null;
      if (auth.role !== "admin") {
        const coursesObj = await fbGet("courses") || {};
        const allList = Object.values(coursesObj).filter((c) => c && c.courseName).map(normalizeCourse);
        const accessible = allList.filter((c) => canAccessCourse(c, auth));
        allowedCourseIds = new Set(accessible.map((c) => c.id));
        allowedCourses = new Set(accessible.map((c) => normalizeCourseNameKey(c.courseName)));
        otherCourses = new Set(
          allList.filter((c) => !canAccessCourse(c, auth)).map((c) => normalizeCourseNameKey(c.courseName))
        );
      }
      const deletePatch = {};
      for (const { key, record } of entries) {
        if (record.timestamp === timestamp && (record.studentId === studentId || normalizeStudentId(record.studentId) === normId)) {
          const nameKey = normalizeCourseNameKey(record.courseName || "");
          const hasPermission = record.courseId ? Boolean(allowedCourseIds?.has(record.courseId)) : record.ownerId ? record.ownerId === auth.uid : Boolean(allowedCourses?.has(nameKey) && !otherCourses?.has(nameKey));
          if (allowedCourses && !hasPermission) {
            res.status(403).json({ success: false, error: "You do not have permission to delete this history record." });
            return;
          }
          deletePatch[key] = null;
        }
      }
      if (Object.keys(deletePatch).length > 0) {
        await fbPatch("attendance_history", deletePatch);
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: "Failed to delete history item." });
    }
  });
  app2.delete("/api/history", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      if (auth.role === "admin") {
        await fbDelete("attendance_history");
        res.json({ success: true });
        return;
      }
      const coursesObj = await fbGet("courses") || {};
      const allList = Object.values(coursesObj).filter((c) => c && c.courseName).map(normalizeCourse);
      const accessible = allList.filter((c) => canAccessCourse(c, auth));
      const ownedCourseIds = new Set(accessible.map((c) => c.id));
      const ownedNames = new Set(accessible.map((c) => normalizeCourseNameKey(c.courseName)));
      const otherNames = new Set(
        allList.filter((c) => !canAccessCourse(c, auth)).map((c) => normalizeCourseNameKey(c.courseName))
      );
      const entries = await readAttendanceHistoryEntries();
      const deletePatch = {};
      for (const { key, record } of entries) {
        const nameKey = normalizeCourseNameKey(record.courseName || "");
        const hasPermission = record.courseId ? ownedCourseIds.has(record.courseId) : record.ownerId ? record.ownerId === auth.uid : ownedNames.has(nameKey) && !otherNames.has(nameKey);
        if (hasPermission) {
          deletePatch[key] = null;
        }
      }
      if (Object.keys(deletePatch).length > 0) {
        await fbPatch("attendance_history", deletePatch);
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: "Failed to clear history." });
    }
  });
  app2.post("/api/queue/test", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const courseName = String(req.body?.courseName || "Connectivity Test").trim();
      const week = String(req.body?.week || "W1").trim().toUpperCase();
      const coursesObj = await fbGet("courses") || {};
      const access = resolveCourseAccess({ coursesObj, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, message: "Access denied for this subject." });
        return;
      }
      const testRecord = {
        name: "CONNECTION TEST",
        studentId: "TEST999",
        email: "test@student.edu.my",
        status: "P",
        timestamp: Date.now(),
        courseName,
        absenceReason: "",
        week,
        ownerId: access.course?.ownerId && access.course.ownerId.trim() || auth.uid
      };
      const cfg = await getAppConfig();
      if (cfg.integrationType === "google_sheets") {
        if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
          res.status(400).json({ success: false, message: "Google Apps Script URL is not configured." });
          return;
        }
        const scriptRes = await postToGoogleScript(cfg.scriptUrl, formatCloudPayload(testRecord, week));
        await fbDelete("pending/TEST999").catch(() => {
        });
        if (!scriptRes.ok || scriptRes.json?.success === false || scriptRes.json?.error) {
          const errMsg = typeof scriptRes.json?.error === "string" && scriptRes.json.error || scriptRes.error || "Google Apps Script test failed.";
          res.status(502).json({ success: false, message: errMsg });
          return;
        }
        res.json({ success: true, message: `Test signal delivered to Google Sheets (${week}).` });
        return;
      }
      if (cfg.integrationType === "airtable") {
        const airtableRes = await syncRecordsToAirtable(cfg, [testRecord], week);
        await fbDelete("pending/TEST999").catch(() => {
        });
        if (!airtableRes.ok) {
          res.status(502).json({ success: false, message: airtableRes.error || "Airtable test failed." });
          return;
        }
        res.json({ success: true, message: `Test signal delivered to Airtable (${week}).` });
        return;
      }
      res.json({ success: true, message: `Test signal verified (${week}).` });
    } catch {
      res.status(500).json({ success: false, message: "Cloud test failed." });
    }
  });
  app2.get("/api/queue", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const [data, coursesObj] = await Promise.all([
        fbGet("pending"),
        auth.role === "admin" ? Promise.resolve(null) : fbGet("courses")
      ]);
      const scoped = {};
      if (data && typeof data === "object") {
        for (const [key, rec] of Object.entries(data)) {
          if (!rec || key === "TEST999" || normalizeStudentId(rec.studentId || "") === "TEST999") continue;
          if (auth.role === "admin") {
            scoped[key] = rec;
          } else {
            const access = resolveCourseAccess({
              coursesObj,
              courseId: rec.courseId || "",
              courseName: rec.courseName || "",
              auth
            });
            const ownedDirect = !rec.courseId && rec.ownerId && rec.ownerId === auth.uid;
            if (ownedDirect || access.allowed && access.course) {
              scoped[key] = rec;
            }
          }
        }
      }
      const count = Object.keys(scoped).length;
      res.json({
        success: true,
        message: count > 0 ? `Queue length: ${count}` : "Synchronization queue is empty.",
        count,
        data: scoped
      });
    } catch {
      res.status(500).json({ success: false, message: "Status check failed.", count: 0 });
    }
  });
  app2.delete("/api/queue", requireAuth, requireAdmin, async (_req, res) => {
    try {
      await fbDelete("pending");
      res.json({ success: true, message: "Queue cleared. Queue length: 0" });
    } catch {
      res.status(500).json({ success: false, message: "Failed to clear queue." });
    }
  });
  app2.post("/api/queue/sync", requireAuth, async (req, res) => {
    try {
      const auth = req.auth;
      const selectedWeek = String(req.body?.week || "W1").trim().toUpperCase();
      const cfg = await getAppConfig();
      if (cfg.integrationType === "firebase") {
        res.json({ success: true, message: "Firebase syncs automatically.", syncedCount: 0, errorCount: 0, total: 0 });
        return;
      }
      const [pendingData, coursesObj] = await Promise.all([
        fbGet("pending"),
        auth.role === "admin" ? Promise.resolve(null) : fbGet("courses")
      ]);
      const scopedEntries = [];
      if (pendingData && typeof pendingData === "object") {
        for (const [key, rec] of Object.entries(pendingData)) {
          if (!rec || key === "TEST999" || normalizeStudentId(rec.studentId || "") === "TEST999") continue;
          if (auth.role === "admin") {
            scopedEntries.push([key, rec]);
          } else {
            const access = resolveCourseAccess({
              coursesObj,
              courseId: rec.courseId || "",
              courseName: rec.courseName || "",
              auth
            });
            const ownedDirect = !rec.courseId && rec.ownerId && rec.ownerId === auth.uid;
            if (ownedDirect || access.allowed && access.course) {
              scopedEntries.push([key, rec]);
            }
          }
        }
      }
      const records = scopedEntries.map(([, rec]) => rec);
      if (cfg.integrationType === "airtable") {
        if (records.length === 0) {
          res.json({
            success: true,
            message: "No pending records to sync to Airtable.",
            syncedCount: 0,
            errorCount: 0,
            total: 0
          });
          return;
        }
        const airtableRes = await syncRecordsToAirtable(cfg, records, selectedWeek);
        if (!airtableRes.ok) {
          res.status(502).json({
            success: false,
            message: airtableRes.error || "Airtable sync failed.",
            syncedCount: 0,
            errorCount: records.length,
            total: records.length
          });
          return;
        }
        await Promise.all(scopedEntries.map(([key]) => fbDelete(`pending/${key}`).catch(() => {
        })));
        res.json({
          success: true,
          message: `Synced ${records.length} record(s) to Airtable (${selectedWeek}).`,
          syncedCount: records.length,
          errorCount: 0,
          total: records.length
        });
        return;
      }
      if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
        res.status(400).json({ success: false, message: "Google Apps Script URL is not configured.", syncedCount: 0, errorCount: 0, total: 0 });
        return;
      }
      if (records.length > 0) {
        const bulkPayload = records.map((r) => formatCloudPayload({ ...r, week: r.week || selectedWeek }, selectedWeek));
        const scriptRes = await postToGoogleScript(cfg.scriptUrl, bulkPayload);
        if (!scriptRes.ok || scriptRes.json?.success === false || scriptRes.json?.error) {
          const errMsg = typeof scriptRes.json?.error === "string" && scriptRes.json.error || scriptRes.error || "Google Apps Script sync failed.";
          res.status(502).json({
            success: false,
            message: errMsg,
            syncedCount: 0,
            errorCount: records.length,
            total: records.length
          });
          return;
        }
        await Promise.all(scopedEntries.map(([key]) => fbDelete(`pending/${key}`).catch(() => {
        })));
        res.json({
          success: true,
          message: `Synced ${records.length} record(s) to ${selectedWeek}.`,
          syncedCount: records.length,
          errorCount: 0,
          total: records.length
        });
        return;
      }
      const pingRes = await postToGoogleScript(cfg.scriptUrl, { action: "SYNC_QUEUE", week: selectedWeek });
      if (!pingRes.ok || pingRes.json?.success === false || pingRes.json?.error) {
        const errMsg = typeof pingRes.json?.error === "string" && pingRes.json.error || pingRes.error || "Google Apps Script sync trigger failed.";
        res.status(502).json({ success: false, message: errMsg, syncedCount: 0, errorCount: 1, total: 0 });
        return;
      }
      res.json({ success: true, message: `Cloud sync triggered (${selectedWeek}).`, syncedCount: 0, errorCount: 0, total: 0 });
    } catch {
      res.status(500).json({ success: false, message: "Trigger failed.", syncedCount: 0, errorCount: 0, total: 0 });
    }
  });
  app2.patch("/api/admin/config", requireAuth, requireAdmin, async (req, res) => {
    try {
      const auth = req.auth;
      await fbPut("app_config/owner_id", auth.uid).catch(() => {
      });
      const updates = {};
      if (typeof req.body?.scriptUrl === "string") {
        const trimmed = req.body.scriptUrl.trim();
        if (trimmed.startsWith("https://script.google.com/")) {
          await fbPut("app_config/script_url", trimmed);
          updates.scriptUrl = trimmed;
        }
      }
      if (typeof req.body?.scriptSecret === "string") {
        const trimmedSecret = req.body.scriptSecret.trim();
        if (trimmedSecret) {
          await fbPut("app_config/script_secret", trimmedSecret);
        } else {
          await fbDelete("app_config/script_secret");
        }
        updates.scriptSecretConfigured = Boolean(trimmedSecret);
      }
      if (typeof req.body?.airtableToken === "string") {
        const trimmedAtToken = req.body.airtableToken.trim();
        if (trimmedAtToken) {
          await fbPut("app_config/airtable_token", trimmedAtToken);
        } else {
          await fbDelete("app_config/airtable_token");
        }
        updates.airtableConfigured = Boolean(trimmedAtToken);
      }
      if (typeof req.body?.airtableBaseId === "string") {
        const trimmedBase = req.body.airtableBaseId.trim();
        if (trimmedBase) {
          await fbPut("app_config/airtable_base_id", trimmedBase);
        } else {
          await fbDelete("app_config/airtable_base_id");
        }
        updates.airtableBaseId = trimmedBase;
      }
      if (typeof req.body?.airtableTableName === "string") {
        const trimmedTable = req.body.airtableTableName.trim() || "Attendance";
        await fbPut("app_config/airtable_table_name", trimmedTable);
        updates.airtableTableName = trimmedTable;
      }
      if (req.body?.integrationType === "google_sheets" || req.body?.integrationType === "airtable" || req.body?.integrationType === "firebase") {
        await fbPut("app_config/integration_type", req.body.integrationType);
        updates.integrationType = req.body.integrationType;
      }
      if (typeof req.body?.adminEmail === "string") {
        await fbPut("app_config/admin_email", req.body.adminEmail.trim());
        updates.adminEmail = req.body.adminEmail.trim();
      }
      res.json({ success: true, updates });
    } catch {
      res.status(500).json({ success: false, error: "Failed to update system configuration." });
    }
  });
  app2.post("/api/admin/test-email", requireAuth, requireAdmin, async (req, res) => {
    try {
      const cfg = await getAppConfig();
      const recipient = String(req.body?.targetEmail ?? cfg.adminEmail).trim();
      if (!recipient) {
        res.json({ success: false, message: "Enter an Admin Notification Email first." });
        return;
      }
      const deliveryStatus = getEmailDeliveryStatus(cfg.scriptUrl);
      const baseAppUrl = sanitizePublicAppUrl(req.body?.publicAppUrl, req);
      const testLink = `${baseAppUrl}?test_email=verified`;
      if (deliveryStatus.provider === "resend" || deliveryStatus.provider === "smtp") {
        const directRes = await sendDirectEmail({
          to: recipient,
          subject: "Smart Attendance \u2014 Email Delivery Test",
          text: `Your built-in email delivery (${deliveryStatus.label}) is working properly.

Verification link: ${testLink}
`,
          html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;"><h2 style="color:#111827;margin:0 0 8px;">Email Delivery Verified</h2><p style="color:#4b5563;font-size:14px;">Your Smart Attendance backend delivered this test email via <strong>${escapeHtml(deliveryStatus.label)}</strong>.</p><p style="color:#6b7280;font-size:12px;word-break:break-all;">Test URL: ${escapeHtml(testLink)}</p></div>`
        });
        if (directRes.ok) {
          res.json({
            success: true,
            provider: deliveryStatus.provider,
            message: `Test email sent to ${recipient} via ${deliveryStatus.label}. Check Inbox/Spam!`
          });
          return;
        }
        const failMsg = directRes.error || `Failed to send via ${deliveryStatus.label}.`;
        await createEmailDeliveryFailureAlert({
          context: "Test Email Delivery",
          targetEmail: recipient,
          provider: deliveryStatus.provider,
          error: failMsg
        });
        res.json({
          success: false,
          provider: deliveryStatus.provider,
          message: failMsg
        });
        return;
      }
      if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
        const failMsg = "No email service configured yet. Deploy your Google Apps Script /exec URL in Settings, or use the Copy Link button for pending accounts.";
        await createEmailDeliveryFailureAlert({
          context: "Test Email Delivery",
          targetEmail: recipient,
          provider: "none",
          error: failMsg
        });
        res.json({
          success: false,
          provider: "none",
          message: failMsg
        });
        return;
      }
      const emailRes = await postToGoogleScript(cfg.scriptUrl, {
        action: "SEND_ACTIVATION_EMAIL",
        toEmail: recipient,
        username: "Admin Email Test",
        activationUrl: testLink,
        adminEmail: recipient
      });
      if (!emailRes.ok) {
        const failMsg = emailRes.error || "Apps Script returned HTML or failed. Check Web App access = Anyone.";
        await createEmailDeliveryFailureAlert({
          context: "Test Email Delivery",
          targetEmail: recipient,
          provider: "apps_script",
          error: failMsg
        });
        res.json({ success: false, message: "Apps Script returned HTML or failed. Check Web App access = Anyone." });
        return;
      }
      if (emailRes.json?.success && emailRes.json?.emailSent !== false) {
        res.json({
          success: true,
          provider: "apps_script",
          message: `Test email sent to ${recipient} via Google Apps Script. Check Inbox/Spam!`
        });
        return;
      }
      const errText = String(emailRes.json?.error || "Email could not be sent.");
      if (errText.includes("script.send_mail") || errText.includes("MailApp")) {
        const failMsg = "Apps Script lacks email permission (script.send_mail). Please re-authorize Apps Script MailApp in your deployment.";
        await createEmailDeliveryFailureAlert({
          context: "Test Email Delivery",
          targetEmail: recipient,
          provider: "apps_script",
          error: failMsg
        });
        res.json({
          success: false,
          message: failMsg
        });
        return;
      }
      await createEmailDeliveryFailureAlert({
        context: "Test Email Delivery",
        targetEmail: recipient,
        provider: "apps_script",
        error: errText
      });
      res.json({ success: false, message: errText });
    } catch {
      res.json({ success: false, message: "Server error while sending test email." });
    }
  });
  const ONLINE_STATUS_THRESHOLD_MS = 90 * 1e3;
  const doesSessionBelongToUser = (s, user) => {
    if (!s) return false;
    if (s.ownerId) return s.ownerId === user.id;
    return s.adminName?.trim().toLowerCase() === user.username.trim().toLowerCase();
  };
  const getUserLivePresence = (user, sessionsList, now) => {
    const userSessions = sessionsList.filter((s) => doesSessionBelongToUser(s, user));
    const hasOnline = userSessions.some(
      (s) => s.status === "active" && now - (s.lastActiveTime || s.loginTime || 0) <= ONLINE_STATUS_THRESHOLD_MS
    );
    if (hasOnline) return "online";
    const hasIdle = userSessions.some(
      (s) => s.status === "active" && now - (s.lastActiveTime || s.loginTime || 0) > ONLINE_STATUS_THRESHOLD_MS
    );
    if (hasIdle) return "idle";
    return "signed_out";
  };
  app2.post("/api/admin/users/sign-out-by-status", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const targetStatus = String(req.body?.status || "").trim().toLowerCase();
    if (targetStatus !== "online" && targetStatus !== "idle") {
      res.status(400).json({ success: false, error: 'Status must be "online" or "idle".' });
      return;
    }
    const [usersObj, sessionsObj] = await Promise.all([
      fbGet("app_users"),
      fbGet("admin_logins")
    ]);
    const now = Date.now();
    const sessionsList = Object.values(sessionsObj || {});
    const targetUsers = listStoredUsers(usersObj).filter((u) => {
      const isBuiltInAdmin = u.role === "admin" || u.username.toLowerCase() === "admin";
      if (isBuiltInAdmin || u.id === auth.uid) return false;
      if (u.status && u.status !== "active") return false;
      return getUserLivePresence(u, sessionsList, now) === targetStatus;
    });
    let revokedSessions = 0;
    await Promise.all(
      targetUsers.flatMap((u) => {
        const matchingSessions = sessionsList.filter(
          (s) => s && isValidRouteId(s.id) && s.id !== auth.sid && doesSessionBelongToUser(s, u) && s.status !== "signed_out"
        );
        revokedSessions += matchingSessions.length;
        return [
          fbPatch(`app_users/${u.dbKey}`, { sessionsRevokedBefore: now }).catch(() => {
          }),
          ...matchingSessions.flatMap((s) => [
            revokeSessionRecord(s.id, now + SESSION_TTL_MS, u.id),
            fbPatch(`admin_logins/${s.id}`, {
              status: "signed_out",
              lastActiveTime: now,
              currentAction: "Signed out by Admin"
            }).catch(() => {
            })
          ])
        ];
      })
    );
    res.json({ success: true, signedOutUsers: targetUsers.length, revokedSessions });
  });
  app2.delete("/api/admin/users/sessions-by-status", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const statusFilter = String(req.query.status || "").trim().toLowerCase();
    if (statusFilter !== "online" && statusFilter !== "idle" && statusFilter !== "signed_out") {
      res.status(400).json({ success: false, error: 'Status must be "online", "idle", or "signed_out".' });
      return;
    }
    const [usersObj, sessionsObj] = await Promise.all([
      fbGet("app_users"),
      fbGet("admin_logins")
    ]);
    const now = Date.now();
    const sessionsList = Object.values(sessionsObj || {});
    const targetUsers = listStoredUsers(usersObj).filter((u) => {
      const isBuiltInAdmin = u.role === "admin" || u.username.toLowerCase() === "admin";
      if (isBuiltInAdmin || u.id === auth.uid) return false;
      if (u.status && u.status !== "active") return false;
      return getUserLivePresence(u, sessionsList, now) === statusFilter;
    });
    let clearedSessions = 0;
    await Promise.all(
      targetUsers.flatMap((u) => {
        const matchingSessions = sessionsList.filter(
          (s) => s && isValidRouteId(s.id) && s.id !== auth.sid && doesSessionBelongToUser(s, u)
        );
        clearedSessions += matchingSessions.length;
        const tasks = [];
        if (statusFilter === "online" || statusFilter === "idle") {
          tasks.push(fbPatch(`app_users/${u.dbKey}`, { sessionsRevokedBefore: now }).catch(() => {
          }));
        }
        for (const s of matchingSessions) {
          tasks.push(revokeSessionRecord(s.id, now + SESSION_TTL_MS, u.id));
          tasks.push(fbDelete(`admin_logins/${s.id}`).catch(() => {
          }));
        }
        return tasks;
      })
    );
    res.json({ success: true, clearedUsers: targetUsers.length, clearedSessions });
  });
  app2.delete("/api/admin/users/by-status", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const statusFilter = String(req.query.status || "").trim().toLowerCase();
    if (statusFilter !== "pending" && statusFilter !== "approved_pending_pin") {
      res.status(400).json({ success: false, error: 'Status must be "pending" or "approved_pending_pin".' });
      return;
    }
    const [usersObj, sessionsObj, notifsObj] = await Promise.all([
      fbGet("app_users"),
      fbGet("admin_logins"),
      fbGet("admin_notifications").catch(() => null)
    ]);
    const now = Date.now();
    const sessionsList = Object.values(sessionsObj || {});
    const targetUsers = listStoredUsers(usersObj).filter((u) => {
      const isBuiltInAdmin = u.role === "admin" || u.username.toLowerCase() === "admin";
      if (isBuiltInAdmin || u.id === auth.uid) return false;
      return u.status === statusFilter;
    });
    const deletedIds = new Set(targetUsers.map((u) => u.id));
    await Promise.all(
      targetUsers.flatMap((u) => {
        const matchingSessions = sessionsList.filter(
          (s) => s && isValidRouteId(s.id) && s.id !== auth.sid && doesSessionBelongToUser(s, u)
        );
        return [
          fbDelete(`app_users/${u.dbKey}`),
          ...matchingSessions.flatMap((s) => [
            revokeSessionRecord(s.id, now + SESSION_TTL_MS, u.id),
            fbDelete(`admin_logins/${s.id}`).catch(() => {
            })
          ])
        ];
      })
    );
    if (notifsObj && typeof notifsObj === "object" && deletedIds.size > 0) {
      await Promise.all(
        Object.values(notifsObj).filter((n) => n && !n.read && n.type === "user_signup" && n.userId && deletedIds.has(n.userId) && isValidRouteId(n.id)).map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }).catch(() => {
        }))
      );
    }
    res.json({ success: true, deletedCount: targetUsers.length });
  });
  app2.post("/api/admin/users/:id/activate", requireAuth, requireAdmin, async (req, res) => {
    const userId = String(req.params.id || "").trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: "Invalid user ID." });
      return;
    }
    const userRecord = await findStoredUserById(userId);
    if (!userRecord || !userRecord.id) {
      res.status(404).json({ success: false, error: "User not found." });
      return;
    }
    if (userRecord.status === "active") {
      res.json({
        success: true,
        status: "active",
        activatedAt: userRecord.activatedAt || Date.now(),
        alreadyActive: true
      });
      return;
    }
    const now = Date.now();
    const pin = generateActivationPin();
    const activationExpiresAt = now + ACTIVATION_PIN_EXPIRY_MS;
    await fbPatch(`app_users/${userRecord.dbKey}`, {
      status: "approved_pending_pin",
      activationPin: null,
      activationPinHash: hashActivationPin(userRecord.id, pin),
      pinFailedAttempts: 0,
      approvedAt: userRecord.approvedAt || now,
      activationSentAt: now,
      activationExpiresAt
    });
    const existingAdminNotifs = await fbGet("admin_notifications").catch(() => null);
    if (existingAdminNotifs && typeof existingAdminNotifs === "object") {
      await Promise.all(
        Object.values(existingAdminNotifs).filter((n) => n && !n.read && n.type === "user_signup" && n.userId === userRecord.id && isValidRouteId(n.id)).map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }).catch(() => {
        }))
      );
    }
    let emailSent = false;
    let provider = "none";
    if (userRecord.email) {
      const cfg = await getAppConfig();
      const emailRes = await dispatchApprovalPinEmail({
        toEmail: userRecord.email,
        username: userRecord.username,
        pin,
        expiresAtText: formatDateTimeDDMMYYYY(activationExpiresAt),
        cfg
      });
      emailSent = emailRes.emailSent;
      provider = emailRes.provider;
      if (!emailSent) {
        await createEmailDeliveryFailureAlert({
          context: "Account Approval PIN Email",
          targetEmail: userRecord.email,
          username: userRecord.username,
          userId: userRecord.id,
          provider,
          error: emailRes.error
        });
      }
    }
    res.json({
      success: true,
      status: "approved_pending_pin",
      approvedAt: userRecord.approvedAt || now,
      emailSent,
      provider,
      email: userRecord.email || "",
      pin: emailSent ? void 0 : pin
    });
  });
  app2.post("/api/admin/users/:id/reset-password", requireAuth, requireAdmin, async (req, res) => {
    const userId = String(req.params.id || "").trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: "Invalid user ID." });
      return;
    }
    const newPassword = String(req.body?.newPassword || "");
    const activateAccount = Boolean(req.body?.activateAccount);
    const passwordCheck = validateSignupPassword(newPassword);
    if (!passwordCheck.valid) {
      res.status(400).json({
        success: false,
        error: passwordCheck.errorMessage || "Password does not meet security requirements."
      });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || !target.id) {
      res.status(404).json({ success: false, error: "User not found." });
      return;
    }
    if (target.role === "admin" || target.username.toLowerCase() === "admin") {
      res.status(400).json({ success: false, error: "Cannot reset protected admin account here." });
      return;
    }
    const now = Date.now();
    const shouldActivate = activateAccount || !target.status;
    await fbPatch(`app_users/${target.dbKey}`, {
      id: target.id,
      ownerId: target.ownerId || target.id,
      passwordHash: hashPassword(newPassword),
      password: null,
      pinFailedAttempts: null,
      resetPinHash: null,
      resetExpiresAt: null,
      resetFailedAttempts: null,
      sessionsRevokedBefore: now,
      ...shouldActivate ? {
        status: "active",
        activatedAt: target.activatedAt || now,
        approvedAt: target.approvedAt || now,
        activationPin: null,
        activationPinHash: null,
        activationExpiresAt: null
      } : {}
    });
    const sessionsObj = await fbGet("admin_logins") || {};
    const matchingSessions = Object.values(sessionsObj).filter(
      (s) => s && isValidRouteId(s.id) && doesSessionBelongToUser(s, target) && s.status !== "signed_out"
    );
    if (matchingSessions.length > 0) {
      await Promise.all(
        matchingSessions.flatMap((s) => [
          revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
          fbPatch(`admin_logins/${s.id}`, {
            status: "signed_out",
            lastActiveTime: now,
            currentAction: "Password Reset by Admin"
          }).catch(() => {
          })
        ])
      );
    }
    res.json({
      success: true,
      status: shouldActivate ? "active" : target.status,
      activatedAt: shouldActivate ? target.activatedAt || now : target.activatedAt
    });
  });
  app2.delete("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
    const userId = String(req.params.id || "").trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: "Invalid user ID." });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || target.role === "admin" || target.username.toLowerCase() === "admin") {
      res.status(400).json({ success: false, error: "Cannot delete admin user." });
      return;
    }
    const now = Date.now();
    await fbDelete(`app_users/${target.dbKey}`);
    const sessionsObj = await fbGet("admin_logins") || {};
    const matching = Object.values(sessionsObj).filter(
      (s) => s && isValidRouteId(s.id) && doesSessionBelongToUser(s, target) && s.status === "active"
    );
    await Promise.all(
      matching.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
        fbPatch(`admin_logins/${s.id}`, {
          status: "signed_out",
          lastActiveTime: now,
          currentAction: "Account Removed"
        }).catch(() => {
        })
      ])
    );
    res.json({ success: true });
  });
  app2.post("/api/admin/users/:id/resend-activation", requireAuth, requireAdmin, async (req, res) => {
    const userId = String(req.params.id || "").trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ sent: false, error: "Invalid user ID." });
      return;
    }
    const userRecord = await findStoredUserById(userId);
    if (!userRecord || !userRecord.id) {
      res.status(404).json({ sent: false, error: "User not found." });
      return;
    }
    if (userRecord.status === "active") {
      res.json({ sent: false, error: "Account is already active." });
      return;
    }
    const now = Date.now();
    const pin = generateActivationPin();
    const activationExpiresAt = now + ACTIVATION_PIN_EXPIRY_MS;
    await fbPatch(`app_users/${userRecord.dbKey}`, {
      status: "approved_pending_pin",
      activationPin: null,
      activationPinHash: hashActivationPin(userRecord.id, pin),
      pinFailedAttempts: 0,
      approvedAt: userRecord.approvedAt || now,
      activationSentAt: now,
      activationExpiresAt
    });
    if (!userRecord.email) {
      res.json({ sent: false, pin });
      return;
    }
    const cfg = await getAppConfig();
    const { emailSent, provider, error } = await dispatchApprovalPinEmail({
      toEmail: userRecord.email,
      username: userRecord.username,
      pin,
      expiresAtText: formatDateTimeDDMMYYYY(activationExpiresAt),
      cfg
    });
    if (!emailSent) {
      await createEmailDeliveryFailureAlert({
        context: "Resend Activation PIN Email",
        targetEmail: userRecord.email,
        username: userRecord.username,
        userId: userRecord.id,
        provider,
        error
      });
    }
    res.json({ sent: emailSent, provider, email: userRecord.email, pin: emailSent ? void 0 : pin });
  });
  app2.post("/api/admin/users/:id/sign-out", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const userId = String(req.params.id || "").trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: "Invalid user ID." });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || !target.id) {
      res.status(404).json({ success: false, error: "User not found." });
      return;
    }
    if (target.role === "admin" || target.username.toLowerCase() === "admin" || target.id === auth.uid) {
      res.status(400).json({ success: false, error: "Cannot sign out protected admin or your own account here." });
      return;
    }
    const now = Date.now();
    await fbPatch(`app_users/${target.dbKey}`, { sessionsRevokedBefore: now });
    const sessionsObj = await fbGet("admin_logins") || {};
    const matching = Object.values(sessionsObj).filter(
      (s) => s && isValidRouteId(s.id) && s.id !== auth.sid && doesSessionBelongToUser(s, target) && s.status !== "signed_out"
    );
    await Promise.all(
      matching.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
        fbPatch(`admin_logins/${s.id}`, {
          status: "signed_out",
          lastActiveTime: now,
          currentAction: "Signed out by Admin"
        }).catch(() => {
        })
      ])
    );
    res.json({ success: true, revokedSessions: matching.length });
  });
  app2.delete("/api/admin/users/:id/sessions", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const userId = String(req.params.id || "").trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: "Invalid user ID." });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || !target.id) {
      res.status(404).json({ success: false, error: "User not found." });
      return;
    }
    if (target.role === "admin" || target.username.toLowerCase() === "admin" || target.id === auth.uid) {
      res.status(400).json({ success: false, error: "Cannot clear status for protected admin or your own account." });
      return;
    }
    const now = Date.now();
    await fbPatch(`app_users/${target.dbKey}`, { sessionsRevokedBefore: now });
    const sessionsObj = await fbGet("admin_logins") || {};
    const matching = Object.values(sessionsObj).filter(
      (s) => s && isValidRouteId(s.id) && s.id !== auth.sid && doesSessionBelongToUser(s, target)
    );
    await Promise.all(
      matching.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
        fbDelete(`admin_logins/${s.id}`).catch(() => {
        })
      ])
    );
    res.json({ success: true, clearedSessions: matching.length });
  });
  app2.post("/api/admin/sessions/revoke-by-status", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const targetStatus = String(req.body?.status || "").trim().toLowerCase();
    if (targetStatus !== "online" && targetStatus !== "idle") {
      res.status(400).json({ success: false, error: 'Status must be "online" or "idle".' });
      return;
    }
    const sessionsObj = await fbGet("admin_logins") || {};
    const now = Date.now();
    const onlineThresholdMs = 90 * 1e3;
    const toRevoke = Object.values(sessionsObj).filter((s) => {
      if (!s || !isValidRouteId(s.id) || s.id === auth.sid || s.status !== "active") return false;
      const lastSeen = s.lastActiveTime || s.loginTime || 0;
      const isOnline = now - lastSeen <= onlineThresholdMs;
      return targetStatus === "online" ? isOnline : !isOnline;
    });
    await Promise.all(
      toRevoke.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, s.ownerId || auth.uid),
        fbPatch(`admin_logins/${s.id}`, {
          status: "signed_out",
          lastActiveTime: now,
          currentAction: "Signed out by Admin"
        }).catch(() => {
        })
      ])
    );
    res.json({ success: true, revokedCount: toRevoke.length });
  });
  app2.post("/api/admin/sessions/:id/revoke", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const sessionId = String(req.params.id || "").trim();
    if (!isValidRouteId(sessionId)) {
      res.status(400).json({ success: false, error: "Invalid session ID." });
      return;
    }
    if (auth.sid && sessionId === auth.sid) {
      res.status(400).json({ success: false, error: "Cannot sign out your own current session from Live Activity." });
      return;
    }
    const existingSession = await fbGet(`admin_logins/${sessionId}`).catch(() => null);
    const now = Date.now();
    await Promise.all([
      revokeSessionRecord(sessionId, now + SESSION_TTL_MS, existingSession?.ownerId || auth.uid),
      fbPatch(`admin_logins/${sessionId}`, {
        status: "signed_out",
        lastActiveTime: now,
        currentAction: "Signed out by Admin"
      })
    ]);
    res.json({ success: true });
  });
  app2.delete("/api/admin/sessions/inactive", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const statusFilter = String(req.query.status || "inactive").trim().toLowerCase();
    if (!["inactive", "online", "idle", "signed_out"].includes(statusFilter)) {
      res.status(400).json({ success: false, error: "Invalid session status filter." });
      return;
    }
    const sessionsObj = await fbGet("admin_logins") || {};
    const now = Date.now();
    const onlineThresholdMs = 90 * 1e3;
    const staleThreshold = now - 2 * 60 * 1e3;
    const toRemove = Object.values(sessionsObj).filter((s) => {
      if (!s || !isValidRouteId(s.id)) return false;
      if (s.id === auth.sid) return false;
      const lastSeen = s.lastActiveTime || s.loginTime || 0;
      const isOnline = s.status === "active" && now - lastSeen <= onlineThresholdMs;
      const isIdle = s.status === "active" && !isOnline;
      if (statusFilter === "online") return isOnline;
      if (statusFilter === "idle") return isIdle;
      if (statusFilter === "signed_out") return s.status === "signed_out";
      return s.status === "signed_out" || (s.lastActiveTime || 0) < staleThreshold;
    });
    await Promise.all(
      toRemove.map(async (s) => {
        await revokeSessionRecord(s.id, now + SESSION_TTL_MS, s.ownerId || auth.uid);
        await fbDelete(`admin_logins/${s.id}`);
      })
    );
    res.json({ success: true, clearedCount: toRemove.length });
  });
  app2.delete("/api/admin/sessions/:id", requireAuth, requireAdmin, async (req, res) => {
    const auth = req.auth;
    const sessionId = String(req.params.id || "").trim();
    if (!isValidRouteId(sessionId)) {
      res.status(400).json({ success: false, error: "Invalid session ID." });
      return;
    }
    if (auth.sid && sessionId === auth.sid) {
      res.status(400).json({ success: false, error: "Cannot clear your own current active session." });
      return;
    }
    const existingSession = await fbGet(`admin_logins/${sessionId}`).catch(() => null);
    const now = Date.now();
    await revokeSessionRecord(sessionId, now + SESSION_TTL_MS, existingSession?.ownerId || auth.uid);
    await fbDelete(`admin_logins/${sessionId}`);
    res.json({ success: true });
  });
  app2.patch("/api/admin/notifications/:id/read", requireAuth, requireAdmin, async (req, res) => {
    const notifId = String(req.params.id || "").trim();
    if (!isValidRouteId(notifId)) {
      res.status(400).json({ success: false, error: "Invalid notification ID." });
      return;
    }
    await fbPatch(`admin_notifications/${notifId}`, { read: true });
    res.json({ success: true });
  });
  app2.post("/api/admin/notifications/read-all", requireAuth, requireAdmin, async (_req, res) => {
    const notifsObj = await fbGet("admin_notifications") || {};
    await Promise.all(
      Object.values(notifsObj).filter((n) => n && !n.read && isValidRouteId(n.id)).map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }))
    );
    res.json({ success: true });
  });
  app2.delete("/api/admin/notifications", requireAuth, requireAdmin, async (_req, res) => {
    await fbDelete("admin_notifications");
    res.json({ success: true });
  });
  const ALLOWED_SUPPORT_CATEGORIES = /* @__PURE__ */ new Set([
    "general",
    "technical",
    "account_help",
    "qr_attendance",
    "feedback"
  ]);
  app2.post("/api/support/inquiries", supportLimiter, async (req, res) => {
    try {
      const senderName = String(req.body?.senderName || "").trim().slice(0, 100);
      const senderContact = String(req.body?.senderContact || "").trim().slice(0, 140);
      const subject = String(req.body?.subject || "").trim().slice(0, 140);
      const message = String(req.body?.message || "").trim().slice(0, 2e3);
      const rawCategory = String(req.body?.category || "general").trim();
      const category = ALLOWED_SUPPORT_CATEGORIES.has(rawCategory) ? rawCategory : "general";
      if (senderName.length < 2) {
        res.status(400).json({ success: false, message: "Please enter your name (at least 2 characters)." });
        return;
      }
      if (subject.length < 2) {
        res.status(400).json({ success: false, message: "Please enter a subject for your inquiry." });
        return;
      }
      if (message.length < 3) {
        res.status(400).json({ success: false, message: "Please enter your comment or inquiry message." });
        return;
      }
      let senderUserId;
      let senderUsername;
      let senderRole = req.body?.senderRole === "student" ? "student" : req.body?.senderRole === "lecturer" ? "lecturer" : "visitor";
      const verified = await verifySessionRequest(req).catch(() => ({
        auth: null,
        viaCookie: false,
        errorStatus: 401,
        errorMessage: ""
      }));
      if (verified?.auth) {
        if (verified.viaCookie && !isValidCookieMutationRequest(req)) {
          res.status(403).json({ success: false, message: "Cross-origin cookie request blocked." });
          return;
        }
        senderUserId = verified.auth.uid;
        senderUsername = verified.auth.username;
        senderRole = verified.auth.role;
      }
      const now = Date.now();
      const inquiryId = `inq_${now}_${crypto.randomBytes(4).toString("hex")}`;
      const referenceCode = `SUP-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const inquiry = {
        id: inquiryId,
        ownerId: senderUserId || "admin",
        referenceCode,
        senderName,
        senderContact,
        senderRole,
        ...senderUserId ? { senderUserId } : {},
        ...senderUsername ? { senderUsername } : {},
        category,
        subject,
        message,
        status: "open",
        read: false,
        createdAt: now,
        updatedAt: now
      };
      await fbPut(`support_inquiries/${inquiryId}`, inquiry);
      res.json({
        success: true,
        inquiry: {
          id: inquiry.id,
          referenceCode: inquiry.referenceCode,
          createdAt: inquiry.createdAt
        },
        message: `Your inquiry (${referenceCode}) has been delivered to the Admin Inbox.`
      });
    } catch {
      res.status(500).json({ success: false, message: "Could not send support inquiry right now." });
    }
  });
  app2.patch("/api/admin/support-inquiries/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const auth = req.auth;
      const inquiryId = String(req.params.id || "").trim();
      if (!isValidRouteId(inquiryId)) {
        res.status(400).json({ success: false, error: "Invalid inquiry ID." });
        return;
      }
      const existing = await fbGet(`support_inquiries/${inquiryId}`);
      if (!existing || !existing.id) {
        res.status(404).json({ success: false, error: "Support inquiry not found." });
        return;
      }
      const now = Date.now();
      const nextRead = typeof req.body?.read === "boolean" ? req.body.read : true;
      const nextStatus = req.body?.status === "resolved" || req.body?.status === "open" ? req.body.status : existing.status || "open";
      const hasReply = typeof req.body?.adminReply === "string";
      const trimmedReply = hasReply ? req.body.adminReply.trim().slice(0, 1500) : void 0;
      const patchPayload = {
        read: nextRead,
        status: trimmedReply ? "resolved" : nextStatus,
        updatedAt: now,
        ...trimmedReply ? {
          adminReply: trimmedReply,
          repliedAt: now,
          repliedBy: auth.username
        } : {}
      };
      await fbPatch(`support_inquiries/${inquiryId}`, patchPayload);
      const updated = { ...existing, ...patchPayload };
      if (trimmedReply && existing.senderUserId && trimmedReply !== existing.adminReply) {
        await createUserSystemNotification({
          userId: existing.senderUserId,
          type: "support_reply",
          title: `Admin Reply (${existing.referenceCode})`,
          message: `Re: "${existing.subject}" \u2014 ${trimmedReply}`
        });
      }
      res.json({ success: true, inquiry: updated });
    } catch {
      res.status(500).json({ success: false, error: "Failed to update support inquiry." });
    }
  });
  app2.delete("/api/admin/support-inquiries/:id", requireAuth, requireAdmin, async (req, res) => {
    const inquiryId = String(req.params.id || "").trim();
    if (!isValidRouteId(inquiryId)) {
      res.status(400).json({ success: false, error: "Invalid inquiry ID." });
      return;
    }
    await fbDelete(`support_inquiries/${inquiryId}`);
    res.json({ success: true });
  });
  app2.delete("/api/admin/support-inquiries", requireAuth, requireAdmin, async (req, res) => {
    const scope = String(req.query.scope || "resolved").trim().toLowerCase();
    if (scope === "all") {
      await fbDelete("support_inquiries");
      res.json({ success: true });
      return;
    }
    const itemsObj = await fbGet("support_inquiries") || {};
    await Promise.all(
      Object.values(itemsObj).filter((item) => item && item.status === "resolved" && isValidRouteId(item.id)).map((item) => fbDelete(`support_inquiries/${item.id}`))
    );
    res.json({ success: true });
  });
  app2.use((err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = typeof err?.status === "number" ? err.status : typeof err?.statusCode === "number" ? err.statusCode : 500;
    if (req.path.startsWith("/api")) {
      if (status === 400 && err?.type === "entity.parse.failed") {
        res.status(400).json({ success: false, error: "Invalid JSON request body.", message: "Invalid JSON request body." });
        return;
      }
      const formatted = formatAuthServerError(err, "Unexpected server error.");
      res.status(status >= 400 && status < 600 ? status : formatted.status).json({
        success: false,
        error: formatted.message,
        message: formatted.message
      });
      return;
    }
    next(err);
  });
  return app2;
}

// api/_entry.ts
var app = createApiApp();
function handler(req, res) {
  const rawUrl = req.url || "/";
  const parsed = new URL(rawUrl, "http://localhost");
  const vpath = parsed.searchParams.get("__vpath");
  if (vpath !== null) {
    parsed.searchParams.delete("__vpath");
    const qs = parsed.searchParams.toString();
    const normalizedPath = vpath.startsWith("/") ? vpath : `/${vpath}`;
    const targetPath = normalizedPath.startsWith("/api/") ? normalizedPath : `/api${normalizedPath === "/" ? "" : normalizedPath}`;
    req.url = `${targetPath}${qs ? `?${qs}` : ""}`;
  }
  return app(req, res);
}
export {
  handler as default
};
