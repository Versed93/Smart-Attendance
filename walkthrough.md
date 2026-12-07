# Security Summary

**Reviewed Files**: 10 (`serverApp.ts`, `App.tsx`, `types.ts`, `components/StudentView.tsx`, `components/TeacherView.tsx`, `components/CloudIntegrationSettings.tsx`, `components/ClassroomDisplay.tsx`, `components/LoginView.tsx`, `utils/classroomWindow.ts`, `.env.example`)
**Issues Resolved**: 18

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Hardcoded Default Credentials & Fallback URL | `serverApp.ts`, `components/LoginView.tsx`, `App.tsx` | 50, 967, 2068 | The backend fell back to a hardcoded default admin password and hardcoded Firebase Realtime Database URL when environment variables were absent. | Critical | Fixed | Removed both hardcoded fallbacks. Missing database configuration now fails with an explicit error, and a blank system prompts the first administrator to configure a strong password via `/api/auth/setup-admin`. |
| Unverified Offline QR Bypass & Forged Offline Flags | `components/StudentView.tsx`, `components/TeacherView.tsx`, `serverApp.ts` | 419, 791 | Scanning or crafting a URL with `?offline=true` skipped server-side QR signature validation (`sig`) entirely on the student portal. | Critical | Fixed | Non-demo student scans now always require a server-signed `sig` parameter and validate against `/api/qr/verify`; `offlineMode` is read exclusively from the verified server token payload. |
| Client-Only GPS Geofence Check | `serverApp.ts`, `components/StudentView.tsx` | 3189, 211 | Location proximity was checked only in browser JavaScript, and unbounded browser `accuracy` values allowed distant check-ins to pass. | High | Fixed | Embedded the classroom coordinates and radius inside the signed check-in grant token, required valid `studentLat`/`studentLng` in `/api/student/checkin`, and capped both client and server GPS accuracy allowances at 75 meters. |
| Client-Side Secret Storage & Browser Exposure | `App.tsx`, `components/CloudIntegrationSettings.tsx`, `utils/classroomWindow.ts`, `components/ClassroomDisplay.tsx` | 27, 274, 42, 227 | Bearer auth tokens, student rosters, admin emails, script URLs, Airtable Personal Access Tokens, and live QR tokens/PINs were written to `localStorage`. | High | Fixed | Moved auth tokens exclusively to in-memory React state, purged legacy `localStorage` keys on load, moved Airtable token storage and syncing strictly to the backend, and stripped `qrToken`/`classroomPin` from classroom `localStorage` sync. |
| Missing Server-Side Session Revocation | `serverApp.ts` | 507, 1850 | Signed session tokens stayed accepted until expiration even after sign-out, admin session revocation, user deletion, or password resets. | High | Fixed | Added persistent revocation records in `revoked_sessions/{sid}` and per-user `sessionsRevokedBefore` timestamps verified inside `verifyBearerSession` across all protected, roster, and kiosk endpoints. |
| Apps Script Fail-Open Auth & HTML Injection | `components/CloudIntegrationSettings.tsx` | 103, 197, 285 | Generated Google Apps Script returned `true` when `SCRIPT_SECRET` was unset and concatenated unescaped usernames into `htmlBody` emails. | High | Fixed | Updated `isAuthorizedRequest_` to fail closed with constant-length comparison when `SCRIPT_SECRET` is unset, added `escapeGasHtml_` for email templates, and moved secret checks after JSON parsing. |
| Cross-Course QR Grant `courseId` Spoofing | `serverApp.ts` | 3210, 3254, 3531 | General Session QR grants with an empty `courseId` fell back to client-supplied `req.body.courseId` in `/api/student/lookup-id` and `/api/student/checkin`, allowing a student to probe or submit into another lecturer's subject. | High | Fixed | Bound `courseName`, `courseId`, and `week` strictly to the signed QR grant payload without falling back to request body values, and pinned `/api/qr/token` `courseId` to `access.course?.id || ''`. |
| Shared Subject Name Roster & History Bleed | `serverApp.ts` | 2080, 3108, 3736 | When two lecturers created subjects with the same name, name-only roster lookups and legacy `courseId`-less history reads/deletes could resolve or affect the other lecturer's course or sheet tab. | High | Fixed | Resolved authenticated roster/lookup requests through `access.course.id`, skipped shared sheet-tab lookups when another course owns the name without a sheet mapping, and excluded shared-name records missing `courseId` from lecturer history reads/deletes. |
| Bulk & Remove `courseId` Record Injection | `serverApp.ts`, `serverApp.ts` | 5034, 4212 | Bulk attendance updates and student removals validated only `rec.courseName` without `rec.courseId` and persisted raw record objects, while course creation/update accepted un-normalized student entries. | High | Fixed | Enforced per-record `resolveCourseAccess` checks including `courseId`, bound persisted records to the authorized course ID with normalized fields, and normalized `students` arrays in `POST /api/courses` and `PUT /api/courses/:id`. |
| Student ↔ Lecturer Bounce-Back & Kiosk Storage Trace | `App.tsx`, `components/StudentView.tsx` | 109, 303, 150 | Initial QR URL parameters remained in memory when switching from Student to Lecturer/Kiosk Mode, logout left classroom/scan-date keys behind, and Kiosk Mode wrote student history entries to `localStorage`. | Medium | Fixed | Cleared scanned initial QR params via `clearInitialQrParams` on sign-in, Kiosk entry, Lecturer switch, and logout; purged classroom and scan-date storage plus broadcast close events on logout; and disabled `localStorage` student history reads/writes in Kiosk Mode. |
| Unauthenticated Roster Data Exposure | `serverApp.ts`, `App.tsx` | 2875, 1370 | Any student check-in grant could download the full class roster (student IDs and full names) from `/api/student/roster` before submitting attendance. | Medium | Fixed | Restricted `/api/student/roster` strictly to authenticated lecturer/admin Bearer sessions (`requireAuth`) and removed client-side roster pre-fetching from non-kiosk student views. |
| Firebase Path Traversal via Unchecked Route IDs | `serverApp.ts` | 105, 176, 3676 | Route parameters and query identifiers were interpolated directly into Firebase REST URLs without validating path characters. | Medium | Fixed | Added `isValidRouteId` and `assertSafeFirebasePath` inside `buildDbUrl` and validated `:id` parameters across user, course, session, and notification routes. |
| Missing Auth Rate Limits & Device Binding / PIN Brute-Force | `serverApp.ts` | 2036, 3031, 3233 | Login, signup, password-reset, and QR endpoints lacked rate limits; omitted `deviceNonce` bypassed device binding; unlimited PIN guesses were allowed per QR grant. | Medium | Fixed | Added sliding-window `authLimiter` and `qrLimiter` middleware, required `deviceNonce` (`QR_DEVICE_REQUIRED`) on `/api/qr/verify` and matching device hashes on check-in, and burned grant nonces after 5 invalid Classroom PIN attempts. |
| Course Access Fallback & Unchecked Status Codes | `serverApp.ts` | 82, 823, 3119 | Lecturers could spoof access to non-existent course names (`matches.length === 0`), and check-in/manual routes accepted arbitrary status strings. | Medium | Fixed | Restricted unmatched course resolution exclusively to admins, forced non-kiosk student check-ins to status `'P'` and canonical `@student.edu.my` emails, and enforced `ALLOWED_ATTENDANCE_STATUSES`. |
| Weak Admin Password Reset & Plaintext PINs | `serverApp.ts`, `components/TeacherView.tsx` | 102, 4371, 5421 | Admin password resets allowed 4-character passwords, and activation PINs were persisted in plaintext inside user records. | Medium | Fixed | Enforced full password complexity checks on both frontend reset modal and `/api/admin/users/:id/reset-password`, hashed activation PINs with `hashActivationPin`, and scrubbed sensitive hashes via `sanitizeUser`. |
| CSV Spreadsheet Formula Injection | `components/TeacherView.tsx` | 1129 | Exported CSV cells wrote raw student names, IDs, course titles, and reasons without neutralizing formula prefixes. | Low | Fixed | Added `escapeCsvCell` to prefix leading `=`, `+`, `-`, `@`, tab, or carriage-return characters with `'` across Matrix, History, and Live CSV exports. |
| Untrusted `publicAppUrl` & Missing Security Headers | `serverApp.ts` | 955, 2021, 5282 | Email links accepted client-supplied `publicAppUrl` values, and API responses lacked baseline security headers. | Low | Fixed | Pinned `sanitizePublicAppUrl` to server-configured `PUBLIC_APP_URL` or request host headers (ignoring body overrides) and added `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy` headers. |
| Backend-Only Keys/URLs, Row-Level `ownerId`, & Per-User Scoping | `serverApp.ts`, `types.ts`, `App.tsx`, `components/CloudIntegrationSettings.tsx` | 44, 307, 462, 3723, 3865 | `serverApp.ts` still checked `VITE_FIREBASE_DATABASE_*` fallback env vars and a hardcoded fallback Apps Script URL, returned the backend database URL inside `/api/dashboard/sync`, omitted `ownerId` on several database collections (`app_users`, `admin_logins`, attendance rows, nonces, revoked sessions, notifications, inquiries, preferences, pins), and exposed other lecturers' sheet-tab usernames in conflict metadata. | High | Fixed | Removed `VITE_*` and hardcoded script URL fallbacks, suppressed raw `databaseUrl` from `/api/dashboard/sync` in favor of a `firebaseConfigured` display flag, stamped `ownerId` onto every row written across all Firebase collections, verified session ownership inside `verifySessionTokenWithRecord`, and filtered `dashboard/sync`, `attendance/live`, `queue`, `history`, `sheet-tabs`, and `check-tab-ownership` strictly by logged-in identity and course access. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Environment Secrets & Keys | `.env.example`, `serverApp.ts` | Sensitive credentials (`FIREBASE_DATABASE_SECRET`, `AUTH_SECRET`, `AIRTABLE_TOKEN`, `APPS_SCRIPT_SECRET`) are loaded server-side from environment variables and never leaked in public config endpoints. |
| Course & Session Isolation | `serverApp.ts` | Every lecturer course read/write checks ownership or shared co-lecturer membership via `resolveCourseAccess` (including per-record `courseId`) before returning or modifying rosters, attendance logs, or history. |
| Bounce-Back & Kiosk State Hygiene | `App.tsx`, `components/StudentView.tsx` | Switching between Student, Kiosk, and Lecturer views scrubs initial QR parameters from state and the address bar, skips student `localStorage` history in Kiosk Mode, and clears session/classroom storage on logout. |
| QR Replay & Screenshot/Share Defense | `serverApp.ts`, `components/StudentView.tsx` | Short-lived 15-second signed QR tokens (with 60-second grace) exchange for single-use 10-minute device-bound check-in grants backed by `used_qr_nonces` persistence and client photo/share lockouts. |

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

---

### Cross-Course QR Grant `courseId` Spoofing
#### Summary
| Field | Value |
|---|---|
| Issue Type | Token Claim Override / Cross-Subject Probing |
| Impact | High |
| Affected File | `serverApp.ts:3227, 3531` |
| Test Scenario | Verifying a signed `General Session` QR token (whose grant has `courseId: ""`) and sending `{ courseId: "<other_lecturer_course_id>", courseName: "DATA STRUCTURES", studentId: "DS202" }` to `POST /api/student/lookup-id` and `POST /api/student/checkin`. |

#### How It Was Fixed
Removed client body fallbacks when reading `courseName`, `courseId`, and `week` from `verifiedGrant` so a General Session grant stays strictly bound to `General Session` and cannot probe or write into another lecturer's subject by ID.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request reaches `POST /api/student/lookup-id` (`serverApp.ts:3132`) or `POST /api/student/checkin` (`serverApp.ts:3452`) with a valid `General Session` `checkinToken`. | Server verifies grant signature and device binding. |
| 2 | Handler sets `lookupCourseId = verifiedGrant.courseId \|\| ''` (`serverApp.ts:3228`) and `courseId = verifiedGrant.courseId \|\| ''` (`serverApp.ts:3552`). | Client-supplied `req.body.courseId` is discarded completely. |
| 3 | Roster lookup and check-in execute only against `General Session` (`DS202` is not registered there). | **Handled Safely** — Lookup returns `{ found: false }` and check-in returns HTTP `403`. |

#### Conclusion
**Fix Verified** - Students cannot repurpose a General Session QR grant to enumerate or check into private lecturer subjects.

---

### Shared Subject Name Roster, History & Bulk `courseId` Isolation
#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-Tenant Data Exposure & Modification |
| Impact | High |
| Affected File | `serverApp.ts:2080, 3108, 3736, 5034` |
| Test Scenario | Two lecturers create separate subjects named `"DATA STRUCTURES"`; Lecturer A requests `/api/student/roster?course=DATA%20STRUCTURES`, queries `/api/dashboard/sync` when legacy `courseId`-less history exists, or sends `POST /api/attendance/bulk` containing Lecturer B's `courseId` inside `records[0].courseId`. |

#### How It Was Fixed
Pinned authenticated roster/lookup calls to `access.course.id`, bypassed shared sheet-tab lookups when another course owns the same name, excluded ambiguous `courseId`-less history records from lecturer sync and delete routes, and enforced per-record `resolveCourseAccess` (including `rec.courseId`) on bulk/remove mutations.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Lecturer A requests `/api/student/roster?course=DATA%20STRUCTURES` (`serverApp.ts:3108`). | `resolveCourseAccess` resolves Lecturer A's own `access.course.id` and passes it into `resolveRosterForCourse` (`serverApp.ts:2080`), returning only Lecturer A's roster. |
| 2 | Lecturer A calls `/api/dashboard/sync` (`serverApp.ts:3736`) or `/api/history/item` (`serverApp.ts:5371`). | `otherCourseNames` marks `"DATA STRUCTURES"` as shared across owners, blocking legacy `courseId`-less read/delete access (HTTP `403` on delete). |
| 3 | Lecturer A sends `records[0].courseId = courseTwoId` to `POST /api/attendance/bulk` (`serverApp.ts:5034`). | Per-record loop checks `resolveCourseAccess({ courseId: r.courseId, ... })` (`serverApp.ts:5070`) and rejects immediately with HTTP `403`. |

#### Conclusion
**Fix Verified** - Sharing a subject name never leaks rosters, syncs shared-name history across accounts, or allows cross-course bulk/remove writes.

---

### Student ↔ Lecturer Bounce-Back & Kiosk Storage Hygiene
#### Summary
| Field | Value |
|---|---|
| Issue Type | Stale URL Session Bleed & Kiosk Local Storage Exposure |
| Impact | Medium |
| Affected File | `App.tsx:109, 303, 2292`, `components/StudentView.tsx:150, 686` |
| Test Scenario | Opening a scanned QR URL (`?t=...&sig=...&lat=...`), switching to Teacher Login and signing in, then launching Kiosk Mode (`handleEnterKiosk`) and checking students in on a shared classroom tablet. |

#### How It Was Fixed
Converted initial QR URL parameters into clearable state scrubbed via `clearInitialQrParams()` on sign-in, Kiosk entry, Lecturer return, and logout; cleaned classroom and scan-date storage keys on logout; and disabled `localStorage` student scan history reads/writes when Kiosk Mode (`bypassRestrictions`) is active.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | User transitions from QR URL view to Teacher Login, signs in, or clicks Kiosk Mode (`App.tsx:2292, 2931`). | `clearInitialQrParams()` resets `token`, `qrSigParam`, and geo constraints in React state and strips query parameters from the address bar. |
| 2 | Lecturer logs out (`App.tsx:303`). | `clearClientSession` clears auth memory, purges classroom/scan-date storage keys, and broadcasts `CLASSROOM_WINDOW_CLOSED`. |
| 3 | Student checks in via Kiosk Mode (`components/StudentView.tsx:150, 686`). | `bypassRestrictions` is `true`, so `history` initializes empty and `addHistory` returns without persisting student scan logs in browser `localStorage`. |

#### Conclusion
**Fix Verified** - Bounce-back navigation, logout, and Kiosk tablet sessions leave zero stale QR parameters or student history traces on the browser.

---

### Backend-Only Database/Keys, Row-Level `ownerId`, & Strict Per-User Response Scoping
#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-Tenant Identity Scoping & Missing Row Ownership |
| Impact | High |
| Affected File | `serverApp.ts:44, 3723, 3865, 5015` |
| Test Scenario | Syncing dashboards, listing sheet tabs, reading live attendance/queue records, and replaying sessions with mismatched `ownerId` values or client-exposed `VITE_FIREBASE_*` environment variables. |

#### How It Was Fixed
Removed all `VITE_FIREBASE_*` fallback reads and hardcoded script URLs from `serverApp.ts`, stopped sending the backend `databaseUrl` in `/api/dashboard/sync` (using `firebaseConfigured` for admin display only), added `ownerId` to every written database record across all collections, enforced `sessionRecord.ownerId === payload.uid` during token verification, and filtered `dashboard/sync`, `sheet-tabs`, `check-tab-ownership`, `attendance/live`, and `queue` strictly by the signed-in caller.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Backend boots or answers `GET /api/dashboard/sync` (`serverApp.ts:44-66, 3865`). | Reads only backend env vars (`FIREBASE_DATABASE_URL`, `FIREBASE_DATABASE_SECRET`), returns `databaseUrl: ""`, and gives admins `firebaseConfigured: true` for UI display only. |
| 2 | Users log in, issue QR tokens, check in students, save preferences, submit support inquiries, or revoke sessions (`serverApp.ts:2371, 3319, 3723, 4112, 6537`). | Every database row (`app_users`, `admin_logins`, `courses`, `live_sessions`, `pending`, `attendance_history`, `user_preferences`, `user_notifications`, `admin_notifications`, `support_inquiries`, `classroom_pins`, `used_qr_nonces`, `revoked_sessions`, `app_config`) is stored with an explicit `ownerId`. |
| 3 | Lecturer B calls `dashboard/sync`, `sheet-tabs`, `check-tab-ownership`, `attendance/live`, or `queue` when records owned by Lecturer A are present (`serverApp.ts:3802, 4050, 4402, 5015, 5581`), or sends a session whose `admin_logins/{sid}.ownerId` differs (`serverApp.ts:1971`). | Foreign rows and other lecturers' tab names/identities are filtered out before responding, and mismatched session ownership returns HTTP `401`. |

#### Conclusion
**Fix Verified** - Rules and secrets remain strictly on the backend, the frontend acts purely as a display layer, every database row carries an explicit `ownerId`, and every API endpoint returns only data owned by or explicitly shared with the authenticated user.

