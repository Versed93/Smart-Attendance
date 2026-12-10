import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import process from 'node:process';
import nodemailer from 'nodemailer';
import type {
  AppUser,
  AdminSessionActivity,
  AdminNotification,
  CollaboratorOption,
  CourseProfile,
  EmailDeliveryStatus,
  EmailProviderType,
  SheetTabOwnershipResult,
  Student,
  SupportInquiry,
  SupportInquiryCategory,
  UserNotification,
} from './types.ts';
import { PRE_REGISTERED_STUDENTS, type PreRegisteredStudent } from './studentList.ts';
import { validateSignupPassword } from './utils/passwordPolicy.ts';
import { detectSharedPlatformFromMetadata } from './utils/qrSecurity.ts';
import { formatDateDDMMYYYY, formatDateTimeDDMMYYYY } from './utils/dateFormat.ts';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE_NAME = 'sa_session';
const ACTIVATION_PIN_EXPIRY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SUPPORT_EMAIL = 'support@smartattend.plus';

const loadLocalEnvIfPresent = () => {
  const loader = (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (typeof loader !== 'function') return;
  for (const envPath of ['.env.local', '.env']) {
    try {
      loader(envPath);
    } catch {
      // File not present or unreadable
    }
  }
};
loadLocalEnvIfPresent();

const normalizeEnvString = (raw: string | undefined): string =>
  (raw || '').trim().replace(/^["']|["']$/g, '').trim();

const getFirebaseDbUrlOptional = (): string =>
  normalizeEnvString(
    process.env.FIREBASE_DATABASE_URL || process.env.FIREBASE_DB_URL
  )
    .replace(/\.json$/i, '')
    .replace(/\/+$/, '');

const getFirebaseDbUrl = (): string => {
  const configured = getFirebaseDbUrlOptional();
  if (!configured) {
    throw new DatabaseHttpError('config', 500, 'FIREBASE_DATABASE_URL is not configured.');
  }
  return configured;
};

const getFirebaseDbSecret = (): string =>
  normalizeEnvString(
    process.env.FIREBASE_DATABASE_SECRET ||
      process.env.FIREBASE_DB_SECRET ||
      process.env.DATABASE_SECRET ||
      process.env.FIREBASE_SECRET
  );

let resolvedAuthSecret: string | null = null;
let authSecretPromise: Promise<string> | null = null;

const ENV_ADMIN_DEFAULT_PASSWORD = normalizeEnvString(process.env.ADMIN_DEFAULT_PASSWORD);
const HAS_CUSTOM_ADMIN_DEFAULT_PASSWORD =
  Boolean(ENV_ADMIN_DEFAULT_PASSWORD) && validateSignupPassword(ENV_ADMIN_DEFAULT_PASSWORD).valid;
const CONFIGURED_DEFAULT_SCRIPT_URL = normalizeEnvString(
  process.env.APPS_SCRIPT_URL || process.env.GOOGLE_SCRIPT_URL
);
const isConfiguredScriptUrl = (url: string | undefined): boolean => {
  const clean = String(url || '').trim();
  return Boolean(
    clean &&
      clean.startsWith('https://script.google.com/') &&
      !clean.endsWith('/dev')
  );
};
const MAX_PIN_FAILED_ATTEMPTS = 5;
const RESET_PIN_EXPIRY_MS = 15 * 60 * 1000;
const RESET_RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_RESET_FAILED_ATTEMPTS = 5;
const ALLOWED_ATTENDANCE_STATUSES = new Set(['P', 'A', 'M', 'E', 'L']);

type IntegrationType = 'google_sheets' | 'airtable' | 'firebase';

interface StoredAppUser extends Omit<AppUser, 'password'> {
  password?: string;
  passwordHash?: string;
  activationPin?: string;
  activationPinHash?: string;
  pinFailedAttempts?: number;
  resetPinHash?: string;
  resetExpiresAt?: number;
  resetRequestedAt?: number;
  resetFailedAttempts?: number;
  sessionsRevokedBefore?: number;
}

const generateActivationPin = (): string => crypto.randomInt(100000, 1000000).toString();
const hashResetPin = (userId: string, pin: string): string =>
  crypto.createHash('sha256').update(`${userId}:${pin}`).digest('hex');
const hashActivationPin = (userId: string, pin: string): string =>
  crypto.createHash('sha256').update(`act:${userId}:${pin}`).digest('hex');

const isValidRouteId = (val: unknown): val is string =>
  typeof val === 'string' &&
  /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/.test(val.trim()) &&
  !val.includes('..');

function assertSafeFirebasePath(dbPath: string): string {
  const cleanPath = String(dbPath || '').replace(/^\/+|\/+$/g, '');
  if (!cleanPath || cleanPath.length > 512) {
    throw new DatabaseHttpError('path', 400, 'Invalid database path.');
  }
  const segments = cleanPath.split('/');
  for (const seg of segments) {
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('..') ||
      /[\s?#[\]]/.test(seg)
    ) {
      throw new DatabaseHttpError('path', 400, 'Invalid database path segment.');
    }
  }
  return cleanPath;
}

function getDistanceFromLatLonInM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLambda = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

interface AuthTokenPayload {
  uid: string;
  username: string;
  role: 'admin' | 'lecturer';
  sid: string;
  iat: number;
  exp: number;
}

interface AuthenticatedRequest extends Request {
  auth?: AuthTokenPayload;
}

const toFirebaseKey = (raw: string): string => raw.replace(/[^a-zA-Z0-9_-]/g, '_');

const normalizeStudentId = (val: string): string => val.trim().replace(/\s+/g, '').toUpperCase();
const toStudentFirebaseKey = (studentId: string): string => toFirebaseKey(normalizeStudentId(studentId));
const toCourseKey = (name: string): string => {
  const clean = name.trim();
  return clean ? clean.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase() : 'GENERAL_SESSION';
};
const normalizeCourseNameKey = (name: string): string =>
  name.replace(/\s+/g, ' ').trim().toUpperCase();
const isSameCourse = (course: CourseProfile, cleanName: string): boolean => {
  if (!cleanName) return false;
  if (normalizeCourseNameKey(course.courseName) === normalizeCourseNameKey(cleanName)) return true;
  if (course.id === toCourseKey(cleanName)) return true;
  return false;
};
const sanitizeCoursePath = (str: string): string => str.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase();
const getSessionDateId = (): string => new Date().toISOString().slice(0, 10);

const buildDbUrl = (dbPath: string): string => {
  const cleanPath = assertSafeFirebasePath(dbPath);
  const params = new URLSearchParams();
  const dbSecret = getFirebaseDbSecret();
  if (dbSecret) {
    params.set('auth', dbSecret);
  }
  params.set('_ts', String(Date.now()));
  return `${getFirebaseDbUrl()}/${cleanPath}.json?${params.toString()}`;
};

async function getAuthSecret(): Promise<string> {
  const envAuthSecret = normalizeEnvString(process.env.AUTH_SECRET);
  if (envAuthSecret) {
    resolvedAuthSecret = envAuthSecret;
    return envAuthSecret;
  }
  if (resolvedAuthSecret) return resolvedAuthSecret;
  if (authSecretPromise) return authSecretPromise;
  authSecretPromise = (async () => {
    try {
      const stored = await fbGet<string>('app_config/_auth_hmac_secret');
      if (typeof stored === 'string' && stored.trim().length >= 32) {
        resolvedAuthSecret = stored.trim();
        return resolvedAuthSecret;
      }
    } catch {
      // Fall through and generate a random runtime secret
    }
    const generated = crypto.randomBytes(32).toString('hex');
    resolvedAuthSecret = generated;
    await fbPut('app_config/_auth_hmac_secret', generated).catch(() => { /* ignore */ });
    return generated;
  })();
  try {
    return await authSecretPromise;
  } finally {
    authSecretPromise = null;
  }
}

class DatabaseHttpError extends Error {
  status: number;
  operation: string;
  constructor(operation: string, status: number, message?: string) {
    super(message || `Database ${operation} failed (${status})`);
    this.name = 'DatabaseHttpError';
    this.status = status;
    this.operation = operation;
  }
}

function formatAuthServerError(err: unknown, fallbackMessage: string): { status: number; message: string } {
  const errMsg = err instanceof Error ? err.message : String(err);
  console.error('[Auth Error]', errMsg);
  if (err instanceof DatabaseHttpError) {
    if (err.status === 401 || err.status === 403) {
      if (!getFirebaseDbSecret()) {
        return {
          status: 500,
          message:
            'Database authentication is not configured on this server (missing FIREBASE_DATABASE_SECRET). Add FIREBASE_DATABASE_SECRET and FIREBASE_DATABASE_URL in your deployment environment variables and redeploy.',
        };
      }
      return {
        status: 500,
        message:
          'Database authentication was rejected (HTTP 401/403). Verify FIREBASE_DATABASE_SECRET and FIREBASE_DATABASE_URL in your deployment environment variables.',
      };
    }
    if (err.status === 404) {
      return {
        status: 500,
        message:
          'Database endpoint returned 404. Verify FIREBASE_DATABASE_URL in your deployment environment variables.',
      };
    }
  }
  return { status: 500, message: fallbackMessage };
}

async function fbGet<T>(dbPath: string): Promise<T | null> {
  const res = await fetch(buildDbUrl(dbPath), { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new DatabaseHttpError('read', res.status);
  }
  return (await res.json()) as T | null;
}

async function fbPut(dbPath: string, payload: unknown): Promise<void> {
  const res = await fetch(buildDbUrl(dbPath), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new DatabaseHttpError('write', res.status);
  }
}

async function fbPatch(dbPath: string, payload: unknown): Promise<void> {
  const res = await fetch(buildDbUrl(dbPath), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new DatabaseHttpError('update', res.status);
  }
}

async function fbDelete(dbPath: string): Promise<void> {
  const res = await fetch(buildDbUrl(dbPath), { method: 'DELETE' });
  if (!res.ok && res.status !== 404) {
    throw new DatabaseHttpError('delete', res.status);
  }
}

interface NormalizedStoredUser extends StoredAppUser {
  dbKey: string;
}

function listStoredUsers(usersObj: Record<string, StoredAppUser> | null | undefined): NormalizedStoredUser[] {
  if (!usersObj || typeof usersObj !== 'object') return [];
  const result: NormalizedStoredUser[] = [];
  for (const [key, raw] of Object.entries(usersObj)) {
    if (!raw || typeof raw !== 'object') continue;
    const cleanUsername = typeof raw.username === 'string' ? raw.username.trim() : '';
    if (!cleanUsername) continue;
    const cleanId = (typeof raw.id === 'string' && raw.id.trim()) || key;
    const cleanEmail = typeof raw.email === 'string' ? raw.email.trim() : '';
    result.push({
      ...raw,
      id: cleanId,
      ownerId: (typeof raw.ownerId === 'string' && raw.ownerId.trim()) || cleanId,
      username: cleanUsername,
      email: cleanEmail,
      dbKey: key,
    });
  }
  return result;
}

async function findStoredUserById(userId: string): Promise<NormalizedStoredUser | null> {
  const cleanId = userId.trim();
  if (!cleanId) return null;
  const direct = await fbGet<StoredAppUser>(`app_users/${cleanId}`);
  if (direct && typeof direct === 'object' && typeof direct.username === 'string' && direct.username.trim()) {
    return {
      ...direct,
      id: (typeof direct.id === 'string' && direct.id.trim()) || cleanId,
      ownerId: (typeof direct.ownerId === 'string' && direct.ownerId.trim()) || cleanId,
      username: direct.username.trim(),
      email: typeof direct.email === 'string' ? direct.email.trim() : '',
      dbKey: cleanId,
    };
  }
  const usersObj = await fbGet<Record<string, StoredAppUser>>('app_users');
  return listStoredUsers(usersObj).find((u) => u.id === cleanId || u.dbKey === cleanId) || null;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPasswordHash(password: string, storedHash: string): boolean {
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const [, salt, hashHex] = parts;
    if (!salt || !hashHex) return false;
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    const expectedBuf = Buffer.from(hashHex, 'hex');
    if (derivedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

async function verifyAndUpgradeUserPassword(
  user: StoredAppUser & { dbKey?: string },
  plainPassword: string
): Promise<boolean> {
  const dbKey = user.dbKey || user.id;
  if (typeof user.passwordHash === 'string' && user.passwordHash.startsWith('scrypt$')) {
    return verifyPasswordHash(plainPassword, user.passwordHash);
  }
  if (typeof user.password === 'string' && user.password.length > 0) {
    const matched = timingSafeStringEqual(plainPassword, user.password);
    if (matched) {
      const upgradedHash = hashPassword(plainPassword);
      await fbPatch(`app_users/${dbKey}`, {
        passwordHash: upgradedHash,
        password: null,
      }).catch(() => { /* ignore */ });
    }
    return matched;
  }
  return false;
}

async function signSessionToken(payload: AuthTokenPayload): Promise<string> {
  const secret = await getAuthSecret();
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

async function verifySessionToken(token: string): Promise<AuthTokenPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  if (!timingSafeStringEqual(signature, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as AuthTokenPayload;
    if (!parsed || !parsed.uid || !parsed.username || !parsed.role || !parsed.exp) return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

const PIN_CHALLENGE_TTL_MS = 15 * 60 * 1000;

interface PinChallengePayload {
  purpose: 'pin_activation';
  uid: string;
  iat: number;
  exp: number;
}

async function signPinChallengeToken(uid: string): Promise<string> {
  const now = Date.now();
  const payload: PinChallengePayload = {
    purpose: 'pin_activation',
    uid,
    iat: now,
    exp: now + PIN_CHALLENGE_TTL_MS,
  };
  const secret = await getAuthSecret();
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

async function verifyPinChallengeToken(token: string): Promise<PinChallengePayload | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  if (!timingSafeStringEqual(signature, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as PinChallengePayload;
    if (!parsed || parsed.purpose !== 'pin_activation' || !parsed.uid || !parsed.exp) return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

const QR_TOKEN_VALIDITY_MS = 60 * 1000;
const CHECKIN_GRANT_VALIDITY_MS = 10 * 60 * 1000;
const PIN_CACHE_TTL_MS = 3000;
const ROSTER_CACHE_TTL_MS = 30 * 1000;

function computeClientDeviceHash(deviceNonce: unknown, userAgent: unknown): string {
  const cleanNonce = typeof deviceNonce === 'string' ? deviceNonce.trim() : '';
  if (!cleanNonce || cleanNonce.length < 16) return '';
  const ua = typeof userAgent === 'string' ? userAgent.trim() : '';
  return crypto.createHash('sha256').update(`${cleanNonce}|${ua}`).digest('hex').slice(0, 32);
}

interface QrTokenPayload {
  v: 1;
  iat: number;
  exp: number;
  courseName: string;
  courseId: string;
  ownerId?: string;
  week: string;
  sessionKey: string;
  pinRequired: boolean;
  offline?: boolean;
  geoLat?: number;
  geoLng?: number;
  geoRad?: number;
}

interface CheckinGrantPayload {
  v: 1;
  nonce: string;
  iat: number;
  exp: number;
  courseName: string;
  courseId: string;
  ownerId?: string;
  week: string;
  sessionKey: string;
  pinRequired: boolean;
  deviceHash?: string;
  geoLat?: number;
  geoLng?: number;
  geoRad?: number;
}

interface ClassroomPinConfig {
  enabled: boolean;
  pin: string;
  courseName: string;
  week: string;
  ownerId?: string;
  updatedAt: number;
  updatedBy?: string;
}

interface StoredOwnedExpiryRecord {
  ownerId?: string;
  exp: number;
}

const readOwnedExpiryMs = (raw: unknown): number => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && typeof (raw as { exp?: unknown }).exp === 'number') {
    return (raw as { exp: number }).exp;
  }
  return 0;
};

const activePinCache = new Map<string, { config: ClassroomPinConfig; fetchedAt: number }>();
const courseRosterCache = new Map<string, { students: PreRegisteredStudent[]; fetchedAt: number }>();
const usedScanNonces = new Map<string, number>();
const checkinGrantPinFailures = new Map<string, number>();
const checkinGrantLookupCounts = new Map<string, number>();
const revokedSessionsCache = new Map<string, number>();
let lastDbMaintenanceAt = 0;

async function revokeSessionRecord(
  sessionId: string,
  expMs = Date.now() + SESSION_TTL_MS,
  ownerId = 'admin'
): Promise<void> {
  const cleanSid = String(sessionId || '').trim();
  if (!isValidRouteId(cleanSid)) return;
  const cleanOwnerId = String(ownerId || '').trim() || 'admin';
  revokedSessionsCache.set(cleanSid, expMs);
  await fbPut(`revoked_sessions/${cleanSid}`, { ownerId: cleanOwnerId, exp: expMs }).catch(() => { /* ignore */ });
}

async function isSessionRevoked(sessionId: string): Promise<boolean> {
  const cleanSid = String(sessionId || '').trim();
  if (!cleanSid || !isValidRouteId(cleanSid)) return true;
  const cachedExp = revokedSessionsCache.get(cleanSid);
  if (cachedExp !== undefined) {
    if (Date.now() <= cachedExp) return true;
    revokedSessionsCache.delete(cleanSid);
  }
  const remoteRaw = await fbGet<number | StoredOwnedExpiryRecord>(`revoked_sessions/${cleanSid}`).catch(() => null);
  const remoteExp = readOwnedExpiryMs(remoteRaw);
  if (remoteExp > 0) {
    revokedSessionsCache.set(cleanSid, remoteExp);
    return true;
  }
  return false;
}

function pruneUsedScanNonces(now: number): void {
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

  if (now - lastDbMaintenanceAt > 10 * 60 * 1000) {
    lastDbMaintenanceAt = now;
    const todayPrefix = `${getSessionDateId()}_`;
    void (async () => {
      try {
        const [noncesObj, pinsObj, revokedObj] = await Promise.all([
          fbGet<Record<string, number | StoredOwnedExpiryRecord>>('used_qr_nonces'),
          fbGet<Record<string, ClassroomPinConfig>>('classroom_pins'),
          fbGet<Record<string, number | StoredOwnedExpiryRecord>>('revoked_sessions'),
        ]);
        if (noncesObj && typeof noncesObj === 'object') {
          const expiredPatch: Record<string, null> = {};
          for (const [k, rawVal] of Object.entries(noncesObj)) {
            const exp = readOwnedExpiryMs(rawVal);
            if (exp > 0 && now > exp) {
              expiredPatch[k] = null;
            }
          }
          if (Object.keys(expiredPatch).length > 0) {
            await fbPatch('used_qr_nonces', expiredPatch).catch(() => { /* ignore */ });
          }
        }
        if (pinsObj && typeof pinsObj === 'object') {
          const oldPinPatch: Record<string, null> = {};
          for (const k of Object.keys(pinsObj)) {
            if (/^\d{4}-\d{2}-\d{2}_/.test(k) && !k.startsWith(todayPrefix)) {
              oldPinPatch[k] = null;
              activePinCache.delete(k);
            }
          }
          if (Object.keys(oldPinPatch).length > 0) {
            await fbPatch('classroom_pins', oldPinPatch).catch(() => { /* ignore */ });
          }
        }
        if (revokedObj && typeof revokedObj === 'object') {
          const expiredRevoked: Record<string, null> = {};
          for (const [k, rawVal] of Object.entries(revokedObj)) {
            const exp = readOwnedExpiryMs(rawVal);
            if (exp > 0 && now > exp) {
              expiredRevoked[k] = null;
              revokedSessionsCache.delete(k);
            }
          }
          if (Object.keys(expiredRevoked).length > 0) {
            await fbPatch('revoked_sessions', expiredRevoked).catch(() => { /* ignore */ });
          }
        }
      } catch {
        // Ignore background cleanup errors
      }
    })();
  }
}

function generateClassroomPin(): string {
  return String(crypto.randomInt(1000, 10000));
}

function buildCourseSessionSegment(params: {
  courseName?: string;
  courseId?: string;
  matchedCourse?: CourseProfile | null;
}): string {
  const course = params.matchedCourse || null;
  if (course) {
    const baseKey = toCourseKey(course.courseName);
    return course.id && course.id !== baseKey
      ? sanitizeCoursePath(course.id)
      : sanitizeCoursePath(course.courseName);
  }
  const cleanId = String(params.courseId || '').trim();
  if (cleanId) {
    return sanitizeCoursePath(cleanId);
  }
  const cleanName = String(params.courseName || '').trim();
  return cleanName ? sanitizeCoursePath(cleanName) : '';
}

function buildPinSessionKey(params: {
  courseName?: string;
  courseId?: string;
  matchedCourse?: CourseProfile | null;
}): string {
  const seg = buildCourseSessionSegment(params) || sanitizeCoursePath('General Session');
  return toFirebaseKey(`${getSessionDateId()}_${seg}`);
}

function buildLiveSessionPath(params: {
  courseName?: string;
  courseId?: string;
  matchedCourse?: CourseProfile | null;
}): string {
  const seg = buildCourseSessionSegment(params);
  return seg ? `${getSessionDateId()}_${seg}` : getSessionDateId();
}

async function readPinConfig(sessionKey: string): Promise<ClassroomPinConfig | null> {
  const cached = activePinCache.get(sessionKey);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < PIN_CACHE_TTL_MS) {
    return cached.config;
  }
  try {
    const remote = await fbGet<ClassroomPinConfig>(`classroom_pins/${sessionKey}`);
    if (remote && typeof remote === 'object' && typeof remote.pin === 'string') {
      activePinCache.set(sessionKey, { config: remote, fetchedAt: now });
      return remote;
    }
  } catch {
    // Fall back to in-memory cache if DB read temporarily fails
  }
  return cached?.config || null;
}

async function getOrUpdatePinConfig(params: {
  sessionKey: string;
  courseName: string;
  week: string;
  ownerId?: string;
  requirePin?: boolean;
  rotatePin?: boolean;
  updatedBy?: string;
}): Promise<ClassroomPinConfig> {
  const existing = await readPinConfig(params.sessionKey);
  const now = Date.now();
  const nextEnabled = params.requirePin !== undefined ? Boolean(params.requirePin) : (existing ? existing.enabled : true);
  const needNewPin = Boolean(params.rotatePin) || !existing || !/^\d{4}$/.test(existing.pin);
  const nextOwnerId = String(params.ownerId || existing?.ownerId || '').trim() || 'admin';

  if (!existing || nextEnabled !== existing.enabled || needNewPin || !existing.ownerId) {
    const nextConfig: ClassroomPinConfig = {
      enabled: nextEnabled,
      pin: needNewPin ? generateClassroomPin() : existing.pin,
      courseName: params.courseName,
      week: params.week,
      ownerId: nextOwnerId,
      updatedAt: now,
      updatedBy: params.updatedBy || existing?.updatedBy,
    };
    activePinCache.set(params.sessionKey, { config: nextConfig, fetchedAt: now });
    await fbPut(`classroom_pins/${params.sessionKey}`, nextConfig).catch(() => { /* ignore */ });
    return nextConfig;
  }

  return existing;
}

async function signQrToken(payload: QrTokenPayload): Promise<string> {
  const secret = await getAuthSecret();
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`qr:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

async function verifyQrToken(token: string): Promise<QrTokenPayload | null> {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(`qr:${encoded}`).digest('base64url');
  if (!timingSafeStringEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as QrTokenPayload;
    if (!parsed || parsed.v !== 1 || !parsed.iat || !parsed.exp || !parsed.sessionKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function signCheckinGrant(payload: CheckinGrantPayload): Promise<string> {
  const secret = await getAuthSecret();
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`grant:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

async function verifyCheckinGrant(token: string): Promise<CheckinGrantPayload | null> {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const secret = await getAuthSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(`grant:${encoded}`).digest('base64url');
  if (!timingSafeStringEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as CheckinGrantPayload;
    if (!parsed || parsed.v !== 1 || !parsed.nonce || !parsed.exp || !parsed.sessionKey) return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeUser(user: StoredAppUser): AppUser {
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
    role: rest.username?.toLowerCase() === 'admin' ? 'admin' : (rest.role || 'lecturer'),
    status: rest.status || 'active',
    email: rest.email || '',
    createdAt: rest.createdAt || 0,
  };
}

function normalizeCourse(raw: CourseProfile): CourseProfile {
  return {
    ...raw,
    selectedWeek: raw.selectedWeek || 'W1',
    students: Array.isArray(raw.students) ? raw.students : [],
    sharedWith: Array.isArray(raw.sharedWith) ? raw.sharedWith : [],
  };
}

function normalizeStudentsList(rawList: unknown): PreRegisteredStudent[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const normalized: PreRegisteredStudent[] = [];
  for (const item of rawList) {
    const rec = item as { id?: unknown; name?: unknown } | null;
    const id = String(rec?.id || '').trim().toUpperCase();
    const name = String(rec?.name || '').trim().toUpperCase();
    if (id && name && !seen.has(id)) {
      seen.add(id);
      normalized.push({ id, name });
    }
  }
  return normalized;
}

function areStudentRostersEqual(a: PreRegisteredStudent[] = [], b: PreRegisteredStudent[] = []): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (
      String(sa?.id || '').trim().toUpperCase() !== String(sb?.id || '').trim().toUpperCase() ||
      String(sa?.name || '').trim().toUpperCase() !== String(sb?.name || '').trim().toUpperCase()
    ) {
      return false;
    }
  }
  return true;
}

function canAccessCourse(course: CourseProfile, auth: AuthTokenPayload): boolean {
  if (auth.role === 'admin') return true;
  if (course.ownerId && course.ownerId === auth.uid) return true;
  if (!course.ownerId && course.createdBy && course.createdBy.toLowerCase() === auth.username.toLowerCase()) {
    return true;
  }
  if (
    Array.isArray(course.sharedWith) &&
    (course.sharedWith.includes(auth.uid) ||
      course.sharedWith.some((entry) => entry.toLowerCase() === auth.username.toLowerCase()))
  ) {
    return true;
  }
  return false;
}

function findCoursesMatching(
  coursesObj: Record<string, CourseProfile> | null | undefined,
  params: { courseId?: string; courseName?: string }
): CourseProfile[] {
  if (!coursesObj || typeof coursesObj !== 'object') return [];
  const allCourses = Object.values(coursesObj)
    .filter((c): c is CourseProfile => Boolean(c && c.id && c.courseName))
    .map(normalizeCourse);
  const cleanId = String(params.courseId || '').trim();
  if (cleanId) {
    const byId = allCourses.find((c) => c.id === cleanId);
    if (byId) return [byId];
  }
  const cleanName = String(params.courseName || '').trim();
  if (cleanName) {
    return allCourses.filter((c) => isSameCourse(c, cleanName));
  }
  return [];
}

function resolveCourseAccess(params: {
  coursesObj: Record<string, CourseProfile> | null | undefined;
  courseId?: string;
  courseName?: string;
  auth: AuthTokenPayload;
}): { allowed: boolean; course: CourseProfile | null } {
  const matches = findCoursesMatching(params.coursesObj, {
    courseId: params.courseId,
    courseName: params.courseName,
  });
  if (matches.length === 0) {
    return { allowed: params.auth.role === 'admin', course: null };
  }
  const accessible = matches.find((c) => canAccessCourse(c, params.auth)) || null;
  if (!accessible) {
    return { allowed: false, course: matches[0] };
  }
  return { allowed: true, course: accessible };
}

function isDirectOwnerOrShared(course: CourseProfile, auth: AuthTokenPayload): boolean {
  if (course.ownerId && course.ownerId === auth.uid) return true;
  if (!course.ownerId && course.createdBy && course.createdBy.toLowerCase() === auth.username.toLowerCase()) {
    return true;
  }
  if (!course.ownerId && !course.createdBy && auth.role === 'admin') {
    return true;
  }
  if (
    Array.isArray(course.sharedWith) &&
    (course.sharedWith.includes(auth.uid) ||
      course.sharedWith.some((entry) => entry.toLowerCase() === auth.username.toLowerCase()))
  ) {
    return true;
  }
  return false;
}

function sanitizeSharedWithIds(
  rawIds: unknown,
  allUsers: StoredAppUser[],
  excludeOwnerId?: string
): string[] {
  if (!Array.isArray(rawIds)) return [];
  const validIds = new Set(allUsers.filter((u) => u && u.id && (u.status || 'active') === 'active').map((u) => u.id));
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of rawIds) {
    const id = String(item || '').trim();
    if (!id || id === excludeOwnerId || !validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
  }
  return cleaned;
}

function parseOwnerTokens(rawOwner: unknown): string[] {
  return String(rawOwner || '')
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveSheetTabOwner(
  rawOwner: unknown,
  ownerExplicit: boolean,
  allUsers: StoredAppUser[]
): {
  recognized: boolean;
  tokens: string[];
  matchedUsers: StoredAppUser[];
  displayLabel: string;
} {
  const tokens = parseOwnerTokens(rawOwner);
  if (tokens.length === 0) {
    return { recognized: false, tokens: [], matchedUsers: [], displayLabel: '' };
  }
  const matchedUsers: StoredAppUser[] = [];
  const seenIds = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const user = allUsers.find(
      (u) =>
        u.username?.trim().toLowerCase() === lower ||
        (u.email && u.email.trim().toLowerCase() === lower)
    );
    if (user && !seenIds.has(user.id)) {
      seenIds.add(user.id);
      matchedUsers.push(user);
    }
  }
  const looksLikeEmail = tokens.some((t) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t));
  const recognized = ownerExplicit || matchedUsers.length > 0 || looksLikeEmail;
  const displayLabel =
    matchedUsers.length > 0
      ? matchedUsers.map((u) => u.username).join(', ')
      : tokens.join(', ');
  return { recognized, tokens, matchedUsers, displayLabel };
}

function doesAuthMatchSheetOwner(
  tokens: string[],
  auth: AuthTokenPayload,
  authUser: StoredAppUser | null
): boolean {
  const authUsername = auth.username.trim().toLowerCase();
  const authEmail = (authUser?.email || '').trim().toLowerCase();
  return tokens.some((token) => {
    const lower = token.toLowerCase();
    return lower === authUsername || (authEmail !== '' && lower === authEmail);
  });
}

function getDeviceLabel(ua: string): string {
  let os = 'Desktop';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  return `${browser} • ${os}`;
}

function sanitizePublicAppUrl(_rawUrl: unknown, req: Request): string {
  const configuredPublic = normalizeEnvString(process.env.PUBLIC_APP_URL);
  if (configuredPublic && /^https?:\/\//i.test(configuredPublic)) {
    return configuredPublic.split('?')[0].split('#')[0].replace(/\/?$/, '/');
  }
  const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const safeProto = /^https?$/i.test(protoHeader) ? protoHeader.toLowerCase() : 'https';
  const hostHeader = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
  const cleanHost = /^[A-Za-z0-9.:-]+$/.test(hostHeader) ? hostHeader : 'localhost:3000';
  return `${safeProto}://${cleanHost}/`.replace(/^https:\/\/ais-dev-/i, 'https://ais-pre-');
}

async function ensureAdminUserExists(): Promise<StoredAppUser | null> {
  const existing = await fbGet<StoredAppUser>('app_users/admin');
  if (existing && existing.id) {
    if (!existing.passwordHash) {
      if (typeof existing.password === 'string' && existing.password.length > 0) {
        const hash = hashPassword(existing.password);
        await fbPatch('app_users/admin', {
          passwordHash: hash,
          password: null,
          role: 'admin',
          status: 'active',
          ownerId: 'admin',
        });
        return { ...existing, passwordHash: hash, role: 'admin', status: 'active', ownerId: 'admin' };
      }
      if (HAS_CUSTOM_ADMIN_DEFAULT_PASSWORD) {
        const hash = hashPassword(ENV_ADMIN_DEFAULT_PASSWORD);
        await fbPatch('app_users/admin', {
          passwordHash: hash,
          password: null,
          role: 'admin',
          status: 'active',
          ownerId: 'admin',
        });
        return { ...existing, passwordHash: hash, role: 'admin', status: 'active', ownerId: 'admin' };
      }
      return null;
    }
    const patchAdmin: Record<string, unknown> = {};
    if (existing.password) patchAdmin.password = null;
    if (!existing.ownerId) patchAdmin.ownerId = 'admin';
    if (Object.keys(patchAdmin).length > 0) {
      await fbPatch('app_users/admin', patchAdmin).catch(() => { /* ignore */ });
    }
    return { ...existing, ownerId: existing.ownerId || 'admin' };
  }
  if (!HAS_CUSTOM_ADMIN_DEFAULT_PASSWORD) {
    return null;
  }
  const adminUser: StoredAppUser = {
    id: 'admin',
    ownerId: 'admin',
    username: 'admin',
    email: '',
    passwordHash: hashPassword(ENV_ADMIN_DEFAULT_PASSWORD),
    role: 'admin',
    status: 'active',
    createdAt: 0,
  };
  await fbPut('app_users/admin', adminUser);
  return adminUser;
}

function stripCrlf(raw: string): string {
  return String(raw || '').replace(/[\r\n]+/g, ' ').trim();
}

function extractValidEmail(raw: string): string {
  const cleaned = stripCrlf(raw);
  if (!cleaned) return '';
  const angleMatch = cleaned.match(/<([^<>\s]+@[^<>\s]+\.[^<>\s]+)>/);
  const candidate = (angleMatch ? angleMatch[1] : cleaned).trim().toLowerCase();
  if (candidate.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(candidate)) {
    return '';
  }
  return candidate;
}

async function getAppConfig(): Promise<{
  scriptUrl: string;
  scriptSecret: string;
  scriptSecretFromEnv: boolean;
  integrationType: IntegrationType;
  adminEmail: string;
  supportEmail: string;
  airtableToken: string;
  airtableFromEnv: boolean;
  airtableBaseId: string;
  airtableTableName: string;
  knownStudentsV2: PreRegisteredStudent[];
}> {
  const cfg = (await fbGet<Record<string, unknown>>('app_config')) || {};
  const scriptUrl =
    typeof cfg.script_url === 'string' && cfg.script_url.trim().startsWith('https://script.google.com/')
      ? cfg.script_url.trim()
      : CONFIGURED_DEFAULT_SCRIPT_URL;
  const envSecret = (process.env.APPS_SCRIPT_SECRET || process.env.GOOGLE_SCRIPT_SECRET || '').trim();
  const dbSecret = typeof cfg.script_secret === 'string' ? cfg.script_secret.trim() : '';
  const scriptSecret = envSecret || dbSecret;
  const integrationType: IntegrationType =
    cfg.integration_type === 'google_sheets' ||
    cfg.integration_type === 'airtable' ||
    cfg.integration_type === 'firebase'
      ? cfg.integration_type
      : 'google_sheets';
  const adminEmail = typeof cfg.admin_email === 'string' ? cfg.admin_email.trim() : '';
  const dbSupportEmail = typeof cfg.support_email === 'string' ? extractValidEmail(cfg.support_email) : '';
  const envSupportEmail = extractValidEmail(normalizeEnvString(process.env.SUPPORT_EMAIL));
  const supportEmail = dbSupportEmail || envSupportEmail || DEFAULT_SUPPORT_EMAIL;
  const envAirtableToken = normalizeEnvString(process.env.AIRTABLE_TOKEN);
  const dbAirtableToken = typeof cfg.airtable_token === 'string' ? cfg.airtable_token.trim() : '';
  const airtableToken = envAirtableToken || dbAirtableToken;
  const envAirtableBaseId = normalizeEnvString(process.env.AIRTABLE_BASE_ID);
  const dbAirtableBaseId = typeof cfg.airtable_base_id === 'string' ? cfg.airtable_base_id.trim() : '';
  const airtableBaseId = envAirtableBaseId || dbAirtableBaseId;
  const envAirtableTableName = normalizeEnvString(process.env.AIRTABLE_TABLE_NAME);
  const dbAirtableTableName = typeof cfg.airtable_table_name === 'string' ? cfg.airtable_table_name.trim() : '';
  const airtableTableName = envAirtableTableName || dbAirtableTableName || 'Attendance';
  const knownStudentsV2 = Array.isArray(cfg.known_students_v2)
    ? (cfg.known_students_v2 as PreRegisteredStudent[])
    : PRE_REGISTERED_STUDENTS;
  return {
    scriptUrl,
    scriptSecret,
    scriptSecretFromEnv: Boolean(envSecret),
    integrationType,
    adminEmail,
    supportEmail,
    airtableToken,
    airtableFromEnv: Boolean(envAirtableToken),
    airtableBaseId,
    airtableTableName,
    knownStudentsV2,
  };
}

function buildGoogleScriptUrl(
  scriptUrl: string,
  queryParams: Record<string, string | undefined>,
  scriptSecret?: string
): string {
  const url = new URL(scriptUrl.trim());
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== undefined && v !== '') {
      url.searchParams.set(k, v);
    }
  }
  const cleanSecret = (scriptSecret || '').trim();
  if (cleanSecret) {
    url.searchParams.set('key', cleanSecret);
  }
  return url.toString();
}

function formatCloudPayload(r: Student, fallbackWeek = 'W1') {
  const targetWeek = r.week || fallbackWeek || 'W1';
  return {
    'Student ID': r.studentId,
    Name: r.name,
    'Course Name': r.courseName || 'General Session',
    Week: targetWeek,
    Status: r.status,
    '[Course Name Here]': r.courseName || 'General Session',
    '[Date Here 1]': formatDateDDMMYYYY(r.timestamp),
    '[Status Here]': r.status,
    [targetWeek]: r.status,
    Reason: r.absenceReason || '',
    Timestamp: new Date(r.timestamp).toISOString(),
  };
}

function toAttendanceHistoryKey(rec: Pick<Student, 'studentId' | 'timestamp'>): string {
  return toFirebaseKey(`${normalizeStudentId(rec.studentId || '')}__${rec.timestamp}`);
}

async function readAttendanceHistoryEntries(): Promise<Array<{ key: string; record: Student }>> {
  const histRaw = await fbGet<Student[] | Record<string, Student>>('attendance_history');
  if (!histRaw) return [];
  const entries = Array.isArray(histRaw)
    ? histRaw.map((record, idx) => [String(idx), record] as [string, Student])
    : typeof histRaw === 'object'
      ? Object.entries(histRaw)
      : [];
  return entries
    .filter((entry): entry is [string, Student] => Boolean(entry[1] && entry[1].studentId && entry[1].timestamp))
    .map(([key, record]) => ({ key, record }));
}

async function upsertAttendanceHistory(incoming: Student[], fallbackOwnerId = 'admin'): Promise<void> {
  if (!Array.isArray(incoming) || incoming.length === 0) return;
  const patchMap: Record<string, Student> = {};
  for (const rec of incoming) {
    if (!rec || !rec.studentId || !rec.timestamp) continue;
    patchMap[toAttendanceHistoryKey(rec)] = {
      ...rec,
      ownerId: rec.ownerId || fallbackOwnerId || 'admin',
    };
  }
  if (Object.keys(patchMap).length === 0) return;
  await fbPatch('attendance_history', patchMap).catch(() => { /* ignore */ });
}

async function postToGoogleScript(
  scriptUrl: string,
  bodyPayload: unknown,
  scriptSecret?: string
): Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }> {
  const cleanUrl = scriptUrl.trim();
  if (!isConfiguredScriptUrl(cleanUrl)) {
    return {
      ok: false,
      error: 'Google Apps Script /exec URL is not configured or points to a /dev test URL.',
    };
  }
  try {
    let effectiveSecret = (scriptSecret ?? '').trim();
    if (scriptSecret === undefined) {
      const envSecret = (process.env.APPS_SCRIPT_SECRET || process.env.GOOGLE_SCRIPT_SECRET || '').trim();
      if (envSecret) {
        effectiveSecret = envSecret;
      } else {
        const dbSecret = await fbGet<string>('app_config/script_secret').catch(() => null);
        effectiveSecret = typeof dbSecret === 'string' ? dbSecret.trim() : '';
      }
    }
    const targetUrl = buildGoogleScriptUrl(cleanUrl, {}, effectiveSecret);
    const res = await fetch(targetUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(bodyPayload),
    });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith('<')) {
      return {
        ok: false,
        error: `Apps Script returned HTTP ${res.status} or HTML instead of JSON. Check Web App access = Anyone.`,
      };
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed && parsed.success === false && typeof parsed.error === 'string') {
        return { ok: false, json: parsed, error: parsed.error };
      }
      return { ok: true, json: parsed };
    } catch {
      return { ok: true };
    }
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to reach Google Apps Script URL.',
    };
  }
}

async function syncRecordsToAirtable(
  cfg: { airtableToken: string; airtableBaseId: string; airtableTableName: string },
  records: Student[],
  fallbackWeek = 'W1'
): Promise<{ ok: boolean; error?: string }> {
  const cleanToken = cfg.airtableToken.trim();
  const cleanBase = cfg.airtableBaseId.trim();
  const cleanTable = cfg.airtableTableName.trim() || 'Attendance';
  if (!cleanToken || !cleanBase) {
    return { ok: false, error: 'Airtable Personal Access Token and Base ID are not configured.' };
  }
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(cleanBase)) {
    return { ok: false, error: 'Invalid Airtable Base ID.' };
  }
  try {
    for (let idx = 0; idx < records.length; idx += 10) {
      const chunk = records.slice(idx, idx + 10);
      const airtableRecords = chunk.map((r) => ({
        fields: formatCloudPayload(r, r.week || fallbackWeek),
      }));
      const res = await fetch(
        `https://api.airtable.com/v0/${encodeURIComponent(cleanBase)}/${encodeURIComponent(cleanTable)}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cleanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ records: airtableRecords }),
        }
      );
      if (!res.ok) {
        return { ok: false, error: `Airtable returned HTTP ${res.status}.` };
      }
    }
    return { ok: true };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to reach Airtable API.',
    };
  }
}

function createRateLimiter(options: {
  windowMs: number;
  max: number;
  keyPrefix: string;
  keySuffix?: (req: Request) => string;
  skip?: (req: Request) => boolean;
}) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction): void => {
    if (options.skip?.(req)) {
      next();
      return;
    }
    const now = Date.now();
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = fwd || req.ip || req.socket?.remoteAddress || 'unknown';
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
        code: 'RATE_LIMITED',
        message: 'Too many requests. Please wait a few moments and try again.',
        error: 'Too many requests. Please wait a few moments and try again.',
      });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 4000) {
      for (const [entryKey, timestamps] of hits.entries()) {
        if (!timestamps.some((ts) => ts > cutoff)) {
          hits.delete(entryKey);
        }
      }
    }
    next();
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseEmailAddressHeader(raw: string): { displayName: string; email: string } {
  const cleaned = stripCrlf(raw);
  if (!cleaned) return { displayName: '', email: '' };
  const angleMatch = cleaned.match(/^(.*?)<([^<>\s]+@[^<>\s]+\.[^<>\s]+)>$/);
  if (angleMatch) {
    const displayName = angleMatch[1].replace(/^["'\s]+|["'\s]+$/g, '').trim();
    const email = extractValidEmail(angleMatch[2]);
    return { displayName, email };
  }
  const email = extractValidEmail(cleaned);
  return { displayName: '', email };
}

function stripHtmlToPlainText(rawHtml: string): string {
  if (!rawHtml) return '';
  return rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function isAutomatedMailerAddress(email: string, supportEmail: string): boolean {
  const clean = extractValidEmail(email);
  if (!clean) return true;
  if (clean === extractValidEmail(supportEmail)) return true;
  return /^(no[-_.]?reply|noreply|mailer-daemon|postmaster|bounce)@/i.test(clean);
}

function verifyResendSvixSignature(req: Request & { rawBody?: string }, secret: string): boolean {
  const svixId = String(req.headers['svix-id'] || '').trim();
  const svixTimestamp = String(req.headers['svix-timestamp'] || '').trim();
  const svixSignature = String(req.headers['svix-signature'] || '').trim();
  const rawBody = typeof req.rawBody === 'string' ? req.rawBody : '';
  if (!svixId || !svixTimestamp || !svixSignature || !rawBody || !secret) {
    return false;
  }
  const tsSec = Number(svixTimestamp);
  if (!Number.isFinite(tsSec) || Math.abs(Math.floor(Date.now() / 1000) - tsSec) > 300) {
    return false;
  }
  const secretBase64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  let secretBytes: Buffer;
  try {
    secretBytes = Buffer.from(secretBase64, 'base64');
  } catch {
    return false;
  }
  if (secretBytes.length === 0) return false;
  const expectedSig = crypto
    .createHmac('sha256', secretBytes)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`)
    .digest('base64');

  const candidates = svixSignature
    .split(' ')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const candidate of candidates) {
    const [version, sig] = candidate.split(',');
    if (version === 'v1' && sig && timingSafeStringEqual(sig, expectedSig)) {
      return true;
    }
  }
  return false;
}

function getEmailDeliveryStatus(scriptUrl?: string): EmailDeliveryStatus {
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const smtpUrl = (process.env.SMTP_URL || '').trim();
  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').trim();
  const emailFrom = (process.env.EMAIL_FROM || '').trim();

  if (resendKey) {
    return {
      provider: 'resend',
      label: 'Built-in Resend API',
      configured: true,
      fromAddress: emailFrom || 'Smart Attendance <onboarding@resend.dev>',
    };
  }

  if (smtpUrl || (smtpHost && smtpUser && smtpPass)) {
    return {
      provider: 'smtp',
      label: 'Built-in SMTP Server',
      configured: true,
      fromAddress: emailFrom || (smtpUser ? `Smart Attendance <${smtpUser}>` : 'Smart Attendance'),
    };
  }

  const cleanScript = (scriptUrl || '').trim();
  if (isConfiguredScriptUrl(cleanScript)) {
    return {
      provider: 'apps_script',
      label: 'Google Apps Script (MailApp)',
      configured: true,
    };
  }

  return {
    provider: 'none',
    label: 'Not Configured',
    configured: false,
  };
}

async function sendDirectEmail(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
  from?: string;
  replyTo?: string;
}): Promise<{ ok: boolean; provider: EmailProviderType; error?: string }> {
  const recipient = extractValidEmail(params.to);
  if (!recipient) {
    return { ok: false, provider: 'none', error: 'Recipient email address is empty or invalid.' };
  }
  const cleanSubject = stripCrlf(params.subject).slice(0, 200);
  const cleanReplyTo = params.replyTo ? extractValidEmail(params.replyTo) : '';
  const customFrom = params.from ? stripCrlf(params.from) : '';

  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const emailFrom = stripCrlf(process.env.EMAIL_FROM || '');

  if (resendKey) {
    const fromAddr = customFrom || emailFrom || 'Smart Attendance <onboarding@resend.dev>';
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromAddr,
          to: [recipient],
          ...(cleanReplyTo ? { reply_to: cleanReplyTo } : {}),
          subject: cleanSubject,
          text: params.text,
          html: params.html,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string; error?: { message?: string } };
      if (!res.ok) {
        return {
          ok: false,
          provider: 'resend',
          error: body?.message || body?.error?.message || `Resend API error (${res.status})`,
        };
      }
      return { ok: true, provider: 'resend' };
    } catch (err: unknown) {
      return {
        ok: false,
        provider: 'resend',
        error: err instanceof Error ? err.message : 'Failed to reach Resend API.',
      };
    }
  }

  const smtpUrl = (process.env.SMTP_URL || '').trim();
  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpSecure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || smtpPort === 465;

  if (smtpUrl || (smtpHost && smtpUser && smtpPass)) {
    const fromAddr = customFrom || emailFrom || (smtpUser ? `Smart Attendance <${smtpUser}>` : 'no-reply@localhost');
    try {
      const transporter = smtpUrl
        ? nodemailer.createTransport(smtpUrl)
        : nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            auth: { user: smtpUser, pass: smtpPass },
          });
      await transporter.sendMail({
        from: fromAddr,
        to: recipient,
        ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
        subject: cleanSubject,
        text: params.text,
        html: params.html,
      });
      return { ok: true, provider: 'smtp' };
    } catch (err: unknown) {
      return {
        ok: false,
        provider: 'smtp',
        error: err instanceof Error ? err.message : 'SMTP delivery failed.',
      };
    }
  }

  return { ok: false, provider: 'none', error: 'No built-in email provider configured.' };
}

async function dispatchSupportReceiptEmail(params: {
  toEmail: string;
  senderName: string;
  referenceCode: string;
  subject: string;
  supportEmail: string;
  createdAt: number;
  scriptUrl?: string;
}): Promise<boolean> {
  const status = getEmailDeliveryStatus(params.scriptUrl);
  if (status.provider !== 'resend' && status.provider !== 'smtp') return false;
  if (isAutomatedMailerAddress(params.toEmail, params.supportEmail)) return false;

  const formattedDate = formatDateTimeDDMMYYYY(params.createdAt);
  const safeName = escapeHtml(params.senderName || 'there');
  const safeRef = escapeHtml(params.referenceCode);
  const safeSubject = escapeHtml(params.subject);
  const safeSupport = escapeHtml(params.supportEmail);

  const res = await sendDirectEmail({
    to: params.toEmail,
    replyTo: params.supportEmail,
    subject: `[${params.referenceCode}] Support Request Received — ${params.subject}`,
    text:
      `Hello ${params.senderName || 'there'},\n\n` +
      `Thank you for contacting Smart Attendance Support.\n` +
      `Your request has been logged in our Support Desk dashboard.\n\n` +
      `Ticket Reference: ${params.referenceCode}\n` +
      `Subject: ${params.subject}\n` +
      `Submitted: ${formattedDate}\n` +
      `Support Email: ${params.supportEmail}\n\n` +
      `Our administrator will review your inquiry and reply shortly.\n`,
    html:
      `<div style="font-family:Arial,sans-serif;max-width:540px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:14px;">` +
      `<p style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.12em;color:#4f46e5;margin:0 0 6px;">Smart Attendance Support Desk</p>` +
      `<h2 style="color:#111827;margin:0 0 12px;">Support Request Received</h2>` +
      `<p style="color:#374151;font-size:14px;">Hello <strong>${safeName}</strong>,</p>` +
      `<p style="color:#4b5563;font-size:14px;">Your message has been received by our Support Desk team. Please keep your reference code for follow-up:</p>` +
      `<div style="margin:16px 0;padding:14px 16px;background:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;">` +
      `<div style="font-size:11px;color:#4338ca;font-weight:700;text-transform:uppercase;">Ticket Reference</div>` +
      `<div style="font-family:monospace;font-size:20px;font-weight:800;color:#312e81;margin-top:2px;">${safeRef}</div>` +
      `</div>` +
      `<p style="color:#374151;font-size:13px;"><strong>Subject:</strong> ${safeSubject}<br/><strong>Received:</strong> ${escapeHtml(formattedDate)}<br/><strong>Support Desk:</strong> ${safeSupport}</p>` +
      `</div>`,
  }).catch(() => ({ ok: false, provider: status.provider, error: 'Receipt email failed' }));
  return Boolean(res.ok);
}

async function dispatchSupportReplyEmail(params: {
  toEmail: string;
  senderName: string;
  referenceCode: string;
  subject: string;
  replyMessage: string;
  repliedBy: string;
  repliedAt: number;
  supportEmail: string;
  scriptUrl?: string;
}): Promise<boolean> {
  const status = getEmailDeliveryStatus(params.scriptUrl);
  if (status.provider !== 'resend' && status.provider !== 'smtp') return false;
  if (isAutomatedMailerAddress(params.toEmail, params.supportEmail)) return false;

  const formattedDate = formatDateTimeDDMMYYYY(params.repliedAt);
  const safeName = escapeHtml(params.senderName || 'there');
  const safeRef = escapeHtml(params.referenceCode);
  const safeSubject = escapeHtml(params.subject);
  const safeReply = escapeHtml(params.replyMessage).replace(/\n/g, '<br/>');
  const safeReplier = escapeHtml(params.repliedBy || 'Support Team');
  const safeSupport = escapeHtml(params.supportEmail);

  const res = await sendDirectEmail({
    to: params.toEmail,
    replyTo: params.supportEmail,
    subject: `Re: [${params.referenceCode}] ${params.subject}`,
    text:
      `Hello ${params.senderName || 'there'},\n\n` +
      `Smart Attendance Support Desk has replied to your ticket (${params.referenceCode}):\n\n` +
      `${params.replyMessage}\n\n` +
      `Replied by: ${params.repliedBy || 'Support Team'} on ${formattedDate}\n` +
      `Need more help? Reply to ${params.supportEmail}\n`,
    html:
      `<div style="font-family:Arial,sans-serif;max-width:540px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:14px;">` +
      `<p style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.12em;color:#059669;margin:0 0 6px;">Support Desk Reply · ${safeRef}</p>` +
      `<h2 style="color:#111827;margin:0 0 12px;">Re: ${safeSubject}</h2>` +
      `<p style="color:#374151;font-size:14px;">Hello <strong>${safeName}</strong>,</p>` +
      `<div style="margin:14px 0;padding:14px 16px;background:#f9fafb;border-left:4px solid #4f46e5;border-radius:8px;color:#111827;font-size:14px;line-height:1.55;">${safeReply}</div>` +
      `<p style="color:#6b7280;font-size:12px;">Replied by <strong>${safeReplier}</strong> on ${escapeHtml(formattedDate)}.<br/>Reply directly to <a href="mailto:${safeSupport}" style="color:#4f46e5;">${safeSupport}</a> if you need further assistance.</p>` +
      `</div>`,
  }).catch(() => ({ ok: false, provider: status.provider, error: 'Reply email failed' }));
  return Boolean(res.ok);
}

async function dispatchSignupApprovalEmails(params: {
  toEmail: string;
  username: string;
  cfg: { scriptUrl: string; adminEmail: string };
}): Promise<{ emailSent: boolean; provider: EmailProviderType; error?: string }> {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);

  if (status.provider === 'resend' || status.provider === 'smtp') {
    const safeUser = escapeHtml(params.username);
    const safeEmail = escapeHtml(params.toEmail);

    let adminEmailSent = false;
    if (params.cfg.adminEmail) {
      const adminRes = await sendDirectEmail({
        to: params.cfg.adminEmail,
        subject: `[Smart Attendance] Approval Needed: New User Signup (${params.username})`,
        text:
          `A new user signed up on the Smart QR Attendance System and is waiting for Admin approval.\n\n` +
          `Username: ${params.username}\nEmail: ${params.toEmail}\nStatus: Pending Admin Approval\n\n` +
          `Open the Admin Control Center -> Users tab to approve and activate this account.\n`,
        html:
          `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;">` +
          `<h3 style="color:#111827;margin:0 0 8px;">New User Signup — Approval Needed</h3>` +
          `<p style="color:#374151;font-size:14px;"><strong>Username:</strong> ${safeUser}<br/><strong>Email:</strong> ${safeEmail}<br/><strong>Status:</strong> Pending Admin Approval</p>` +
          `<p style="color:#6b7280;font-size:12px;">Open the Admin Control Center &rarr; Users tab in Smart Attendance to approve and activate this account.</p>` +
          `</div>`,
      }).catch(() => ({ ok: false, provider: status.provider, error: 'Failed to notify admin' }));
      adminEmailSent = Boolean(adminRes.ok);
    }

    const userRes = await sendDirectEmail({
      to: params.toEmail,
      subject: 'Smart Attendance Registration Received (Pending Admin Approval)',
      text:
        `Hello ${params.username},\n\n` +
        `Thank you for signing up for the Smart QR Attendance System.\n\n` +
        `Your account has been created and is waiting for Administrator approval before it can be used.\n` +
        `You will receive another confirmation email once the Administrator approves and activates your account.\n`,
      html:
        `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">` +
        `<h2 style="color:#111827;margin:0 0 10px;">Registration Pending Approval</h2>` +
        `<p style="color:#4b5563;font-size:14px;">Hello <strong>${safeUser}</strong>,</p>` +
        `<p style="color:#4b5563;font-size:14px;">Thank you for signing up for the Smart QR Attendance System. Your account is currently <strong>pending Administrator approval</strong> and cannot be used until it is approved.</p>` +
        `<p style="color:#6b7280;font-size:12px;">You will receive a confirmation email once the Administrator activates your account.</p>` +
        `</div>`,
    }).catch(() => ({ ok: false, provider: status.provider, error: 'Failed to notify user' }));

    return {
      emailSent: Boolean(userRes.ok || adminEmailSent),
      provider: status.provider,
      error: userRes.error || (!adminEmailSent ? 'Could not deliver signup approval emails.' : undefined),
    };
  }

  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: 'SEND_ACTIVATION_EMAIL',
    toEmail: params.toEmail,
    username: params.username,
    activationUrl: '',
    expiresAtText: '',
    adminEmail: params.cfg.adminEmail,
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok
      ? (typeof emailRes.json?.error === 'string' ? emailRes.json.error : emailRes.error || 'Apps Script email failed.')
      : undefined,
  };
}

async function dispatchDeleteRequestEmail(params: {
  username: string;
  userEmail: string;
  reason: string;
  cfg: { scriptUrl: string; adminEmail: string };
}): Promise<{ emailSent: boolean; provider: EmailProviderType; error?: string }> {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  if (status.provider === 'resend' || status.provider === 'smtp') {
    const targetAdmin = params.cfg.adminEmail || (process.env.EMAIL_FROM || '').trim() || (process.env.SMTP_USER || '').trim();
    if (!targetAdmin) {
      return { emailSent: false, provider: status.provider, error: 'Admin notification email address is not set.' };
    }
    const safeUser = escapeHtml(params.username);
    const safeEmail = escapeHtml(params.userEmail || 'N/A');
    const safeReason = escapeHtml(params.reason);
    const res = await sendDirectEmail({
      to: targetAdmin,
      subject: `[Smart Attendance] Account Deletion Request: ${params.username}`,
      text:
        `A user submitted an account deletion request from the Smart QR Attendance app.\n\n` +
        `Username: ${params.username}\nEmail: ${params.userEmail}\nReason: ${params.reason}\n\n` +
        `Open the Admin Control Center to review and remove this account.`,
      html:
        `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;">` +
        `<h3 style="color:#991b1b;margin:0 0 8px;">Account Deletion Request</h3>` +
        `<p style="color:#374151;font-size:14px;"><strong>Username:</strong> ${safeUser}<br/><strong>Email:</strong> ${safeEmail}<br/><strong>Reason:</strong> ${safeReason}</p>` +
        `<p style="color:#6b7280;font-size:12px;">Open the Admin Control Center in the app to review and remove this account.</p>` +
        `</div>`,
    });
    return { emailSent: res.ok, provider: res.provider, error: res.error };
  }

  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: 'SEND_DELETE_REQUEST_EMAIL',
    username: params.username,
    userEmail: params.userEmail,
    reason: params.reason,
    adminEmail: params.cfg.adminEmail,
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok
      ? (typeof emailRes.json?.error === 'string' ? emailRes.json.error : emailRes.error || 'Apps Script delete request email failed.')
      : undefined,
  };
}

async function dispatchApprovalPinEmail(params: {
  toEmail: string;
  username: string;
  pin: string;
  expiresAtText: string;
  cfg: { scriptUrl: string; adminEmail: string };
}): Promise<{ emailSent: boolean; provider: EmailProviderType; error?: string }> {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  const expiryLine = params.expiresAtText
    ? `This Activation PIN expires in 24 hours (${params.expiresAtText}).`
    : 'This Activation PIN expires within 24 hours.';

  if (status.provider === 'resend' || status.provider === 'smtp') {
    const safeUser = escapeHtml(params.username);
    const safePin = escapeHtml(params.pin);
    const safeExpiry = escapeHtml(expiryLine);
    const res = await sendDirectEmail({
      to: params.toEmail,
      subject: 'Your Smart Attendance Account Is Approved — Activation PIN',
      text:
        `Hello ${params.username},\n\n` +
        `Good news! Your Smart QR Attendance account has been approved by the Administrator.\n\n` +
        `Your 6-digit Activation PIN is: ${params.pin}\n\n` +
        `How to complete activation:\n` +
        `1. Open the Smart Attendance Sign In page and log in with your User Name and Password first.\n` +
        `2. Key in this 6-digit Activation PIN when prompted to complete activation and start using your account.\n\n` +
        `${expiryLine}\n`,
      html:
        `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">` +
        `<h2 style="color:#111827;margin:0 0 10px;">Account Approved — Activation PIN</h2>` +
        `<p style="color:#4b5563;font-size:14px;">Hello <strong>${safeUser}</strong>,</p>` +
        `<p style="color:#4b5563;font-size:14px;">Your Smart QR Attendance account has been approved by the Administrator. Sign in with your User Name and Password first, then key in this 6-digit Activation PIN when prompted to complete activation and access your account:</p>` +
        `<div style="margin:20px 0;padding:14px 20px;background:#eef2ff;border:2px solid #c7d2fe;border-radius:12px;text-align:center;font-family:monospace;font-size:28px;font-weight:900;letter-spacing:0.25em;color:#3730a3;">${safePin}</div>` +
        `<p style="color:#92400e;background:#fffbeb;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;font-size:12px;font-weight:bold;">${safeExpiry}</p>` +
        `</div>`,
    }).catch(() => ({ ok: false, provider: status.provider, error: 'Failed to send PIN email' }));

    return {
      emailSent: Boolean(res.ok),
      provider: status.provider,
      error: res.error,
    };
  }

  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: 'SEND_ACTIVATION_EMAIL',
    toEmail: params.toEmail,
    username: params.username,
    activationPin: params.pin,
    activationUrl: '',
    expiresAtText: params.expiresAtText,
    adminEmail: params.cfg.adminEmail,
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok
      ? (typeof emailRes.json?.error === 'string' ? emailRes.json.error : emailRes.error || 'Apps Script PIN email failed.')
      : undefined,
  };
}

async function dispatchPasswordResetPinEmail(params: {
  toEmail: string;
  username: string;
  pin: string;
  expiresAtText: string;
  cfg: { scriptUrl: string; adminEmail: string };
}): Promise<{ emailSent: boolean; provider: EmailProviderType; error?: string }> {
  const status = getEmailDeliveryStatus(params.cfg.scriptUrl);
  const expiryLine = params.expiresAtText
    ? `This Password Reset PIN expires in 15 minutes (${params.expiresAtText}).`
    : 'This Password Reset PIN expires in 15 minutes.';

  if (status.provider === 'resend' || status.provider === 'smtp') {
    const safeUser = escapeHtml(params.username);
    const safePin = escapeHtml(params.pin);
    const safeExpiry = escapeHtml(expiryLine);
    const res = await sendDirectEmail({
      to: params.toEmail,
      subject: 'Smart Attendance — Password Reset Verification PIN',
      text:
        `Hello ${params.username},\n\n` +
        `We received a request to reset your Smart QR Attendance password.\n\n` +
        `Your 6-digit Password Reset PIN is: ${params.pin}\n\n` +
        `Enter this PIN along with your new strong password on the Forgot Password screen.\n\n` +
        `${expiryLine}\n\n` +
        `If you did not request a password reset, you can safely ignore this email.\n`,
      html:
        `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">` +
        `<h2 style="color:#111827;margin:0 0 10px;">Password Reset Verification PIN</h2>` +
        `<p style="color:#4b5563;font-size:14px;">Hello <strong>${safeUser}</strong>,</p>` +
        `<p style="color:#4b5563;font-size:14px;">Use this 6-digit Password Reset PIN on the Smart Attendance Forgot Password screen to set a new password:</p>` +
        `<div style="margin:20px 0;padding:14px 20px;background:#eef2ff;border:2px solid #c7d2fe;border-radius:12px;text-align:center;font-family:monospace;font-size:28px;font-weight:900;letter-spacing:0.25em;color:#3730a3;">${safePin}</div>` +
        `<p style="color:#92400e;background:#fffbeb;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;font-size:12px;font-weight:bold;">${safeExpiry}</p>` +
        `<p style="color:#6b7280;font-size:12px;margin-top:12px;">If you did not request this reset, you can safely ignore this message.</p>` +
        `</div>`,
    }).catch(() => ({ ok: false, provider: status.provider, error: 'Failed to send password reset PIN email' }));

    return {
      emailSent: Boolean(res.ok),
      provider: status.provider,
      error: res.error,
    };
  }

  const emailRes = await postToGoogleScript(params.cfg.scriptUrl, {
    action: 'SEND_PASSWORD_RESET_EMAIL',
    toEmail: params.toEmail,
    username: params.username,
    resetPin: params.pin,
    expiresAtText: params.expiresAtText,
    adminEmail: params.cfg.adminEmail,
  });
  const ok = Boolean(emailRes.ok && emailRes.json?.success && emailRes.json?.emailSent !== false);
  return {
    emailSent: ok,
    provider: status.provider,
    error: !ok
      ? (typeof emailRes.json?.error === 'string' ? emailRes.json.error : emailRes.error || 'Apps Script password reset email failed.')
      : undefined,
  };
}

async function createUserSystemNotification(params: {
  userId: string;
  type: UserNotification['type'];
  title: string;
  message: string;
  courseName?: string;
}): Promise<UserNotification | null> {
  const cleanUid = String(params.userId || '').trim();
  if (!cleanUid) return null;
  const now = Date.now();
  const notifId = `unotif_${now}_${crypto.randomBytes(3).toString('hex')}`;
  const notif: UserNotification = {
    id: notifId,
    userId: cleanUid,
    ownerId: cleanUid,
    type: params.type,
    title: params.title,
    message: params.message,
    createdAt: now,
    read: false,
    ...(params.courseName ? { courseName: params.courseName } : {}),
  };
  await fbPut(`user_notifications/${cleanUid}/${notifId}`, notif).catch(() => { /* ignore */ });
  return notif;
}

async function createAdminAlertNotification(params: {
  type: AdminNotification['type'];
  userId?: string;
  username?: string;
  email?: string;
  emailSent?: boolean;
  message: string;
  reason?: string;
  courseName?: string;
}): Promise<AdminNotification> {
  const now = Date.now();
  const notifId = `admalert_${now}_${crypto.randomBytes(3).toString('hex')}`;
  const notif: AdminNotification = {
    id: notifId,
    ownerId: 'admin',
    type: params.type,
    userId: params.userId || 'system',
    username: params.username || 'System',
    email: params.email || '',
    createdAt: now,
    read: false,
    emailSent: Boolean(params.emailSent),
    message: params.message,
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.courseName ? { courseName: params.courseName } : {}),
  };
  await fbPut(`admin_notifications/${notifId}`, notif).catch(() => { /* ignore */ });
  return notif;
}

async function createEmailDeliveryFailureAlert(params: {
  context: string;
  targetEmail?: string;
  username?: string;
  userId?: string;
  provider?: EmailProviderType;
  error?: string;
}): Promise<AdminNotification> {
  const providerLabel =
    params.provider === 'resend'
      ? 'Resend API'
      : params.provider === 'smtp'
        ? 'SMTP'
        : params.provider === 'apps_script'
          ? 'Google Apps Script'
          : 'Unconfigured Provider';
  const targetLabel = params.targetEmail ? ` to ${params.targetEmail}` : '';
  const detail = params.error ? ` — ${params.error}` : '';
  return createAdminAlertNotification({
    type: 'email_delivery_failure',
    userId: params.userId || 'system',
    username: params.username || 'System',
    email: params.targetEmail || '',
    emailSent: false,
    reason: params.error || `Failed via ${providerLabel}`,
    message: `Email delivery failed (${params.context}${targetLabel}) via ${providerLabel}${detail}`,
  });
}

function resolveCourseSharedUserIds(entries: unknown, allUsers: StoredAppUser[]): string[] {
  if (!Array.isArray(entries)) return [];
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const token = String(raw || '').trim();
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

async function createActivationNotifications(
  userRecord: StoredAppUser,
  activatedBy: 'admin' | 'email_pin'
): Promise<{ adminNotification: AdminNotification; userNotification: UserNotification }> {
  const now = Date.now();
  const suffix = crypto.randomBytes(2).toString('hex');
  const adminNotifId = `activated_${now}_${suffix}`;
  const userNotifId = `user_activated_${now}_${suffix}`;

  const [cfg, existingAdminNotifs] = await Promise.all([
    getAppConfig(),
    fbGet<Record<string, AdminNotification>>('admin_notifications').catch(() => null),
  ]);

  if (existingAdminNotifs && typeof existingAdminNotifs === 'object') {
    await Promise.all(
      Object.values(existingAdminNotifs)
        .filter((n) => n && !n.read && n.type === 'user_signup' && n.userId === userRecord.id)
        .map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }).catch(() => { /* ignore */ }))
    );
  }

  let emailSent = false;
  try {
    const status = getEmailDeliveryStatus(cfg.scriptUrl);
    if (status.provider === 'resend' || status.provider === 'smtp') {
      const safeUser = escapeHtml(userRecord.username);
      const actorText =
        activatedBy === 'email_pin'
          ? 'with your Activation PIN after Admin approval'
          : 'by the Administrator';

      if (userRecord.email) {
        const userEmailRes = await sendDirectEmail({
          to: userRecord.email,
          subject: 'Your Smart Attendance Account Is Now Active',
          text:
            `Hello ${userRecord.username},\n\n` +
            `Your lecturer account on the Smart Attendance system is now active (${actorText}).\n` +
            `You can sign in and manage your attendance sessions anytime.\n`,
          html:
            `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">` +
            `<h2 style="color:#065f46;margin:0 0 10px;">Account Activated</h2>` +
            `<p style="color:#374151;font-size:14px;">Hello <strong>${safeUser}</strong>,</p>` +
            `<p style="color:#374151;font-size:14px;">Your Smart Attendance lecturer account is now active and ready to use.</p>` +
            `</div>`,
        });
        if (userEmailRes.ok) {
          emailSent = true;
        } else {
          await createEmailDeliveryFailureAlert({
            context: 'Account Activated Confirmation Email',
            targetEmail: userRecord.email,
            username: userRecord.username,
            userId: userRecord.id,
            provider: status.provider,
            error: userEmailRes.error || 'Failed to send activation confirmation email.',
          });
        }
      }
    }
  } catch (err: unknown) {
    await createEmailDeliveryFailureAlert({
      context: 'Account Activated Confirmation Email',
      targetEmail: userRecord.email,
      username: userRecord.username,
      userId: userRecord.id,
      error: err instanceof Error ? err.message : 'Unexpected email transport error.',
    }).catch(() => { /* ignore */ });
  }

  const adminNotification: AdminNotification = {
    id: adminNotifId,
    ownerId: 'admin',
    type: 'account_activated',
    userId: userRecord.id,
    username: userRecord.username,
    email: userRecord.email || '',
    createdAt: now,
    read: false,
    emailSent,
    message:
      activatedBy === 'email_pin'
        ? `${userRecord.username} (${userRecord.email || 'no email'}) entered their Activation PIN and is now active.`
        : `${userRecord.username} (${userRecord.email || 'no email'}) account has been activated by Admin.`,
  };

  const userNotification: UserNotification = {
    id: userNotifId,
    userId: userRecord.id,
    ownerId: userRecord.id,
    type: 'account_activated',
    title: 'Account Activated',
    message: `Your lecturer account (${userRecord.username}) is now active and ready to use.`,
    createdAt: now,
    read: false,
  };

  await Promise.all([
    fbPut(`admin_notifications/${adminNotifId}`, adminNotification),
    fbPut(`user_notifications/${userRecord.id}/${userNotifId}`, userNotification),
  ]);

  return { adminNotification, userNotification };
}

function parseCookies(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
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

function isHttpsRequest(req: Request): boolean {
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.secure || fwdProto === 'https');
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const base = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly`;
  const cookieValue = isHttpsRequest(req)
    ? `${base}; Secure; SameSite=None; Partitioned`
    : `${base}; SameSite=Lax`;
  res.append('Set-Cookie', cookieValue);
}

function clearSessionCookie(req: Request, res: Response): void {
  const base = `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly`;
  const cookieValue = isHttpsRequest(req)
    ? `${base}; Secure; SameSite=None; Partitioned`
    : `${base}; SameSite=Lax`;
  res.append('Set-Cookie', cookieValue);
}

function isValidCookieMutationRequest(req: Request): boolean {
  const xRequestedWith = String(req.headers['x-requested-with'] || '').trim();
  if (xRequestedWith !== 'SmartAttendance') {
    return false;
  }
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    if (origin === 'null') return false;
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (expectedHost && originHost !== expectedHost) return false;
    } catch {
      return false;
    }
  } else {
    const referer = String(req.headers.referer || req.headers.referrer || '').trim();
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

async function verifySessionTokenWithRecord(
  token: string
): Promise<{
  auth: AuthTokenPayload;
  userRecord?: NormalizedStoredUser;
  sessionRecord?: AdminSessionActivity | null;
  errorStatus?: number;
  errorMessage?: string;
}> {
  if (!token) {
    return { auth: undefined as unknown as AuthTokenPayload, errorStatus: 401, errorMessage: 'Authentication required.' };
  }
  const payload = await verifySessionToken(token);
  if (!payload || !isValidRouteId(payload.uid) || !payload.sid || !isValidRouteId(payload.sid)) {
    return {
      auth: undefined as unknown as AuthTokenPayload,
      errorStatus: 401,
      errorMessage: 'Session expired or invalid. Please sign in again.',
    };
  }
  try {
    const [userRecord, sessionRecord, revoked] = await Promise.all([
      findStoredUserById(payload.uid),
      fbGet<AdminSessionActivity>(`admin_logins/${payload.sid}`),
      isSessionRevoked(payload.sid),
    ]);

    if (!userRecord || !userRecord.id) {
      return {
        auth: undefined as unknown as AuthTokenPayload,
        errorStatus: 401,
        errorMessage: 'Your account access was removed by the Administrator.',
      };
    }
    const effectiveStatus = userRecord.status || 'active';
    if (userRecord.role !== 'admin' && effectiveStatus !== 'active') {
      return {
        auth: undefined as unknown as AuthTokenPayload,
        errorStatus: 401,
        errorMessage: 'Your account is deactivated. Contact the Administrator.',
      };
    }
    if (revoked || (sessionRecord && sessionRecord.status === 'signed_out')) {
      return {
        auth: undefined as unknown as AuthTokenPayload,
        errorStatus: 401,
        errorMessage: 'Your session was signed out or revoked.',
      };
    }
    if (sessionRecord && sessionRecord.ownerId && sessionRecord.ownerId !== payload.uid) {
      return {
        auth: undefined as unknown as AuthTokenPayload,
        errorStatus: 401,
        errorMessage: 'Session ownership mismatch.',
      };
    }
    if (typeof userRecord.sessionsRevokedBefore === 'number' && payload.iat < userRecord.sessionsRevokedBefore) {
      return {
        auth: undefined as unknown as AuthTokenPayload,
        errorStatus: 401,
        errorMessage: 'Your session was invalidated after a security update. Please sign in again.',
      };
    }
    return {
      auth: {
        ...payload,
        role: userRecord.username.toLowerCase() === 'admin' ? 'admin' : userRecord.role || payload.role,
      },
      userRecord,
      sessionRecord,
    };
  } catch {
    return {
      auth: undefined as unknown as AuthTokenPayload,
      errorStatus: 500,
      errorMessage: 'Unable to verify authentication session.',
    };
  }
}

async function verifySessionRequest(
  req: Request
): Promise<{
  auth: AuthTokenPayload;
  viaCookie: boolean;
  userRecord?: NormalizedStoredUser;
  sessionRecord?: AdminSessionActivity | null;
  errorStatus?: number;
  errorMessage?: string;
}> {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    const res = await verifySessionTokenWithRecord(authHeader.slice(7).trim());
    return { ...res, viaCookie: false };
  }
  const cookies = parseCookies(String(req.headers.cookie || ''));
  const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
  if (!cookieToken) {
    return {
      auth: undefined as unknown as AuthTokenPayload,
      viaCookie: false,
      errorStatus: 401,
      errorMessage: 'Authentication required.',
    };
  }
  const res = await verifySessionTokenWithRecord(cookieToken);
  return { ...res, viaCookie: true };
}

async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const verified = await verifySessionRequest(req);
  if (verified.errorStatus || !verified.auth) {
    if (verified.viaCookie && verified.errorStatus === 401) {
      clearSessionCookie(req, res);
    }
    res.status(verified.errorStatus || 401).json({ error: verified.errorMessage || 'Authentication required.' });
    return;
  }
  if (
    verified.viaCookie &&
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase()) &&
    !isValidCookieMutationRequest(req)
  ) {
    res.status(403).json({ error: 'Cross-origin cookie request blocked.' });
    return;
  }
  req.auth = verified.auth;
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.role !== 'admin') {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  next();
}

async function resolveRosterForCourse(params: {
  courseName?: string;
  courseId?: string;
}): Promise<PreRegisteredStudent[]> {
  const cleanCourse = (params.courseName || '').trim();
  const cleanId = (params.courseId || '').trim();
  const cfg = await getAppConfig();

  const coursesObj = await fbGet<Record<string, CourseProfile>>('courses');
  const allCourses =
    coursesObj && typeof coursesObj === 'object'
      ? Object.values(coursesObj)
          .filter((c): c is CourseProfile => Boolean(c && c.id && c.courseName))
          .map(normalizeCourse)
      : [];
  const matchedById = cleanId ? allCourses.find((c) => c.id === cleanId) || null : null;
  const effectiveCourseName = matchedById?.sheetName || matchedById?.courseName || cleanCourse;
  const hasOtherCourseWithSameName = Boolean(
    matchedById &&
      allCourses.some((c) => c.id !== matchedById.id && isSameCourse(c, matchedById.courseName))
  );
  const skipSharedSheetLookup = Boolean(
    matchedById && !matchedById.sheetName && hasOtherCourseWithSameName
  );

  if (skipSharedSheetLookup && matchedById) {
    return Array.isArray(matchedById.students) ? matchedById.students : [];
  }

  // 1. Check Google Sheets if configured
  let sheetTabMatched = false;
  if (cfg.integrationType === 'google_sheets' && isConfiguredScriptUrl(cfg.scriptUrl)) {
    try {
      const sheetUrl = buildGoogleScriptUrl(
        cfg.scriptUrl,
        {
          action: 'getCourse',
          course: effectiveCourseName || undefined,
          t: String(Date.now()),
        },
        cfg.scriptSecret
      );
      const res = await fetch(sheetUrl, { method: 'GET', redirect: 'follow' });
      const rawText = await res.text();
      if (res.ok && !rawText.trim().startsWith('<')) {
        const data = JSON.parse(rawText) as {
          success?: boolean;
          students?: Array<{ id?: unknown; name?: unknown }>;
          sheets?: Array<{ courseName?: unknown; students?: Array<{ id?: unknown; name?: unknown }> }>;
        };
        if (data?.success) {
          const sheetsArr = Array.isArray(data.sheets) ? data.sheets : [];
          const targetNorm = normalizeCourseNameKey(effectiveCourseName);
          const matchedTab = targetNorm
            ? sheetsArr.find((s) => normalizeCourseNameKey(String(s?.courseName || '')) === targetNorm)
            : undefined;
          if (matchedTab) sheetTabMatched = true;
          const rawStudents =
            targetNorm && sheetsArr.length > 0
              ? matchedTab && Array.isArray(matchedTab.students)
                ? matchedTab.students
                : []
              : Array.isArray(data.students)
                ? data.students
                : [];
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
      // Fallback to Firebase course roster
    }
  }

  // 2. Check Firebase /courses
  if (matchedById) {
    return Array.isArray(matchedById.students) ? matchedById.students : [];
  }
  if (coursesObj && typeof coursesObj === 'object') {
    const matches = findCoursesMatching(coursesObj, { courseId: cleanId, courseName: cleanCourse });
    if (matches.length > 0) {
      const preferred = matches.find((c) => Array.isArray(c.students) && c.students.length > 0) || matches[0];
      return Array.isArray(preferred.students) ? preferred.students : [];
    }
  }

  if (sheetTabMatched) {
    return [];
  }

  if (cleanCourse && normalizeCourseNameKey(cleanCourse) !== normalizeCourseNameKey('General Session')) {
    return [];
  }

  return cfg.knownStudentsV2;
}

async function resolveRosterForCourseCached(params: {
  courseName?: string;
  courseId?: string;
}): Promise<PreRegisteredStudent[]> {
  const cleanCourse = normalizeCourseNameKey(String(params.courseName || ''));
  const cleanId = String(params.courseId || '').trim();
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

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
    const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (req.secure || fwdProto === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const rawReq = req as Request & { _body?: boolean };
    if (req.body !== undefined && rawReq._body === undefined) {
      rawReq._body = true;
    }
    next();
  });
  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  const authLimiter = createRateLimiter({ windowMs: 5 * 60 * 1000, max: 15, keyPrefix: 'auth' });
  const supportLimiter = createRateLimiter({ windowMs: 5 * 60 * 1000, max: 10, keyPrefix: 'support' });
  const inboundSupportLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60, keyPrefix: 'support-inbound' });
  const qrIpLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 3000, keyPrefix: 'qr-ip' });
  const qrDeviceLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyPrefix: 'qr-dev',
    skip: (req) => {
      if (String(req.headers.authorization || '').startsWith('Bearer ') || req.body?.kioskMode === true) {
        return true;
      }
      const nonce = typeof req.body?.deviceNonce === 'string' ? req.body.deviceNonce.trim() : '';
      return nonce.length < 16;
    },
    keySuffix: (req) => {
      const nonce = typeof req.body?.deviceNonce === 'string' ? req.body.deviceNonce.trim() : '';
      return nonce ? crypto.createHash('sha256').update(nonce).digest('hex').slice(0, 24) : '';
    },
  });

  // Ensure admin record and runtime HMAC secret exist
  void getAuthSecret().catch(() => { /* ignore */ });
  void ensureAdminUserExists().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('Could not initialize admin record on boot:', msg);
  });

  // 1. Public Config (strictly non-secret flags)
  app.get('/api/config/public', async (_req: Request, res: Response) => {
    try {
      const [cfg, adminUser] = await Promise.all([
        getAppConfig(),
        ensureAdminUserExists(),
      ]);
      res.json({
        integrationType: cfg.integrationType,
        adminEmailConfigured: Boolean(cfg.adminEmail),
        supportEmail: cfg.supportEmail,
        needsAdminSetup: !adminUser || (!adminUser.passwordHash && !adminUser.password),
      });
    } catch {
      res.json({
        integrationType: 'google_sheets',
        adminEmailConfigured: false,
        supportEmail: DEFAULT_SUPPORT_EMAIL,
        needsAdminSetup: false,
      });
    }
  });

  // 1a. Session Restoration from HttpOnly Cookie (without exposing raw token to JS)
  app.get('/api/auth/session', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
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
      session: verified.sessionRecord || null,
    });
  });

  // 1b. First-Run Admin Account Setup (Only succeeds when no admin credentials exist yet)
  app.post('/api/auth/setup-admin', authLimiter, async (req: Request, res: Response) => {
    try {
      const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ success: false, message: 'Please enter a valid admin email address.' });
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        res.status(400).json({
          success: false,
          message: passwordCheck.errorMessage || 'Password does not meet security requirements.',
        });
        return;
      }

      const existing = await fbGet<StoredAppUser>('app_users/admin');
      if (existing && (existing.passwordHash || existing.password)) {
        res.status(409).json({
          success: false,
          message: 'Administrator account is already configured. Please sign in normally.',
        });
        return;
      }

      const now = Date.now();
      const adminUser: StoredAppUser = {
        id: 'admin',
        ownerId: 'admin',
        username: 'admin',
        email: cleanEmail || existing?.email || '',
        passwordHash: hashPassword(password),
        role: 'admin',
        status: 'active',
        createdAt: existing?.createdAt || now,
        lastLoginAt: now,
      };
      await fbPut('app_users/admin', adminUser);
      await fbPut('app_config/owner_id', 'admin').catch(() => { /* ignore */ });
      if (cleanEmail) {
        await fbPut('app_config/admin_email', cleanEmail).catch(() => { /* ignore */ });
      }

      const sessionId = `admin_${now}`;
      const device = getDeviceLabel(String(req.headers['user-agent'] || ''));
      const newSession: AdminSessionActivity = {
        id: sessionId,
        ownerId: 'admin',
        adminName: 'admin',
        email: adminUser.email || '',
        device,
        date: new Date(now).toISOString().slice(0, 10),
        loginTime: now,
        lastActiveTime: now,
        status: 'active',
        currentAction: 'Dashboard',
      };
      await fbPut(`admin_logins/${sessionId}`, newSession);

      const token = await signSessionToken({
        uid: 'admin',
        username: 'admin',
        role: 'admin',
        sid: sessionId,
        iat: now,
        exp: now + SESSION_TTL_MS,
      });

      setSessionCookie(req, res, token);
      res.json({
        success: true,
        token,
        user: sanitizeUser(adminUser),
        session: newSession,
      });
    } catch (err: unknown) {
      const formatted = formatAuthServerError(err, 'Failed to initialize Administrator account.');
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });

  // 2. Auth: Login
  app.post('/api/auth/login', authLimiter, async (req: Request, res: Response) => {
    try {
      const usernameOrEmail = String(req.body?.usernameOrEmail || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!usernameOrEmail || !password) {
        res.status(400).json({ success: false, message: 'Username/Email and Password are required.' });
        return;
      }

      await ensureAdminUserExists();
      const usersObj = (await fbGet<Record<string, StoredAppUser>>('app_users')) || {};
      const allUsers = listStoredUsers(usersObj);

      const matched = allUsers.find(
        (u) =>
          u.username.toLowerCase() === usernameOrEmail ||
          (u.email && u.email.toLowerCase() === usernameOrEmail)
      );

      if (!matched) {
        res.status(401).json({ success: false, message: 'Invalid User Name / Email or Password.' });
        return;
      }

      const passwordOk = await verifyAndUpgradeUserPassword(matched, password);
      if (!passwordOk) {
        res.status(401).json({ success: false, message: 'Invalid User Name / Email or Password.' });
        return;
      }

      const role: 'admin' | 'lecturer' = matched.username.toLowerCase() === 'admin' ? 'admin' : matched.role || 'lecturer';
      const effectiveStatus = matched.status || 'active';
      if (effectiveStatus === 'pending' && role !== 'admin') {
        res.status(403).json({
          success: false,
          message:
            'Your account is waiting for Admin approval. An activation PIN will be emailed to you once approved.',
        });
        return;
      }
      if (effectiveStatus === 'approved_pending_pin' && role !== 'admin') {
        const challengeToken = await signPinChallengeToken(matched.id);
        res.status(403).json({
          success: false,
          requiresActivationPin: true,
          username: matched.username,
          challengeToken,
          message:
            'Your account has been approved! Enter the 6-digit Activation PIN sent to your email to complete activation.',
        });
        return;
      }
      if (effectiveStatus !== 'active' && role !== 'admin') {
        res.status(403).json({
          success: false,
          message: 'Your account is currently deactivated. Contact the Administrator.',
        });
        return;
      }

      const now = Date.now();
      const sessionId = `${toFirebaseKey(matched.username.toLowerCase())}_${now}`;
      const device = getDeviceLabel(String(req.headers['user-agent'] || ''));
      const newSession: AdminSessionActivity = {
        id: sessionId,
        ownerId: matched.id,
        adminName: matched.username,
        email: matched.email || '',
        device,
        date: new Date(now).toISOString().slice(0, 10),
        loginTime: now,
        lastActiveTime: now,
        status: 'active',
        currentAction: 'Dashboard',
      };

      await Promise.all([
        fbPut(`admin_logins/${sessionId}`, newSession),
        fbPatch(`app_users/${matched.dbKey}`, {
          lastLoginAt: now,
          ownerId: matched.ownerId || matched.id,
          ...(matched.status ? {} : { status: 'active' }),
          ...(matched.id ? { id: matched.id } : {}),
        }),
      ]);

      const token = await signSessionToken({
        uid: matched.id,
        username: matched.username,
        role,
        sid: sessionId,
        iat: now,
        exp: now + SESSION_TTL_MS,
      });

      setSessionCookie(req, res, token);
      res.json({
        success: true,
        token,
        user: sanitizeUser({ ...matched, role }),
        session: newSession,
      });
    } catch (err: unknown) {
      const formatted = formatAuthServerError(err, 'Server error during sign in.');
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });

  // 3. Auth: Sign Up
  app.post('/api/auth/signup', authLimiter, async (req: Request, res: Response) => {
    try {
      const cleanUser = String(req.body?.username || '').trim();
      const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!cleanUser || !cleanEmail || !password) {
        res.status(400).json({ success: false, message: 'All fields are required.' });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        res.status(400).json({
          success: false,
          message: passwordCheck.errorMessage || 'Password does not meet security requirements.',
        });
        return;
      }
      if (cleanUser.toLowerCase() === 'admin') {
        res.status(409).json({ success: false, message: 'Username "admin" is reserved.' });
        return;
      }

      await ensureAdminUserExists();
      const usersObj = (await fbGet<Record<string, StoredAppUser>>('app_users')) || {};
      const latestUsers = listStoredUsers(usersObj);

      if (latestUsers.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
        res.status(409).json({ success: false, message: 'Username already exists.' });
        return;
      }
      if (latestUsers.some((u) => u.email && u.email.toLowerCase() === cleanEmail)) {
        res.status(409).json({ success: false, message: 'Email address is already registered.' });
        return;
      }

      const now = Date.now();
      const userId = `${toFirebaseKey(cleanUser.toLowerCase())}_${now.toString(36)}`;

      const newUser: StoredAppUser = {
        id: userId,
        ownerId: userId,
        username: cleanUser,
        email: cleanEmail,
        passwordHash: hashPassword(password),
        role: 'lecturer',
        status: 'pending',
        createdAt: now,
      };

      await fbPut(`app_users/${userId}`, newUser);

      const cfg = await getAppConfig();
      const signupEmailRes = await dispatchSignupApprovalEmails({
        toEmail: cleanEmail,
        username: cleanUser,
        cfg,
      });

      const notifId = `notif_${now}_${crypto.randomBytes(2).toString('hex')}`;
      const notif: AdminNotification = {
        id: notifId,
        ownerId: 'admin',
        type: 'user_signup',
        userId,
        username: cleanUser,
        email: cleanEmail,
        createdAt: now,
        read: false,
        emailSent: signupEmailRes.emailSent,
        message: `${cleanUser} (${cleanEmail}) signed up and is waiting for Admin approval.`,
      };
      await fbPut(`admin_notifications/${notifId}`, notif).catch(() => { /* ignore */ });

      if (!signupEmailRes.emailSent) {
        await createEmailDeliveryFailureAlert({
          context: 'New Signup Notification Email',
          targetEmail: cleanEmail,
          username: cleanUser,
          userId,
          provider: signupEmailRes.provider,
          error: signupEmailRes.error,
        });
      }

      res.json({
        success: true,
        message:
          'Account created! Once Admin approves your request, a 6-digit Activation PIN will be emailed to you to complete activation.',
      });
    } catch (err: unknown) {
      const formatted = formatAuthServerError(err, 'Failed to save user registration to cloud.');
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });

  // 4. Auth: Complete Signup Activation with Emailed PIN (issued after Admin Approval)
  app.post('/api/auth/activate', authLimiter, async (req: Request, res: Response) => {
    try {
      const lookup = String(req.body?.usernameOrEmail || '').trim().toLowerCase();
      const rawPin = String(req.body?.pin || '').trim().replace(/\D/g, '');
      const challengeToken = String(req.body?.challengeToken || '').trim();
      if (!lookup || rawPin.length !== 6) {
        res.status(400).json({
          success: false,
          message: 'Please enter your User Name or Email and the 6-digit Activation PIN.',
        });
        return;
      }

      const usersObj = (await fbGet<Record<string, StoredAppUser>>('app_users')) || {};
      const userRecord = listStoredUsers(usersObj).find(
        (u) => u.username.toLowerCase() === lookup || (u.email && u.email.toLowerCase() === lookup)
      );

      if (!userRecord || !userRecord.id) {
        res.status(404).json({
          success: false,
          message: 'Account not found. Please sign up first or check your username/email.',
        });
        return;
      }
      if (userRecord.status === 'active') {
        res.json({
          success: true,
          message: `Account "${userRecord.username}" is already active. You can sign in below.`,
        });
        return;
      }
      if (userRecord.status === 'pending') {
        res.status(403).json({
          success: false,
          message:
            'Your account is still waiting for Admin approval. You will receive an email with your Activation PIN once approved.',
        });
        return;
      }
      if ((userRecord.pinFailedAttempts || 0) >= MAX_PIN_FAILED_ATTEMPTS) {
        res.status(429).json({
          success: false,
          message: 'Too many invalid PIN attempts. Ask the Administrator to resend a new Activation PIN.',
        });
        return;
      }
      const hasPinHash = Boolean(userRecord.activationPinHash);
      const pinMatches = hasPinHash
        ? timingSafeStringEqual(hashActivationPin(userRecord.id, rawPin), userRecord.activationPinHash!)
        : Boolean(userRecord.activationPin && timingSafeStringEqual(rawPin, userRecord.activationPin));

      if (!pinMatches) {
        const nextAttempts = (userRecord.pinFailedAttempts || 0) + 1;
        if (nextAttempts >= MAX_PIN_FAILED_ATTEMPTS) {
          await fbPatch(`app_users/${userRecord.dbKey}`, {
            pinFailedAttempts: nextAttempts,
            activationPin: null,
            activationPinHash: null,
            activationExpiresAt: null,
          }).catch(() => { /* ignore */ });
          res.status(429).json({
            success: false,
            message: 'Too many invalid PIN attempts. This PIN has been invalidated; ask Admin to resend a new PIN.',
          });
          return;
        }
        await fbPatch(`app_users/${userRecord.dbKey}`, {
          pinFailedAttempts: nextAttempts,
        }).catch(() => { /* ignore */ });
        res.status(403).json({
          success: false,
          message: 'Invalid Activation PIN. Please check the 6-digit PIN sent to your email.',
        });
        return;
      }
      if (userRecord.activationExpiresAt && Date.now() > userRecord.activationExpiresAt) {
        res.status(410).json({
          success: false,
          message: 'This Activation PIN has expired. Please ask Admin to resend a new PIN.',
        });
        return;
      }

      const now = Date.now();
      const challenge = challengeToken ? await verifyPinChallengeToken(challengeToken) : null;
      const canAutoSignIn = Boolean(challenge && challenge.uid === userRecord.id);

      await fbPatch(`app_users/${userRecord.dbKey}`, {
        status: 'active',
        activatedAt: now,
        activationPin: null,
        activationPinHash: null,
        activationExpiresAt: null,
        pinFailedAttempts: null,
        ...(canAutoSignIn ? { lastLoginAt: now } : {}),
      });

      await createActivationNotifications(userRecord, 'email_pin').catch(() => { /* ignore */ });

      if (canAutoSignIn) {
        const role: 'admin' | 'lecturer' =
          userRecord.username.toLowerCase() === 'admin' ? 'admin' : userRecord.role || 'lecturer';
        const sessionId = `${toFirebaseKey(userRecord.username.toLowerCase())}_${now}`;
        const device = getDeviceLabel(String(req.headers['user-agent'] || ''));
        const newSession: AdminSessionActivity = {
          id: sessionId,
          ownerId: userRecord.id,
          adminName: userRecord.username,
          email: userRecord.email || '',
          device,
          date: new Date(now).toISOString().slice(0, 10),
          loginTime: now,
          lastActiveTime: now,
          status: 'active',
          currentAction: 'Dashboard',
        };
        await fbPut(`admin_logins/${sessionId}`, newSession);

        const token = await signSessionToken({
          uid: userRecord.id,
          username: userRecord.username,
          role,
          sid: sessionId,
          iat: now,
          exp: now + SESSION_TTL_MS,
        });

        setSessionCookie(req, res, token);
        res.json({
          success: true,
          token,
          user: sanitizeUser({ ...userRecord, status: 'active', activatedAt: now, role }),
          session: newSession,
          message: `Account "${userRecord.username}" activated and ready to use!`,
        });
        return;
      }

      res.json({
        success: true,
        message: `Account "${userRecord.username}" activated! You can now sign in.`,
      });
    } catch (err: unknown) {
      const formatted = formatAuthServerError(err, 'Server error while verifying activation PIN.');
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });

  // 4b. Auth: Request Self-Service Password Reset PIN
  app.post('/api/auth/forgot-password', authLimiter, async (req: Request, res: Response) => {
    try {
      const lookup = String(req.body?.usernameOrEmail || '').trim().toLowerCase();
      if (!lookup) {
        res.status(400).json({
          success: false,
          message: 'Please enter your User Name or Email address.',
        });
        return;
      }

      const genericMsg =
        'If an active account matches that username or email, a 6-digit password reset PIN has been sent.';

      await ensureAdminUserExists();
      const [usersObj, cfg] = await Promise.all([
        fbGet<Record<string, StoredAppUser>>('app_users'),
        getAppConfig(),
      ]);
      const allUsers = listStoredUsers(usersObj);

      let matched = allUsers.find(
        (u) =>
          u.username.toLowerCase() === lookup ||
          (u.email && u.email.toLowerCase() === lookup)
      );
      if (!matched && cfg.adminEmail && cfg.adminEmail.toLowerCase() === lookup) {
        matched = allUsers.find((u) => u.username.toLowerCase() === 'admin' || u.role === 'admin');
      }

      if (!matched || !matched.id) {
        res.json({ success: true, message: genericMsg });
        return;
      }

      const role: 'admin' | 'lecturer' =
        matched.username.toLowerCase() === 'admin' ? 'admin' : matched.role || 'lecturer';
      const effectiveStatus = matched.status || 'active';

      if (effectiveStatus !== 'active' && role !== 'admin') {
        res.json({ success: true, message: genericMsg });
        return;
      }

      const now = Date.now();
      if (matched.resetRequestedAt && now - matched.resetRequestedAt < RESET_RESEND_COOLDOWN_MS) {
        res.json({ success: true, message: genericMsg });
        return;
      }

      const targetEmail = (matched.email || (role === 'admin' ? cfg.adminEmail : '')).trim();
      if (!targetEmail) {
        await createEmailDeliveryFailureAlert({
          context: 'Password Reset Request',
          username: matched.username,
          userId: matched.id,
          error:
            role === 'admin'
              ? 'No email address or Admin Notification Email configured for admin recovery.'
              : 'No email address configured on this user account.',
        }).catch(() => { /* ignore */ });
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
        resetFailedAttempts: 0,
      });

      const emailRes = await dispatchPasswordResetPinEmail({
        toEmail: targetEmail,
        username: matched.username,
        pin,
        expiresAtText,
        cfg,
      });

      if (!emailRes.emailSent) {
        await createEmailDeliveryFailureAlert({
          context: 'Password Reset PIN Email',
          targetEmail,
          username: matched.username,
          userId: matched.id,
          provider: emailRes.provider,
          error: emailRes.error,
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true, message: genericMsg });
    } catch (err: unknown) {
      const formatted = formatAuthServerError(err, 'Server error while requesting password reset.');
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });

  // 4c. Auth: Verify Password Reset PIN & Set Strong Password (Revokes Active Sessions)
  app.post('/api/auth/reset-password', authLimiter, async (req: Request, res: Response) => {
    try {
      const lookup = String(req.body?.usernameOrEmail || '').trim().toLowerCase();
      const rawPin = String(req.body?.pin || '').trim().replace(/\D/g, '');
      const newPassword = String(req.body?.newPassword || '');

      if (!lookup || rawPin.length !== 6) {
        res.status(400).json({
          success: false,
          message: 'Please enter your User Name or Email and the 6-digit Reset PIN.',
        });
        return;
      }

      const passwordCheck = validateSignupPassword(newPassword);
      if (!passwordCheck.valid) {
        res.status(400).json({
          success: false,
          message: passwordCheck.errorMessage || 'Password does not meet security requirements.',
        });
        return;
      }

      await ensureAdminUserExists();
      const [usersObj, cfg] = await Promise.all([
        fbGet<Record<string, StoredAppUser>>('app_users'),
        getAppConfig(),
      ]);
      const allUsers = listStoredUsers(usersObj);

      let matched = allUsers.find(
        (u) =>
          u.username.toLowerCase() === lookup ||
          (u.email && u.email.toLowerCase() === lookup)
      );
      if (!matched && cfg.adminEmail && cfg.adminEmail.toLowerCase() === lookup) {
        matched = allUsers.find((u) => u.username.toLowerCase() === 'admin' || u.role === 'admin');
      }

      if (!matched || !matched.id) {
        res.status(400).json({
          success: false,
          message: 'Invalid or expired Password Reset PIN.',
        });
        return;
      }

      const role: 'admin' | 'lecturer' =
        matched.username.toLowerCase() === 'admin' ? 'admin' : matched.role || 'lecturer';
      const effectiveStatus = matched.status || 'active';

      if (effectiveStatus !== 'active' && role !== 'admin') {
        res.status(403).json({
          success: false,
          message: 'Your account is not active. Contact the Administrator.',
        });
        return;
      }

      if ((matched.resetFailedAttempts || 0) >= MAX_RESET_FAILED_ATTEMPTS) {
        res.status(429).json({
          success: false,
          message: 'Too many invalid reset PIN attempts. Please request a new reset PIN.',
        });
        return;
      }

      if (!matched.resetPinHash) {
        res.status(400).json({
          success: false,
          message: 'Invalid or expired Password Reset PIN. Please request a new reset PIN.',
        });
        return;
      }

      const now = Date.now();
      if (matched.resetExpiresAt && now > matched.resetExpiresAt) {
        await fbPatch(`app_users/${matched.dbKey}`, {
          resetPinHash: null,
          resetExpiresAt: null,
          resetFailedAttempts: null,
        }).catch(() => { /* ignore */ });
        res.status(410).json({
          success: false,
          message: 'This Password Reset PIN has expired. Please request a new PIN.',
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
            resetExpiresAt: null,
          }).catch(() => { /* ignore */ });
          res.status(429).json({
            success: false,
            message: 'Too many invalid reset PIN attempts. This PIN has been invalidated; please request a new one.',
          });
          return;
        }
        await fbPatch(`app_users/${matched.dbKey}`, {
          resetFailedAttempts: nextAttempts,
        }).catch(() => { /* ignore */ });
        res.status(403).json({
          success: false,
          message: 'Invalid Password Reset PIN. Please check the 6-digit PIN sent to your email.',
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
        sessionsRevokedBefore: now,
      });

      const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
      const activeUserSessions = Object.values(sessionsObj).filter(
        (s) =>
          s &&
          isValidRouteId(s.id) &&
          (s.ownerId ? s.ownerId === matched.id : s.adminName?.toLowerCase() === matched.username.toLowerCase()) &&
          s.status !== 'signed_out'
      );
      if (activeUserSessions.length > 0) {
        await Promise.all(
          activeUserSessions.flatMap((s) => [
            revokeSessionRecord(s.id, now + SESSION_TTL_MS, matched.id),
            fbPatch(`admin_logins/${s.id}`, {
              status: 'signed_out',
              lastActiveTime: now,
              currentAction: 'Password Reset',
            }).catch(() => { /* ignore */ }),
          ])
        );
      }

      await createUserSystemNotification({
        userId: matched.id,
        type: 'system_update',
        title: 'Password Updated',
        message: 'Your password was reset via email PIN and all previous active sessions were signed out.',
      }).catch(() => { /* ignore */ });

      res.json({
        success: true,
        message: 'Password updated! Please sign in with your new password.',
      });
    } catch (err: unknown) {
      const formatted = formatAuthServerError(err, 'Server error while resetting password.');
      res.status(formatted.status).json({ success: false, message: formatted.message });
    }
  });

  // 5. Auth: Account Deletion Request (Authenticated user requesting deletion of their own account)
  app.post('/api/auth/delete-request', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const reason = String(req.body?.reason || 'Requested via app').trim();
      const requestedLookup = String(req.body?.usernameOrEmail || '').trim().toLowerCase();

      const matched = await findStoredUserById(auth.uid);
      if (!matched || !matched.id || matched.role === 'admin' || matched.username.toLowerCase() === 'admin') {
        res.status(403).json({
          success: false,
          message: 'Only lecturer accounts can submit a deletion request.',
        });
        return;
      }
      if (
        requestedLookup &&
        requestedLookup !== matched.username.toLowerCase() &&
        (!matched.email || requestedLookup !== matched.email.toLowerCase())
      ) {
        res.status(403).json({
          success: false,
          message: 'You can only request deletion for your own account.',
        });
        return;
      }

      const now = Date.now();
      await fbPatch(`app_users/${matched.dbKey}`, {
        deletionRequestedAt: now,
        deletionReason: reason,
      });

      const cfg = await getAppConfig();
      const delEmailRes = await dispatchDeleteRequestEmail({
        username: matched.username,
        userEmail: matched.email || '',
        reason,
        cfg,
      });

      const notifId = `delreq_${now}_${crypto.randomBytes(2).toString('hex')}`;
      const notif: AdminNotification = {
        id: notifId,
        ownerId: 'admin',
        type: 'delete_request',
        userId: matched.id,
        username: matched.username,
        email: matched.email || '',
        createdAt: now,
        read: false,
        emailSent: delEmailRes.emailSent,
        reason,
        message: `${matched.username} (${matched.email || 'no email'}) requested account deletion: ${reason}`,
      };
      await fbPut(`admin_notifications/${notifId}`, notif);

      if (!delEmailRes.emailSent) {
        await createEmailDeliveryFailureAlert({
          context: 'Account Deletion Request Email',
          targetEmail: cfg.adminEmail || matched.email || '',
          username: matched.username,
          userId: matched.id,
          provider: delEmailRes.provider,
          error: delEmailRes.error,
        });
      }

      res.json({
        success: true,
        message: 'Deletion request sent to the Administrator for review.',
      });
    } catch {
      res.status(500).json({ success: false, message: 'Could not submit deletion request.' });
    }
  });

  // 6. Auth: Logout & Heartbeat
  app.post('/api/auth/logout', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const sid = req.auth?.sid;
    if (sid) {
      await Promise.all([
        revokeSessionRecord(sid, req.auth?.exp || Date.now() + SESSION_TTL_MS, req.auth?.uid || 'admin'),
        fbPatch(`admin_logins/${sid}`, {
          status: 'signed_out',
          lastActiveTime: Date.now(),
          currentAction: 'Signed Out',
        }).catch(() => { /* ignore */ }),
      ]);
    }
    clearSessionCookie(req, res);
    res.json({ success: true });
  });

  app.post('/api/auth/heartbeat', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    if (!auth.sid) {
      res.json({ success: true });
      return;
    }
    const now = Date.now();
    const currentAction = String(req.body?.currentAction || 'Dashboard').slice(0, 60);
    await fbPatch(`admin_logins/${auth.sid}`, {
      id: auth.sid,
      ownerId: auth.uid,
      adminName: auth.username,
      device: getDeviceLabel(String(req.headers['user-agent'] || '')),
      date: new Date(now).toISOString().slice(0, 10),
      lastActiveTime: now,
      status: 'active',
      currentAction,
    }).catch(() => { /* ignore */ });
    res.json({ success: true });
  });

  // 7. Authenticated Student Roster Endpoint (Teacher / Admin / Kiosk Session Only)
  app.get('/api/student/roster', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseName = String(req.query.course || '').trim();
      const courseId = String(req.query.courseId || '').trim();

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (auth.role !== 'admin' && !access.allowed) {
        res.status(403).json({ success: false, error: 'Access denied for this subject roster.' });
        return;
      }

      const students = await resolveRosterForCourse({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || (auth.role === 'admin' ? courseId : ''),
      });
      res.json({ success: true, students });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to load student roster.' });
    }
  });

  // 7b. Grant-Protected Single Student ID Lookup (Auto-fills student name from entered ID without exposing full roster)
  app.post('/api/student/lookup-id', qrIpLimiter, qrDeviceLimiter, async (req: Request, res: Response) => {
    try {
      const cleanId = normalizeStudentId(String(req.body?.studentId || ''));
      if (cleanId.length < 2) {
        res.json({ success: true, found: false });
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      let lookupCourseName = String(req.body?.courseName || 'General Session').trim();
      let lookupCourseId = String(req.body?.courseId || '').trim();

      if (authHeader.startsWith('Bearer ') || req.body?.kioskMode === true) {
        const verified = await verifySessionRequest(req);
        if (verified.errorStatus || !verified.auth) {
          res.status(verified.errorStatus || 401).json({
            success: false,
            message: verified.errorMessage || 'Session expired or revoked.',
          });
          return;
        }
        if (verified.viaCookie && !isValidCookieMutationRequest(req)) {
          res.status(403).json({ success: false, message: 'Cross-origin cookie request blocked.' });
          return;
        }
        const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
        const access = resolveCourseAccess({
          coursesObj,
          courseId: lookupCourseId,
          courseName: lookupCourseName,
          auth: verified.auth,
        });
        if (verified.auth.role !== 'admin' && !access.allowed) {
          res.status(403).json({ success: false, message: 'Access denied for this subject.' });
          return;
        }
        lookupCourseName = access.course?.courseName || lookupCourseName;
        lookupCourseId = access.course?.id || (verified.auth.role === 'admin' ? lookupCourseId : '');
      } else {
        const platformCheck = detectSharedPlatformFromMetadata({
          userAgent: String(req.headers['user-agent'] || ''),
          referer: String(req.headers.referer || req.headers.referrer || ''),
        });
        if (platformCheck.blocked) {
          res.status(403).json({
            success: false,
            code: 'QR_SHARED_PLATFORM_BLOCKED',
            message: platformCheck.reason || 'QR access blocked on shared messaging or social platforms.',
          });
          return;
        }

        const checkinToken = String(req.body?.checkinToken || '').trim();
        const verifiedGrant = await verifyCheckinGrant(checkinToken);
        if (!verifiedGrant) {
          res.status(401).json({
            success: false,
            code: 'GRANT_EXPIRED',
            message: 'QR verification expired. Please scan the live QR code again.',
          });
          return;
        }

        const requestDeviceHash = computeClientDeviceHash(
          req.body?.deviceNonce,
          req.headers['user-agent']
        );
        if (
          !verifiedGrant.deviceHash ||
          !requestDeviceHash ||
          !timingSafeStringEqual(requestDeviceHash, verifiedGrant.deviceHash)
        ) {
          res.status(403).json({
            success: false,
            code: 'QR_DEVICE_MISMATCH',
            message: 'Device verification mismatch.',
          });
          return;
        }

        const now = Date.now();
        pruneUsedScanNonces(now);
        if (usedScanNonces.has(verifiedGrant.nonce)) {
          res.status(409).json({
            success: false,
            code: 'QR_ALREADY_USED',
            message: 'This QR scan has already been used.',
          });
          return;
        }

        const prevLookups = checkinGrantLookupCounts.get(verifiedGrant.nonce) || 0;
        if (prevLookups >= 25) {
          res.status(429).json({
            success: false,
            code: 'RATE_LIMITED',
            message: 'Too many ID lookup attempts for this scan.',
          });
          return;
        }
        checkinGrantLookupCounts.set(verifiedGrant.nonce, prevLookups + 1);

        lookupCourseName = verifiedGrant.courseName || 'General Session';
        lookupCourseId = verifiedGrant.courseId || '';
      }

      const roster = await resolveRosterForCourseCached({
        courseName: lookupCourseName,
        courseId: lookupCourseId,
      });
      const match = roster.find((s) => normalizeStudentId(s.id || '') === cleanId);
      if (!match) {
        res.json({ success: true, found: false });
        return;
      }

      res.json({
        success: true,
        found: true,
        studentId: String(match.id).trim().toUpperCase(),
        name: String(match.name).trim().toUpperCase(),
      });
    } catch {
      res.status(500).json({ success: false, found: false });
    }
  });

  // 7.5. Server-Signed Short-Lived QR Issuance (15s rotation / 60s scan grace) & Student Verification
  app.post('/api/qr/token', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseName = String(req.body?.courseName || 'General Session').trim() || 'General Session';
      const courseId = String(req.body?.courseId || '').trim();
      const week = String(req.body?.week || 'W1').trim().toUpperCase() || 'W1';
      const requirePin = typeof req.body?.requirePin === 'boolean' ? req.body.requirePin : undefined;
      const rotatePin = Boolean(req.body?.rotatePin);
      const isOfflineMode = Boolean(req.body?.offline);

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: 'You do not have permission to generate a QR for this subject.' });
        return;
      }

      const resolvedCourseName = access.course?.courseName || courseName;
      const resolvedCourseId = access.course?.id || '';
      const resolvedOwnerId = (access.course?.ownerId && access.course.ownerId.trim()) || auth.uid;
      const sessionKey = buildPinSessionKey({
        courseName: resolvedCourseName,
        courseId: resolvedCourseId,
        matchedCourse: access.course,
      });

      const pinConfig = await getOrUpdatePinConfig({
        sessionKey,
        courseName: resolvedCourseName,
        week,
        ownerId: resolvedOwnerId,
        requirePin,
        rotatePin,
        updatedBy: auth.username,
      });

      const rawGeoLat = Number(req.body?.geoLat);
      const rawGeoLng = Number(req.body?.geoLng);
      const rawGeoRad = Number(req.body?.geoRad);
      const hasValidGeo =
        Number.isFinite(rawGeoLat) &&
        Number.isFinite(rawGeoLng) &&
        Math.abs(rawGeoLat) <= 90 &&
        Math.abs(rawGeoLng) <= 180;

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
        ...(isOfflineMode ? { offline: true } : {}),
        ...(hasValidGeo
          ? {
              geoLat: Number(rawGeoLat.toFixed(6)),
              geoLng: Number(rawGeoLng.toFixed(6)),
              geoRad: Number.isFinite(rawGeoRad) && rawGeoRad > 0 ? Math.min(rawGeoRad, 1000) : 150,
            }
          : {}),
      });

      res.json({
        success: true,
        qrToken,
        iat,
        exp,
        ttlMs: QR_TOKEN_VALIDITY_MS,
        pinRequired: pinConfig.enabled,
        pin: pinConfig.pin,
      });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to issue signed QR token.' });
    }
  });

  app.post('/api/qr/verify', qrIpLimiter, qrDeviceLimiter, async (req: Request, res: Response) => {
    try {
      const platformCheck = detectSharedPlatformFromMetadata({
        userAgent: String(req.headers['user-agent'] || ''),
        referer: String(req.headers.referer || req.headers.referrer || ''),
      });
      if (platformCheck.blocked) {
        res.status(403).json({
          success: false,
          code: 'QR_SHARED_PLATFORM_BLOCKED',
          message: platformCheck.reason || 'QR access blocked on shared messaging or social platforms.',
        });
        return;
      }

      if (req.body?.platformBlockedReason) {
        res.status(403).json({
          success: false,
          code: 'QR_SECURITY_BLOCKED',
          message: String(req.body.platformBlockedReason),
        });
        return;
      }

      const sig = String(req.body?.sig || '').trim();
      if (!sig) {
        res.status(403).json({
          success: false,
          code: 'QR_UNVERIFIED',
          message: 'Unverified or outdated QR code. Please scan the live attendance QR code in class.',
        });
        return;
      }

      const payload = await verifyQrToken(sig);
      if (!payload) {
        res.status(403).json({
          success: false,
          code: 'QR_INVALID',
          message: 'Invalid or tampered QR code. Please scan the live QR code in class.',
        });
        return;
      }

      const now = Date.now();
      if (now > payload.exp) {
        res.status(410).json({
          success: false,
          code: 'QR_EXPIRED',
          message: 'QR Code expired (60s scan window). Photos or shared codes cannot be used—scan the newest live QR in class.',
        });
        return;
      }

      const deviceHash = computeClientDeviceHash(req.body?.deviceNonce, req.headers['user-agent']);
      if (!deviceHash) {
        res.status(403).json({
          success: false,
          code: 'QR_DEVICE_REQUIRED',
          message: 'Device verification token missing or invalid. Please use a standard mobile browser and scan again.',
        });
        return;
      }

      const latestPinConfig = await readPinConfig(payload.sessionKey);
      const pinRequired = latestPinConfig ? latestPinConfig.enabled : payload.pinRequired;

      const signedGeo =
        typeof payload.geoLat === 'number' && typeof payload.geoLng === 'number'
          ? {
              lat: payload.geoLat,
              lng: payload.geoLng,
              radius: typeof payload.geoRad === 'number' && payload.geoRad > 0 ? payload.geoRad : 150,
            }
          : undefined;

      const grantExp = now + CHECKIN_GRANT_VALIDITY_MS;
      const checkinToken = await signCheckinGrant({
        v: 1,
        nonce: crypto.randomBytes(12).toString('hex'),
        iat: now,
        exp: grantExp,
        courseName: payload.courseName,
        courseId: payload.courseId,
        ...(payload.ownerId ? { ownerId: payload.ownerId } : {}),
        week: payload.week,
        sessionKey: payload.sessionKey,
        pinRequired,
        deviceHash,
        ...(signedGeo
          ? {
              geoLat: signedGeo.lat,
              geoLng: signedGeo.lng,
              geoRad: signedGeo.radius,
            }
          : {}),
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
        ...(signedGeo ? { geoConstraints: signedGeo } : {}),
      });
    } catch {
      res.status(500).json({ success: false, message: 'Could not verify QR code. Please try again.' });
    }
  });

  app.post('/api/student/checkin', qrIpLimiter, qrDeviceLimiter, async (req: Request, res: Response) => {
    try {
      const name = String(req.body?.name || '').trim();
      const studentId = String(req.body?.studentId || '').trim();
      const rawStatus = String(req.body?.status || 'P').trim().toUpperCase();
      let courseName = String(req.body?.courseName || 'General Session').trim();
      let courseId = String(req.body?.courseId || '').trim();
      let week = String(req.body?.week || 'W1').trim().toUpperCase();

      if (!name || !studentId) {
        res.status(400).json({ success: false, message: 'Name and Student ID are required.' });
        return;
      }

      // Check if an authenticated lecturer/admin is submitting via Tablet / Kiosk Mode
      let kioskAuth: AuthTokenPayload | null = null;
      const authHeader = String(req.headers.authorization || '');
      const wantsKioskSession = authHeader.startsWith('Bearer ') || req.body?.kioskMode === true;
      if (wantsKioskSession) {
        const verified = await verifySessionRequest(req);
        if (verified.errorStatus || !verified.auth) {
          res.status(verified.errorStatus || 401).json({
            success: false,
            message: verified.errorMessage || 'Session expired or revoked.',
          });
          return;
        }
        if (verified.viaCookie && !isValidCookieMutationRequest(req)) {
          res.status(403).json({
            success: false,
            message: 'Cross-origin cookie request blocked.',
          });
          return;
        }
        kioskAuth = verified.auth;
      }

      if (kioskAuth && !ALLOWED_ATTENDANCE_STATUSES.has(rawStatus)) {
        res.status(400).json({ success: false, message: 'Invalid attendance status code.' });
        return;
      }
      const effectiveStatus = kioskAuth ? rawStatus : 'P';

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      let verifiedGrant: CheckinGrantPayload | null = null;
      if (!kioskAuth) {
        const platformCheck = detectSharedPlatformFromMetadata({
          userAgent: String(req.headers['user-agent'] || ''),
          referer: String(req.headers.referer || req.headers.referrer || ''),
        });
        if (platformCheck.blocked) {
          res.status(403).json({
            success: false,
            code: 'QR_SHARED_PLATFORM_BLOCKED',
            message: platformCheck.reason || 'QR check-in blocked on shared messaging or social platforms.',
          });
          return;
        }

        const checkinToken = String(req.body?.checkinToken || '').trim();
        verifiedGrant = await verifyCheckinGrant(checkinToken);
        if (!verifiedGrant) {
          res.status(401).json({
            success: false,
            code: 'GRANT_EXPIRED',
            message: 'QR verification expired. Please scan the live QR code again.',
          });
          return;
        }

        const requestDeviceHash = computeClientDeviceHash(
          req.body?.deviceNonce,
          req.headers['user-agent']
        );
        if (
          !verifiedGrant.deviceHash ||
          !requestDeviceHash ||
          !timingSafeStringEqual(requestDeviceHash, verifiedGrant.deviceHash)
        ) {
          res.status(403).json({
            success: false,
            code: 'QR_DEVICE_MISMATCH',
            message: 'QR check-in blocked: this verification token was shared from another device or platform.',
          });
          return;
        }

        const now = Date.now();
        pruneUsedScanNonces(now);
        const alreadyUsedMem = usedScanNonces.has(verifiedGrant.nonce);
        const alreadyUsedDb = !alreadyUsedMem
          ? await fbGet<number | StoredOwnedExpiryRecord>(`used_qr_nonces/${verifiedGrant.nonce}`).catch(() => null)
          : 1;
        if (alreadyUsedMem || alreadyUsedDb) {
          res.status(409).json({
            success: false,
            code: 'QR_ALREADY_USED',
            message: 'This QR scan has already been used. Please scan the live QR code again.',
          });
          return;
        }

        // Strictly bind submission to the signed QR's course and week (no client courseId override)
        courseName = verifiedGrant.courseName || 'General Session';
        courseId = verifiedGrant.courseId || '';
        week = verifiedGrant.week || 'W1';

        if (typeof verifiedGrant.geoLat === 'number' && typeof verifiedGrant.geoLng === 'number') {
          const studentLat = Number(req.body?.studentLat);
          const studentLng = Number(req.body?.studentLng);
          const rawAccuracy = Number(req.body?.studentAccuracy);
          if (
            !Number.isFinite(studentLat) ||
            !Number.isFinite(studentLng) ||
            Math.abs(studentLat) > 90 ||
            Math.abs(studentLng) > 180
          ) {
            res.status(403).json({
              success: false,
              code: 'GPS_REQUIRED',
              message: 'GPS location verification is required for this classroom session.',
            });
            return;
          }
          const cappedAccuracy =
            Number.isFinite(rawAccuracy) && rawAccuracy >= 0 ? Math.min(rawAccuracy, 75) : 0;
          const allowedRadius =
            typeof verifiedGrant.geoRad === 'number' && verifiedGrant.geoRad > 0
              ? verifiedGrant.geoRad
              : 150;
          const dist = getDistanceFromLatLonInM(
            verifiedGrant.geoLat,
            verifiedGrant.geoLng,
            studentLat,
            studentLng
          );
          if (dist - cappedAccuracy > allowedRadius) {
            res.status(403).json({
              success: false,
              code: 'GPS_OUT_OF_RANGE',
              message: `Location Mismatch: ${Math.round(dist)}m away. Move closer to the classroom.`,
            });
            return;
          }
        }

        const pinConfig = await readPinConfig(verifiedGrant.sessionKey);
        const pinMustMatch = pinConfig ? pinConfig.enabled : verifiedGrant.pinRequired;
        if (pinMustMatch) {
          const submittedPin = String(req.body?.pin || '').trim();
          if (!submittedPin || !pinConfig || !timingSafeStringEqual(submittedPin, pinConfig.pin)) {
            const failCount = (checkinGrantPinFailures.get(verifiedGrant.nonce) || 0) + 1;
            checkinGrantPinFailures.set(verifiedGrant.nonce, failCount);
            if (failCount >= 5) {
              usedScanNonces.set(verifiedGrant.nonce, verifiedGrant.exp);
              void fbPut(`used_qr_nonces/${verifiedGrant.nonce}`, {
                ownerId: verifiedGrant.ownerId || 'admin',
                exp: verifiedGrant.exp,
              }).catch(() => { /* ignore */ });
              res.status(429).json({
                success: false,
                code: 'GRANT_EXPIRED',
                message: 'Too many invalid Classroom PIN attempts. Please scan the live QR code again.',
              });
              return;
            }
            res.status(403).json({
              success: false,
              code: 'INVALID_PIN',
              message: 'Invalid Classroom PIN. Ask your lecturer for the current 4-digit PIN.',
            });
            return;
          }
        }
      }

      let resolvedCourse: CourseProfile | null = null;
      if (kioskAuth) {
        const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth: kioskAuth });
        if (kioskAuth.role !== 'admin' && !access.allowed) {
          res.status(403).json({ success: false, message: 'Access denied for this subject.' });
          return;
        }
        resolvedCourse = access.course;
        if (resolvedCourse) {
          courseName = resolvedCourse.courseName;
          courseId = resolvedCourse.id;
        } else if (kioskAuth.role !== 'admin') {
          courseId = '';
        }
      } else {
        const matchedCourses = findCoursesMatching(coursesObj, { courseId, courseName });
        resolvedCourse = matchedCourses[0] || null;
      }

      const roster = await resolveRosterForCourse({ courseName, courseId: resolvedCourse?.id || courseId });
      const normalizeRegName = (val: string) => val.trim().replace(/\s+/g, ' ').toUpperCase();
      const normalizeRegId = (val: string) => val.trim().replace(/\s+/g, '').toUpperCase();

      const cleanSubmittedName = normalizeRegName(name);
      const cleanSubmittedId = normalizeRegId(studentId);
      const nameMatches = roster.filter((s) => normalizeRegName(s.name) === cleanSubmittedName);

      if (nameMatches.length === 0) {
        res.status(403).json({
          success: false,
          message: 'Your name is not registered in the system. Please consult with your Lecturer.',
        });
        return;
      }
      if (!nameMatches.some((s) => normalizeRegId(s.id) === cleanSubmittedId)) {
        res.status(403).json({
          success: false,
          message: 'Warning: Student ID does not match the registered student name.',
        });
        return;
      }

      const sessionPath = verifiedGrant?.sessionKey
        ? verifiedGrant.sessionKey
        : buildLiveSessionPath({ courseName, courseId, matchedCourse: resolvedCourse });
      const studentKey = toStudentFirebaseKey(cleanSubmittedId);
      const liveSessionMap = await fbGet<Record<string, Student>>(`live_sessions/${sessionPath}`);
      const existingData = liveSessionMap && typeof liveSessionMap === 'object'
        ? (liveSessionMap[studentKey] ||
            Object.values(liveSessionMap).find(
              (s) => s && normalizeStudentId(s.studentId || '') === cleanSubmittedId
            ))
        : null;
      if (existingData && existingData.status === 'P' && effectiveStatus === 'P' && (existingData.week || 'W1').trim().toUpperCase() === week) {
        res.status(409).json({ success: false, message: 'You have already checked in for this session.' });
        return;
      }

      const resolvedCourseId = resolvedCourse?.id || courseId || undefined;
      const rowOwnerId =
        (resolvedCourse?.ownerId && resolvedCourse.ownerId.trim()) ||
        verifiedGrant?.ownerId ||
        kioskAuth?.uid ||
        'admin';
      const timestamp = Date.now();
      const defaultEmail = `${cleanSubmittedId}@student.edu.my`;
      const effectiveEmail =
        kioskAuth && typeof req.body?.email === 'string' && req.body.email.trim()
          ? req.body.email.trim()
          : defaultEmail;
      const studentData: Student = {
        name: cleanSubmittedName,
        studentId: cleanSubmittedId,
        email: effectiveEmail,
        status: effectiveStatus,
        timestamp,
        courseName,
        ...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
        week,
        ownerId: rowOwnerId,
      };
      const pendingKey = toFirebaseKey(`${resolvedCourseId || toCourseKey(courseName)}__${studentKey}`);

      await Promise.all([
        fbPut(`pending/${pendingKey}`, studentData),
        fbPut(`live_sessions/${sessionPath}/${studentKey}`, studentData),
        upsertAttendanceHistory([studentData], rowOwnerId),
      ]);

      if (verifiedGrant) {
        checkinGrantPinFailures.delete(verifiedGrant.nonce);
        usedScanNonces.set(verifiedGrant.nonce, verifiedGrant.exp);
        void fbPut(`used_qr_nonces/${verifiedGrant.nonce}`, {
          ownerId: rowOwnerId,
          exp: verifiedGrant.exp,
        }).catch(() => { /* ignore */ });
      }

      const cfg = await getAppConfig();
      if (cfg.integrationType === 'google_sheets' && cfg.scriptUrl) {
        void postToGoogleScript(cfg.scriptUrl, formatCloudPayload(studentData, week)).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return fbDelete(`pending/${pendingKey}`).catch(() => { /* ignore */ });
          }
        }).catch(() => { /* ignore */ });
      } else if (cfg.integrationType === 'airtable' && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, [studentData], week).then((r) => {
          if (r.ok) {
            return fbDelete(`pending/${pendingKey}`).catch(() => { /* ignore */ });
          }
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true, message: 'Record submitted successfully.', record: studentData });
    } catch {
      res.status(500).json({ success: false, message: 'Connection lost. Please try again.' });
    }
  });

  // 8. Authenticated Dashboard Sync (Scoped by Role & Ownership)
  app.get('/api/dashboard/sync', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const [cfg, coursesObj, userPref, historyRaw, usersObj, sessionsObj, notifsObj, userNotifsObj, supportInquiriesObj] = await Promise.all([
        getAppConfig(),
        fbGet<Record<string, CourseProfile>>('courses'),
        fbGet<{ activeCourse?: string; selectedWeek?: string }>(`user_preferences/${auth.uid}`),
        fbGet<Student[] | Record<string, Student>>('attendance_history'),
        fbGet<Record<string, StoredAppUser>>('app_users'),
        auth.role === 'admin' ? fbGet<Record<string, AdminSessionActivity>>('admin_logins') : Promise.resolve(null),
        auth.role === 'admin' ? fbGet<Record<string, AdminNotification>>('admin_notifications') : Promise.resolve(null),
        fbGet<Record<string, UserNotification>>(`user_notifications/${auth.uid}`),
        fbGet<Record<string, SupportInquiry>>('support_inquiries'),
      ]);

      const allCourses = coursesObj && typeof coursesObj === 'object'
        ? Object.values(coursesObj)
            .filter((c) => c && c.id && c.courseName)
            .map(normalizeCourse)
        : [];

      const scopedCourses = allCourses
        .filter((c) => canAccessCourse(c, auth))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

      const ownedCourseIds = new Set(scopedCourses.map((c) => c.id));
      const ownedCourseNames = new Set(scopedCourses.map((c) => normalizeCourseNameKey(c.courseName)));
      const otherCourseNames = new Set(
        allCourses
          .filter((c) => !canAccessCourse(c, auth))
          .map((c) => normalizeCourseNameKey(c.courseName))
      );
      const allHistory: Student[] = Array.isArray(historyRaw)
        ? historyRaw.filter((h) => h && h.studentId && h.timestamp)
        : historyRaw && typeof historyRaw === 'object'
          ? Object.values(historyRaw).filter((h) => h && h.studentId && h.timestamp)
          : [];

      const scopedHistory = (
        auth.role === 'admin'
          ? allHistory
          : allHistory.filter((h) => {
              if (h.courseId) {
                return ownedCourseIds.has(h.courseId);
              }
              if (h.ownerId) {
                return h.ownerId === auth.uid;
              }
              const nameKey = normalizeCourseNameKey(h.courseName || '');
              return ownedCourseNames.has(nameKey) && !otherCourseNames.has(nameKey);
            })
      ).sort((a, b) => b.timestamp - a.timestamp);

      const allUserRecords = listStoredUsers(usersObj);

      const coLecturerOptions: CollaboratorOption[] = allUserRecords
        .filter((u) => (u.status || 'active') === 'active')
        .map((u) => ({
          id: u.id,
          username: u.username,
          role: u.username.toLowerCase() === 'admin' ? 'admin' : (u.role || 'lecturer'),
        }))
        .sort((a, b) => {
          if (a.role === 'admin' && b.role !== 'admin') return -1;
          if (b.role === 'admin' && a.role !== 'admin') return 1;
          return a.username.localeCompare(b.username);
        });

      const sanitizedUsers: AppUser[] =
        auth.role === 'admin'
          ? allUserRecords
              .map(sanitizeUser)
              .sort((a, b) => {
                if (a.role === 'admin') return -1;
                if (b.role === 'admin') return 1;
                return (b.createdAt || 0) - (a.createdAt || 0);
              })
          : [];

      const sessions: AdminSessionActivity[] =
        auth.role === 'admin' && sessionsObj && typeof sessionsObj === 'object'
          ? Object.values(sessionsObj)
              .filter((s) => s && s.id && s.adminName)
              .sort((a, b) => (b.lastActiveTime || b.loginTime || 0) - (a.lastActiveTime || a.loginTime || 0))
          : [];

      const notifications: AdminNotification[] =
        auth.role === 'admin' && notifsObj && typeof notifsObj === 'object'
          ? Object.values(notifsObj)
              .filter((n) => n && n.id)
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];

      const userNotifications: UserNotification[] =
        userNotifsObj && typeof userNotifsObj === 'object'
          ? Object.values(userNotifsObj)
              .filter((n) => n && n.id && (!n.ownerId || n.ownerId === auth.uid) && (!n.userId || n.userId === auth.uid))
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];

      const allSupportItems: SupportInquiry[] =
        supportInquiriesObj && typeof supportInquiriesObj === 'object'
          ? Object.values(supportInquiriesObj)
              .filter((item) => item && item.id)
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];

      const supportInquiries: SupportInquiry[] =
        auth.role === 'admin' ? allSupportItems : [];

      const mySupportInquiries: SupportInquiry[] = allSupportItems.filter(
        (item) => item.ownerId === auth.uid || item.senderUserId === auth.uid
      );

      const rawUserPref = userPref as ({ activeCourse?: string; selectedWeek?: string; ownerId?: string } | null);
      const scopedUserPref =
        rawUserPref && (!rawUserPref.ownerId || rawUserPref.ownerId === auth.uid)
          ? rawUserPref
          : null;

      res.json({
        success: true,
        currentSessionId: auth.sid || '',
        user: { id: auth.uid, username: auth.username, role: auth.role },
        config: {
          scriptUrl: auth.role === 'admin' ? cfg.scriptUrl : '',
          scriptConfigured: isConfiguredScriptUrl(cfg.scriptUrl),
          scriptSecret: '',
          scriptSecretConfigured: Boolean(cfg.scriptSecret),
          scriptSecretFromEnv: auth.role === 'admin' ? cfg.scriptSecretFromEnv : false,
          databaseUrl: '',
          firebaseConfigured: auth.role === 'admin' ? Boolean(getFirebaseDbUrlOptional()) : false,
          integrationType: cfg.integrationType,
          adminEmail: auth.role === 'admin' ? cfg.adminEmail : '',
          supportEmail: cfg.supportEmail,
          airtableConfigured: auth.role === 'admin' ? Boolean(cfg.airtableToken && cfg.airtableBaseId) : false,
          airtableFromEnv: auth.role === 'admin' ? cfg.airtableFromEnv : false,
          airtableBaseId: auth.role === 'admin' ? cfg.airtableBaseId : '',
          airtableTableName: auth.role === 'admin' ? cfg.airtableTableName : 'Attendance',
          emailDelivery: auth.role === 'admin' ? getEmailDeliveryStatus(cfg.scriptUrl) : undefined,
        },
        courses: scopedCourses,
        userPref: scopedUserPref,
        history: scopedHistory,
        users: sanitizedUsers,
        coLecturerOptions,
        sessions,
        notifications,
        userNotifications,
        supportInquiries,
        mySupportInquiries,
      });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to sync dashboard state.' });
    }
  });

  // 8.5. Authenticated Server-Side Google Sheet Tabs Proxy (Prevents leaking scriptUrl & other lecturers' rosters/emails)
  app.get('/api/courses/sheet-tabs', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseQuery = String(req.query.course || '').trim();
      const cfg = await getAppConfig();

      if (cfg.integrationType !== 'google_sheets') {
        res.status(400).json({ success: false, error: 'Google Sheets integration is not active.' });
        return;
      }
      if (!cfg.scriptUrl) {
        res.status(400).json({ success: false, error: 'Configure Google Sheets Apps Script URL in Settings first.' });
        return;
      }
      if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
        res.status(400).json({ success: false, error: 'Apps Script URL uses /dev or is invalid. Deploy as Web App and paste the /exec URL in Settings.' });
        return;
      }

      const sheetUrl = buildGoogleScriptUrl(
        cfg.scriptUrl,
        {
          action: 'getCourse',
          course: courseQuery || undefined,
          t: String(Date.now()),
        },
        cfg.scriptSecret
      );
      const sheetRes = await fetch(sheetUrl, { method: 'GET', redirect: 'follow' });
      const rawText = await sheetRes.text();
      if (sheetRes.status === 404 || rawText.trim().startsWith('<')) {
        res.status(502).json({
          success: false,
          error:
            sheetRes.status === 404
              ? 'Apps Script URL returned 404. Paste your deployed /exec URL in Settings.'
              : 'Apps Script returned HTML instead of JSON. Set Web App access to "Anyone" and use the /exec URL.',
        });
        return;
      }

      let data: {
        success?: boolean;
        error?: string;
        sheets?: Array<{
          sheetName?: unknown;
          courseName?: unknown;
          owner?: unknown;
          ownerExplicit?: unknown;
          students?: Array<{ id?: unknown; name?: unknown }>;
        }>;
      };
      try {
        data = JSON.parse(rawText);
      } catch {
        res.status(502).json({ success: false, error: 'Apps Script returned invalid JSON.' });
        return;
      }
      if (!data || !data.success) {
        res.status(502).json({
          success: false,
          error: data?.error ? `Sheet error: ${data.error}` : 'Could not read Course Name from Google Sheet.',
        });
        return;
      }

      const [coursesObj, usersObj] = await Promise.all([
        fbGet<Record<string, CourseProfile>>('courses'),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);
      const allCourses = coursesObj && typeof coursesObj === 'object'
        ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse)
        : [];
      const allUsers = usersObj && typeof usersObj === 'object'
        ? Object.values(usersObj).filter((u) => u && u.id)
        : [];
      const authUser = allUsers.find((u) => u.id === auth.uid) || null;

      const rawSheets = Array.isArray(data.sheets) ? data.sheets : [];
      const seenCourses = new Set<string>();
      const sanitizedSheets: Array<{
        sheetName: string;
        courseName: string;
        owner: string;
        ownerExplicit: boolean;
        students: PreRegisteredStudent[];
      }> = [];
      const updatedCourses: CourseProfile[] = [];
      const now = Date.now();

      for (const tab of rawSheets) {
        if (!tab) continue;
        const cleanCourse = String(tab.courseName || '').trim();
        if (!cleanCourse) continue;
        const key = normalizeCourseNameKey(cleanCourse);
        if (seenCourses.has(key)) continue;
        seenCourses.add(key);

        const hasStudentsArray = Array.isArray(tab.students);
        const normalizedStudents = normalizeStudentsList(tab.students);
        const cleanSheetName = String(tab.sheetName || '').trim();
        const rawOwnerStr = typeof tab.owner === 'string' ? tab.owner.trim() : '';
        const ownerExplicit = Boolean(tab.ownerExplicit);

        const matchingCourses = allCourses.filter((c) => isSameCourse(c, cleanCourse));
        const directMine = matchingCourses.find((c) => isDirectOwnerOrShared(c, auth));
        const otherCourse = matchingCourses.find((c) => !isDirectOwnerOrShared(c, auth));
        const sheetOwner = resolveSheetTabOwner(rawOwnerStr, ownerExplicit, allUsers);

        const ownedByOtherInSheet =
          auth.role !== 'admin' &&
          !directMine &&
          (Boolean(otherCourse) ||
            (sheetOwner.recognized && !doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser)));

        if (hasStudentsArray && !ownedByOtherInSheet && matchingCourses.length > 0) {
          const accessibleMatches = matchingCourses.filter((c) => canAccessCourse(c, auth));
          for (const existingCourse of accessibleMatches) {
            if (
              sheetOwner.recognized &&
              auth.role !== 'admin' &&
              !doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser) &&
              !isDirectOwnerOrShared(existingCourse, auth)
            ) {
              continue;
            }
            const currentStudents = normalizeStudentsList(existingCourse.students);
            const studentsChanged = !areStudentRostersEqual(currentStudents, normalizedStudents);
            const sheetNameChanged = Boolean(
              cleanSheetName && cleanSheetName !== String(existingCourse.sheetName || '').trim()
            );
            if (studentsChanged || sheetNameChanged) {
              const updatedCourse: CourseProfile = {
                ...existingCourse,
                sheetName: cleanSheetName || existingCourse.sheetName || '',
                students: normalizedStudents,
                updatedAt: now,
              };
              await fbPut(`courses/${updatedCourse.id}`, updatedCourse);
              updatedCourses.push(updatedCourse);
            }
          }
        }

        if (auth.role === 'admin') {
          sanitizedSheets.push({
            sheetName: cleanSheetName,
            courseName: cleanCourse,
            owner: rawOwnerStr,
            ownerExplicit,
            students: normalizedStudents,
          });
          continue;
        }

        if (ownedByOtherInSheet) {
          // Do not send other lecturers' sheet tabs, rosters, or identities to non-admin users.
          continue;
        } else {
          sanitizedSheets.push({
            sheetName: cleanSheetName,
            courseName: cleanCourse,
            owner: rawOwnerStr,
            ownerExplicit,
            students: normalizedStudents,
          });
        }
      }

      res.json({ success: true, sheets: sanitizedSheets, updatedCourses });
    } catch {
      res.status(502).json({
        success: false,
        error: 'Could not read Google Sheet. Check Settings → Apps Script URL.',
      });
    }
  });

  // 9. User Preferences & Personal Notifications (Strictly scoped to req.auth.uid)
  app.patch('/api/user/notifications/:id/read', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const notifId = String(req.params.id || '').trim();
    if (!isValidRouteId(notifId)) {
      res.status(400).json({ success: false, error: 'Valid Notification ID is required.' });
      return;
    }
    await fbPatch(`user_notifications/${auth.uid}/${notifId}`, { read: true, ownerId: auth.uid });
    res.json({ success: true });
  });

  app.post('/api/user/notifications/read-all', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const notifsObj = (await fbGet<Record<string, UserNotification>>(`user_notifications/${auth.uid}`)) || {};
    await Promise.all(
      Object.values(notifsObj)
        .filter((n) => n && !n.read && isValidRouteId(n.id))
        .map((n) => fbPatch(`user_notifications/${auth.uid}/${n.id}`, { read: true, ownerId: auth.uid }))
    );
    res.json({ success: true });
  });

  app.delete('/api/user/notifications', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    await fbDelete(`user_notifications/${auth.uid}`);
    res.json({ success: true });
  });

  app.put('/api/user/preferences', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const activeCourse = String(req.body?.activeCourse || '').trim();
    const selectedWeek = String(req.body?.selectedWeek || 'W1').trim();
    await fbPatch(`user_preferences/${auth.uid}`, {
      ownerId: auth.uid,
      activeCourse,
      selectedWeek,
      updatedAt: Date.now(),
    });
    res.json({ success: true });
  });

  // 10. Scoped Courses CRUD
  app.post('/api/courses', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const cleanName = String(req.body?.courseName || '').trim();
      const initialStudents = normalizeStudentsList(req.body?.students);
      const selectedWeek = String(req.body?.selectedWeek || 'W1').trim() || 'W1';
      const requestedOwnerId = auth.role === 'admin' && typeof req.body?.ownerId === 'string'
        ? req.body.ownerId.trim()
        : '';
      if (!cleanName) {
        res.status(400).json({ success: false, error: 'Course name is required.' });
        return;
      }

      const [coursesObj, usersObj] = await Promise.all([
        fbGet<Record<string, CourseProfile>>('courses'),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);
      const allCourses = coursesObj && typeof coursesObj === 'object'
        ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse)
        : [];
      const allUsers = usersObj && typeof usersObj === 'object'
        ? Object.values(usersObj).filter((u) => u && u.id)
        : [];
      const requestedOwnerUser = requestedOwnerId
        ? allUsers.find((u) => u.id === requestedOwnerId) || null
        : null;

      let targetOwnerId = auth.uid;
      let targetCreatedBy = auth.username;
      if (auth.role === 'admin' && requestedOwnerUser) {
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
        coursesObj &&
        coursesObj[baseId] &&
        !canAccessCourse(normalizeCourse(coursesObj[baseId]), auth)
      );
      const finalId = idTakenByOther ? `${baseId}__${toFirebaseKey(targetOwnerId)}` : baseId;
      const now = Date.now();

      const newCourse: CourseProfile = {
        id: finalId,
        courseName: cleanName,
        selectedWeek,
        students: initialStudents,
        ownerId: targetOwnerId,
        createdBy: targetCreatedBy,
        sharedWith: targetSharedWith,
        createdAt: now,
        updatedAt: now,
      };

      await fbPut(`courses/${finalId}`, newCourse);
      await fbPatch(`user_preferences/${auth.uid}`, {
        ownerId: auth.uid,
        activeCourse: newCourse.courseName,
        selectedWeek: newCourse.selectedWeek,
        updatedAt: now,
      });

      const notifTasks: Promise<unknown>[] = [];
      const assignedToLecturer = auth.role === 'admin' && Boolean(requestedOwnerUser) && targetOwnerId !== auth.uid;
      if (assignedToLecturer) {
        notifTasks.push(
          createUserSystemNotification({
            userId: targetOwnerId,
            type: 'course_assigned',
            title: 'Subject Assigned',
            courseName: newCourse.courseName,
            message: `Administrator (${auth.username}) assigned the subject "${newCourse.courseName}" to you.`,
          })
        );
      }

      const addedCoNames: string[] = [];
      for (const coId of targetSharedWith) {
        const coUser = allUsers.find((u) => u.id === coId);
        if (coUser) addedCoNames.push(coUser.username);
        if (coId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: coId,
              type: 'co_lecturer_added',
              title: 'Co-Lecturer Added',
              courseName: newCourse.courseName,
              message: `${auth.username} added you as a co-lecturer for "${newCourse.courseName}".`,
            })
          );
        }
      }

      if (assignedToLecturer || addedCoNames.length > 0) {
        const parts: string[] = [];
        if (assignedToLecturer) parts.push(`owner assigned to ${targetCreatedBy}`);
        if (addedCoNames.length > 0) parts.push(`co-lecturers: ${addedCoNames.join(', ')}`);
        notifTasks.push(
          createAdminAlertNotification({
            type: 'course_ownership_changed',
            userId: auth.uid,
            username: auth.username,
            courseName: newCourse.courseName,
            message: `Subject "${newCourse.courseName}" created by ${auth.username} (${parts.join('; ')}).`,
          })
        );
      }
      if (notifTasks.length > 0) {
        await Promise.all(notifTasks).catch(() => { /* ignore */ });
      }

      res.json({ success: true, course: newCourse });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to create course.' });
    }
  });

  app.put('/api/courses/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseId = String(req.params.id || '').trim();
      if (!isValidRouteId(courseId)) {
        res.status(400).json({ success: false, error: 'Valid Course ID is required.' });
        return;
      }

      const existing = await fbGet<CourseProfile>(`courses/${courseId}`);
      if (existing) {
        const normalized = normalizeCourse(existing);
        if (!canAccessCourse(normalized, auth)) {
          res.status(403).json({ success: false, error: 'You do not have permission to edit this subject.' });
          return;
        }
        const updated: CourseProfile = {
          ...normalized,
          courseName: typeof req.body?.courseName === 'string' && req.body.courseName.trim()
            ? req.body.courseName.trim()
            : normalized.courseName,
          selectedWeek: typeof req.body?.selectedWeek === 'string' && req.body.selectedWeek.trim()
            ? req.body.selectedWeek.trim()
            : normalized.selectedWeek,
          students: Array.isArray(req.body?.students)
            ? normalizeStudentsList(req.body.students)
            : normalized.students,
          sheetName: typeof req.body?.sheetName === 'string' ? req.body.sheetName : normalized.sheetName,
          ownerId: normalized.ownerId || auth.uid,
          createdBy: normalized.createdBy || auth.username,
          updatedAt: Date.now(),
        };
        await fbPut(`courses/${courseId}`, updated);
        res.json({ success: true, course: updated });
        return;
      }

      // Create if not yet stored
      const cleanName = String(req.body?.courseName || '').trim();
      if (!cleanName) {
        res.status(404).json({ success: false, error: 'Course not found.' });
        return;
      }
      const expectedKey = toCourseKey(cleanName);
      if (auth.role !== 'admin' && courseId !== expectedKey && !courseId.startsWith(`${expectedKey}__`)) {
        res.status(400).json({ success: false, error: 'Invalid Course ID for subject name.' });
        return;
      }
      const now = Date.now();
      const created: CourseProfile = {
        id: courseId,
        courseName: cleanName,
        selectedWeek: String(req.body?.selectedWeek || 'W1').trim() || 'W1',
        students: normalizeStudentsList(req.body?.students),
        ownerId: auth.uid,
        createdBy: auth.username,
        sharedWith: [],
        createdAt: now,
        updatedAt: now,
      };
      await fbPut(`courses/${courseId}`, created);
      res.json({ success: true, course: created });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to update course.' });
    }
  });

  app.delete('/api/courses/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseId = String(req.params.id || '').trim();
      if (!isValidRouteId(courseId)) {
        res.status(400).json({ success: false, error: 'Valid Course ID is required.' });
        return;
      }
      const existing = await fbGet<CourseProfile>(`courses/${courseId}`);
      if (!existing) {
        res.json({ success: true });
        return;
      }
      if (!canAccessCourse(normalizeCourse(existing), auth)) {
        res.status(403).json({ success: false, error: 'You do not have permission to delete this subject.' });
        return;
      }
      await fbDelete(`courses/${courseId}`);
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to delete course.' });
    }
  });

  app.post('/api/courses/check-tab-ownership', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const tabs = Array.isArray(req.body?.tabs)
        ? (req.body.tabs as Array<{ courseName?: string; owner?: string; ownerExplicit?: boolean }>)
        : [];
      if (tabs.length === 0) {
        res.json({ success: true, results: [] });
        return;
      }

      const [coursesObj, usersObj] = await Promise.all([
        fbGet<Record<string, CourseProfile>>('courses'),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);
      const allCourses = coursesObj && typeof coursesObj === 'object'
        ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse)
        : [];
      const allUsers = usersObj && typeof usersObj === 'object'
        ? Object.values(usersObj).filter((u) => u && u.id)
        : [];
      const authUser = allUsers.find((u) => u.id === auth.uid) || null;

      const results: SheetTabOwnershipResult[] = [];
      const seenCheckKeys = new Set<string>();
      for (const tab of tabs) {
        const cleanName = String(tab?.courseName || '').trim();
        if (!cleanName) continue;
        const normKey = normalizeCourseNameKey(cleanName);
        if (seenCheckKeys.has(normKey)) continue;
        seenCheckKeys.add(normKey);

        const matchingCourses = allCourses.filter((c) => isSameCourse(c, cleanName));
        const directMine = matchingCourses.find((c) => isDirectOwnerOrShared(c, auth));
        const otherCourse = matchingCourses.find((c) => !isDirectOwnerOrShared(c, auth));
        const sheetOwner = resolveSheetTabOwner(tab?.owner, Boolean(tab?.ownerExplicit), allUsers);

        const isCoLecturerOnMine = Boolean(
          directMine &&
          directMine.ownerId &&
          directMine.ownerId !== auth.uid &&
          Array.isArray(directMine.sharedWith) &&
          (directMine.sharedWith.includes(auth.uid) ||
            directMine.sharedWith.some((entry) => entry.toLowerCase() === auth.username.toLowerCase()))
        );

        // If subject already exists in the system for the caller (owner or co-lecturer), never duplicate or re-sync
        if (directMine) {
          results.push({
            courseName: cleanName,
            status: 'mine',
            alreadySynced: true,
            ownerId: directMine.ownerId || auth.uid,
            ownerLabel: directMine.createdBy || auth.username,
            sharedWith: directMine.sharedWith || [],
            sharedBy: isCoLecturerOnMine ? (directMine.createdBy || 'Owner') : undefined,
          });
          continue;
        }

        // If subject already exists in the system under another lecturer, never duplicate or leak owner identity to non-admins
        if (otherCourse) {
          const ownerName = auth.role === 'admin' ? (otherCourse.createdBy || 'another lecturer') : 'Another Lecturer';
          results.push({
            courseName: cleanName,
            status: auth.role === 'admin' ? 'other_managed' : 'other',
            alreadySynced: true,
            ownerId: auth.role === 'admin' ? otherCourse.ownerId : undefined,
            ownerLabel: ownerName,
            sharedWith: auth.role === 'admin' ? (otherCourse.sharedWith || []) : undefined,
            reason: auth.role === 'admin' ? `Already synced (Owner: ${ownerName})` : 'Owned by another lecturer',
          });
          continue;
        }

        // Brand-new subject not yet in the system
        if (sheetOwner.recognized) {
          const matchesCaller = doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser);
          if (!matchesCaller) {
            if (auth.role !== 'admin') {
              results.push({
                courseName: cleanName,
                status: 'other',
                alreadySynced: false,
                ownerLabel: 'Another Lecturer',
                reason: 'Assigned to another lecturer in Google Sheet',
              });
            } else {
              results.push({
                courseName: cleanName,
                status: 'other_managed',
                alreadySynced: false,
                ownerId: sheetOwner.matchedUsers[0]?.id,
                ownerLabel: sheetOwner.displayLabel,
                sharedWith: [],
                reason: `Assigned to ${sheetOwner.displayLabel} in Google Sheet`,
              });
            }
          } else {
            results.push({
              courseName: cleanName,
              status: 'assigned_to_me',
              alreadySynced: false,
              ownerId: auth.uid,
              ownerLabel: auth.username,
              sharedWith: [],
            });
          }
          continue;
        }

        results.push({
          courseName: cleanName,
          status: 'unclaimed',
          alreadySynced: false,
        });
      }

      res.json({ success: true, results });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to check sheet tab ownership.' });
    }
  });

  app.post('/api/courses/sync-tabs', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const tabs = Array.isArray(req.body?.tabs)
        ? (req.body.tabs as Array<{
            sheetName?: string;
            courseName?: string;
            owner?: string;
            ownerExplicit?: boolean;
            ownerId?: string;
            sharedWith?: string[];
            students?: PreRegisteredStudent[];
          }>)
        : [];
      if (tabs.length === 0) {
        res.json({ success: true, courses: [], skippedCourses: [] });
        return;
      }

      const [coursesObj, usersObj] = await Promise.all([
        fbGet<Record<string, CourseProfile>>('courses'),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);
      const allCourses = coursesObj && typeof coursesObj === 'object'
        ? Object.values(coursesObj).filter((c) => c && c.id).map(normalizeCourse)
        : [];
      const allUsers = usersObj && typeof usersObj === 'object'
        ? Object.values(usersObj).filter((u) => u && u.id)
        : [];
      const authUser = allUsers.find((u) => u.id === auth.uid) || null;
      const allowUpdateExisting = Boolean(req.body?.allowUpdateExisting);
      const now = Date.now();
      const synced: CourseProfile[] = [];
      const skippedCourses: Array<{ courseName: string; reason: string; owner?: string }> = [];
      const seenSyncKeys = new Set<string>();
      const mutableCoursesMap: Record<string, CourseProfile> =
        coursesObj && typeof coursesObj === 'object' ? { ...coursesObj } : {};

      for (const tab of tabs) {
        const cleanName = String(tab.courseName || '').trim();
        if (!cleanName) continue;
        const normKey = normalizeCourseNameKey(cleanName);
        if (seenSyncKeys.has(normKey)) continue;
        seenSyncKeys.add(normKey);

        const students = normalizeStudentsList(tab.students);
        const sheetOwner = resolveSheetTabOwner(tab.owner, Boolean(tab.ownerExplicit), allUsers);
        const existingCourse = allCourses.find((c) => isSameCourse(c, cleanName));

        if (existingCourse) {
          if (!allowUpdateExisting) {
            const canViewOwner = auth.role === 'admin' || canAccessCourse(existingCourse, auth);
            const ownerName = canViewOwner ? (existingCourse.createdBy || 'another lecturer') : 'Another Lecturer';
            skippedCourses.push({
              courseName: cleanName,
              owner: ownerName,
              reason: canAccessCourse(existingCourse, auth)
                ? 'Already exists in Subjects (not re-synced)'
                : canViewOwner
                  ? `Already owned by ${ownerName}`
                  : 'Owned by another lecturer',
            });
            continue;
          }

          if (!canAccessCourse(existingCourse, auth)) {
            const ownerName = auth.role === 'admin' ? (existingCourse.createdBy || 'another lecturer') : 'Another Lecturer';
            skippedCourses.push({
              courseName: cleanName,
              owner: ownerName,
              reason: auth.role === 'admin' ? `Already owned by ${ownerName}` : 'Owned by another lecturer',
            });
            continue;
          }

          if (sheetOwner.recognized && auth.role !== 'admin') {
            if (!doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser) && !isDirectOwnerOrShared(existingCourse, auth)) {
              skippedCourses.push({
                courseName: cleanName,
                owner: 'Another Lecturer',
                reason: 'Assigned to another lecturer in Google Sheet',
              });
              continue;
            }
          }

          const cleanSheetName = typeof tab.sheetName === 'string' ? tab.sheetName.trim() : '';
          const updated: CourseProfile = {
            ...existingCourse,
            ownerId: existingCourse.ownerId || auth.uid,
            sheetName: cleanSheetName || existingCourse.sheetName,
            students,
            updatedAt: now,
          };
          await fbPut(`courses/${updated.id}`, updated);
          synced.push(updated);
          continue;
        }

        if (sheetOwner.recognized && auth.role !== 'admin') {
          if (!doesAuthMatchSheetOwner(sheetOwner.tokens, auth, authUser)) {
            skippedCourses.push({
              courseName: cleanName,
              owner: 'Another Lecturer',
              reason: 'Assigned to another lecturer in Google Sheet',
            });
            continue;
          }
        }

        const requestedTabOwner =
          auth.role === 'admin' && typeof tab.ownerId === 'string' && tab.ownerId.trim()
            ? allUsers.find((u) => u.id === tab.ownerId!.trim()) || null
            : null;

        let targetOwnerId = auth.uid;
        let targetCreatedBy = auth.username;
        let targetSharedWith: string[] = [];
        if (requestedTabOwner) {
          targetOwnerId = requestedTabOwner.id;
          targetCreatedBy = requestedTabOwner.username;
        } else if (auth.role === 'admin' && sheetOwner.recognized && sheetOwner.matchedUsers.length > 0) {
          targetOwnerId = sheetOwner.matchedUsers[0].id;
          targetCreatedBy = sheetOwner.matchedUsers[0].username;
          if (sheetOwner.matchedUsers.length > 1) {
            targetSharedWith = sheetOwner.matchedUsers.slice(1).map((u) => u.id);
          }
        }
        if (auth.role === 'admin' && Array.isArray(tab.sharedWith)) {
          targetSharedWith = sanitizeSharedWithIds(tab.sharedWith, allUsers, targetOwnerId);
        }

        const baseId = toCourseKey(cleanName);
        const idTaken = Boolean(mutableCoursesMap[baseId]);
        const finalId = idTaken ? `${baseId}__${toFirebaseKey(targetOwnerId)}` : baseId;
        const created: CourseProfile = {
          id: finalId,
          courseName: cleanName,
          sheetName: tab.sheetName || '',
          selectedWeek: 'W1',
          students,
          ownerId: targetOwnerId,
          createdBy: targetCreatedBy,
          sharedWith: targetSharedWith,
          createdAt: now,
          updatedAt: now,
        };
        await fbPut(`courses/${finalId}`, created);
        mutableCoursesMap[finalId] = created;
        allCourses.push(created);
        synced.push(created);

        const syncCourseNotifs: Promise<unknown>[] = [];
        const assignedToOtherOwner = auth.role === 'admin' && targetOwnerId !== auth.uid;
        if (assignedToOtherOwner) {
          syncCourseNotifs.push(
            createUserSystemNotification({
              userId: targetOwnerId,
              type: 'course_assigned',
              title: 'Subject Assigned',
              courseName: created.courseName,
              message: `Administrator (${auth.username}) synced and assigned "${created.courseName}" to you.`,
            })
          );
        }
        const syncedCoNames: string[] = [];
        for (const coId of targetSharedWith) {
          const coUser = allUsers.find((u) => u.id === coId);
          if (coUser) syncedCoNames.push(coUser.username);
          if (coId !== auth.uid) {
            syncCourseNotifs.push(
              createUserSystemNotification({
                userId: coId,
                type: 'co_lecturer_added',
                title: 'Co-Lecturer Added',
                courseName: created.courseName,
                message: `${auth.username} added you as a co-lecturer for "${created.courseName}" during Google Sheet sync.`,
              })
            );
          }
        }
        if (assignedToOtherOwner || syncedCoNames.length > 0 || sheetOwner.recognized) {
          const detailParts: string[] = [`owner: ${targetCreatedBy}`];
          if (syncedCoNames.length > 0) detailParts.push(`co-lecturers: ${syncedCoNames.join(', ')}`);
          syncCourseNotifs.push(
            createAdminAlertNotification({
              type: 'course_ownership_changed',
              userId: auth.uid,
              username: auth.username,
              courseName: created.courseName,
              message: `Google Sheet tab "${created.courseName}" synced by ${auth.username} (${detailParts.join('; ')}).`,
            })
          );
        }
        if (syncCourseNotifs.length > 0) {
          await Promise.all(syncCourseNotifs).catch(() => { /* ignore */ });
        }
      }

      if (skippedCourses.length > 0) {
        const preview = skippedCourses
          .slice(0, 4)
          .map((item) => `${item.courseName} (${item.reason})`)
          .join('; ');
        const extra = skippedCourses.length > 4 ? ` +${skippedCourses.length - 4} more` : '';
        await createAdminAlertNotification({
          type: 'sheet_sync_skipped',
          userId: auth.uid,
          username: auth.username,
          courseName: skippedCourses.map((s) => s.courseName).join(', '),
          reason: preview,
          message: `Google Sheet sync by ${auth.username} skipped ${skippedCourses.length} tab${skippedCourses.length === 1 ? '' : 's'}: ${preview}${extra}.`,
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true, courses: synced, skippedCourses });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to sync sheet tabs.' });
    }
  });

  app.patch('/api/courses/:id/owner', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseId = String(req.params.id || '').trim();
      const newOwnerId = String(req.body?.ownerId || '').trim();
      const sharedWith = Array.isArray(req.body?.sharedWith) ? req.body.sharedWith.map(String) : undefined;
      if (!isValidRouteId(courseId) || (newOwnerId && !isValidRouteId(newOwnerId))) {
        res.status(400).json({ success: false, error: 'Valid Course ID and Owner ID are required.' });
        return;
      }

      const [existingRaw, usersObj] = await Promise.all([
        fbGet<CourseProfile>(`courses/${courseId}`),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);
      if (!existingRaw) {
        res.status(404).json({ success: false, error: 'Course not found.' });
        return;
      }
      const existing = normalizeCourse(existingRaw);
      const allUsers = usersObj && typeof usersObj === 'object' ? Object.values(usersObj) : [];

      let nextCreatedBy = existing.createdBy || 'admin';
      if (newOwnerId) {
        const ownerUser = allUsers.find((u) => u && u.id === newOwnerId) || await findStoredUserById(newOwnerId);
        if (!ownerUser) {
          res.status(404).json({ success: false, error: 'Selected owner account not found.' });
          return;
        }
        nextCreatedBy = ownerUser.username;
      }

      const prevOwnerId = existing.ownerId || '';
      const prevOwnerLabel = existing.createdBy || 'Unassigned';
      const prevSharedIds = resolveCourseSharedUserIds(existing.sharedWith, allUsers);

      const effectiveOwnerId = newOwnerId || existing.ownerId;
      const patchPayload: Partial<CourseProfile> = {
        updatedAt: Date.now(),
      };
      if (newOwnerId) {
        patchPayload.ownerId = newOwnerId;
        patchPayload.createdBy = nextCreatedBy;
      }
      if (sharedWith !== undefined) {
        patchPayload.sharedWith = sanitizeSharedWithIds(sharedWith, allUsers, effectiveOwnerId);
      } else if (newOwnerId && Array.isArray(existing.sharedWith)) {
        patchPayload.sharedWith = existing.sharedWith.filter((id) => id !== newOwnerId);
      }

      await fbPatch(`courses/${courseId}`, patchPayload);
      const updated = normalizeCourse({ ...existing, ...patchPayload });
      const nextSharedIds = resolveCourseSharedUserIds(updated.sharedWith, allUsers);

      const notifTasks: Promise<unknown>[] = [];
      const ownerChanged = Boolean(newOwnerId && newOwnerId !== prevOwnerId);

      if (ownerChanged) {
        if (newOwnerId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: newOwnerId,
              type: 'course_assigned',
              title: 'Subject Assigned',
              courseName: updated.courseName,
              message: `Administrator (${auth.username}) assigned the subject "${updated.courseName}" to you.`,
            })
          );
        }
        if (prevOwnerId && prevOwnerId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: prevOwnerId,
              type: 'system_update',
              title: 'Subject Reassigned',
              courseName: updated.courseName,
              message: `Administrator (${auth.username}) reassigned "${updated.courseName}" to ${nextCreatedBy}.`,
            })
          );
        }
        notifTasks.push(
          createAdminAlertNotification({
            type: 'course_ownership_changed',
            userId: auth.uid,
            username: auth.username,
            courseName: updated.courseName,
            message: `Subject "${updated.courseName}" ownership changed from ${prevOwnerLabel} to ${nextCreatedBy} (by ${auth.username}).`,
          })
        );
      }

      if (sharedWith !== undefined) {
        const addedIds = nextSharedIds.filter((id) => !prevSharedIds.includes(id));
        const removedIds = prevSharedIds.filter((id) => !nextSharedIds.includes(id) && id !== effectiveOwnerId);
        for (const coId of addedIds) {
          if (coId !== auth.uid) {
            notifTasks.push(
              createUserSystemNotification({
                userId: coId,
                type: 'co_lecturer_added',
                title: 'Co-Lecturer Added',
                courseName: updated.courseName,
                message: `Administrator (${auth.username}) added you as a co-lecturer for "${updated.courseName}".`,
              })
            );
          }
        }
        for (const coId of removedIds) {
          if (coId !== auth.uid) {
            notifTasks.push(
              createUserSystemNotification({
                userId: coId,
                type: 'co_lecturer_removed',
                title: 'Co-Lecturer Removed',
                courseName: updated.courseName,
                message: `Administrator (${auth.username}) removed your co-lecturer access for "${updated.courseName}".`,
              })
            );
          }
        }
        if (!ownerChanged && (addedIds.length > 0 || removedIds.length > 0)) {
          const resolveNames = (ids: string[]) =>
            ids.map((id) => allUsers.find((u) => u.id === id)?.username || id).join(', ');
          const changes: string[] = [];
          if (addedIds.length > 0) changes.push(`added ${resolveNames(addedIds)}`);
          if (removedIds.length > 0) changes.push(`removed ${resolveNames(removedIds)}`);
          notifTasks.push(
            createAdminAlertNotification({
              type: 'course_ownership_changed',
              userId: auth.uid,
              username: auth.username,
              courseName: updated.courseName,
              message: `Co-lecturer sharing updated for "${updated.courseName}" by ${auth.username}: ${changes.join('; ')}.`,
            })
          );
        }
      }

      if (notifTasks.length > 0) {
        await Promise.all(notifTasks).catch(() => { /* ignore */ });
      }

      res.json({ success: true, course: updated });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to update course ownership.' });
    }
  });

  app.patch('/api/courses/:id/co-lecturers', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseId = String(req.params.id || '').trim();
      if (!isValidRouteId(courseId)) {
        res.status(400).json({ success: false, error: 'Valid Course ID is required.' });
        return;
      }

      const [existingRaw, usersObj] = await Promise.all([
        fbGet<CourseProfile>(`courses/${courseId}`),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);
      if (!existingRaw) {
        res.status(404).json({ success: false, error: 'Subject not found.' });
        return;
      }
      const existing = normalizeCourse(existingRaw);
      const isPrimaryOwner =
        auth.role === 'admin' ||
        (existing.ownerId && existing.ownerId === auth.uid) ||
        (!existing.ownerId && existing.createdBy && existing.createdBy.toLowerCase() === auth.username.toLowerCase());

      if (!isPrimaryOwner) {
        res.status(403).json({ success: false, error: 'Only the subject owner or Administrator can manage co-lecturers.' });
        return;
      }

      const allUsers = usersObj && typeof usersObj === 'object' ? Object.values(usersObj) : [];
      const prevSharedIds = resolveCourseSharedUserIds(existing.sharedWith, allUsers);
      const cleanedSharedWith = sanitizeSharedWithIds(req.body?.sharedWith, allUsers, existing.ownerId);

      const patchPayload: Partial<CourseProfile> = {
        sharedWith: cleanedSharedWith,
        updatedAt: Date.now(),
      };
      await fbPatch(`courses/${courseId}`, patchPayload);
      const updated = normalizeCourse({ ...existing, ...patchPayload });

      const addedIds = cleanedSharedWith.filter((id) => !prevSharedIds.includes(id));
      const removedIds = prevSharedIds.filter(
        (id) => !cleanedSharedWith.includes(id) && id !== existing.ownerId
      );

      const notifTasks: Promise<unknown>[] = [];
      for (const coId of addedIds) {
        if (coId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: coId,
              type: 'co_lecturer_added',
              title: 'Co-Lecturer Added',
              courseName: updated.courseName,
              message: `${auth.username} added you as a co-lecturer for "${updated.courseName}".`,
            })
          );
        }
      }
      for (const coId of removedIds) {
        if (coId !== auth.uid) {
          notifTasks.push(
            createUserSystemNotification({
              userId: coId,
              type: 'co_lecturer_removed',
              title: 'Co-Lecturer Removed',
              courseName: updated.courseName,
              message: `${auth.username} removed your co-lecturer access for "${updated.courseName}".`,
            })
          );
        }
      }
      if (addedIds.length > 0 || removedIds.length > 0) {
        const resolveNames = (ids: string[]) =>
          ids.map((id) => allUsers.find((u) => u.id === id)?.username || id).join(', ');
        const changes: string[] = [];
        if (addedIds.length > 0) changes.push(`added ${resolveNames(addedIds)}`);
        if (removedIds.length > 0) changes.push(`removed ${resolveNames(removedIds)}`);
        notifTasks.push(
          createAdminAlertNotification({
            type: 'course_ownership_changed',
            userId: auth.uid,
            username: auth.username,
            courseName: updated.courseName,
            message: `Co-lecturer sharing updated for "${updated.courseName}" by ${auth.username}: ${changes.join('; ')}.`,
          })
        );
      }
      if (notifTasks.length > 0) {
        await Promise.all(notifTasks).catch(() => { /* ignore */ });
      }

      res.json({ success: true, course: updated });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to update co-lecturers.' });
    }
  });

  // 11. Authenticated Live Attendance & Teacher Overrides
  app.get('/api/attendance/live', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseName = String(req.query.course || '').trim();
      const courseId = String(req.query.courseId || '').trim();
      if (!courseName && !courseId && auth.role !== 'admin') {
        res.status(400).json({ success: false, error: 'Subject is required.' });
        return;
      }
      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: 'Access denied for this subject.' });
        return;
      }
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course,
      });
      const data = await fbGet<Record<string, Student>>(`live_sessions/${sessionPath}`);
      const accessibleCourseIds = new Set(
        Object.values(coursesObj)
          .filter((c) => c && c.id)
          .map(normalizeCourse)
          .filter((c) => canAccessCourse(c, auth))
          .map((c) => c.id)
      );
      const rawStudents = data && typeof data === 'object' ? Object.values(data) : [];
      const students = (
        auth.role === 'admin'
          ? rawStudents
          : rawStudents.filter((s) => {
              if (!s) return false;
              if (s.courseId && !accessibleCourseIds.has(s.courseId)) return false;
              if (!s.courseId && s.ownerId && s.ownerId !== auth.uid) return false;
              return true;
            })
      ).sort((a, b) => b.timestamp - a.timestamp);
      res.json({ success: true, students });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to fetch live attendance.' });
    }
  });

  app.post('/api/attendance/manual', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const name = String(req.body?.name || '').trim();
      const studentId = String(req.body?.studentId || '').trim();
      const status = String(req.body?.status || 'P').trim().toUpperCase();
      const courseName = String(req.body?.courseName || 'General Session').trim();
      const courseId = String(req.body?.courseId || '').trim();
      const absenceReason = typeof req.body?.absenceReason === 'string' ? req.body.absenceReason : undefined;
      const week = String(req.body?.week || 'W1').trim().toUpperCase();
      const overrideTimestamp = typeof req.body?.overrideTimestamp === 'number' ? req.body.overrideTimestamp : undefined;

      if (!name || !studentId) {
        res.status(400).json({ success: false, message: 'Name and Student ID are required.' });
        return;
      }
      if (!ALLOWED_ATTENDANCE_STATUSES.has(status)) {
        res.status(400).json({ success: false, message: 'Invalid attendance status code.' });
        return;
      }

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, message: 'You do not have permission to edit attendance for this subject.' });
        return;
      }

      const cleanStudentId = normalizeStudentId(studentId);
      const studentKey = toStudentFirebaseKey(cleanStudentId);
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course,
      });
      if (status === 'P') {
        const liveSessionMap = await fbGet<Record<string, Student>>(`live_sessions/${sessionPath}`);
        const existingData = liveSessionMap && typeof liveSessionMap === 'object'
          ? (liveSessionMap[studentKey] ||
              Object.values(liveSessionMap).find(
                (s) => s && normalizeStudentId(s.studentId || '') === cleanStudentId
              ))
          : null;
        if (existingData && existingData.status === 'P' && (existingData.week || 'W1').trim().toUpperCase() === week) {
          res.status(409).json({ success: false, message: 'You have already checked in for this session.' });
          return;
        }
      }

      const resolvedCourseId = access.course?.id || courseId || undefined;
      const rowOwnerId = (access.course?.ownerId && access.course.ownerId.trim()) || auth.uid;
      const timestamp = overrideTimestamp || Date.now();
      const studentData: Student = {
        name,
        studentId: cleanStudentId,
        email: req.body?.email ? String(req.body.email).trim() : `${cleanStudentId}@student.edu.my`,
        status,
        timestamp,
        courseName: access.course?.courseName || courseName,
        ...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
        absenceReason,
        week,
        ownerId: rowOwnerId,
      };
      const pendingKey = toFirebaseKey(`${resolvedCourseId || toCourseKey(studentData.courseName)}__${studentKey}`);

      await Promise.all([
        fbPut(`pending/${pendingKey}`, studentData),
        fbPut(`live_sessions/${sessionPath}/${studentKey}`, studentData),
        upsertAttendanceHistory([studentData], rowOwnerId),
      ]);

      const cfg = await getAppConfig();
      if (cfg.integrationType === 'google_sheets' && cfg.scriptUrl) {
        void postToGoogleScript(cfg.scriptUrl, formatCloudPayload(studentData, week)).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return fbDelete(`pending/${pendingKey}`).catch(() => { /* ignore */ });
          }
        }).catch(() => { /* ignore */ });
      } else if (cfg.integrationType === 'airtable' && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, [studentData], week).then((r) => {
          if (r.ok) {
            return fbDelete(`pending/${pendingKey}`).catch(() => { /* ignore */ });
          }
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true, message: 'Record submitted successfully.', record: studentData });
    } catch {
      res.status(500).json({ success: false, message: 'Connection lost. Please try again.' });
    }
  });

  app.post('/api/attendance/bulk', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const records = Array.isArray(req.body?.records) ? (req.body.records as Student[]) : [];
      const courseName = String(req.body?.courseName || '').trim();
      const courseId = String(req.body?.courseId || '').trim();
      const week = String(req.body?.week || 'W1').trim().toUpperCase();
      if (records.length === 0) {
        res.json({ success: true });
        return;
      }
      for (const rec of records) {
        const st = String(rec?.status || 'P').trim().toUpperCase();
        if (!ALLOWED_ATTENDANCE_STATUSES.has(st)) {
          res.status(400).json({ success: false, error: 'Invalid attendance status code in bulk update.' });
          return;
        }
      }

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({
        coursesObj,
        courseId,
        courseName: courseName || String(records[0]?.courseName || ''),
        auth,
      });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: 'You do not have permission to update attendance for this subject.' });
        return;
      }

      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course,
      });
      const resolvedBulkCourseId = access.course?.id || (auth.role === 'admin' ? courseId : '') || undefined;
      const enrichedRecords: Student[] = [];
      for (const r of records) {
        const recAccess = resolveCourseAccess({
          coursesObj,
          courseId: String(r?.courseId || courseId || '').trim(),
          courseName: String(r?.courseName || courseName || '').trim(),
          auth,
        });
        if (!recAccess.allowed || (auth.role !== 'admin' && !recAccess.course)) {
          res.status(403).json({ success: false, error: 'You do not have permission to update attendance for one or more subjects.' });
          return;
        }
        const cleanSid = normalizeStudentId(String(r?.studentId || ''));
        if (!cleanSid) continue;
        const st = String(r?.status || 'P').trim().toUpperCase();
        const recCourseId = recAccess.course?.id || resolvedBulkCourseId;
        const recCourseName = recAccess.course?.courseName || String(r?.courseName || courseName || 'General Session').trim();
        const recOwnerId = (recAccess.course?.ownerId && recAccess.course.ownerId.trim()) || auth.uid;
        const recWeek = String(r?.week || week || 'W1').trim().toUpperCase() || 'W1';
        const recTimestamp = Number.isFinite(Number(r?.timestamp)) ? Number(r.timestamp) : Date.now();
        enrichedRecords.push({
          name: String(r?.name || 'Unknown').trim().toUpperCase() || 'UNKNOWN',
          studentId: cleanSid,
          email: typeof r?.email === 'string' && r.email.trim() ? r.email.trim() : `${cleanSid}@student.edu.my`,
          status: st,
          timestamp: recTimestamp,
          courseName: recCourseName,
          ...(recCourseId ? { courseId: recCourseId } : {}),
          ...(st === 'P'
            ? { absenceReason: '' }
            : typeof r?.absenceReason === 'string' && r.absenceReason.trim()
              ? { absenceReason: r.absenceReason.trim() }
              : {}),
          week: recWeek,
          ownerId: recOwnerId,
        });
      }
      if (enrichedRecords.length === 0) {
        res.json({ success: true });
        return;
      }

      const pendingKeys = enrichedRecords
        .map((r) => {
          const sk = toStudentFirebaseKey(r.studentId || '');
          return sk ? toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${sk}`) : '';
        })
        .filter(Boolean);
      await Promise.all([
        ...enrichedRecords.flatMap((r) => {
          const key = toStudentFirebaseKey(r.studentId || '');
          const pKey = toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${key}`);
          return [
            fbPut(`pending/${pKey}`, r),
            fbPut(`live_sessions/${sessionPath}/${key}`, r),
          ];
        }),
        upsertAttendanceHistory(enrichedRecords, auth.uid),
      ]);

      const cfg = await getAppConfig();
      if (cfg.integrationType === 'google_sheets' && cfg.scriptUrl) {
        void postToGoogleScript(
          cfg.scriptUrl,
          enrichedRecords.map((r) => formatCloudPayload(r, week))
        ).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => { /* ignore */ })));
          }
        }).catch(() => { /* ignore */ });
      } else if (cfg.integrationType === 'airtable' && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, enrichedRecords, week).then((r) => {
          if (r.ok) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => { /* ignore */ })));
          }
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Bulk update failed.' });
    }
  });

  app.post('/api/attendance/remove', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const removals = Array.isArray(req.body?.removals) ? (req.body.removals as Student[]) : [];
      const courseName = String(req.body?.courseName || '').trim();
      const courseId = String(req.body?.courseId || '').trim();

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({
        coursesObj,
        courseId,
        courseName: courseName || String(removals[0]?.courseName || ''),
        auth,
      });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: 'You do not have permission to remove students from this subject.' });
        return;
      }

      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course,
      });
      const resolvedRemoveCourseId = access.course?.id || (auth.role === 'admin' ? courseId : '') || undefined;
      const enrichedRemovals: Student[] = [];
      for (const r of removals) {
        const recAccess = resolveCourseAccess({
          coursesObj,
          courseId: String(r?.courseId || courseId || '').trim(),
          courseName: String(r?.courseName || courseName || '').trim(),
          auth,
        });
        if (!recAccess.allowed || (auth.role !== 'admin' && !recAccess.course)) {
          res.status(403).json({ success: false, error: 'You do not have permission to modify one or more subjects.' });
          return;
        }
        const rawId = String(r?.studentId || '').trim();
        const cleanSid = normalizeStudentId(rawId);
        if (!cleanSid) continue;
        const recCourseId = recAccess.course?.id || resolvedRemoveCourseId;
        const recCourseName = recAccess.course?.courseName || String(r?.courseName || courseName || 'General Session').trim();
        const recOwnerId = (recAccess.course?.ownerId && recAccess.course.ownerId.trim()) || auth.uid;
        const recTimestamp = Number.isFinite(Number(r?.timestamp)) ? Number(r.timestamp) : Date.now();
        enrichedRemovals.push({
          name: String(r?.name || 'Unknown').trim().toUpperCase() || 'UNKNOWN',
          studentId: cleanSid,
          email: typeof r?.email === 'string' && r.email.trim() ? r.email.trim() : `${cleanSid}@student.edu.my`,
          status: 'A',
          timestamp: recTimestamp,
          courseName: recCourseName,
          ...(recCourseId ? { courseId: recCourseId } : {}),
          absenceReason: typeof r?.absenceReason === 'string' && r.absenceReason.trim()
            ? r.absenceReason.trim()
            : 'Lecturer Override',
          week: String(r?.week || 'W1').trim().toUpperCase() || 'W1',
          ownerId: recOwnerId,
        });
      }
      const pendingKeys = enrichedRemovals
        .map((r) => {
          const sk = toStudentFirebaseKey(r.studentId || '');
          return sk ? toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${sk}`) : '';
        })
        .filter(Boolean);

      await Promise.all([
        ...enrichedRemovals.flatMap((r) => {
          const rawId = String(r.studentId || '').trim();
          const key = toStudentFirebaseKey(rawId);
          const pKey = toFirebaseKey(`${r.courseId || toCourseKey(r.courseName || courseName)}__${key}`);
          const tasks: Promise<void>[] = [
            fbPut(`pending/${pKey}`, r),
            fbDelete(`live_sessions/${sessionPath}/${key}`),
          ];
          if (rawId && rawId !== key) {
            tasks.push(fbDelete(`live_sessions/${sessionPath}/${rawId}`));
          }
          return tasks;
        }),
        upsertAttendanceHistory(enrichedRemovals, auth.uid),
      ]);

      const cfg = await getAppConfig();
      if (cfg.integrationType === 'google_sheets' && cfg.scriptUrl) {
        void postToGoogleScript(
          cfg.scriptUrl,
          enrichedRemovals.map((r) => formatCloudPayload(r, r.week || 'W1'))
        ).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => { /* ignore */ })));
          }
        }).catch(() => { /* ignore */ });
      } else if (cfg.integrationType === 'airtable' && cfg.airtableToken && cfg.airtableBaseId && enrichedRemovals.length > 0) {
        void syncRecordsToAirtable(cfg, enrichedRemovals, 'W1').then((r) => {
          if (r.ok) {
            return Promise.all(pendingKeys.map((k) => fbDelete(`pending/${k}`).catch(() => { /* ignore */ })));
          }
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to remove students.' });
    }
  });

  app.put('/api/attendance/matrix-cell', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const rawStudentId = String(req.body?.studentId || '').trim();
      const studentId = normalizeStudentId(rawStudentId);
      const studentKey = toStudentFirebaseKey(studentId);
      const name = String(req.body?.name || '').trim();
      const courseName = String(req.body?.courseName || 'General Session').trim();
      const courseId = String(req.body?.courseId || '').trim();
      const week = String(req.body?.week || 'W1').trim().toUpperCase();
      const status = String(req.body?.status || 'P').trim().toUpperCase();
      const absenceReason = typeof req.body?.absenceReason === 'string' ? req.body.absenceReason.trim() : '';
      const updateLiveSession = Boolean(req.body?.updateLiveSession);

      if (!studentId || !name || !/^W([1-9]|1[0-4])$/.test(week) || !ALLOWED_ATTENDANCE_STATUSES.has(status)) {
        res.status(400).json({ success: false, error: 'Valid Student ID, Name, Status, and Week (W1–W14) are required.' });
        return;
      }

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: 'You do not have permission to edit this subject.' });
        return;
      }

      const resolvedMatrixCourseId = access.course?.id || courseId || undefined;
      const rowOwnerId = (access.course?.ownerId && access.course.ownerId.trim()) || auth.uid;
      const timestamp = Date.now();
      const record: Student = {
        studentId,
        name,
        email: `${studentId}@student.edu.my`,
        status,
        timestamp,
        courseName: access.course?.courseName || courseName,
        ...(resolvedMatrixCourseId ? { courseId: resolvedMatrixCourseId } : {}),
        absenceReason: status === 'P' ? '' : (absenceReason || undefined),
        week,
        ownerId: rowOwnerId,
      };
      const pendingKey = toFirebaseKey(`${resolvedMatrixCourseId || toCourseKey(record.courseName)}__${studentKey}`);

      const writes: Promise<void>[] = [
        fbPut(`pending/${pendingKey}`, record),
        upsertAttendanceHistory([record], rowOwnerId),
      ];

      if (updateLiveSession) {
        const sessionPath = buildLiveSessionPath({
          courseName: access.course?.courseName || courseName,
          courseId: access.course?.id || courseId,
          matchedCourse: access.course,
        });
        writes.push(fbPut(`live_sessions/${sessionPath}/${studentKey}`, record));
      }

      await Promise.all(writes);

      const cfg = await getAppConfig();
      if (cfg.integrationType === 'google_sheets' && cfg.scriptUrl) {
        void postToGoogleScript(cfg.scriptUrl, formatCloudPayload(record, week)).then((r) => {
          if (r.ok && !r.json?.error && r.json?.success !== false) {
            return fbDelete(`pending/${pendingKey}`).catch(() => { /* ignore */ });
          }
        }).catch(() => { /* ignore */ });
      } else if (cfg.integrationType === 'airtable' && cfg.airtableToken && cfg.airtableBaseId) {
        void syncRecordsToAirtable(cfg, [record], week).then((r) => {
          if (r.ok) {
            return fbDelete(`pending/${pendingKey}`).catch(() => { /* ignore */ });
          }
        }).catch(() => { /* ignore */ });
      }

      res.json({ success: true, record });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to update matrix cell.' });
    }
  });

  app.delete('/api/attendance/session', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseName = String(req.query.course || '').trim();
      const courseId = String(req.query.courseId || '').trim();
      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseId, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, error: 'You do not have permission to clear this subject session.' });
        return;
      }
      const sessionPath = buildLiveSessionPath({
        courseName: access.course?.courseName || courseName,
        courseId: access.course?.id || courseId,
        matchedCourse: access.course,
      });
      await fbDelete(`live_sessions/${sessionPath}`);
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to clear session.' });
    }
  });

  // 12. Scoped History Delete (Atomic keyed deletion via PATCH/DELETE)
  app.delete('/api/history/item', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const timestamp = Number(req.query.timestamp);
      const studentId = String(req.query.studentId || '').trim();
      const normId = normalizeStudentId(studentId);
      const entries = await readAttendanceHistoryEntries();

      let allowedCourseIds: Set<string> | null = null;
      let allowedCourses: Set<string> | null = null;
      let otherCourses: Set<string> | null = null;
      if (auth.role !== 'admin') {
        const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
        const allList = Object.values(coursesObj).filter((c) => c && c.courseName).map(normalizeCourse);
        const accessible = allList.filter((c) => canAccessCourse(c, auth));
        allowedCourseIds = new Set(accessible.map((c) => c.id));
        allowedCourses = new Set(accessible.map((c) => normalizeCourseNameKey(c.courseName)));
        otherCourses = new Set(
          allList.filter((c) => !canAccessCourse(c, auth)).map((c) => normalizeCourseNameKey(c.courseName))
        );
      }

      const deletePatch: Record<string, null> = {};
      for (const { key, record } of entries) {
        if (record.timestamp === timestamp && (record.studentId === studentId || normalizeStudentId(record.studentId) === normId)) {
          const nameKey = normalizeCourseNameKey(record.courseName || '');
          const hasPermission = record.courseId
            ? Boolean(allowedCourseIds?.has(record.courseId))
            : record.ownerId
              ? record.ownerId === auth.uid
              : Boolean(allowedCourses?.has(nameKey) && !otherCourses?.has(nameKey));
          if (allowedCourses && !hasPermission) {
            res.status(403).json({ success: false, error: 'You do not have permission to delete this history record.' });
            return;
          }
          deletePatch[key] = null;
        }
      }
      if (Object.keys(deletePatch).length > 0) {
        await fbPatch('attendance_history', deletePatch);
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to delete history item.' });
    }
  });

  app.delete('/api/history', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      if (auth.role === 'admin') {
        await fbDelete('attendance_history');
        res.json({ success: true });
        return;
      }
      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const allList = Object.values(coursesObj).filter((c) => c && c.courseName).map(normalizeCourse);
      const accessible = allList.filter((c) => canAccessCourse(c, auth));
      const ownedCourseIds = new Set(accessible.map((c) => c.id));
      const ownedNames = new Set(accessible.map((c) => normalizeCourseNameKey(c.courseName)));
      const otherNames = new Set(
        allList.filter((c) => !canAccessCourse(c, auth)).map((c) => normalizeCourseNameKey(c.courseName))
      );
      const entries = await readAttendanceHistoryEntries();
      const deletePatch: Record<string, null> = {};
      for (const { key, record } of entries) {
        const nameKey = normalizeCourseNameKey(record.courseName || '');
        const hasPermission = record.courseId
          ? ownedCourseIds.has(record.courseId)
          : record.ownerId
            ? record.ownerId === auth.uid
            : ownedNames.has(nameKey) && !otherNames.has(nameKey);
        if (hasPermission) {
          deletePatch[key] = null;
        }
      }
      if (Object.keys(deletePatch).length > 0) {
        await fbPatch('attendance_history', deletePatch);
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to clear history.' });
    }
  });

  // 13. Queue / Sync Test Endpoints (Authenticated & Scoped)
  app.post('/api/queue/test', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const courseName = String(req.body?.courseName || 'Connectivity Test').trim();
      const week = String(req.body?.week || 'W1').trim().toUpperCase();

      const coursesObj = (await fbGet<Record<string, CourseProfile>>('courses')) || {};
      const access = resolveCourseAccess({ coursesObj, courseName, auth });
      if (!access.allowed) {
        res.status(403).json({ success: false, message: 'Access denied for this subject.' });
        return;
      }

      const testRecord: Student = {
        name: 'CONNECTION TEST',
        studentId: 'TEST999',
        email: 'test@student.edu.my',
        status: 'P',
        timestamp: Date.now(),
        courseName,
        absenceReason: '',
        week,
        ownerId: (access.course?.ownerId && access.course.ownerId.trim()) || auth.uid,
      };
      const cfg = await getAppConfig();
      if (cfg.integrationType === 'google_sheets') {
        if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
          res.status(400).json({ success: false, message: 'Google Apps Script URL is not configured.' });
          return;
        }
        const scriptRes = await postToGoogleScript(cfg.scriptUrl, formatCloudPayload(testRecord, week));
        await fbDelete('pending/TEST999').catch(() => { /* ignore */ });
        if (!scriptRes.ok || scriptRes.json?.success === false || scriptRes.json?.error) {
          const errMsg =
            (typeof scriptRes.json?.error === 'string' && scriptRes.json.error) ||
            scriptRes.error ||
            'Google Apps Script test failed.';
          res.status(502).json({ success: false, message: errMsg });
          return;
        }
        res.json({ success: true, message: `Test signal delivered to Google Sheets (${week}).` });
        return;
      }
      if (cfg.integrationType === 'airtable') {
        const airtableRes = await syncRecordsToAirtable(cfg, [testRecord], week);
        await fbDelete('pending/TEST999').catch(() => { /* ignore */ });
        if (!airtableRes.ok) {
          res.status(502).json({ success: false, message: airtableRes.error || 'Airtable test failed.' });
          return;
        }
        res.json({ success: true, message: `Test signal delivered to Airtable (${week}).` });
        return;
      }
      res.json({ success: true, message: `Test signal verified (${week}).` });
    } catch {
      res.status(500).json({ success: false, message: 'Cloud test failed.' });
    }
  });

  app.get('/api/queue', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const [data, coursesObj] = await Promise.all([
        fbGet<Record<string, Student>>('pending'),
        auth.role === 'admin' ? Promise.resolve(null) : fbGet<Record<string, CourseProfile>>('courses'),
      ]);
      const scoped: Record<string, Student> = {};
      if (data && typeof data === 'object') {
        for (const [key, rec] of Object.entries(data)) {
          if (!rec || key === 'TEST999' || normalizeStudentId(rec.studentId || '') === 'TEST999') continue;
          if (auth.role === 'admin') {
            scoped[key] = rec;
          } else {
            const access = resolveCourseAccess({
              coursesObj,
              courseId: rec.courseId || '',
              courseName: rec.courseName || '',
              auth,
            });
            const ownedDirect = !rec.courseId && rec.ownerId && rec.ownerId === auth.uid;
            if (ownedDirect || (access.allowed && access.course)) {
              scoped[key] = rec;
            }
          }
        }
      }
      const count = Object.keys(scoped).length;
      res.json({
        success: true,
        message: count > 0 ? `Queue length: ${count}` : 'Synchronization queue is empty.',
        count,
        data: scoped,
      });
    } catch {
      res.status(500).json({ success: false, message: 'Status check failed.', count: 0 });
    }
  });

  app.delete('/api/queue', requireAuth, requireAdmin, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      await fbDelete('pending');
      res.json({ success: true, message: 'Queue cleared. Queue length: 0' });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to clear queue.' });
    }
  });

  app.post('/api/queue/sync', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const selectedWeek = String(req.body?.week || 'W1').trim().toUpperCase();
      const cfg = await getAppConfig();
      if (cfg.integrationType === 'firebase') {
        res.json({ success: true, message: 'Firebase syncs automatically.', syncedCount: 0, errorCount: 0, total: 0 });
        return;
      }
      const [pendingData, coursesObj] = await Promise.all([
        fbGet<Record<string, Student>>('pending'),
        auth.role === 'admin' ? Promise.resolve(null) : fbGet<Record<string, CourseProfile>>('courses'),
      ]);
      const scopedEntries: Array<[string, Student]> = [];
      if (pendingData && typeof pendingData === 'object') {
        for (const [key, rec] of Object.entries(pendingData)) {
          if (!rec || key === 'TEST999' || normalizeStudentId(rec.studentId || '') === 'TEST999') continue;
          if (auth.role === 'admin') {
            scopedEntries.push([key, rec]);
          } else {
            const access = resolveCourseAccess({
              coursesObj,
              courseId: rec.courseId || '',
              courseName: rec.courseName || '',
              auth,
            });
            const ownedDirect = !rec.courseId && rec.ownerId && rec.ownerId === auth.uid;
            if (ownedDirect || (access.allowed && access.course)) {
              scopedEntries.push([key, rec]);
            }
          }
        }
      }
      const records = scopedEntries.map(([, rec]) => rec);

      if (cfg.integrationType === 'airtable') {
        if (records.length === 0) {
          res.json({
            success: true,
            message: 'No pending records to sync to Airtable.',
            syncedCount: 0,
            errorCount: 0,
            total: 0,
          });
          return;
        }
        const airtableRes = await syncRecordsToAirtable(cfg, records, selectedWeek);
        if (!airtableRes.ok) {
          res.status(502).json({
            success: false,
            message: airtableRes.error || 'Airtable sync failed.',
            syncedCount: 0,
            errorCount: records.length,
            total: records.length,
          });
          return;
        }
        await Promise.all(scopedEntries.map(([key]) => fbDelete(`pending/${key}`).catch(() => { /* ignore */ })));
        res.json({
          success: true,
          message: `Synced ${records.length} record(s) to Airtable (${selectedWeek}).`,
          syncedCount: records.length,
          errorCount: 0,
          total: records.length,
        });
        return;
      }
      if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
        res.status(400).json({ success: false, message: 'Google Apps Script URL is not configured.', syncedCount: 0, errorCount: 0, total: 0 });
        return;
      }
      if (records.length > 0) {
        const bulkPayload = records.map((r) => formatCloudPayload({ ...r, week: r.week || selectedWeek }, selectedWeek));
        const scriptRes = await postToGoogleScript(cfg.scriptUrl, bulkPayload);
        if (!scriptRes.ok || scriptRes.json?.success === false || scriptRes.json?.error) {
          const errMsg =
            (typeof scriptRes.json?.error === 'string' && scriptRes.json.error) ||
            scriptRes.error ||
            'Google Apps Script sync failed.';
          res.status(502).json({
            success: false,
            message: errMsg,
            syncedCount: 0,
            errorCount: records.length,
            total: records.length,
          });
          return;
        }
        await Promise.all(scopedEntries.map(([key]) => fbDelete(`pending/${key}`).catch(() => { /* ignore */ })));
        res.json({
          success: true,
          message: `Synced ${records.length} record(s) to ${selectedWeek}.`,
          syncedCount: records.length,
          errorCount: 0,
          total: records.length,
        });
        return;
      }
      const pingRes = await postToGoogleScript(cfg.scriptUrl, { action: 'SYNC_QUEUE', week: selectedWeek });
      if (!pingRes.ok || pingRes.json?.success === false || pingRes.json?.error) {
        const errMsg =
          (typeof pingRes.json?.error === 'string' && pingRes.json.error) ||
          pingRes.error ||
          'Google Apps Script sync trigger failed.';
        res.status(502).json({ success: false, message: errMsg, syncedCount: 0, errorCount: 1, total: 0 });
        return;
      }
      res.json({ success: true, message: `Cloud sync triggered (${selectedWeek}).`, syncedCount: 0, errorCount: 0, total: 0 });
    } catch {
      res.status(500).json({ success: false, message: 'Trigger failed.', syncedCount: 0, errorCount: 0, total: 0 });
    }
  });

  // 14. Admin-Only Endpoints
  app.patch('/api/admin/config', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      await fbPut('app_config/owner_id', auth.uid).catch(() => { /* ignore */ });
      const updates: Record<string, unknown> = {};
      if (typeof req.body?.scriptUrl === 'string') {
        const trimmed = req.body.scriptUrl.trim();
        if (trimmed.startsWith('https://script.google.com/')) {
          await fbPut('app_config/script_url', trimmed);
          updates.scriptUrl = trimmed;
        }
      }
      if (typeof req.body?.scriptSecret === 'string') {
        const trimmedSecret = req.body.scriptSecret.trim();
        if (trimmedSecret) {
          await fbPut('app_config/script_secret', trimmedSecret);
        } else {
          await fbDelete('app_config/script_secret');
        }
        updates.scriptSecretConfigured = Boolean(trimmedSecret);
      }
      if (typeof req.body?.airtableToken === 'string') {
        const trimmedAtToken = req.body.airtableToken.trim();
        if (trimmedAtToken) {
          await fbPut('app_config/airtable_token', trimmedAtToken);
        } else {
          await fbDelete('app_config/airtable_token');
        }
        updates.airtableConfigured = Boolean(trimmedAtToken);
      }
      if (typeof req.body?.airtableBaseId === 'string') {
        const trimmedBase = req.body.airtableBaseId.trim();
        if (trimmedBase) {
          await fbPut('app_config/airtable_base_id', trimmedBase);
        } else {
          await fbDelete('app_config/airtable_base_id');
        }
        updates.airtableBaseId = trimmedBase;
      }
      if (typeof req.body?.airtableTableName === 'string') {
        const trimmedTable = req.body.airtableTableName.trim() || 'Attendance';
        await fbPut('app_config/airtable_table_name', trimmedTable);
        updates.airtableTableName = trimmedTable;
      }
      if (
        req.body?.integrationType === 'google_sheets' ||
        req.body?.integrationType === 'airtable' ||
        req.body?.integrationType === 'firebase'
      ) {
        await fbPut('app_config/integration_type', req.body.integrationType);
        updates.integrationType = req.body.integrationType;
      }
      if (typeof req.body?.adminEmail === 'string') {
        await fbPut('app_config/admin_email', req.body.adminEmail.trim());
        updates.adminEmail = req.body.adminEmail.trim();
      }
      if (typeof req.body?.supportEmail === 'string') {
        const rawSupport = req.body.supportEmail.trim();
        if (!rawSupport) {
          await fbDelete('app_config/support_email');
          updates.supportEmail = DEFAULT_SUPPORT_EMAIL;
        } else {
          const validSupport = extractValidEmail(rawSupport);
          if (!validSupport) {
            res.status(400).json({ success: false, error: 'Please enter a valid official support email address.' });
            return;
          }
          await fbPut('app_config/support_email', validSupport);
          updates.supportEmail = validSupport;
        }
      }
      res.json({ success: true, updates });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to update system configuration.' });
    }
  });

  app.post('/api/admin/test-email', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const cfg = await getAppConfig();
      const recipient = String(req.body?.targetEmail ?? cfg.adminEmail).trim();
      if (!recipient) {
        res.json({ success: false, message: 'Enter an Admin Notification Email first.' });
        return;
      }

      const deliveryStatus = getEmailDeliveryStatus(cfg.scriptUrl);
      const baseAppUrl = sanitizePublicAppUrl(req.body?.publicAppUrl, req);
      const testLink = `${baseAppUrl}?test_email=verified`;

      if (deliveryStatus.provider === 'resend' || deliveryStatus.provider === 'smtp') {
        const directRes = await sendDirectEmail({
          to: recipient,
          subject: 'Smart Attendance — Email Delivery Test',
          text:
            `Your built-in email delivery (${deliveryStatus.label}) is working properly.\n\n` +
            `Verification link: ${testLink}\n`,
          html:
            `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;">` +
            `<h2 style="color:#111827;margin:0 0 8px;">Email Delivery Verified</h2>` +
            `<p style="color:#4b5563;font-size:14px;">Your Smart Attendance backend delivered this test email via <strong>${escapeHtml(deliveryStatus.label)}</strong>.</p>` +
            `<p style="color:#6b7280;font-size:12px;word-break:break-all;">Test URL: ${escapeHtml(testLink)}</p>` +
            `</div>`,
        });
        if (directRes.ok) {
          res.json({
            success: true,
            provider: deliveryStatus.provider,
            message: `Test email sent to ${recipient} via ${deliveryStatus.label}. Check Inbox/Spam!`,
          });
          return;
        }
        const failMsg = directRes.error || `Failed to send via ${deliveryStatus.label}.`;
        await createEmailDeliveryFailureAlert({
          context: 'Test Email Delivery',
          targetEmail: recipient,
          provider: deliveryStatus.provider,
          error: failMsg,
        });
        res.json({
          success: false,
          provider: deliveryStatus.provider,
          message: failMsg,
        });
        return;
      }

      if (!isConfiguredScriptUrl(cfg.scriptUrl)) {
        const failMsg =
          'No email service configured yet. Deploy your Google Apps Script /exec URL in Settings, or use the Copy Link button for pending accounts.';
        await createEmailDeliveryFailureAlert({
          context: 'Test Email Delivery',
          targetEmail: recipient,
          provider: 'none',
          error: failMsg,
        });
        res.json({
          success: false,
          provider: 'none',
          message: failMsg,
        });
        return;
      }

      const emailRes = await postToGoogleScript(cfg.scriptUrl, {
        action: 'SEND_ACTIVATION_EMAIL',
        toEmail: recipient,
        username: 'Admin Email Test',
        activationUrl: testLink,
        adminEmail: recipient,
      });
      if (!emailRes.ok) {
        const failMsg = emailRes.error || 'Apps Script returned HTML or failed. Check Web App access = Anyone.';
        await createEmailDeliveryFailureAlert({
          context: 'Test Email Delivery',
          targetEmail: recipient,
          provider: 'apps_script',
          error: failMsg,
        });
        res.json({ success: false, message: 'Apps Script returned HTML or failed. Check Web App access = Anyone.' });
        return;
      }
      if (emailRes.json?.success && emailRes.json?.emailSent !== false) {
        res.json({
          success: true,
          provider: 'apps_script',
          message: `Test email sent to ${recipient} via Google Apps Script. Check Inbox/Spam!`,
        });
        return;
      }
      const errText = String(emailRes.json?.error || 'Email could not be sent.');
      if (errText.includes('script.send_mail') || errText.includes('MailApp')) {
        const failMsg =
          'Apps Script lacks email permission (script.send_mail). Please re-authorize Apps Script MailApp in your deployment.';
        await createEmailDeliveryFailureAlert({
          context: 'Test Email Delivery',
          targetEmail: recipient,
          provider: 'apps_script',
          error: failMsg,
        });
        res.json({
          success: false,
          message: failMsg,
        });
        return;
      }
      await createEmailDeliveryFailureAlert({
        context: 'Test Email Delivery',
        targetEmail: recipient,
        provider: 'apps_script',
        error: errText,
      });
      res.json({ success: false, message: errText });
    } catch {
      res.json({ success: false, message: 'Server error while sending test email.' });
    }
  });

  const ONLINE_STATUS_THRESHOLD_MS = 90 * 1000;

  const doesSessionBelongToUser = (s: AdminSessionActivity | null | undefined, user: Pick<NormalizedStoredUser, 'id' | 'username'>): boolean => {
    if (!s) return false;
    if (s.ownerId) return s.ownerId === user.id;
    return s.adminName?.trim().toLowerCase() === user.username.trim().toLowerCase();
  };

  const getUserLivePresence = (
    user: Pick<NormalizedStoredUser, 'id' | 'username'>,
    sessionsList: AdminSessionActivity[],
    now: number
  ): 'online' | 'idle' | 'signed_out' => {
    const userSessions = sessionsList.filter((s) => doesSessionBelongToUser(s, user));
    const hasOnline = userSessions.some(
      (s) => s.status === 'active' && now - (s.lastActiveTime || s.loginTime || 0) <= ONLINE_STATUS_THRESHOLD_MS
    );
    if (hasOnline) return 'online';
    const hasIdle = userSessions.some(
      (s) => s.status === 'active' && now - (s.lastActiveTime || s.loginTime || 0) > ONLINE_STATUS_THRESHOLD_MS
    );
    if (hasIdle) return 'idle';
    return 'signed_out';
  };

  app.post('/api/admin/users/sign-out-by-status', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const targetStatus = String(req.body?.status || '').trim().toLowerCase();
    if (targetStatus !== 'online' && targetStatus !== 'idle') {
      res.status(400).json({ success: false, error: 'Status must be "online" or "idle".' });
      return;
    }
    const [usersObj, sessionsObj] = await Promise.all([
      fbGet<Record<string, StoredAppUser>>('app_users'),
      fbGet<Record<string, AdminSessionActivity>>('admin_logins'),
    ]);
    const now = Date.now();
    const sessionsList = Object.values(sessionsObj || {});
    const targetUsers = listStoredUsers(usersObj).filter((u) => {
      const isBuiltInAdmin = u.role === 'admin' || u.username.toLowerCase() === 'admin';
      if (isBuiltInAdmin || u.id === auth.uid) return false;
      if (u.status && u.status !== 'active') return false;
      return getUserLivePresence(u, sessionsList, now) === targetStatus;
    });

    let revokedSessions = 0;
    await Promise.all(
      targetUsers.flatMap((u) => {
        const matchingSessions = sessionsList.filter(
          (s) =>
            s &&
            isValidRouteId(s.id) &&
            s.id !== auth.sid &&
            doesSessionBelongToUser(s, u) &&
            s.status !== 'signed_out'
        );
        revokedSessions += matchingSessions.length;
        return [
          fbPatch(`app_users/${u.dbKey}`, { sessionsRevokedBefore: now }).catch(() => { /* ignore */ }),
          ...matchingSessions.flatMap((s) => [
            revokeSessionRecord(s.id, now + SESSION_TTL_MS, u.id),
            fbPatch(`admin_logins/${s.id}`, {
              status: 'signed_out',
              lastActiveTime: now,
              currentAction: 'Signed out by Admin',
            }).catch(() => { /* ignore */ }),
          ]),
        ];
      })
    );
    res.json({ success: true, signedOutUsers: targetUsers.length, revokedSessions });
  });

  app.delete('/api/admin/users/sessions-by-status', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    if (statusFilter !== 'online' && statusFilter !== 'idle' && statusFilter !== 'signed_out') {
      res.status(400).json({ success: false, error: 'Status must be "online", "idle", or "signed_out".' });
      return;
    }
    const [usersObj, sessionsObj] = await Promise.all([
      fbGet<Record<string, StoredAppUser>>('app_users'),
      fbGet<Record<string, AdminSessionActivity>>('admin_logins'),
    ]);
    const now = Date.now();
    const sessionsList = Object.values(sessionsObj || {});
    const targetUsers = listStoredUsers(usersObj).filter((u) => {
      const isBuiltInAdmin = u.role === 'admin' || u.username.toLowerCase() === 'admin';
      if (isBuiltInAdmin || u.id === auth.uid) return false;
      if (u.status && u.status !== 'active') return false;
      return getUserLivePresence(u, sessionsList, now) === statusFilter;
    });

    let clearedSessions = 0;
    await Promise.all(
      targetUsers.flatMap((u) => {
        const matchingSessions = sessionsList.filter(
          (s) =>
            s &&
            isValidRouteId(s.id) &&
            s.id !== auth.sid &&
            doesSessionBelongToUser(s, u)
        );
        clearedSessions += matchingSessions.length;
        const tasks: Promise<unknown>[] = [];
        if (statusFilter === 'online' || statusFilter === 'idle') {
          tasks.push(fbPatch(`app_users/${u.dbKey}`, { sessionsRevokedBefore: now }).catch(() => { /* ignore */ }));
        }
        for (const s of matchingSessions) {
          tasks.push(revokeSessionRecord(s.id, now + SESSION_TTL_MS, u.id));
          tasks.push(fbDelete(`admin_logins/${s.id}`).catch(() => { /* ignore */ }));
        }
        return tasks;
      })
    );
    res.json({ success: true, clearedUsers: targetUsers.length, clearedSessions });
  });

  app.delete('/api/admin/users/by-status', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    if (statusFilter !== 'pending' && statusFilter !== 'approved_pending_pin') {
      res.status(400).json({ success: false, error: 'Status must be "pending" or "approved_pending_pin".' });
      return;
    }
    const [usersObj, sessionsObj, notifsObj] = await Promise.all([
      fbGet<Record<string, StoredAppUser>>('app_users'),
      fbGet<Record<string, AdminSessionActivity>>('admin_logins'),
      fbGet<Record<string, AdminNotification>>('admin_notifications').catch(() => null),
    ]);
    const now = Date.now();
    const sessionsList = Object.values(sessionsObj || {});
    const targetUsers = listStoredUsers(usersObj).filter((u) => {
      const isBuiltInAdmin = u.role === 'admin' || u.username.toLowerCase() === 'admin';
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
            fbDelete(`admin_logins/${s.id}`).catch(() => { /* ignore */ }),
          ]),
        ];
      })
    );

    if (notifsObj && typeof notifsObj === 'object' && deletedIds.size > 0) {
      await Promise.all(
        Object.values(notifsObj)
          .filter((n) => n && !n.read && n.type === 'user_signup' && n.userId && deletedIds.has(n.userId) && isValidRouteId(n.id))
          .map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }).catch(() => { /* ignore */ }))
      );
    }

    res.json({ success: true, deletedCount: targetUsers.length });
  });

  app.post('/api/admin/users/:id/activate', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const userId = String(req.params.id || '').trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: 'Invalid user ID.' });
      return;
    }
    const userRecord = await findStoredUserById(userId);
    if (!userRecord || !userRecord.id) {
      res.status(404).json({ success: false, error: 'User not found.' });
      return;
    }
    if (userRecord.status === 'active') {
      res.json({
        success: true,
        status: 'active',
        activatedAt: userRecord.activatedAt || Date.now(),
        alreadyActive: true,
      });
      return;
    }

    const now = Date.now();
    const pin = generateActivationPin();
    const activationExpiresAt = now + ACTIVATION_PIN_EXPIRY_MS;

    await fbPatch(`app_users/${userRecord.dbKey}`, {
      status: 'approved_pending_pin',
      activationPin: null,
      activationPinHash: hashActivationPin(userRecord.id, pin),
      pinFailedAttempts: 0,
      approvedAt: userRecord.approvedAt || now,
      activationSentAt: now,
      activationExpiresAt,
    });

    const existingAdminNotifs = await fbGet<Record<string, AdminNotification>>('admin_notifications').catch(() => null);
    if (existingAdminNotifs && typeof existingAdminNotifs === 'object') {
      await Promise.all(
        Object.values(existingAdminNotifs)
          .filter((n) => n && !n.read && n.type === 'user_signup' && n.userId === userRecord.id && isValidRouteId(n.id))
          .map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }).catch(() => { /* ignore */ }))
      );
    }

    let emailSent = false;
    let provider: EmailProviderType = 'none';
    if (userRecord.email) {
      const cfg = await getAppConfig();
      const emailRes = await dispatchApprovalPinEmail({
        toEmail: userRecord.email,
        username: userRecord.username,
        pin,
        expiresAtText: formatDateTimeDDMMYYYY(activationExpiresAt),
        cfg,
      });
      emailSent = emailRes.emailSent;
      provider = emailRes.provider;
      if (!emailSent) {
        await createEmailDeliveryFailureAlert({
          context: 'Account Approval PIN Email',
          targetEmail: userRecord.email,
          username: userRecord.username,
          userId: userRecord.id,
          provider,
          error: emailRes.error,
        });
      }
    }

    res.json({
      success: true,
      status: 'approved_pending_pin',
      approvedAt: userRecord.approvedAt || now,
      emailSent,
      provider,
      email: userRecord.email || '',
      pin: emailSent ? undefined : pin,
    });
  });

  app.post('/api/admin/users/:id/reset-password', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const userId = String(req.params.id || '').trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: 'Invalid user ID.' });
      return;
    }
    const newPassword = String(req.body?.newPassword || '');
    const activateAccount = Boolean(req.body?.activateAccount);
    const passwordCheck = validateSignupPassword(newPassword);
    if (!passwordCheck.valid) {
      res.status(400).json({
        success: false,
        error: passwordCheck.errorMessage || 'Password does not meet security requirements.',
      });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || !target.id) {
      res.status(404).json({ success: false, error: 'User not found.' });
      return;
    }
    if (target.role === 'admin' || target.username.toLowerCase() === 'admin') {
      res.status(400).json({ success: false, error: 'Cannot reset protected admin account here.' });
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
      ...(shouldActivate
        ? {
            status: 'active',
            activatedAt: target.activatedAt || now,
            approvedAt: target.approvedAt || now,
            activationPin: null,
            activationPinHash: null,
            activationExpiresAt: null,
          }
        : {}),
    });
    const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
    const matchingSessions = Object.values(sessionsObj).filter(
      (s) => s && isValidRouteId(s.id) && doesSessionBelongToUser(s, target) && s.status !== 'signed_out'
    );
    if (matchingSessions.length > 0) {
      await Promise.all(
        matchingSessions.flatMap((s) => [
          revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
          fbPatch(`admin_logins/${s.id}`, {
            status: 'signed_out',
            lastActiveTime: now,
            currentAction: 'Password Reset by Admin',
          }).catch(() => { /* ignore */ }),
        ])
      );
    }
    res.json({
      success: true,
      status: shouldActivate ? 'active' : target.status,
      activatedAt: shouldActivate ? (target.activatedAt || now) : target.activatedAt,
    });
  });

  app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const userId = String(req.params.id || '').trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: 'Invalid user ID.' });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || target.role === 'admin' || target.username.toLowerCase() === 'admin') {
      res.status(400).json({ success: false, error: 'Cannot delete admin user.' });
      return;
    }
    const now = Date.now();
    await fbDelete(`app_users/${target.dbKey}`);
    const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
    const matching = Object.values(sessionsObj).filter(
      (s) => s && isValidRouteId(s.id) && doesSessionBelongToUser(s, target) && s.status === 'active'
    );
    await Promise.all(
      matching.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
        fbPatch(`admin_logins/${s.id}`, {
          status: 'signed_out',
          lastActiveTime: now,
          currentAction: 'Account Removed',
        }).catch(() => { /* ignore */ }),
      ])
    );
    res.json({ success: true });
  });

  app.post('/api/admin/users/:id/resend-activation', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const userId = String(req.params.id || '').trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ sent: false, error: 'Invalid user ID.' });
      return;
    }
    const userRecord = await findStoredUserById(userId);
    if (!userRecord || !userRecord.id) {
      res.status(404).json({ sent: false, error: 'User not found.' });
      return;
    }
    if (userRecord.status === 'active') {
      res.json({ sent: false, error: 'Account is already active.' });
      return;
    }
    const now = Date.now();
    const pin = generateActivationPin();
    const activationExpiresAt = now + ACTIVATION_PIN_EXPIRY_MS;
    await fbPatch(`app_users/${userRecord.dbKey}`, {
      status: 'approved_pending_pin',
      activationPin: null,
      activationPinHash: hashActivationPin(userRecord.id, pin),
      pinFailedAttempts: 0,
      approvedAt: userRecord.approvedAt || now,
      activationSentAt: now,
      activationExpiresAt,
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
      cfg,
    });
    if (!emailSent) {
      await createEmailDeliveryFailureAlert({
        context: 'Resend Activation PIN Email',
        targetEmail: userRecord.email,
        username: userRecord.username,
        userId: userRecord.id,
        provider,
        error,
      });
    }
    res.json({ sent: emailSent, provider, email: userRecord.email, pin: emailSent ? undefined : pin });
  });

  app.post('/api/admin/users/:id/sign-out', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const userId = String(req.params.id || '').trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: 'Invalid user ID.' });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || !target.id) {
      res.status(404).json({ success: false, error: 'User not found.' });
      return;
    }
    if (target.role === 'admin' || target.username.toLowerCase() === 'admin' || target.id === auth.uid) {
      res.status(400).json({ success: false, error: 'Cannot sign out protected admin or your own account here.' });
      return;
    }
    const now = Date.now();
    await fbPatch(`app_users/${target.dbKey}`, { sessionsRevokedBefore: now });
    const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
    const matching = Object.values(sessionsObj).filter(
      (s) =>
        s &&
        isValidRouteId(s.id) &&
        s.id !== auth.sid &&
        doesSessionBelongToUser(s, target) &&
        s.status !== 'signed_out'
    );
    await Promise.all(
      matching.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
        fbPatch(`admin_logins/${s.id}`, {
          status: 'signed_out',
          lastActiveTime: now,
          currentAction: 'Signed out by Admin',
        }).catch(() => { /* ignore */ }),
      ])
    );
    res.json({ success: true, revokedSessions: matching.length });
  });

  app.delete('/api/admin/users/:id/sessions', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const userId = String(req.params.id || '').trim();
    if (!isValidRouteId(userId)) {
      res.status(400).json({ success: false, error: 'Invalid user ID.' });
      return;
    }
    const target = await findStoredUserById(userId);
    if (!target || !target.id) {
      res.status(404).json({ success: false, error: 'User not found.' });
      return;
    }
    if (target.role === 'admin' || target.username.toLowerCase() === 'admin' || target.id === auth.uid) {
      res.status(400).json({ success: false, error: 'Cannot clear status for protected admin or your own account.' });
      return;
    }
    const now = Date.now();
    await fbPatch(`app_users/${target.dbKey}`, { sessionsRevokedBefore: now });
    const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
    const matching = Object.values(sessionsObj).filter(
      (s) =>
        s &&
        isValidRouteId(s.id) &&
        s.id !== auth.sid &&
        doesSessionBelongToUser(s, target)
    );
    await Promise.all(
      matching.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, target.id),
        fbDelete(`admin_logins/${s.id}`).catch(() => { /* ignore */ }),
      ])
    );
    res.json({ success: true, clearedSessions: matching.length });
  });

  app.post('/api/admin/sessions/revoke-by-status', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const targetStatus = String(req.body?.status || '').trim().toLowerCase();
    if (targetStatus !== 'online' && targetStatus !== 'idle') {
      res.status(400).json({ success: false, error: 'Status must be "online" or "idle".' });
      return;
    }
    const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
    const now = Date.now();
    const onlineThresholdMs = 90 * 1000;
    const toRevoke = Object.values(sessionsObj).filter((s) => {
      if (!s || !isValidRouteId(s.id) || s.id === auth.sid || s.status !== 'active') return false;
      const lastSeen = s.lastActiveTime || s.loginTime || 0;
      const isOnline = now - lastSeen <= onlineThresholdMs;
      return targetStatus === 'online' ? isOnline : !isOnline;
    });
    await Promise.all(
      toRevoke.flatMap((s) => [
        revokeSessionRecord(s.id, now + SESSION_TTL_MS, s.ownerId || auth.uid),
        fbPatch(`admin_logins/${s.id}`, {
          status: 'signed_out',
          lastActiveTime: now,
          currentAction: 'Signed out by Admin',
        }).catch(() => { /* ignore */ }),
      ])
    );
    res.json({ success: true, revokedCount: toRevoke.length });
  });

  app.post('/api/admin/sessions/:id/revoke', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const sessionId = String(req.params.id || '').trim();
    if (!isValidRouteId(sessionId)) {
      res.status(400).json({ success: false, error: 'Invalid session ID.' });
      return;
    }
    if (auth.sid && sessionId === auth.sid) {
      res.status(400).json({ success: false, error: 'Cannot sign out your own current session from Live Activity.' });
      return;
    }
    const existingSession = await fbGet<AdminSessionActivity>(`admin_logins/${sessionId}`).catch(() => null);
    const now = Date.now();
    await Promise.all([
      revokeSessionRecord(sessionId, now + SESSION_TTL_MS, existingSession?.ownerId || auth.uid),
      fbPatch(`admin_logins/${sessionId}`, {
        status: 'signed_out',
        lastActiveTime: now,
        currentAction: 'Signed out by Admin',
      }),
    ]);
    res.json({ success: true });
  });

  app.delete('/api/admin/sessions/inactive', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const statusFilter = String(req.query.status || 'inactive').trim().toLowerCase();
    if (!['inactive', 'online', 'idle', 'signed_out'].includes(statusFilter)) {
      res.status(400).json({ success: false, error: 'Invalid session status filter.' });
      return;
    }
    const sessionsObj = (await fbGet<Record<string, AdminSessionActivity>>('admin_logins')) || {};
    const now = Date.now();
    const onlineThresholdMs = 90 * 1000;
    const staleThreshold = now - 2 * 60 * 1000;
    const toRemove = Object.values(sessionsObj).filter((s) => {
      if (!s || !isValidRouteId(s.id)) return false;
      if (s.id === auth.sid) return false;
      const lastSeen = s.lastActiveTime || s.loginTime || 0;
      const isOnline = s.status === 'active' && now - lastSeen <= onlineThresholdMs;
      const isIdle = s.status === 'active' && !isOnline;
      if (statusFilter === 'online') return isOnline;
      if (statusFilter === 'idle') return isIdle;
      if (statusFilter === 'signed_out') return s.status === 'signed_out';
      return s.status === 'signed_out' || (s.lastActiveTime || 0) < staleThreshold;
    });
    await Promise.all(
      toRemove.map(async (s) => {
        await revokeSessionRecord(s.id, now + SESSION_TTL_MS, s.ownerId || auth.uid);
        await fbDelete(`admin_logins/${s.id}`);
      })
    );
    res.json({ success: true, clearedCount: toRemove.length });
  });

  app.delete('/api/admin/sessions/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth!;
    const sessionId = String(req.params.id || '').trim();
    if (!isValidRouteId(sessionId)) {
      res.status(400).json({ success: false, error: 'Invalid session ID.' });
      return;
    }
    if (auth.sid && sessionId === auth.sid) {
      res.status(400).json({ success: false, error: 'Cannot clear your own current active session.' });
      return;
    }
    const existingSession = await fbGet<AdminSessionActivity>(`admin_logins/${sessionId}`).catch(() => null);
    const now = Date.now();
    await revokeSessionRecord(sessionId, now + SESSION_TTL_MS, existingSession?.ownerId || auth.uid);
    await fbDelete(`admin_logins/${sessionId}`);
    res.json({ success: true });
  });

  app.patch('/api/admin/notifications/:id/read', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const notifId = String(req.params.id || '').trim();
    if (!isValidRouteId(notifId)) {
      res.status(400).json({ success: false, error: 'Invalid notification ID.' });
      return;
    }
    await fbPatch(`admin_notifications/${notifId}`, { read: true });
    res.json({ success: true });
  });

  app.post('/api/admin/notifications/read-all', requireAuth, requireAdmin, async (_req: AuthenticatedRequest, res: Response) => {
    const notifsObj = (await fbGet<Record<string, AdminNotification>>('admin_notifications')) || {};
    await Promise.all(
      Object.values(notifsObj)
        .filter((n) => n && !n.read && isValidRouteId(n.id))
        .map((n) => fbPatch(`admin_notifications/${n.id}`, { read: true }))
    );
    res.json({ success: true });
  });

  app.delete('/api/admin/notifications', requireAuth, requireAdmin, async (_req: AuthenticatedRequest, res: Response) => {
    await fbDelete('admin_notifications');
    res.json({ success: true });
  });

  const ALLOWED_SUPPORT_CATEGORIES = new Set<SupportInquiryCategory>([
    'general',
    'technical',
    'account_help',
    'qr_attendance',
    'feedback',
  ]);

  app.post('/api/support/inquiries', supportLimiter, async (req: Request, res: Response) => {
    try {
      const cfg = await getAppConfig();
      const senderName = stripCrlf(String(req.body?.senderName || '')).slice(0, 100);
      const senderContact = stripCrlf(String(req.body?.senderContact || '')).slice(0, 140);
      const subject = stripCrlf(String(req.body?.subject || '')).slice(0, 140);
      const message = String(req.body?.message || '').trim().slice(0, 2000);
      const rawCategory = String(req.body?.category || 'general').trim() as SupportInquiryCategory;
      const category: SupportInquiryCategory = ALLOWED_SUPPORT_CATEGORIES.has(rawCategory)
        ? rawCategory
        : 'general';

      if (senderName.length < 2) {
        res.status(400).json({ success: false, message: 'Please enter your name (at least 2 characters).' });
        return;
      }
      if (subject.length < 2) {
        res.status(400).json({ success: false, message: 'Please enter a subject for your inquiry.' });
        return;
      }
      if (message.length < 3) {
        res.status(400).json({ success: false, message: 'Please enter your comment or inquiry message.' });
        return;
      }

      let senderUserId: string | undefined;
      let senderUsername: string | undefined;
      let authenticatedUserEmail = '';
      let senderRole: SupportInquiry['senderRole'] =
        req.body?.senderRole === 'student'
          ? 'student'
          : req.body?.senderRole === 'lecturer'
            ? 'lecturer'
            : 'visitor';

      const verified = await verifySessionRequest(req).catch(() => ({
        auth: null,
        viaCookie: false,
        errorStatus: 401,
        errorMessage: '',
        userRecord: null,
      }));
      if (verified?.auth) {
        if (verified.viaCookie && !isValidCookieMutationRequest(req)) {
          res.status(403).json({ success: false, message: 'Cross-origin cookie request blocked.' });
          return;
        }
        senderUserId = verified.auth.uid;
        senderUsername = verified.auth.username;
        senderRole = verified.auth.role;
        authenticatedUserEmail = extractValidEmail(String(verified.userRecord?.email || ''));
      }

      const senderEmail = extractValidEmail(senderContact) || authenticatedUserEmail || '';
      const now = Date.now();
      const inquiryId = `inq_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const referenceCode = `SUP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      let emailReceiptSent = false;
      if (senderEmail) {
        emailReceiptSent = await dispatchSupportReceiptEmail({
          toEmail: senderEmail,
          senderName,
          referenceCode,
          subject,
          supportEmail: cfg.supportEmail,
          createdAt: now,
          scriptUrl: cfg.scriptUrl,
        });
      }

      const inquiry: SupportInquiry = {
        id: inquiryId,
        ownerId: senderUserId || 'admin',
        referenceCode,
        source: 'web_form',
        senderName,
        senderContact: senderContact || senderEmail,
        ...(senderEmail ? { senderEmail } : {}),
        recipientEmail: cfg.supportEmail,
        emailReceiptSent,
        senderRole,
        ...(senderUserId ? { senderUserId } : {}),
        ...(senderUsername ? { senderUsername } : {}),
        category,
        subject,
        message,
        status: 'open',
        read: false,
        createdAt: now,
        updatedAt: now,
      };

      await fbPut(`support_inquiries/${inquiryId}`, inquiry);
      res.json({
        success: true,
        inquiry: {
          id: inquiry.id,
          referenceCode: inquiry.referenceCode,
          createdAt: inquiry.createdAt,
          emailReceiptSent,
        },
        message: `Your inquiry (${referenceCode}) has been received by the Support Desk (${cfg.supportEmail}).`,
      });
    } catch {
      res.status(500).json({ success: false, message: 'Could not send support inquiry right now.' });
    }
  });

  app.post('/api/support/inbound-email', inboundSupportLimiter, async (req: Request, res: Response) => {
    try {
      const configuredSecret = normalizeEnvString(process.env.SUPPORT_INBOUND_SECRET);
      const configuredResendWebhookSecret = normalizeEnvString(process.env.RESEND_WEBHOOK_SECRET);
      if (!configuredSecret && !configuredResendWebhookSecret) {
        res.status(503).json({
          success: false,
          error: 'Direct email inbound webhook is not configured on this server.',
        });
        return;
      }

      const headerSecret = String(req.headers['x-support-webhook-secret'] || '').trim();
      const authHeader = String(req.headers.authorization || '').trim();
      const bearerSecret = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const providedSharedSecret = headerSecret || bearerSecret;

      const sharedSecretValid = Boolean(
        configuredSecret &&
          providedSharedSecret &&
          timingSafeStringEqual(providedSharedSecret, configuredSecret)
      );
      const svixValid = Boolean(
        configuredResendWebhookSecret &&
          verifyResendSvixSignature(req as Request & { rawBody?: string }, configuredResendWebhookSecret)
      );

      if (!sharedSecretValid && !svixValid) {
        res.status(401).json({ success: false, error: 'Unauthorized inbound email webhook request.' });
        return;
      }

      const rawBodyObj = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      if (typeof rawBodyObj.type === 'string' && rawBodyObj.type !== 'email.received') {
        res.json({ success: true, ignored: true, reason: 'Unsupported webhook event type.' });
        return;
      }

      const emailPayload =
        rawBodyObj.type === 'email.received' && rawBodyObj.data && typeof rawBodyObj.data === 'object'
          ? (rawBodyObj.data as Record<string, unknown>)
          : rawBodyObj;

      let textBody = typeof emailPayload.text === 'string' ? emailPayload.text : '';
      let htmlBody = typeof emailPayload.html === 'string' ? emailPayload.html : '';
      const resendEmailId = typeof emailPayload.email_id === 'string' ? emailPayload.email_id.trim() : '';

      // If Resend webhook payload omits message body, fetch from fixed Resend Receiving API endpoint
      if (!textBody && !htmlBody && /^[a-zA-Z0-9_-]{4,128}$/.test(resendEmailId)) {
        const resendKey = (process.env.RESEND_API_KEY || '').trim();
        if (resendKey) {
          const emailRes = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(resendEmailId)}`, {
            headers: { Authorization: `Bearer ${resendKey}` },
          }).catch(() => null);
          if (emailRes && emailRes.ok) {
            const fullEmail = (await emailRes.json().catch(() => null)) as Record<string, unknown> | null;
            if (fullEmail) {
              if (typeof fullEmail.text === 'string') textBody = fullEmail.text;
              if (typeof fullEmail.html === 'string') htmlBody = fullEmail.html;
            }
          }
        }
      }

      const parsedFrom = parseEmailAddressHeader(String(emailPayload.from || ''));
      const senderEmail = extractValidEmail(
        String(emailPayload.senderEmail || parsedFrom.email || '')
      );
      if (!senderEmail) {
        res.status(400).json({ success: false, error: 'Missing or invalid sender email address.' });
        return;
      }

      const rawDisplayName = stripCrlf(
        String(emailPayload.senderName || parsedFrom.displayName || senderEmail.split('@')[0] || 'Email Sender')
      );
      const senderName = (rawDisplayName || senderEmail.split('@')[0]).slice(0, 100);
      const rawSubject = stripCrlf(String(emailPayload.subject || 'Direct Email Support Inquiry')).slice(0, 140);
      const subject = rawSubject || 'Direct Email Support Inquiry';

      const plainMessage = (textBody.trim() || stripHtmlToPlainText(htmlBody) || '(No message body)').slice(0, 2000);
      const inboundMessageId = stripCrlf(
        String(emailPayload.messageId || emailPayload.message_id || resendEmailId || '')
      ).slice(0, 160);

      const [cfg, existingInquiriesObj, usersObj] = await Promise.all([
        getAppConfig(),
        fbGet<Record<string, SupportInquiry>>('support_inquiries'),
        fbGet<Record<string, StoredAppUser>>('app_users'),
      ]);

      if (inboundMessageId && existingInquiriesObj && typeof existingInquiriesObj === 'object') {
        const duplicate = Object.values(existingInquiriesObj).find(
          (item) => item && item.inboundMessageId && item.inboundMessageId === inboundMessageId
        );
        if (duplicate) {
          res.json({
            success: true,
            duplicate: true,
            inquiry: {
              id: duplicate.id,
              referenceCode: duplicate.referenceCode,
            },
          });
          return;
        }
      }

      const toField = emailPayload.to;
      const rawTo = Array.isArray(toField)
        ? String(toField[0] || '')
        : typeof toField === 'string'
          ? toField
          : '';
      const recipientEmail = extractValidEmail(rawTo) || cfg.supportEmail;

      const matchedUser = listStoredUsers(usersObj).find(
        (u) => extractValidEmail(u.email) === senderEmail
      );

      const rawCategory = String(emailPayload.category || 'general').trim() as SupportInquiryCategory;
      const lowerText = `${subject} ${plainMessage}`.toLowerCase();
      const inferredCategory: SupportInquiryCategory = ALLOWED_SUPPORT_CATEGORIES.has(rawCategory)
        ? rawCategory
        : lowerText.includes('qr') || lowerText.includes('scan') || lowerText.includes('pin') || lowerText.includes('gps')
          ? 'qr_attendance'
          : lowerText.includes('password') || lowerText.includes('activate') || lowerText.includes('login') || lowerText.includes('account')
            ? 'account_help'
            : lowerText.includes('error') || lowerText.includes('bug') || lowerText.includes('sync')
              ? 'technical'
              : 'general';

      const now = Date.now();
      const inquiryId = `inq_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const referenceCode = `SUP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const emailReceiptSent = await dispatchSupportReceiptEmail({
        toEmail: senderEmail,
        senderName,
        referenceCode,
        subject,
        supportEmail: cfg.supportEmail,
        createdAt: now,
        scriptUrl: cfg.scriptUrl,
      });

      const senderRole: SupportInquiry['senderRole'] = matchedUser
        ? matchedUser.role === 'admin' || matchedUser.username.toLowerCase() === 'admin'
          ? 'admin'
          : 'lecturer'
        : 'visitor';

      const inquiry: SupportInquiry = {
        id: inquiryId,
        ownerId: matchedUser?.id || 'admin',
        referenceCode,
        source: 'direct_email',
        senderName,
        senderContact: senderEmail,
        senderEmail,
        recipientEmail,
        ...(inboundMessageId ? { inboundMessageId } : {}),
        emailReceiptSent,
        senderRole,
        ...(matchedUser ? { senderUserId: matchedUser.id, senderUsername: matchedUser.username } : {}),
        category: inferredCategory,
        subject,
        message: plainMessage,
        status: 'open',
        read: false,
        createdAt: now,
        updatedAt: now,
      };

      await fbPut(`support_inquiries/${inquiryId}`, inquiry);
      res.status(201).json({
        success: true,
        inquiry: {
          id: inquiry.id,
          referenceCode: inquiry.referenceCode,
          source: inquiry.source,
          createdAt: inquiry.createdAt,
          emailReceiptSent,
        },
      });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to process inbound support email.' });
    }
  });

  app.patch('/api/admin/support-inquiries/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const auth = req.auth!;
      const inquiryId = String(req.params.id || '').trim();
      if (!isValidRouteId(inquiryId)) {
        res.status(400).json({ success: false, error: 'Invalid inquiry ID.' });
        return;
      }
      const [existing, cfg] = await Promise.all([
        fbGet<SupportInquiry>(`support_inquiries/${inquiryId}`),
        getAppConfig(),
      ]);
      if (!existing || !existing.id) {
        res.status(404).json({ success: false, error: 'Support inquiry not found.' });
        return;
      }

      const now = Date.now();
      const nextRead = typeof req.body?.read === 'boolean' ? req.body.read : true;
      const nextStatus: 'open' | 'resolved' =
        req.body?.status === 'resolved' || req.body?.status === 'open'
          ? req.body.status
          : existing.status || 'open';
      const hasReply = typeof req.body?.adminReply === 'string';
      const trimmedReply = hasReply ? req.body.adminReply.trim().slice(0, 1500) : undefined;

      let replyEmailSent = Boolean(existing.replyEmailSent);
      const replyTargetEmail =
        extractValidEmail(existing.senderEmail || '') || extractValidEmail(existing.senderContact || '');
      if (trimmedReply && replyTargetEmail && trimmedReply !== existing.adminReply) {
        replyEmailSent = await dispatchSupportReplyEmail({
          toEmail: replyTargetEmail,
          senderName: existing.senderName,
          referenceCode: existing.referenceCode,
          subject: existing.subject,
          replyMessage: trimmedReply,
          repliedBy: auth.username,
          repliedAt: now,
          supportEmail: cfg.supportEmail,
          scriptUrl: cfg.scriptUrl,
        });
      }

      const patchPayload: Partial<SupportInquiry> = {
        read: nextRead,
        status: trimmedReply ? 'resolved' : nextStatus,
        updatedAt: now,
        ...(trimmedReply
          ? {
              adminReply: trimmedReply,
              repliedAt: now,
              repliedBy: auth.username,
              replyEmailSent,
            }
          : {}),
      };

      await fbPatch(`support_inquiries/${inquiryId}`, patchPayload);
      const updated: SupportInquiry = { ...existing, ...patchPayload };

      if (trimmedReply && existing.senderUserId && trimmedReply !== existing.adminReply) {
        await createUserSystemNotification({
          userId: existing.senderUserId,
          type: 'support_reply',
          title: `Support Desk Reply (${existing.referenceCode})`,
          message: `Re: "${existing.subject}" — ${trimmedReply}`,
        });
      }

      res.json({ success: true, inquiry: updated, replyEmailSent });
    } catch {
      res.status(500).json({ success: false, error: 'Failed to update support inquiry.' });
    }
  });

  app.delete('/api/admin/support-inquiries/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const inquiryId = String(req.params.id || '').trim();
    if (!isValidRouteId(inquiryId)) {
      res.status(400).json({ success: false, error: 'Invalid inquiry ID.' });
      return;
    }
    await fbDelete(`support_inquiries/${inquiryId}`);
    res.json({ success: true });
  });

  app.delete('/api/admin/support-inquiries', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const scope = String(req.query.scope || 'resolved').trim().toLowerCase();
    if (scope === 'all') {
      await fbDelete('support_inquiries');
      res.json({ success: true });
      return;
    }
    const itemsObj = (await fbGet<Record<string, SupportInquiry>>('support_inquiries')) || {};
    await Promise.all(
      Object.values(itemsObj)
        .filter((item) => item && item.status === 'resolved' && isValidRouteId(item.id))
        .map((item) => fbDelete(`support_inquiries/${item.id}`))
    );
    res.json({ success: true });
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status =
      typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
    if (req.path.startsWith('/api')) {
      if (status === 400 && (err as { type?: string })?.type === 'entity.parse.failed') {
        res.status(400).json({ success: false, error: 'Invalid JSON request body.', message: 'Invalid JSON request body.' });
        return;
      }
      const formatted = formatAuthServerError(err, 'Unexpected server error.');
      res.status(status >= 400 && status < 600 ? status : formatted.status).json({
        success: false,
        error: formatted.message,
        message: formatted.message,
      });
      return;
    }
    next(err);
  });

  return app;
}

