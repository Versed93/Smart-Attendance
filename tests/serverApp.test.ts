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

  it('keeps QR tokens valid across the 15s rotation / 60s grace window and grants 10m form completion time', async () => {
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
    expect(tokenRes.body.ttlMs).toBe(60000);
    const sig = String(tokenRes.body.qrToken);

    // At +45s (past the 15s visual rotation, inside 60s server grace window), verification succeeds
    vi.setSystemTime(baseTime + 45000);
    const validRes = await request(app)
      .post('/api/qr/verify')
      .send({ sig, deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(validRes.status).toBe(200);
    expect(validRes.body.success).toBe(true);
    expect(validRes.body.checkinToken).toBeTruthy();

    // Grant-protected Student ID lookup auto-fills registered student's name
    const unauthLookup = await request(app)
      .post('/api/student/lookup-id')
      .send({ studentId: 'BCS2301001', deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(unauthLookup.status).toBe(401);

    const wrongDeviceLookup = await request(app)
      .post('/api/student/lookup-id')
      .send({
        checkinToken: String(validRes.body.checkinToken),
        deviceNonce: 'other-device-nonce-999999999999',
        studentId: 'BCS2301001',
      });
    expect(wrongDeviceLookup.status).toBe(403);

    const validLookup = await request(app)
      .post('/api/student/lookup-id')
      .send({
        checkinToken: String(validRes.body.checkinToken),
        deviceNonce: 'device-nonce-abcdef1234567890',
        studentId: 'bcs 2301001',
      });
    expect(validLookup.status).toBe(200);
    expect(validLookup.body).toEqual({
      success: true,
      found: true,
      studentId: 'BCS2301001',
      name: 'ALICE TAN',
    });

    const unknownLookup = await request(app)
      .post('/api/student/lookup-id')
      .send({
        checkinToken: String(validRes.body.checkinToken),
        deviceNonce: 'device-nonce-abcdef1234567890',
        studentId: 'BCS9999999',
      });
    expect(unknownLookup.status).toBe(200);
    expect(unknownLookup.body).toEqual({ success: true, found: false });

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

    // At +61s, unscanned QR token expires
    vi.setSystemTime(baseTime + 61000);
    const expiredRes = await request(app)
      .post('/api/qr/verify')
      .send({ sig, deviceNonce: 'device-nonce-abcdef1234567890' });
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.body.code).toBe('QR_EXPIRED');

    // However, the already-verified student still has plenty of time (5 minutes later) to finish filling the form
    vi.setSystemTime(baseTime + 45000 + 5 * 60 * 1000);
    const slowStudentSubmit = await request(app)
      .post('/api/student/checkin')
      .send({
        name: 'ALICE TAN',
        studentId: 'BCS2301001',
        checkinToken: String(validRes.body.checkinToken),
        deviceNonce: 'device-nonce-abcdef1234567890',
      });
    expect(slowStudentSubmit.status).toBe(200);
    expect(slowStudentSubmit.body.success).toBe(true);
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

  it('supports large-class shared campus Wi-Fi NAT bursts while throttling abusive single devices', async () => {
    const app = createApiApp();
    const { cookieHeader } = await setupAdminAndGetCookie(app);

    const qrRes = await request(app)
      .post('/api/qr/token')
      .set('Cookie', cookieHeader)
      .set('X-Requested-With', 'SmartAttendance')
      .send({ courseName: 'CS101 SOFTWARE ENGINEERING', week: 'W1', requirePin: false });
    const sig = String(qrRes.body.qrToken);

    // 320 distinct students behind the same campus NAT IP should all verify smoothly
    for (let i = 0; i < 320; i++) {
      const res = await request(app)
        .post('/api/qr/verify')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ sig, deviceNonce: `campus-student-device-${String(i).padStart(4, '0')}` });
      expect(res.status).toBe(200);
    }

    // One abusive device spamming > 60 scans/min gets throttled
    const spamNonce = 'abusive-spam-device-00000001';
    for (let i = 0; i < 60; i++) {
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

  it('enforces RBAC course isolation, admin-only config routes, and secret scrubbing', async () => {
    const app = createApiApp();
    const { cookieHeader: adminCookie } = await setupAdminAndGetCookie(app);

    // Seed two lecturers and separate courses
    const lectSignup1 = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'lect_a', email: 'lect_a@uts.edu.my', password: 'StrongPassword!123' });
    expect(lectSignup1.status).toBe(200);

    const lectSignup2 = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'lect_b', email: 'lect_b@uts.edu.my', password: 'StrongPassword!123' });
    expect(lectSignup2.status).toBe(200);

    // Admin inspects pending users, approves lect_a and lect_b, gets returned PINs (no email provider in mock)
    const adminSync = await request(app)
      .get('/api/dashboard/sync')
      .set('Cookie', adminCookie);
    expect(adminSync.status).toBe(200);
    const users = adminSync.body.users as Array<{ id: string; username: string }>;
    const lectA = users.find((u) => u.username === 'lect_a')!;
    const lectB = users.find((u) => u.username === 'lect_b')!;

    const approveA = await request(app)
      .post(`/api/admin/users/${lectA.id}/activate`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({});
    expect(approveA.status).toBe(200);
    const pinA = String(approveA.body.pin);

    const approveB = await request(app)
      .post(`/api/admin/users/${lectB.id}/activate`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({});
    expect(approveB.status).toBe(200);
    const pinB = String(approveB.body.pin);

    // Lecturers activate with PIN and sign in
    const actA = await request(app)
      .post('/api/auth/activate')
      .send({ usernameOrEmail: 'lect_a', pin: pinA });
    expect(actA.status).toBe(200);

    const actB = await request(app)
      .post('/api/auth/activate')
      .send({ usernameOrEmail: 'lect_b', pin: pinB });
    expect(actB.status).toBe(200);

    const loginA = await request(app)
      .post('/api/auth/login')
      .send({ usernameOrEmail: 'lect_a', password: 'StrongPassword!123' });
    expect(loginA.status).toBe(200);
    const tokenA = String(loginA.body.token);

    const loginB = await request(app)
      .post('/api/auth/login')
      .send({ usernameOrEmail: 'lect_b', password: 'StrongPassword!123' });
    expect(loginB.status).toBe(200);
    const tokenB = String(loginB.body.token);

    // Each lecturer creates their own course
    const createCourseA = await request(app)
      .post('/api/courses')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ courseName: 'MATH201 CALCULUS', selectedWeek: 'W1', students: [{ id: 'S1001', name: 'ZACK' }] });
    expect(createCourseA.status).toBe(200);
    const courseAId = String(createCourseA.body.course.id);

    const createCourseB = await request(app)
      .post('/api/courses')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ courseName: 'PHYS202 OPTICS', selectedWeek: 'W1', students: [{ id: 'S2002', name: 'NORA' }] });
    expect(createCourseB.status).toBe(200);
    const courseBId = String(createCourseB.body.course.id);

    // Lecturer A must NOT access Lecturer B's course roster, QR issuance, or admin config
    const crossRoster = await request(app)
      .get(`/api/student/roster?courseId=${encodeURIComponent(courseBId)}&course=PHYS202%20OPTICS`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(crossRoster.status).toBe(403);

    const crossQr = await request(app)
      .post('/api/qr/token')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ courseName: 'PHYS202 OPTICS', courseId: courseBId, week: 'W1' });
    expect(crossQr.status).toBe(403);

    const lectAdminConfig = await request(app)
      .patch('/api/admin/config')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ integrationType: 'airtable' });
    expect(lectAdminConfig.status).toBe(403);

    // Lecturer A sync should only include courseA (not courseB) and must omit admin secrets
    const syncA = await request(app)
      .get('/api/dashboard/sync')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(syncA.status).toBe(200);
    const visibleIds = (syncA.body.courses as Array<{ id: string }>).map((c) => c.id);
    expect(visibleIds).toContain(courseAId);
    expect(visibleIds).not.toContain(courseBId);
    expect(syncA.body.config.scriptSecret).toBe('');
    expect(syncA.body.config.databaseUrl).toBe('');
    expect(syncA.body.config.adminEmail).toBe('');
  });

  it('rejects invalid manual attendance statuses and revokes sessions when admin resets user password', async () => {
    const app = createApiApp();
    const { cookieHeader: adminCookie } = await setupAdminAndGetCookie(app);

    await request(app)
      .post('/api/auth/signup')
      .send({ username: 'lect_c', email: 'lect_c@uts.edu.my', password: 'StrongPassword!123' });

    const syncRes = await request(app).get('/api/dashboard/sync').set('Cookie', adminCookie);
    const lectC = (syncRes.body.users as Array<{ id: string; username: string }>).find((u) => u.username === 'lect_c')!;

    const approveC = await request(app)
      .post(`/api/admin/users/${lectC.id}/activate`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({});
    expect(approveC.status).toBe(200);
    const actC = await request(app).post('/api/auth/activate').send({ usernameOrEmail: 'lect_c', pin: String(approveC.body.pin) });
    expect(actC.status).toBe(200);

    const loginC = await request(app)
      .post('/api/auth/login')
      .send({ usernameOrEmail: 'lect_c', password: 'StrongPassword!123' });
    expect(loginC.status).toBe(200);
    const tokenC = String(loginC.body.token);

    // Create course owned by lect_c
    const courseRes = await request(app)
      .post('/api/courses')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ courseName: 'BIO101 GENETICS', selectedWeek: 'W1', students: [{ id: 'B101', name: 'MAYA' }] });
    expect(courseRes.status).toBe(200);

    // Invalid attendance status code rejected
    const badStatus = await request(app)
      .post('/api/attendance/manual')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({
        name: 'MAYA',
        studentId: 'B101',
        status: 'HACKED',
        courseName: 'BIO101 GENETICS',
        courseId: courseRes.body.course.id,
        week: 'W1',
      });
    expect(badStatus.status).toBe(400);

    // Admin password reset enforces strong password & revokes old tokenC
    const weakReset = await request(app)
      .post(`/api/admin/users/${lectC.id}/reset-password`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({ newPassword: '1234' });
    expect(weakReset.status).toBe(400);

    const strongReset = await request(app)
      .post(`/api/admin/users/${lectC.id}/reset-password`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({ newPassword: 'NewStrongPassword!456' });
    expect(strongReset.status).toBe(200);

    const oldTokenCheck = await request(app)
      .get('/api/dashboard/sync')
      .set('Authorization', `Bearer ${tokenC}`);
    expect(oldTokenCheck.status).toBe(401);
  });

  it('routes student and lecturer support inquiries into Admin Inbox and notifies authenticated senders on reply', async () => {
    const app = createApiApp();
    const { cookieHeader: adminCookie } = await setupAdminAndGetCookie(app);

    // Create & activate an ordinary lecturer to verify RBAC isolation + reply notifications
    await request(app)
      .post('/api/auth/signup')
      .send({ username: 'lect_support', email: 'lect_support@uts.edu.my', password: 'StrongPassword!123' });

    const initialAdminSync = await request(app).get('/api/dashboard/sync').set('Cookie', adminCookie);
    const lectSupport = (initialAdminSync.body.users as Array<{ id: string; username: string }>).find(
      (u) => u.username === 'lect_support'
    )!;

    const approveRes = await request(app)
      .post(`/api/admin/users/${lectSupport.id}/activate`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({});
    await request(app)
      .post('/api/auth/activate')
      .send({ usernameOrEmail: 'lect_support', pin: String(approveRes.body.pin) });
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ usernameOrEmail: 'lect_support', password: 'StrongPassword!123' });
    const lectToken = String(loginRes.body.token);

    // 1. Public student submits inquiry without logging in
    const studentSubmit = await request(app)
      .post('/api/support/inquiries')
      .send({
        senderName: 'ALICE TAN',
        senderContact: 'BCS2301001',
        senderRole: 'student',
        category: 'qr_attendance',
        subject: 'Cannot scan classroom QR',
        message: 'Camera says code expired when entering room.',
      });
    expect(studentSubmit.status).toBe(200);
    expect(studentSubmit.body.success).toBe(true);
    expect(String(studentSubmit.body.inquiry?.referenceCode || '')).toMatch(/^SUP-/);

    // 2. Authenticated lecturer submits inquiry (links senderUserId automatically)
    const lectSubmit = await request(app)
      .post('/api/support/inquiries')
      .set('Authorization', `Bearer ${lectToken}`)
      .send({
        senderName: 'lect_support',
        senderContact: 'lect_support@uts.edu.my',
        senderRole: 'lecturer',
        category: 'technical',
        subject: 'Need sheet ownership review',
        message: 'Please review CS202 spreadsheet mapping.',
      });
    expect(lectSubmit.status).toBe(200);
    const lectInquiryId = String(lectSubmit.body.inquiry?.id || '');
    expect(lectInquiryId).toBeTruthy();

    // 3. Non-admin lecturer sync must NOT expose other users' Admin Inbox inquiries
    const lectSyncBefore = await request(app)
      .get('/api/dashboard/sync')
      .set('Authorization', `Bearer ${lectToken}`);
    expect(lectSyncBefore.status).toBe(200);
    expect(lectSyncBefore.body.supportInquiries).toEqual([]);

    // Non-admin cannot modify Admin Inbox
    const nonAdminPatch = await request(app)
      .patch(`/api/admin/support-inquiries/${lectInquiryId}`)
      .set('Authorization', `Bearer ${lectToken}`)
      .send({ status: 'resolved' });
    expect(nonAdminPatch.status).toBe(403);

    // 4. Admin sees both inquiries in /api/dashboard/sync and replies to the lecturer inquiry
    const adminSync = await request(app).get('/api/dashboard/sync').set('Cookie', adminCookie);
    expect(adminSync.status).toBe(200);
    const inbox = adminSync.body.supportInquiries as Array<{ id: string; subject: string; status: string }>;
    expect(inbox.length).toBe(2);

    const replyRes = await request(app)
      .patch(`/api/admin/support-inquiries/${lectInquiryId}`)
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance')
      .send({
        read: true,
        status: 'resolved',
        adminReply: 'Updated your sheet ownership in Admin Control.',
      });
    expect(replyRes.status).toBe(200);
    expect(replyRes.body.inquiry.status).toBe('resolved');
    expect(replyRes.body.inquiry.adminReply).toBe('Updated your sheet ownership in Admin Control.');

    // Lecturer receives an in-app 'support_reply' notification on sync
    const lectSyncAfter = await request(app)
      .get('/api/dashboard/sync')
      .set('Authorization', `Bearer ${lectToken}`);
    expect(lectSyncAfter.status).toBe(200);
    const notifs = lectSyncAfter.body.userNotifications as Array<{ type: string; message: string }>;
    expect(notifs.some((n) => n.type === 'support_reply' && n.message.includes('Updated your sheet ownership'))).toBe(
      true
    );

    // 5. Admin clears resolved inquiries (leaves open student inquiry)
    const clearResolved = await request(app)
      .delete('/api/admin/support-inquiries?scope=resolved')
      .set('Cookie', adminCookie)
      .set('X-Requested-With', 'SmartAttendance');
    expect(clearResolved.status).toBe(200);

    const adminSyncAfterClear = await request(app).get('/api/dashboard/sync').set('Cookie', adminCookie);
    const remaining = adminSyncAfterClear.body.supportInquiries as Array<{ senderName: string; status: string }>;
    expect(remaining.length).toBe(1);
    expect(remaining[0].senderName).toBe('ALICE TAN');
    expect(remaining[0].status).toBe('open');
  });
});

