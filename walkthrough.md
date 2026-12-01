# Security Summary

**Reviewed Files**: 9 (`serverApp.ts`, `App.tsx`, `components/StudentView.tsx`, `components/TeacherView.tsx`, `components/CloudIntegrationSettings.tsx`, `components/ClassroomDisplay.tsx`, `components/LoginView.tsx`, `utils/classroomWindow.ts`, `.env.example`)
**Issues Resolved**: 13

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Hardcoded Default Credentials & Fallback URL | `serverApp.ts`, `components/LoginView.tsx`, `App.tsx` | 50, 967, 2068 | The backend fell back to a hardcoded default admin password and hardcoded Firebase Realtime Database URL when environment variables were absent. | Critical | Fixed | Removed both hardcoded fallbacks. Missing database configuration now fails with an explicit error, and a blank system prompts the first administrator to configure a strong password via `/api/auth/setup-admin`. |
| Unverified Offline QR Bypass & Forged Offline Flags | `components/StudentView.tsx`, `components/TeacherView.tsx`, `serverApp.ts` | 419, 791 | Scanning or crafting a URL with `?offline=true` skipped server-side QR signature validation (`sig`) entirely on the student portal. | Critical | Fixed | Non-demo student scans now always require a server-signed `sig` parameter and validate against `/api/qr/verify`; `offlineMode` is read exclusively from the verified server token payload. |
| Client-Only GPS Geofence Check | `serverApp.ts`, `components/StudentView.tsx` | 3189, 211 | Location proximity was checked only in browser JavaScript, and unbounded browser `accuracy` values allowed distant check-ins to pass. | High | Fixed | Embedded the classroom coordinates and radius inside the signed check-in grant token, required valid `studentLat`/`studentLng` in `/api/student/checkin`, and capped both client and server GPS accuracy allowances at 75 meters. |
| Client-Side Secret Storage & Browser Exposure | `App.tsx`, `components/CloudIntegrationSettings.tsx`, `utils/classroomWindow.ts`, `components/ClassroomDisplay.tsx` | 27, 274, 42, 227 | Bearer auth tokens, student rosters, admin emails, script URLs, Airtable Personal Access Tokens, and live QR tokens/PINs were written to `localStorage`. | High | Fixed | Moved auth tokens exclusively to in-memory React state, purged legacy `localStorage` keys on load, moved Airtable token storage and syncing strictly to the backend, and stripped `qrToken`/`classroomPin` from classroom `localStorage` sync. |
| Missing Server-Side Session Revocation | `serverApp.ts` | 507, 1850 | Signed session tokens stayed accepted until expiration even after sign-out, admin session revocation, user deletion, or password resets. | High | Fixed | Added persistent revocation records in `revoked_sessions/{sid}` and per-user `sessionsRevokedBefore` timestamps verified inside `verifyBearerSession` across all protected, roster, and kiosk endpoints. |
| Apps Script Fail-Open Auth & HTML Injection | `components/CloudIntegrationSettings.tsx` | 103, 197, 285 | Generated Google Apps Script returned `true` when `SCRIPT_SECRET` was unset and concatenated unescaped usernames into `htmlBody` emails. | High | Fixed | Updated `isAuthorizedRequest_` to fail closed with constant-length comparison when `SCRIPT_SECRET` is unset, added `escapeGasHtml_` for email templates, and moved secret checks after JSON parsing. |
| Unauthenticated Roster Data Exposure | `serverApp.ts`, `App.tsx` | 2875, 1370 | Any student check-in grant could download the full class roster (student IDs and full names) from `/api/student/roster` before submitting attendance. | Medium | Fixed | Restricted `/api/student/roster` strictly to authenticated lecturer/admin Bearer sessions (`requireAuth`) and removed client-side roster pre-fetching from non-kiosk student views. |
| Firebase Path Traversal via Unchecked Route IDs | `serverApp.ts` | 105, 176, 3676 | Route parameters and query identifiers were interpolated directly into Firebase REST URLs without validating path characters. | Medium | Fixed | Added `isValidRouteId` and `assertSafeFirebasePath` inside `buildDbUrl` and validated `:id` parameters across user, course, session, and notification routes. |
| Missing Auth Rate Limits & Device Binding / PIN Brute-Force | `serverApp.ts` | 2036, 3031, 3233 | Login, signup, password-reset, and QR endpoints lacked rate limits; omitted `deviceNonce` bypassed device binding; unlimited PIN guesses were allowed per QR grant. | Medium | Fixed | Added sliding-window `authLimiter` and `qrLimiter` middleware, required `deviceNonce` (`QR_DEVICE_REQUIRED`) on `/api/qr/verify` and matching device hashes on check-in, and burned grant nonces after 5 invalid Classroom PIN attempts. |
| Course Access Fallback & Unchecked Status Codes | `serverApp.ts` | 82, 823, 3119 | Lecturers could spoof access to non-existent course names (`matches.length === 0`), and check-in/manual routes accepted arbitrary status strings. | Medium | Fixed | Restricted unmatched course resolution exclusively to admins, forced non-kiosk student check-ins to status `'P'` and canonical `@student.edu.my` emails, and enforced `ALLOWED_ATTENDANCE_STATUSES`. |
| Weak Admin Password Reset & Plaintext PINs | `serverApp.ts`, `components/TeacherView.tsx` | 102, 4371, 5421 | Admin password resets allowed 4-character passwords, and activation PINs were persisted in plaintext inside user records. | Medium | Fixed | Enforced full password complexity checks on both frontend reset modal and `/api/admin/users/:id/reset-password`, hashed activation PINs with `hashActivationPin`, and scrubbed sensitive hashes via `sanitizeUser`. |
| CSV Spreadsheet Formula Injection | `components/TeacherView.tsx` | 1129 | Exported CSV cells wrote raw student names, IDs, course titles, and reasons without neutralizing formula prefixes. | Low | Fixed | Added `escapeCsvCell` to prefix leading `=`, `+`, `-`, `@`, tab, or carriage-return characters with `'` across Matrix, History, and Live CSV exports. |
| Untrusted `publicAppUrl` & Missing Security Headers | `serverApp.ts` | 955, 2021, 5282 | Email links accepted client-supplied `publicAppUrl` values, and API responses lacked baseline security headers. | Low | Fixed | Pinned `sanitizePublicAppUrl` to server-configured `PUBLIC_APP_URL` or request host headers (ignoring body overrides) and added `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy` headers. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Environment Secrets & Keys | `.env.example`, `serverApp.ts` | Sensitive credentials (`FIREBASE_DATABASE_SECRET`, `AUTH_SECRET`, `AIRTABLE_TOKEN`, `APPS_SCRIPT_SECRET`) are loaded server-side from environment variables and never leaked in public config endpoints. |
| Course & Session Isolation | `serverApp.ts` | Every lecturer course read/write checks ownership or shared co-lecturer membership via `resolveCourseAccess` before returning or modifying rosters and attendance logs. |
| QR Replay & Screenshot/Share Defense | `serverApp.ts`, `components/StudentView.tsx` | Short-lived 10-second signed QR tokens exchange for single-use device-bound check-in grants backed by `used_qr_nonces` persistence and client photo/share lockouts. |

---

## PoC Verification

### Unverified Offline QR Bypass
#### Summary
| Field | Value |
|---|---|
| Issue Type | Signature Verification Bypass |
| Impact | Critical |
| Affected File | `components/StudentView.tsx:419` |
| Test Scenario | `https://app.example.com/?t=1760000000000&w=W1&c=CS101&offline=true` (URL crafted with `offline=true` and missing `sig`) |

#### How It Was Fixed
Non-demo student sessions no longer trust the URL's `offline=true` query parameter; all student QR scans must carry a signed `sig` token and pass `/api/qr/verify`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Crafted URL is scanned in `handleScanJoin` (`components/StudentView.tsx:791`) or opened directly at `StudentView` initialization (`components/StudentView.tsx:119`). | `isOfflineScan` initializes to `false` for non-kiosk/non-demo scans; `handleScanJoin` requires `if (t && sig)` and rejects missing `sig`. |
| 2 | Even if opened via query string directly (`t` present, `sig` empty), `checkStatus` (`components/StudentView.tsx:419`) runs `/api/qr/verify` regardless of `offline=true`. | Server receives `{ sig: "", t: ... }` at `serverApp.ts:2977`. |
| 3 | At `serverApp.ts:3001-3008`, `!sig` triggers HTTP `403` (`QR_UNVERIFIED`). | **Handled Safely** — Unverified offline pass cannot be generated or checked in. |

#### Conclusion
**Fix Verified** - Attacker-supplied `offline=true` parameters cannot bypass server QR signature verification or fabricate offline check-in passes.

---

### Server-Side Geofence & Accuracy Spoofing Bypass
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Server-Side Location Enforcement |
| Impact | High |
| Affected File | `serverApp.ts:3189` |
| Test Scenario | Direct `POST /api/student/checkin` with a valid `checkinToken` for a geofenced class, omitting `studentLat`/`studentLng` or sending `studentAccuracy: 5000` from 2 km away. |

#### How It Was Fixed
Classroom geofence coordinates (`geoLat`, `geoLng`, `geoRad`) are embedded inside the HMAC-signed check-in grant (`serverApp.ts:3065-3071`) and enforced on submission (`serverApp.ts:3189-3226`) with accuracy capped at 75 meters on both client and server.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request enters `POST /api/student/checkin` (`serverApp.ts:3090`) and verifies the signed grant (`verifiedGrant`). | Server extracts `verifiedGrant.geoLat`, `geoLng`, and `geoRad` from signed payload. |
| 2 | If `studentLat`/`studentLng` are omitted or invalid (`serverApp.ts:3193-3205`), handler rejects immediately with HTTP `403` (`GPS_REQUIRED`). | Missing coordinates cannot bypass check-in. |
| 3 | If coordinates are 2 km away with `studentAccuracy: 5000` (`serverApp.ts:3206-3225`), `Math.min(5000, 75)` caps accuracy allowance at `75` m; `dist - 75 > 150` returns HTTP `403` (`GPS_OUT_OF_RANGE`). | **Handled Safely** — Distant or forged accuracy submissions are blocked before writing to Firebase. |

#### Conclusion
**Fix Verified** - Location proximity is enforced server-side against signed classroom coordinates with a strict 75-meter accuracy cap.

---

### Hardcoded Default Admin Password & Database Fallback
#### Summary
| Field | Value |
|---|---|
| Issue Type | Default Credentials & Config Fallback |
| Impact | Critical |
| Affected File | `serverApp.ts:50` |
| Test Scenario | Booting a fresh environment without `ADMIN_DEFAULT_PASSWORD` or `FIREBASE_DATABASE_URL`, then attempting `POST /api/auth/login` with hardcoded defaults or calling `POST /api/auth/setup-admin` a second time after initialization. |

#### How It Was Fixed
Removed the hardcoded Firebase URL fallback (`getFirebaseDbUrl` throws if unconfigured) and the default admin password fallback, replacing them with an explicit one-time `/api/auth/setup-admin` flow when no admin credentials exist.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | On a fresh DB, `ensureAdminUserExists` (`serverApp.ts:967`) finds no env password and no DB password, returning `null`; `GET /api/config/public` (`serverApp.ts:2056`) sets `needsAdminSetup: true`. | Legacy default password is never created or accepted. |
| 2 | First admin submits `POST /api/auth/setup-admin` (`serverApp.ts:2068`) which checks `validateSignupPassword(password)` (`serverApp.ts:2077`) and stores PBKDF2-hashed credentials under `app_users/admin`. | Admin account initialized cleanly with strong password. |
| 3 | Any subsequent `POST /api/auth/setup-admin` hits `serverApp.ts:2086-2093`, sees existing `passwordHash`, and rejects with HTTP `409`. | **Handled Safely** — Re-claiming the admin account is blocked once configured. |

#### Conclusion
**Fix Verified** - Default admin credentials and fallback database URLs are eliminated without breaking first-run onboarding.

---

### Revoked Session Replay After Logout or Password Reset
#### Summary
| Field | Value |
|---|---|
| Issue Type | Improper Session Invalidation |
| Impact | High |
| Affected File | `serverApp.ts:1850` |
| Test Scenario | Replaying a captured `Authorization: Bearer <token>` header against `/api/dashboard/sync` or `/api/student/checkin` (Kiosk mode) immediately after `POST /api/auth/logout`, admin session revocation, or password reset. |

#### How It Was Fixed
Session revocations are persisted to `revoked_sessions/{sid}` and `app_users/{uid}.sessionsRevokedBefore`, and every Bearer token check calls `verifyBearerSession` (`serverApp.ts:1850`).

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Logout, admin session revoke (`serverApp.ts:5627`), or password reset writes the revoked `sid` to `revoked_sessions/{sid}` and/or updates `sessionsRevokedBefore` to the current timestamp. | Revocation persists across requests and restarts. |
| 2 | Replayed token arrives at `requireAuth` (`serverApp.ts:1916`) or Kiosk check-in (`serverApp.ts:3108`), both calling `verifyBearerSession`. | Loads user record, `admin_logins/{sid}`, and `isSessionRevoked(sid)` (`serverApp.ts:1866-1870`). |
| 3 | At `serverApp.ts:1887-1900`, `revoked` or `payload.iat < userRecord.sessionsRevokedBefore` returns `errorStatus: 401`. | **Handled Safely** — Revoked sessions are immediately rejected. |

#### Conclusion
**Fix Verified** - Logged-out, revoked, and pre-password-reset tokens cannot be replayed on dashboard or kiosk routes.

---

### Apps Script Fail-Open Auth & Email HTML Injection
#### Summary
| Field | Value |
|---|---|
| Issue Type | Fail-Open Authorization & HTML Injection |
| Impact | High |
| Affected File | `components/CloudIntegrationSettings.tsx:103` |
| Test Scenario | Sending an unauthenticated `POST` to the Google Apps Script web app when `SCRIPT_SECRET` is blank, or sending `SEND_ACTIVATION_EMAIL` with `username: "<img src=x onerror=alert(1)>"`. |

#### How It Was Fixed
Updated the Apps Script template in `components/CloudIntegrationSettings.tsx` to return `false` from `isAuthorizedRequest_` whenever `SCRIPT_SECRET` is empty, parse JSON prior to authorization so body `_secret` or `?key=` can be verified cleanly, and HTML-escape interpolated fields via `escapeGasHtml_`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request hits `doPost(e)` (`components/CloudIntegrationSettings.tsx:285`), which parses `rawBody` safely and passes `(e, data)` to `isAuthorizedRequest_`. | Missing or invalid secret reaches guard before any action executes. |
| 2 | In `isAuthorizedRequest_` (`components/CloudIntegrationSettings.tsx:112`), `if (!expected) return false;` rejects all requests if no secret is set, returning `Unauthorized` JSON. | Fail-open bypass prevented. |
| 3 | For authorized requests with `<img src=x onerror=alert(1)>` in `username`, `escapeGasHtml_(username)` (`components/CloudIntegrationSettings.tsx:103, 324`) converts `<` and `>` to `&lt;` and `&gt;` before assembling `htmlBody`. | **Handled Safely** — Payload renders strictly as plain text in email clients. |

#### Conclusion
**Fix Verified** - Apps Script rejects requests unless a matching secret is configured and neutralizes HTML tags inside notification emails.

---

### CSV Spreadsheet Formula Injection
#### Summary
| Field | Value |
|---|---|
| Issue Type | Formula / CSV Injection |
| Impact | Low |
| Affected File | `components/TeacherView.tsx:1129` |
| Test Scenario | Exporting Matrix, History, or Live attendance CSV containing a student name or absence reason set to `=CMD|' /C calc'!A0` or ` +SUM(1,2)`. |

#### How It Was Fixed
Added `escapeCsvCell` in `handleExportCSV` (`components/TeacherView.tsx:1131-1135`) and wrapped every exported data column so dangerous leading characters (`=`, `+`, `-`, `@`, tab, carriage return) are prefixed with `'`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Lecturer clicks Export CSV (`components/TeacherView.tsx:1129`) with active Matrix, History, or Live tab data containing `=CMD|' /C calc'!A0`. | Value is passed into `escapeCsvCell(value)`. |
| 2 | Pattern `/^[=+\-@\t\r]/` (and `/^[\t\r ]*[=+\-@]/`) matches and prepends `'` (`'=CMD|' /C calc'!A0`), then wraps in quotes and escapes internal `"`. | Output cell becomes `"'=CMD\|' /C calc'!A0"`. |
| 3 | Excel/Sheets parses the exported cell strictly as literal text rather than an active formula. | **Handled Safely** — Formula execution is neutralized across all CSV export modes. |

#### Conclusion
**Fix Verified** - Exported CSV files neutralize spreadsheet formula prefixes across every column and tab.
