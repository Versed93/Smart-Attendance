import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';

type JsonRecord = Record<string, unknown>;

const MOCK_DB_BASE = 'https://mock-test-rtdb.firebaseio.com';

function createMockFirebaseFetch(store: JsonRecord) {
  const getAt = (segments: string[]): unknown => {
    let curr: unknown = store;
    for (const seg of segments) {
      if (!curr || typeof curr !== 'object') return null;
      curr = (curr as JsonRecord)[seg];
    }
    return curr === undefined ? null : structuredClone(curr);
  };

  const putAt = (segments: string[], value: unknown) => {
    if (segments.length === 0) return;
    let curr: JsonRecord = store;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!curr[seg] || typeof curr[seg] !== 'object') {
        curr[seg] = {};
      }
      curr = curr[seg] as JsonRecord;
    }
    const leaf = segments[segments.length - 1];
    if (value === null) {
      delete curr[leaf];
    } else {
      curr[leaf] = structuredClone(value);
    }
  };

  const patchAt = (segments: string[], value: JsonRecord) => {
    let curr: JsonRecord = store;
    for (const seg of segments) {
      if (!curr[seg] || typeof curr[seg] !== 'object') {
        curr[seg] = {};
      }
      curr = curr[seg] as JsonRecord;
    }
    for (const [k, v] of Object.entries(value)) {
      if (v === null) {
        delete curr[k];
      } else {
        curr[k] = structuredClone(v);
      }
    }
  };

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!rawUrl.startsWith(MOCK_DB_BASE)) {
      return new Response(JSON.stringify({ error: `Unexpected fetch in test: ${rawUrl}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const parsed = new URL(rawUrl);
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.json$/i, '');
    const segments = cleanPath ? cleanPath.split('/').map((s) => decodeURIComponent(s)) : [];
    const method = String(init?.method || 'GET').toUpperCase();
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const bodyJson = bodyText ? (JSON.parse(bodyText) as unknown) : null;

    if (method === 'GET') {
      return new Response(JSON.stringify(getAt(segments)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'PUT') {
      putAt(segments, bodyJson);
      return new Response(JSON.stringify(bodyJson), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'PATCH') {
      if (bodyJson && typeof bodyJson === 'object' && !Array.isArray(bodyJson)) {
        patchAt(segments, bodyJson as JsonRecord);
      }
      return new Response(JSON.stringify(bodyJson), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'DELETE') {
      putAt(segments, null);
      return new Response(JSON.stringify(null), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(null, { status: 405 });
  };
}

describe('Smart QR Attendance API Security & Attendance Flows', () => {
  let dbStore: JsonRecord;
  let createApiApp: typeof import('../serverApp.ts').createApiApp;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.FIREBASE_DATABASE_URL = MOCK_DB_BASE;
    process.env.FIREBASE_DATABASE_SECRET = 'mock-db-secret';
    process.env.AUTH_SECRET = 'test-hmac-secret-32-chars-minimum-key';

    dbStore = {
      app_config: {
        integration_type: 'firebase',
        known_students_v2: [
          { id: 'BCS2301001', name: 'ALICE TAN' },
          { id: 'BCS2301002', name: 'BOB LIM' },
        ],
      },
      courses: {
        CS101: {
          id: 'CS101',
          courseName: 'CS101 SOFTWARE ENGINEERING',
          selectedWeek: 'W1',
          ownerId: 'admin',
          createdBy: 'admin',
          sharedWith: [],
          students: [
            { id: 'BCS2301001', name: 'ALICE TAN' },
            { id: 'BCS2301002', name: 'BOB LIM' },
          ],
        },
      },
    };

    vi.stubGlobal('fetch', createMockFirebaseFetch(dbStore));
    const mod = await import('../serverApp.ts');
    createApiApp = mod.createApiApp;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function setupAdminAndGetCookie(app: ReturnType<typeof createApiApp>) {
    const setupRes = await request(app)
      .post('/api/auth/setup-admin')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Requested-With', 'SmartAttendance')
      .send({ email: 'admin@uts.edu.my', password: 'StrongPassword!123' });

    expect(setupRes.status).toBe(200);
    expect(setupRes.body.success).toBe(true);
    const setCookies = setupRes.headers['set-cookie'] as unknown as string[] | undefined;
    expect(Array.isArray(setCookies)).toBe(true);
    const sessionCookie = setCookies!.find((c) => c.startsWith('sa_session='));
    expect(sessionCookie).toBeTruthy();
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('SameSite=None');
    expect(sessionCookie).toContain('Partitioned');

    return {
      cookieHeader: sessionCookie!.split(';')[0],
      bearerToken: String(setupRes.body.token || ''),
    };
  }

  it('supports HttpOnly cookie session restoration, CSRF guard, duplicate setup lock, and logout revocation', async () => {
    const app = createApiApp();

    const pubBefore = await request(app).get('/api/config/public');
    expect(pubBefore.status).toBe(200);
    expect(pubBefore.body.needsAdminSetup).toBe(true);

    const { cookieHeader, bearerToken } = await setupAdminAndGetCookie(app);

    // Duplicate setup-admin must fail with 409
    const secondSetup = await request(app)
      .post('/api/auth/setup-admin')
      .send({ email: 'attacker@example.com', password: 'AnotherPassword!123' });
    expect(secondSetup.status).toBe(409);

    // Cookie-backed GET /api/auth/session restores user without Bearer header
    const restored = await request(app)
      .get('/api/auth/session')
      .set('Cookie', cookieHeader);
    expect(restored.status).toBe(200);
    expect(restored.body.authenticated).toBe(true);
    expect(restored.body.user.username).toBe('admin');

    // Cookie-authenticated mutation without X-Requested-With must be rejected (CSRF protection)
    const csrfBlocked = await request(app)
      .post('/api/qr/token')
      .set('Cookie', cookieHeader)
      .send({ courseName: 'CS101 SOFTWARE ENGINEERING', week: 'W1' });
    expect(csrfBlocked.status).toBe(403);

    // Cookie-authenticated mutation with mismatched Origin must be rejected
    const badOrigin = await request(app)
      .post('/api/qr/token')
      .set('Cookie', cookieHeader)
      .set('X-Requested-With', 'SmartAttendance')
      .set('Host', 'app.example.com')
      .set('Origin', 'https://evil.example.com')
      .send({ courseName: 'CS101 SOFTWARE ENGINEERING', week: 'W1' });
    expect(badOrigin.status).toBe(403);

    // Logout revokes session and clears HttpOnly cookie
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', cookieHeader)
      .set('X-Requested-With', 'SmartAttendance');
    expect(logoutRes.status).toBe(200);
    const clearedCookies = logoutRes.headers['set-cookie'] as unknown as string[] | undefined;
    expect(clearedCookies?.[0]).toContain('Max-Age=0');

    // Replaying revoked Bearer token or cookie must fail with 401
    const replayBearer = await request(app)
      .get('/api/dashboard/sync')
      .set('Authorization', `Bearer ${bearerToken}`);
    expect(replayBearer.status).toBe(401);

    const replaySession = await request(app)
      .get('/api/auth/session')
      .set('Cookie', cookieHeader);
    expect(replaySession.status).toBe(200);
    expect(replaySession.body.authenticated).toBe(false);
  });

  it('keeps QR tokens valid across the 15s rotation / 30s grace window and rejects expired, tampered, or shared tokens', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-01T08:00:00.000Z').getTime();
    vi.setSystemTime(baseTime);

    const app = createApiApp();
    const { cookieHeader } = await setupAdminAndGetCookie(app);

    const tokenRes = await request(app)
      .post('/api/qr/token')
      .set('Cookie', cookieHeader)
      .set('X-Requested-With', 'SmartAttendance')
      .send({
        courseName: 'CS101 SOFTWARE ENGINEERING',
        courseId: 'CS101',
        week: 'W1',
        requirePin: false,
      });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.ttlMs).toBe(30000);
    const sig = String(tokenRes.body.qrToken);

    // At +18s (past the 15s visual rotation, inside 30s server validity), verification succeeds
    vi.setSystemTime(baseTime + 18000);
    const validRes = await request(app)
      .post('/api/qr/verify')
      .send({ sig, deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(validRes.status).toBe(200);
    expect(validRes.body.success).toBe(true);
    expect(validRes.body.checkinToken).toBeTruthy();

    // Tampered signature rejected
    const tamperedRes = await request(app)
      .post('/api/qr/verify')
      .send({ sig: `${sig.slice(0, -4)}XXXX`, deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(tamperedRes.status).toBe(403);
    expect(tamperedRes.body.code).toBe('QR_INVALID');

    // Shared messaging platform blocked
    const sharedRes = await request(app)
      .post('/api/qr/verify')
      .set('Referer', 'https://web.whatsapp.com/')
      .send({ sig, deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(sharedRes.status).toBe(403);
    expect(sharedRes.body.code).toBe('QR_SHARED_PLATFORM_BLOCKED');

    // At +31s, token expires
    vi.setSystemTime(baseTime + 31000);
    const expiredRes = await request(app)
      .post('/api/qr/verify')
      .send({ sig, deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.body.code).toBe('QR_EXPIRED');
  });

  it('enforces server-side GPS geofence, 75m accuracy cap, single-use replay prevention, and PIN lockout', async () => {
    const app = createApiApp();
    const { cookieHeader } = await setupAdminAndGetCookie(app);
    const deviceNonce = 'student-phone-nonce-1234567890';

    const qrRes = await request(app)
      .post('/api/qr/token')
      .set('Cookie', cookieHeader)
      .set('X-Requested-With', 'SmartAttendance')
      .send({
        courseName: 'CS101 SOFTWARE ENGINEERING',
        courseId: 'CS101',
        week: 'W1',
        requirePin: true,
        geoLat: 2.2885,
        geoLng: 111.8315,
        geoRad: 150,
      });
    expect(qrRes.status).toBe(200);
    const classroomPin = String(qrRes.body.pin);
    expect(classroomPin).toMatch(/^\d{4}$/);

    const verifyRes = await request(app)
      .post('/api/qr/verify')
      .send({ sig: qrRes.body.qrToken, deviceNonce });
    expect(verifyRes.status).toBe(200);
    const checkinToken = String(verifyRes.body.checkinToken);

    // 1. Missing GPS coordinates must be rejected
    const missingGps = await request(app)
      .post('/api/student/checkin')
      .send({
        name: 'ALICE TAN',
        studentId: 'BCS2301001',
        checkinToken,
        deviceNonce,
        pin: classroomPin,
      });
    expect(missingGps.status).toBe(403);
    expect(missingGps.body.code).toBe('GPS_REQUIRED');

    // 2. Spoofed huge GPS accuracy from ~2km away must still be rejected (accuracy capped at 75m)
    const outOfRange = await request(app)
      .post('/api/student/checkin')
      .send({
        name: 'ALICE TAN',
        studentId: 'BCS2301001',
        checkinToken,
        deviceNonce,
        pin: classroomPin,
        studentLat: 2.3065,
        studentLng: 111.8315,
        studentAccuracy: 5000,
      });
    expect(outOfRange.status).toBe(403);
    expect(outOfRange.body.code).toBe('GPS_OUT_OF_RANGE');

    // 3. Valid in-radius check-in succeeds
    const validCheckin = await request(app)
      .post('/api/student/checkin')
      .send({
        name: 'ALICE TAN',
        studentId: 'BCS2301001',
        checkinToken,
        deviceNonce,
        pin: classroomPin,
        studentLat: 2.2886,
        studentLng: 111.8316,
        studentAccuracy: 20,
      });
    expect(validCheckin.status).toBe(200);
    expect(validCheckin.body.success).toBe(true);

    // 4. Reusing the same checkinToken for another student is blocked
    const replayCheckin = await request(app)
      .post('/api/student/checkin')
      .send({
        name: 'BOB LIM',
        studentId: 'BCS2301002',
        checkinToken,
        deviceNonce,
        pin: classroomPin,
        studentLat: 2.2886,
        studentLng: 111.8316,
        studentAccuracy: 20,
      });
    expect(replayCheckin.status).toBe(409);
    expect(replayCheckin.body.code).toBe('QR_ALREADY_USED');

    // 5. Five wrong Classroom PIN attempts burn the grant
    const verifyRes2 = await request(app)
      .post('/api/qr/verify')
      .send({ sig: qrRes.body.qrToken, deviceNonce: 'student-phone-nonce-2234567890' });
    const checkinToken2 = String(verifyRes2.body.checkinToken);
    const wrongPin = classroomPin === '0000' ? '9999' : '0000';

    for (let attempt = 1; attempt <= 4; attempt++) {
      const badPin = await request(app)
        .post('/api/student/checkin')
        .send({
          name: 'BOB LIM',
          studentId: 'BCS2301002',
          checkinToken: checkinToken2,
          deviceNonce: 'student-phone-nonce-2234567890',
          pin: wrongPin,
          studentLat: 2.2886,
          studentLng: 111.8316,
          studentAccuracy: 20,
        });
      expect(badPin.status).toBe(403);
      expect(badPin.body.code).toBe('INVALID_PIN');
    }

    const fifthBadPin = await request(app)
      .post('/api/student/checkin')
      .send({
        name: 'BOB LIM',
        studentId: 'BCS2301002',
        checkinToken: checkinToken2,
        deviceNonce: 'student-phone-nonce-2234567890',
        pin: wrongPin,
        studentLat: 2.2886,
        studentLng: 111.8316,
        studentAccuracy: 20,
      });
    expect(fifthBadPin.status).toBe(429);
    expect(fifthBadPin.body.code).toBe('GRANT_EXPIRED');
  });

  it('supports shared campus Wi-Fi NAT bursts while throttling abusive single devices', async () => {
    const app = createApiApp();
    const { cookieHeader } = await setupAdminAndGetCookie(app);

    const qrRes = await request(app)
      .post('/api/qr/token')
      .set('Cookie', cookieHeader)
      .set('X-Requested-With', 'SmartAttendance')
      .send({ courseName: 'CS101 SOFTWARE ENGINEERING', week: 'W1', requirePin: false });
    const sig = String(qrRes.body.qrToken);

    // 140 distinct students behind the same campus NAT IP should all succeed
    for (let i = 0; i < 140; i++) {
      const res = await request(app)
        .post('/api/qr/verify')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ sig, deviceNonce: `campus-student-device-${String(i).padStart(4, '0')}` });
      expect(res.status).toBe(200);
    }

    // One abusive device spamming > 25 scans/min gets throttled
    const spamNonce = 'abusive-spam-device-00000001';
    for (let i = 0; i < 25; i++) {
      const okRes = await request(app)
        .post('/api/qr/verify')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ sig, deviceNonce: spamNonce });
      expect(okRes.status).toBe(200);
    }
    const throttled = await request(app)
      .post('/api/qr/verify')
      .set('X-Forwarded-For', '203.0.113.10')
      .send({ sig, deviceNonce: spamNonce });
    expect(throttled.status).toBe(429);
    expect(throttled.body.code).toBe('RATE_LIMITED');
  });
});
