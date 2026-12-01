import React, { useState, useCallback, useEffect, useRef } from 'react';
import { TeacherView } from './components/TeacherView';
import { StudentView } from './components/StudentView';
import { LoginView } from './components/LoginView';
import { StandaloneClassroomView } from './components/ClassroomDisplay';
import type {
  Student,
  AppUser,
  AdminSessionActivity,
  AdminNotification,
  CollaboratorOption,
  CourseProfile,
  SheetTabCandidate,
  SheetTabOwnershipResult,
  SyncSheetCoursesResult,
  UserNotification,
} from './types';
import type { PreRegisteredStudent } from './studentList';
import { createDemoSandboxSnapshot, type DemoSandboxSnapshot } from './utils/demoSandbox';
import { getOrCreateStudentDeviceNonce, scrubQrUrlFromAddressBar } from './utils/qrSecurity';

type View = 'teacher' | 'student';
type IntegrationType = 'google_sheets' | 'airtable' | 'firebase';

const SCRIPT_URL_KEY = 'attendance-script-url-v58';
const AUTH_KEY = 'attendance-lecturer-auth-v1';
const AUTH_TOKEN_KEY = 'attendance-auth-token-v1';
const VIEW_PREF_KEY = 'attendance-view-pref-v1';
const KIOSK_PREF_KEY = 'attendance-kiosk-pref-v1';
const KNOWN_STUDENTS_KEY = 'attendance-known-students-v2';
const LEGACY_KNOWN_STUDENTS_KEY = 'attendance-known-students-v1';
const LEGACY_REGISTERED_USERS_KEY = 'attendance-registered-users-v1';
const LAST_SCAN_DATE_KEY = 'attendance-last-scan-date-v1';
const CURRENT_ADMIN_NAME_KEY = 'attendance-current-admin-name-v1';
const CURRENT_USER_ID_KEY = 'attendance-current-user-id-v1';
const CURRENT_USER_ROLE_KEY = 'attendance-current-user-role-v1';
const ACTIVE_SESSION_ID_KEY = 'attendance-active-session-id-v1';
const TEACHER_HISTORY_KEY = 'attendance-teacher-history-v1';
const ADMIN_EMAIL_KEY = 'attendance-admin-email-v1';
const ACTIVE_WEEK_KEY = 'attendance-active-week-v2';
const COURSES_KEY = 'attendance-courses-v1';

const normCourseKey = (name: string) => name.replace(/\s+/g, ' ').trim().toUpperCase();

const getPublicAppUrl = () => {
  const publicOrigin = window.location.origin.replace(/^https:\/\/ais-dev-/i, 'https://ais-pre-');
  return `${publicOrigin}${window.location.pathname}`;
};

const isDevPreviewOrigin = () => /^ais-dev-/i.test(window.location.hostname);

async function readJsonSafe<T = Record<string, unknown>>(res: Response): Promise<T | null> {
  try {
    const raw = await res.text();
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return null;
    }
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

const normalizeCourses = (list: unknown): CourseProfile[] => {
  if (!Array.isArray(list)) return [];
  return list
    .filter((c): c is CourseProfile => Boolean(c && typeof c === 'object' && (c as CourseProfile).id && (c as CourseProfile).courseName))
    .map(c => ({
      ...c,
      selectedWeek: c.selectedWeek || 'W1',
      students: Array.isArray(c.students) ? c.students : [],
      sharedWith: Array.isArray(c.sharedWith) ? c.sharedWith : [],
    }));
};

const areStudentRostersEqual = (a: PreRegisteredStudent[] = [], b: PreRegisteredStudent[] = []): boolean => {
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
};

const MainApp: React.FC = () => {
  const [initialUrlParams] = useState(() => new URLSearchParams(window.location.search));
  const token = initialUrlParams.get('t');
  const qrSigParam = initialUrlParams.get('sig') || '';
  const pinParam = initialUrlParams.get('pin') === '1';
  const courseNameParam = initialUrlParams.get('c');
  const courseIdParam = initialUrlParams.get('cid');
  const weekParam = initialUrlParams.get('w');
  const isOfflineScan = initialUrlParams.get('offline') === 'true';
  const testEmailParam = initialUrlParams.get('test_email');
  const latParam = initialUrlParams.get('lat');
  const lngParam = initialUrlParams.get('lng');
  const radParam = initialUrlParams.get('rad');
  const [isDemoMode, setIsDemoMode] = useState(() => initialUrlParams.get('demo') === '1' && !token);
  const [initialDemoSnapshot] = useState<DemoSandboxSnapshot | null>(() =>
    initialUrlParams.get('demo') === '1' && !token ? createDemoSandboxSnapshot() : null
  );
  const [demoNotice, setDemoNotice] = useState<string>('');
  const demoPinRef = useRef<string>('4829');

  useEffect(() => {
    if (token || qrSigParam) {
      scrubQrUrlFromAddressBar();
    }
  }, [token, qrSigParam]);
  const demoSheetTabsRef = useRef<SheetTabCandidate[]>(initialDemoSnapshot?.sheetTabs || []);
  const demoLiveByCourseRef = useRef<Record<string, Student[]>>(
    initialDemoSnapshot
      ? { [normCourseKey(initialDemoSnapshot.activeCourse)]: initialDemoSnapshot.attendanceList }
      : {}
  );

  const [authToken, setAuthToken] = useState<string>(() => {
    if (initialDemoSnapshot) return 'demo-sandbox-token';
    localStorage.removeItem(LEGACY_REGISTERED_USERS_KEY);
    return localStorage.getItem(AUTH_TOKEN_KEY) || '';
  });

  const [isAuthenticated, setIsAuthenticated] = useState(() => {
    if (initialDemoSnapshot) return true;
    localStorage.removeItem(VIEW_PREF_KEY);
    localStorage.removeItem(KIOSK_PREF_KEY);
    if (testEmailParam === 'verified') return false;
    const auth = localStorage.getItem(AUTH_KEY) === 'true';
    const savedToken = localStorage.getItem(AUTH_TOKEN_KEY);
    return auth && Boolean(savedToken);
  });

  // Always direct root URL opens to Main Access ('teacher' -> LoginView when unauthenticated),
  // reserving 'student' view strictly for QR scan links (?t=...) or active Kiosk sessions.
  const initialView: View = initialDemoSnapshot
    ? 'teacher'
    : testEmailParam === 'verified'
      ? 'teacher'
      : token
        ? 'student'
        : 'teacher';

  const [view, setView] = useState<View>(initialView);
  const [isKioskMode, setIsKioskMode] = useState(false);
  const [activeCourse, setActiveCourse] = useState(() =>
    initialDemoSnapshot ? initialDemoSnapshot.activeCourse : (localStorage.getItem('attendance-course-name') || '')
  );
  const [selectedWeek, setSelectedWeek] = useState<string>(() => {
    if (initialDemoSnapshot) return initialDemoSnapshot.selectedWeek;
    localStorage.removeItem('attendance-active-week');
    return localStorage.getItem(ACTIVE_WEEK_KEY) || 'W1';
  });
  const [integrationType, setIntegrationType] = useState<IntegrationType>(() => {
    if (initialDemoSnapshot) return 'google_sheets';
    return (localStorage.getItem('attendance-integration-type') as IntegrationType) || 'google_sheets';
  });
  const [adminEmail, setAdminEmail] = useState<string>(() =>
    initialDemoSnapshot ? 'demo-admin@university.edu' : (localStorage.getItem(ADMIN_EMAIL_KEY) || '')
  );
  const [firebaseDatabaseUrl, setFirebaseDatabaseUrl] = useState<string>(() =>
    initialDemoSnapshot ? 'Isolated Demo Sandbox (No Live DB Writes)' : ''
  );
  const [scannedStudentSession, setScannedStudentSession] = useState<{
    courseName?: string;
    courseId?: string;
    week?: string;
    checkinToken?: string;
  }>({});

  const [registeredUsers, setRegisteredUsers] = useState<AppUser[]>(() =>
    initialDemoSnapshot ? initialDemoSnapshot.users : []
  );
  const [adminSessions, setAdminSessions] = useState<AdminSessionActivity[]>(() =>
    initialDemoSnapshot ? initialDemoSnapshot.sessions : []
  );
  const [adminNotifications, setAdminNotifications] = useState<AdminNotification[]>(() =>
    initialDemoSnapshot ? initialDemoSnapshot.adminNotifications : []
  );
  const [userNotifications, setUserNotifications] = useState<UserNotification[]>(() =>
    initialDemoSnapshot ? initialDemoSnapshot.userNotifications : []
  );
  const [activationNotice, setActivationNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(() =>
    testEmailParam === 'verified'
      ? {
          type: 'success',
          message: 'Test email link verified! Account activation buttons are working properly.',
        }
      : null
  );

  const [currentAdminName, setCurrentAdminName] = useState(() =>
    initialDemoSnapshot ? 'admin' : (localStorage.getItem(CURRENT_ADMIN_NAME_KEY) || '')
  );
  const [currentUserId, setCurrentUserId] = useState(() =>
    initialDemoSnapshot ? 'admin' : (localStorage.getItem(CURRENT_USER_ID_KEY) || '')
  );
  const [currentUserRole, setCurrentUserRole] = useState<'admin' | 'lecturer'>(() => {
    if (initialDemoSnapshot) return 'admin';
    const savedRole = localStorage.getItem(CURRENT_USER_ROLE_KEY);
    if (savedRole === 'admin' || savedRole === 'lecturer') return savedRole;
    return localStorage.getItem(CURRENT_ADMIN_NAME_KEY)?.toLowerCase() === 'admin' ? 'admin' : 'lecturer';
  });
  const [activeSessionId, setActiveSessionId] = useState(() =>
    initialDemoSnapshot ? 'demo_sess_admin' : (localStorage.getItem(ACTIVE_SESSION_ID_KEY) || '')
  );

  const [attendanceList, setAttendanceList] = useState<Student[]>(() =>
    initialDemoSnapshot ? initialDemoSnapshot.attendanceList : []
  );
  const [coLecturerOptions, setCoLecturerOptions] = useState<CollaboratorOption[]>(() =>
    initialDemoSnapshot ? initialDemoSnapshot.coLecturerOptions : []
  );
  const [teacherHistory, setTeacherHistory] = useState<Student[]>(() => {
    if (initialDemoSnapshot) return initialDemoSnapshot.teacherHistory;
    const saved = localStorage.getItem(TEACHER_HISTORY_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch { /* ignore */ }
    }
    return [];
  });

  const [knownStudents, setKnownStudents] = useState<PreRegisteredStudent[]>(() => {
    if (initialDemoSnapshot) return initialDemoSnapshot.knownStudents;
    localStorage.removeItem(LEGACY_KNOWN_STUDENTS_KEY);
    const saved = localStorage.getItem(KNOWN_STUDENTS_KEY);
    if (saved !== null) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        console.error('Error loading known students');
      }
    }
    return [];
  });

  const [courses, setCourses] = useState<CourseProfile[]>(() => {
    if (initialDemoSnapshot) return initialDemoSnapshot.courses;
    const saved = localStorage.getItem(COURSES_KEY);
    if (saved) {
      try {
        return normalizeCourses(JSON.parse(saved));
      } catch { /* ignore */ }
    }
    const initialCourse = localStorage.getItem('attendance-course-name')?.trim();
    if (initialCourse) {
      const now = Date.now();
      return [{
        id: initialCourse.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase(),
        courseName: initialCourse,
        selectedWeek: localStorage.getItem(ACTIVE_WEEK_KEY) || 'W1',
        students: [],
        sharedWith: [],
        createdAt: now,
        updatedAt: now,
      }];
    }
    return [];
  });

  const [scriptUrl, setScriptUrl] = useState<string>(() =>
    initialDemoSnapshot
      ? 'https://script.google.com/macros/s/DEMO_SANDBOX_MODE/exec'
      : (localStorage.getItem(SCRIPT_URL_KEY) || '')
  );
  const [scriptSecret, setScriptSecret] = useState<string>('');
  const [scriptSecretConfigured, setScriptSecretConfigured] = useState<boolean>(() => Boolean(initialDemoSnapshot));
  const [scriptSecretFromEnv, setScriptSecretFromEnv] = useState<boolean>(false);
  const [isSheetScriptConfigured, setIsSheetScriptConfigured] = useState<boolean>(() => {
    if (initialDemoSnapshot) return true;
    const saved = localStorage.getItem(SCRIPT_URL_KEY) || '';
    return saved.startsWith('https://script.google.com/') && !saved.endsWith('/dev');
  });

  const courseEditedAtRef = useRef<number>(0);
  const courseDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasInitializedUserPrefRef = useRef<boolean>(Boolean(initialDemoSnapshot));
  const coursesRef = useRef<CourseProfile[]>(courses);
  const activeCourseRef = useRef<string>(activeCourse);
  const authTokenRef = useRef<string>(authToken);
  const sheetSyncInFlightRef = useRef<boolean>(false);
  const lastSheetSyncAtRef = useRef<number>(0);

  useEffect(() => {
    coursesRef.current = courses;
  }, [courses]);

  useEffect(() => {
    activeCourseRef.current = activeCourse;
  }, [activeCourse]);

  useEffect(() => {
    authTokenRef.current = authToken;
  }, [authToken]);

  const toCourseKey = useCallback((name: string) => {
    const clean = name.trim();
    return clean ? clean.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase() : 'GENERAL_SESSION';
  }, []);

  useEffect(() => {
    if (isDemoMode) return;
    if (authToken) localStorage.setItem(AUTH_TOKEN_KEY, authToken);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  }, [authToken, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    if (currentAdminName) localStorage.setItem(CURRENT_ADMIN_NAME_KEY, currentAdminName);
    else localStorage.removeItem(CURRENT_ADMIN_NAME_KEY);
  }, [currentAdminName, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    if (currentUserId) localStorage.setItem(CURRENT_USER_ID_KEY, currentUserId);
    else localStorage.removeItem(CURRENT_USER_ID_KEY);
  }, [currentUserId, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(CURRENT_USER_ROLE_KEY, currentUserRole);
  }, [currentUserRole, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    if (activeSessionId) localStorage.setItem(ACTIVE_SESSION_ID_KEY, activeSessionId);
    else localStorage.removeItem(ACTIVE_SESSION_ID_KEY);
  }, [activeSessionId, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem('attendance-course-name', activeCourse);
  }, [activeCourse, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(ACTIVE_WEEK_KEY, selectedWeek);
  }, [selectedWeek, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem('attendance-integration-type', integrationType);
  }, [integrationType, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(ADMIN_EMAIL_KEY, adminEmail);
  }, [adminEmail, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(TEACHER_HISTORY_KEY, JSON.stringify(teacherHistory));
  }, [teacherHistory, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(KNOWN_STUDENTS_KEY, JSON.stringify(knownStudents));
  }, [knownStudents, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(COURSES_KEY, JSON.stringify(courses));
  }, [courses, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    localStorage.setItem(SCRIPT_URL_KEY, scriptUrl);
  }, [scriptUrl, isDemoMode]);

  const clearClientSession = useCallback((noticeMessage?: string) => {
    setIsAuthenticated(false);
    setAuthToken('');
    setCurrentAdminName('');
    setCurrentUserId('');
    setCurrentUserRole('lecturer');
    setActiveSessionId('');
    setRegisteredUsers([]);
    setCoLecturerOptions([]);
    setAdminSessions([]);
    setAdminNotifications([]);
    setUserNotifications([]);
    setAttendanceList([]);
    setCourses([]);
    setActiveCourse('');
    setKnownStudents([]);
    setTeacherHistory([]);
    setScriptUrl('');
    setAdminEmail('');
    setFirebaseDatabaseUrl('');
    hasInitializedUserPrefRef.current = false;
    courseEditedAtRef.current = 0;
    localStorage.removeItem(AUTH_KEY);
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(CURRENT_ADMIN_NAME_KEY);
    localStorage.removeItem(CURRENT_USER_ID_KEY);
    localStorage.removeItem(CURRENT_USER_ROLE_KEY);
    localStorage.removeItem(ACTIVE_SESSION_ID_KEY);
    localStorage.removeItem(KIOSK_PREF_KEY);
    localStorage.removeItem(COURSES_KEY);
    localStorage.removeItem(KNOWN_STUDENTS_KEY);
    localStorage.removeItem(TEACHER_HISTORY_KEY);
    localStorage.removeItem(SCRIPT_URL_KEY);
    localStorage.removeItem(ADMIN_EMAIL_KEY);
    localStorage.removeItem(ACTIVE_WEEK_KEY);
    localStorage.removeItem('attendance-course-name');
    localStorage.removeItem('smart-attendance-classroom-state-v1');
    localStorage.removeItem('airtable-token');
    localStorage.removeItem('airtable-base-id');
    localStorage.removeItem('airtable-table-name');
    if (noticeMessage) {
      setActivationNotice({ type: 'error', message: noticeMessage });
    }
    setView('teacher');
    setIsKioskMode(false);
    setScannedStudentSession({});
  }, []);

  const handleDemoReset = useCallback(() => {
    const snap = createDemoSandboxSnapshot();
    demoSheetTabsRef.current = snap.sheetTabs;
    demoPinRef.current = '4829';
    lastSheetSyncAtRef.current = 0;
    demoLiveByCourseRef.current = {
      [normCourseKey(snap.activeCourse)]: snap.attendanceList,
    };
    setCurrentUserRole('admin');
    setCurrentAdminName('admin');
    setCurrentUserId('admin');
    setActiveSessionId('demo_sess_admin');
    setScannedStudentSession({});
    setCourses(snap.courses);
    setActiveCourse(snap.activeCourse);
    setSelectedWeek(snap.selectedWeek);
    setKnownStudents(snap.knownStudents);
    setAttendanceList(snap.attendanceList);
    setTeacherHistory(snap.teacherHistory);
    setRegisteredUsers(snap.users);
    setCoLecturerOptions(snap.coLecturerOptions);
    setAdminSessions(snap.sessions);
    setAdminNotifications(snap.adminNotifications);
    setUserNotifications(snap.userNotifications);
    setIntegrationType('google_sheets');
    setScriptUrl('https://script.google.com/macros/s/DEMO_SANDBOX_MODE/exec');
    setIsSheetScriptConfigured(true);
    setScriptSecret('');
    setScriptSecretConfigured(true);
    setAdminEmail('demo-admin@university.edu');
    setView('teacher');
    setIsKioskMode(false);
    setDemoNotice('Demo sandbox reset to initial sample data.');
  }, []);

  const handleDemoExit = useCallback(() => {
    setIsDemoMode(false);
    window.location.href = window.location.pathname;
  }, []);

  const handleLogout = useCallback(() => {
    if (isDemoMode) {
      handleDemoExit();
      return;
    }
    const activeToken = authTokenRef.current || localStorage.getItem(AUTH_TOKEN_KEY);
    if (activeToken) {
      void fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${activeToken}` },
      }).catch(() => { /* ignore */ });
    }
    clearClientSession();
  }, [clearClientSession, handleDemoExit, isDemoMode]);

  const apiFetch = useCallback(
    async (url: string, options: RequestInit = {}): Promise<Response> => {
      if (isDemoMode) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const activeToken = authTokenRef.current || localStorage.getItem(AUTH_TOKEN_KEY) || '';
      const headers = new Headers(options.headers || {});
      if (activeToken) {
        headers.set('Authorization', `Bearer ${activeToken}`);
      }
      if (options.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const res = await fetch(url, { ...options, headers });
      if (res.status === 401 && activeToken) {
        let msg = 'Your session expired or was revoked by the Administrator.';
        try {
          const body = (await res.clone().json()) as { error?: string };
          if (body?.error) msg = body.error;
        } catch { /* ignore */ }
        clearClientSession(msg);
      }
      return res;
    },
    [clearClientSession, isDemoMode]
  );

  // Load public non-secret configuration on boot
  useEffect(() => {
    if (isDemoMode) return;
    let cancelled = false;
    const loadPublicCfg = async () => {
      try {
        const res = await fetch('/api/config/public', { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled || !data) return;
        if (
          data.integrationType === 'google_sheets' ||
          data.integrationType === 'airtable' ||
          data.integrationType === 'firebase'
        ) {
          setIntegrationType(data.integrationType);
        }
      } catch { /* ignore */ }
    };
    void loadPublicCfg();
    return () => { cancelled = true; };
  }, [isDemoMode]);

  const syncAllCloudState = useCallback(async () => {
    if (isDemoMode) return;
    const activeToken = authTokenRef.current || localStorage.getItem(AUTH_TOKEN_KEY);
    if (!isAuthenticated || !activeToken) return;
    try {
      const res = await apiFetch('/api/dashboard/sync', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data?.success) return;

      const effectiveRole: 'admin' | 'lecturer' =
        data.user?.role === 'admin' || data.user?.role === 'lecturer'
          ? data.user.role
          : 'lecturer';

      if (data.user) {
        setCurrentUserRole(effectiveRole);
        if (data.user.username) setCurrentAdminName(data.user.username);
        if (data.user.id) setCurrentUserId(data.user.id);
      }

      if (data.config) {
        if (
          data.config.integrationType === 'google_sheets' ||
          data.config.integrationType === 'airtable' ||
          data.config.integrationType === 'firebase'
        ) {
          setIntegrationType(data.config.integrationType);
        }
        if (typeof data.config.scriptConfigured === 'boolean') {
          setIsSheetScriptConfigured(data.config.scriptConfigured);
        }
        if (typeof data.config.scriptSecretConfigured === 'boolean') {
          setScriptSecretConfigured(data.config.scriptSecretConfigured);
        }
        if (effectiveRole === 'admin') {
          if (typeof data.config.scriptUrl === 'string' && data.config.scriptUrl.startsWith('https://script.google.com/')) {
            setScriptUrl(data.config.scriptUrl);
          } else if (typeof data.config.scriptUrl === 'string' && !data.config.scriptUrl) {
            setScriptUrl('');
          }
          if (typeof data.config.scriptSecret === 'string') {
            setScriptSecret(data.config.scriptSecret);
          }
          if (typeof data.config.scriptSecretFromEnv === 'boolean') {
            setScriptSecretFromEnv(data.config.scriptSecretFromEnv);
          }
          if (typeof data.config.databaseUrl === 'string') {
            setFirebaseDatabaseUrl(data.config.databaseUrl);
          }
          if (typeof data.config.adminEmail === 'string') {
            setAdminEmail(data.config.adminEmail);
          }
        } else {
          setScriptUrl('');
          setScriptSecret('');
          setScriptSecretFromEnv(false);
          setFirebaseDatabaseUrl('');
          setAdminEmail('');
          localStorage.removeItem(SCRIPT_URL_KEY);
          localStorage.removeItem(ADMIN_EMAIL_KEY);
        }
      }

      const loadedCourses = normalizeCourses(data.courses);
      if (Date.now() - courseEditedAtRef.current > 4000) {
        setCourses(loadedCourses);
        const currentActiveKey = normCourseKey(activeCourseRef.current);
        if (hasInitializedUserPrefRef.current && currentActiveKey) {
          const matchedActive = loadedCourses.find(
            c => normCourseKey(c.courseName) === currentActiveKey
          );
          if (matchedActive) {
            const nextStudents = matchedActive.students || [];
            setKnownStudents(prev => (areStudentRostersEqual(prev, nextStudents) ? prev : nextStudents));
          }
        }
      }

      if (data.userPref && typeof data.userPref === 'object' && Date.now() - courseEditedAtRef.current > 3000) {
        const pref = data.userPref as { activeCourse?: string; selectedWeek?: string };
        if (!hasInitializedUserPrefRef.current) {
          hasInitializedUserPrefRef.current = true;
          if (typeof pref.activeCourse === 'string' && pref.activeCourse.trim()) {
            const matchedCourse = loadedCourses.find(
              c => normCourseKey(c.courseName) === normCourseKey(pref.activeCourse!)
            );
            if (matchedCourse) {
              setActiveCourse(matchedCourse.courseName);
              setKnownStudents(matchedCourse.students || []);
            } else if (loadedCourses.length > 0) {
              setActiveCourse(loadedCourses[0].courseName);
              setKnownStudents(loadedCourses[0].students || []);
            } else {
              setActiveCourse('');
              setKnownStudents([]);
            }
          } else if (loadedCourses.length > 0) {
            setActiveCourse(loadedCourses[0].courseName);
            setKnownStudents(loadedCourses[0].students || []);
          } else {
            setActiveCourse('');
            setKnownStudents([]);
          }
        }
        if (typeof pref.selectedWeek === 'string' && /^W\d+$/i.test(pref.selectedWeek)) {
          setSelectedWeek(pref.selectedWeek);
        }
      } else if (!hasInitializedUserPrefRef.current) {
        hasInitializedUserPrefRef.current = true;
        if (loadedCourses.length > 0) {
          const currentMatches = loadedCourses.find(
            c => normCourseKey(c.courseName) === normCourseKey(activeCourseRef.current)
          );
          if (currentMatches) {
            setKnownStudents(currentMatches.students || []);
          } else {
            setActiveCourse(loadedCourses[0].courseName);
            setKnownStudents(loadedCourses[0].students || []);
          }
        } else {
          setActiveCourse('');
          setKnownStudents([]);
        }
      }

      if (Array.isArray(data.history)) {
        setTeacherHistory(data.history);
      }
      if (Array.isArray(data.users)) {
        setRegisteredUsers(data.users);
      }
      if (Array.isArray(data.coLecturerOptions)) {
        setCoLecturerOptions(data.coLecturerOptions);
      }
      if (Array.isArray(data.sessions)) {
        setAdminSessions(data.sessions);
      }
      if (Array.isArray(data.notifications)) {
        setAdminNotifications(data.notifications);
      }
      if (Array.isArray(data.userNotifications)) {
        setUserNotifications(data.userNotifications);
      }
    } catch {
      // Ignore transient network errors
    }
  }, [isDemoMode, isAuthenticated, apiFetch]);

  // Clean up test email verification query parameter (?test_email=verified)
  useEffect(() => {
    if (testEmailParam === 'verified' && window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [testEmailParam]);

  // Initial sync + cross-device polling when authenticated
  useEffect(() => {
    if (isDemoMode || !isAuthenticated || !authToken) return;
    const initialTimer = setTimeout(() => {
      void syncAllCloudState();
    }, 0);

    const pollInterval = setInterval(() => {
      void syncAllCloudState();
    }, view === 'teacher' ? 6000 : 20000);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void syncAllCloudState();
      }
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('online', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(pollInterval);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('online', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [syncAllCloudState, isAuthenticated, authToken, view, isDemoMode]);

  // Activity Heartbeat for currently logged-in user
  useEffect(() => {
    if (isDemoMode || !isAuthenticated || !authToken) return;

    const sendHeartbeat = () => {
      void apiFetch('/api/auth/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ currentAction: view === 'teacher' ? 'Dashboard' : 'Kiosk' }),
      }).catch(() => { /* ignore */ });
    };

    sendHeartbeat();
    const hbInterval = setInterval(sendHeartbeat, 15000);

    return () => {
      clearInterval(hbInterval);
    };
  }, [isAuthenticated, authToken, view, apiFetch, isDemoMode]);

  const handleScriptUrlChange = useCallback((nextUrl: string) => {
    const trimmed = nextUrl.trim();
    setScriptUrl(trimmed);
    if (trimmed.startsWith('https://script.google.com/')) {
      setIsSheetScriptConfigured(!trimmed.endsWith('/dev'));
      void apiFetch('/api/admin/config', {
        method: 'PATCH',
        body: JSON.stringify({ scriptUrl: trimmed }),
      }).catch(() => { /* ignore */ });
    } else if (!trimmed) {
      setIsSheetScriptConfigured(false);
    }
  }, [apiFetch]);

  const handleScriptSecretChange = useCallback(async (nextSecret: string): Promise<boolean> => {
    const trimmed = nextSecret.trim();
    setScriptSecret(trimmed);
    setScriptSecretConfigured(Boolean(trimmed) || scriptSecretFromEnv);
    try {
      const res = await apiFetch('/api/admin/config', {
        method: 'PATCH',
        body: JSON.stringify({ scriptSecret: trimmed }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }, [apiFetch, scriptSecretFromEnv]);

  const saveUserCoursePref = useCallback((nextCourse: string, nextWeek: string) => {
    if (isDemoMode || !authTokenRef.current) return;
    void apiFetch('/api/user/preferences', {
      method: 'PUT',
      body: JSON.stringify({ activeCourse: nextCourse, selectedWeek: nextWeek }),
    }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const persistCourseToServer = useCallback((course: CourseProfile) => {
    if (isDemoMode || !authTokenRef.current) return;
    void apiFetch(`/api/courses/${encodeURIComponent(course.id)}`, {
      method: 'PUT',
      body: JSON.stringify(course),
    }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleCourseChange = useCallback((courseName: string) => {
    courseEditedAtRef.current = Date.now();
    hasInitializedUserPrefRef.current = true;
    setActiveCourse(courseName);
    const trimmed = courseName.trim();
    if (trimmed) {
      const matched = coursesRef.current.find(c => c.courseName.toUpperCase() === trimmed.toUpperCase());
      if (matched) {
        setKnownStudents(matched.students || []);
      }
      if (isDemoMode) {
        setAttendanceList(demoLiveByCourseRef.current[normCourseKey(trimmed)] || []);
      }
    }
    if (isDemoMode) return;
    if (courseDebounceRef.current) clearTimeout(courseDebounceRef.current);
    courseDebounceRef.current = setTimeout(() => {
      saveUserCoursePref(courseName, selectedWeek);
    }, 450);
  }, [isDemoMode, saveUserCoursePref, selectedWeek]);

  const handleSelectCourse = useCallback((course: CourseProfile) => {
    courseEditedAtRef.current = Date.now();
    hasInitializedUserPrefRef.current = true;
    const nextWeek = course.selectedWeek || 'W1';
    setActiveCourse(course.courseName);
    setSelectedWeek(nextWeek);
    setKnownStudents(course.students || []);
    setAttendanceList(isDemoMode ? (demoLiveByCourseRef.current[normCourseKey(course.courseName)] || []) : []);
    if (!isDemoMode) {
      saveUserCoursePref(course.courseName, nextWeek);
    }
  }, [isDemoMode, saveUserCoursePref]);

  const handleAddCourse = useCallback((rawCourseName: string, initialStudents: PreRegisteredStudent[] = [], ownerId?: string, sharedWith: string[] = []): CourseProfile | null => {
    const cleanName = rawCourseName.trim();
    if (!cleanName) return null;
    const existing = coursesRef.current.find(c => c.courseName.trim().toUpperCase() === cleanName.toUpperCase());
    if (existing) {
      if (initialStudents.length > 0) {
        const mergedMap = new Map<string, PreRegisteredStudent>();
        (existing.students || []).forEach(s => mergedMap.set(s.id, s));
        initialStudents.forEach(s => mergedMap.set(s.id, s));
        const updated: CourseProfile = {
          ...existing,
          students: Array.from(mergedMap.values()),
          updatedAt: Date.now(),
        };
        courseEditedAtRef.current = Date.now();
        setCourses(prev => prev.map(c => (c.id === updated.id ? updated : c)));
        handleSelectCourse(updated);
        persistCourseToServer(updated);
        return updated;
      }
      handleSelectCourse(existing);
      return existing;
    }
    const assignedUser = ownerId
      ? (registeredUsers.find(u => u.id === ownerId) || coLecturerOptions.find(u => u.id === ownerId))
      : undefined;
    const resolvedOwnerId = assignedUser?.id || currentUserId || undefined;
    const resolvedCreatedBy = assignedUser?.username || currentAdminName || 'lecturer';
    const cleanedSharedWith = sharedWith.filter(id => id && id !== resolvedOwnerId);
    const now = Date.now();
    const uidSuffix = resolvedOwnerId ? `__${resolvedOwnerId}` : '';
    const tempId = `${toCourseKey(cleanName)}${uidSuffix}`;
    const optimisticCourse: CourseProfile = {
      id: tempId,
      courseName: cleanName,
      selectedWeek: 'W1',
      students: initialStudents,
      ownerId: resolvedOwnerId,
      createdBy: resolvedCreatedBy,
      sharedWith: cleanedSharedWith,
      createdAt: now,
      updatedAt: now,
    };

    courseEditedAtRef.current = Date.now();
    hasInitializedUserPrefRef.current = true;
    setCourses(prev => [...prev, optimisticCourse]);
    setActiveCourse(optimisticCourse.courseName);
    setSelectedWeek('W1');
    setKnownStudents(optimisticCourse.students);
    setAttendanceList([]);
    if (isDemoMode) {
      demoLiveByCourseRef.current[normCourseKey(optimisticCourse.courseName)] = [];
      return optimisticCourse;
    }

    void apiFetch('/api/courses', {
      method: 'POST',
      body: JSON.stringify({
        courseName: cleanName,
        selectedWeek: 'W1',
        students: initialStudents,
        ownerId: assignedUser?.id || undefined,
        sharedWith: cleanedSharedWith,
      }),
    })
      .then(r => (r.ok ? r.json() : null))
      .then((resData: { course?: CourseProfile } | null) => {
        if (resData?.course) {
          const saved = normalizeCourses([resData.course])[0];
          setCourses(prev => {
            const byId = new Map<string, CourseProfile>();
            prev.forEach(c => {
              if (c.id === tempId || c.id === saved.id) {
                byId.set(saved.id, saved);
              } else {
                byId.set(c.id, c);
              }
            });
            if (!byId.has(saved.id)) byId.set(saved.id, saved);
            return Array.from(byId.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
          });
        }
      })
      .catch(() => { /* ignore */ });

    return optimisticCourse;
  }, [apiFetch, coLecturerOptions, currentAdminName, currentUserId, handleSelectCourse, isDemoMode, persistCourseToServer, registeredUsers, toCourseKey]);

  const handleDeleteCourse = useCallback(async (courseId: string) => {
    courseEditedAtRef.current = Date.now();
    const remaining = coursesRef.current.filter(c => c.id !== courseId);
    const deletedCourse = coursesRef.current.find(c => c.id === courseId);
    setCourses(remaining);
    if (isDemoMode) {
      if (deletedCourse) {
        delete demoLiveByCourseRef.current[normCourseKey(deletedCourse.courseName)];
      }
    } else {
      await apiFetch(`/api/courses/${encodeURIComponent(courseId)}`, { method: 'DELETE' }).catch(() => { /* ignore */ });
    }

    if (deletedCourse && activeCourseRef.current.trim().toUpperCase() === deletedCourse.courseName.trim().toUpperCase()) {
      const next = remaining[0];
      if (next) {
        handleSelectCourse(next);
      } else {
        setActiveCourse('');
        setKnownStudents([]);
        setAttendanceList([]);
        saveUserCoursePref('', selectedWeek);
      }
    }
  }, [apiFetch, handleSelectCourse, isDemoMode, saveUserCoursePref, selectedWeek]);

  const resolveCourseId = useCallback((courseName: string, explicitId?: string): string => {
    if (explicitId && explicitId.trim()) return explicitId.trim();
    const key = normCourseKey(courseName);
    if (!key) return '';
    return coursesRef.current.find(c => normCourseKey(c.courseName) === key)?.id || '';
  }, []);

  const handleFetchSheetTabs = useCallback(async (params?: { course?: string }): Promise<{
    success: boolean;
    sheets?: SheetTabCandidate[];
    updatedCourses?: CourseProfile[];
    error?: string;
  }> => {
    if (isDemoMode) {
      const sheets = demoSheetTabsRef.current.filter(
        t => !params?.course || normCourseKey(t.courseName) === normCourseKey(params.course)
      );
      return {
        success: true,
        sheets,
        updatedCourses: [],
      };
    }
    try {
      const qs = params?.course ? `?course=${encodeURIComponent(params.course)}` : '';
      const res = await apiFetch(`/api/courses/sheet-tabs${qs}`, { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        sheets?: SheetTabCandidate[];
        updatedCourses?: CourseProfile[];
        error?: string;
      } | null;
      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || `Could not read Google Sheet tabs (HTTP ${res.status}).`,
        };
      }

      const updatedCourses = normalizeCourses(data.updatedCourses);
      if (updatedCourses.length > 0) {
        courseEditedAtRef.current = Date.now();
        setCourses(prev => {
          const byId = new Map<string, CourseProfile>();
          prev.forEach(c => byId.set(c.id, c));
          updatedCourses.forEach(c => byId.set(c.id, c));
          return Array.from(byId.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        });
        const activeKey = normCourseKey(activeCourseRef.current);
        if (activeKey) {
          const matchedActive = updatedCourses.find(c => normCourseKey(c.courseName) === activeKey);
          if (matchedActive) {
            setKnownStudents(matchedActive.students || []);
          }
        }
      }

      return {
        success: true,
        sheets: Array.isArray(data.sheets) ? data.sheets : [],
        updatedCourses,
      };
    } catch {
      return { success: false, error: 'Network error reading Google Sheet tabs.' };
    }
  }, [apiFetch, isDemoMode]);

  // Automatic background Google Sheet roster sync so student additions/removals update synced subjects automatically
  const hasCourses = courses.length > 0;
  useEffect(() => {
    if (
      isDemoMode ||
      !isAuthenticated ||
      !authToken ||
      view !== 'teacher' ||
      integrationType !== 'google_sheets' ||
      !isSheetScriptConfigured ||
      !hasCourses
    ) {
      return;
    }

    let cancelled = false;
    const triggerAutoSheetSync = async (bypassThrottle = false) => {
      if (cancelled || sheetSyncInFlightRef.current) return;
      const now = Date.now();
      if (!bypassThrottle && now - lastSheetSyncAtRef.current < 15000) return;
      sheetSyncInFlightRef.current = true;
      lastSheetSyncAtRef.current = now;
      try {
        await handleFetchSheetTabs();
      } catch {
        // Ignore transient background sheet sync errors
      } finally {
        sheetSyncInFlightRef.current = false;
      }
    };

    const initialSyncTimer = setTimeout(() => {
      void triggerAutoSheetSync(lastSheetSyncAtRef.current === 0);
    }, 600);

    const sheetPollInterval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void triggerAutoSheetSync(false);
      }
    }, 20000);

    const handleReturnToTab = () => {
      if (document.visibilityState === 'visible') {
        void triggerAutoSheetSync(false);
      }
    };

    window.addEventListener('focus', handleReturnToTab);
    window.addEventListener('online', handleReturnToTab);
    document.addEventListener('visibilitychange', handleReturnToTab);

    return () => {
      cancelled = true;
      clearTimeout(initialSyncTimer);
      clearInterval(sheetPollInterval);
      window.removeEventListener('focus', handleReturnToTab);
      window.removeEventListener('online', handleReturnToTab);
      document.removeEventListener('visibilitychange', handleReturnToTab);
    };
  }, [isDemoMode, isAuthenticated, authToken, view, integrationType, isSheetScriptConfigured, hasCourses, handleFetchSheetTabs]);

  const handleCheckSheetTabOwnership = useCallback(async (
    sheetTabs: SheetTabCandidate[]
  ): Promise<SheetTabOwnershipResult[]> => {
    if (!Array.isArray(sheetTabs) || sheetTabs.length === 0) return [];
    if (isDemoMode) {
      return sheetTabs.map((tab) => {
        const existing = coursesRef.current.find(c => normCourseKey(c.courseName) === normCourseKey(tab.courseName));
        if (!existing) {
          return { courseName: tab.courseName, status: 'unclaimed' };
        }
        const isMine = existing.ownerId === currentUserId || (existing.sharedWith || []).includes(currentUserId);
        return {
          courseName: tab.courseName,
          status: isMine ? 'mine' : 'other',
          alreadySynced: true,
          ownerId: existing.ownerId,
          ownerLabel: existing.createdBy || existing.ownerId,
          sharedWith: existing.sharedWith || [],
        };
      });
    }
    try {
      const res = await apiFetch('/api/courses/check-tab-ownership', {
        method: 'POST',
        body: JSON.stringify({
          tabs: sheetTabs.map((t) => ({
            courseName: t.courseName,
            owner: t.owner || '',
            ownerExplicit: Boolean(t.ownerExplicit),
          })),
        }),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { success?: boolean; results?: SheetTabOwnershipResult[] };
      return Array.isArray(data?.results) ? data.results : [];
    } catch {
      return [];
    }
  }, [apiFetch, currentUserId, isDemoMode]);

  const handleSyncSheetCourses = useCallback(async (
    sheetTabs: SheetTabCandidate[],
    options?: { allowUpdateExisting?: boolean }
  ): Promise<SyncSheetCoursesResult> => {
    if (!Array.isArray(sheetTabs) || sheetTabs.length === 0) {
      return { success: true, courses: [], skippedCourses: [] };
    }
    courseEditedAtRef.current = Date.now();
    if (isDemoMode) {
      const now = Date.now();
      const updatedList: CourseProfile[] = [];
      const nextCourses = [...coursesRef.current];
      for (const tab of sheetTabs) {
        const key = normCourseKey(tab.courseName);
        const existingIdx = nextCourses.findIndex(c => normCourseKey(c.courseName) === key);
        if (existingIdx >= 0) {
          const updated: CourseProfile = {
            ...nextCourses[existingIdx],
            students: tab.students || [],
            updatedAt: now,
          };
          nextCourses[existingIdx] = updated;
          updatedList.push(updated);
        } else {
          const created: CourseProfile = {
            id: `DEMO_${toCourseKey(tab.courseName)}`,
            courseName: tab.courseName,
            sheetName: tab.sheetName || tab.courseName,
            selectedWeek: 'W5',
            students: tab.students || [],
            ownerId: currentUserId || 'admin',
            createdBy: currentAdminName || 'admin',
            sharedWith: [],
            createdAt: now,
            updatedAt: now,
          };
          nextCourses.push(created);
          updatedList.push(created);
        }
      }
      setCourses(nextCourses);
      const activeKey = normCourseKey(activeCourseRef.current);
      const matchedActive = updatedList.find(c => normCourseKey(c.courseName) === activeKey);
      if (matchedActive) {
        setKnownStudents(matchedActive.students || []);
      }
      setDemoNotice(`Synced ${updatedList.length} subject${updatedList.length === 1 ? '' : 's'} in Demo Sandbox.`);
      return { success: true, courses: updatedList, skippedCourses: [] };
    }
    try {
      const res = await apiFetch('/api/courses/sync-tabs', {
        method: 'POST',
        body: JSON.stringify({
          tabs: sheetTabs,
          allowUpdateExisting: Boolean(options?.allowUpdateExisting),
        }),
      });
      if (!res.ok) {
        return { success: false, courses: [], skippedCourses: [] };
      }
      const resData = (await res.json()) as {
        success?: boolean;
        courses?: CourseProfile[];
        skippedCourses?: Array<{ courseName: string; reason: string; owner?: string }>;
      } | null;
      const syncedList = normalizeCourses(resData?.courses);
      if (syncedList.length > 0) {
        setCourses(prev => {
          const byId = new Map<string, CourseProfile>();
          const nameKey = (n: string) => n.replace(/\s+/g, ' ').trim().toUpperCase();
          prev.forEach(c => byId.set(c.id, c));
          syncedList.forEach(c => {
            const targetKey = nameKey(c.courseName);
            for (const [existingId, existingCourse] of byId.entries()) {
              if (existingId !== c.id && nameKey(existingCourse.courseName) === targetKey && existingCourse.ownerId === c.ownerId) {
                byId.delete(existingId);
              }
            }
            byId.set(c.id, c);
          });
          return Array.from(byId.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        });
        const activeKey = normCourseKey(activeCourseRef.current);
        if (activeKey) {
          const matchedActive = syncedList.find(c => normCourseKey(c.courseName) === activeKey);
          if (matchedActive) {
            setKnownStudents(matchedActive.students || []);
          }
        }
      }
      void syncAllCloudState();
      return {
        success: Boolean(resData?.success),
        courses: syncedList,
        skippedCourses: Array.isArray(resData?.skippedCourses) ? resData.skippedCourses : [],
      };
    } catch {
      return { success: false, courses: [], skippedCourses: [] };
    }
  }, [apiFetch, currentAdminName, currentUserId, isDemoMode, syncAllCloudState, toCourseKey]);

  const handleAssignCourseOwner = useCallback(async (
    courseId: string,
    ownerId: string
  ): Promise<{ success: boolean; course?: CourseProfile; error?: string }> => {
    courseEditedAtRef.current = Date.now();
    if (isDemoMode) {
      const ownerObj = registeredUsers.find(u => u.id === ownerId) || coLecturerOptions.find(u => u.id === ownerId);
      let updatedCourse: CourseProfile | undefined;
      setCourses(prev => prev.map(c => {
        if (c.id !== courseId) return c;
        updatedCourse = {
          ...c,
          ownerId,
          createdBy: ownerObj?.username || ownerId,
          sharedWith: (c.sharedWith || []).filter(id => id !== ownerId),
          updatedAt: Date.now(),
        };
        return updatedCourse;
      }));
      return { success: true, course: updatedCourse };
    }
    try {
      const res = await apiFetch(`/api/courses/${encodeURIComponent(courseId)}/owner`, {
        method: 'PATCH',
        body: JSON.stringify({ ownerId }),
      });
      const data = await res.json().catch(() => ({})) as { course?: CourseProfile; error?: string };
      if (!res.ok) {
        return { success: false, error: data?.error || 'Could not update subject owner.' };
      }
      if (data?.course) {
        const updated = normalizeCourses([data.course])[0];
        setCourses(prev => prev.map(c => (c.id === updated.id ? updated : c)));
        void syncAllCloudState();
        return { success: true, course: updated };
      }
      return { success: false, error: 'Could not update subject owner.' };
    } catch {
      return { success: false, error: 'Network error while updating subject owner.' };
    }
  }, [apiFetch, coLecturerOptions, isDemoMode, registeredUsers, syncAllCloudState]);

  const handleUpdateCourseCoLecturers = useCallback(async (
    courseId: string,
    sharedWith: string[]
  ): Promise<{ success: boolean; course?: CourseProfile; error?: string }> => {
    courseEditedAtRef.current = Date.now();
    if (isDemoMode) {
      let updatedCourse: CourseProfile | undefined;
      setCourses(prev => prev.map(c => {
        if (c.id !== courseId) return c;
        updatedCourse = {
          ...c,
          sharedWith: sharedWith.filter(id => id && id !== c.ownerId),
          updatedAt: Date.now(),
        };
        return updatedCourse;
      }));
      return { success: true, course: updatedCourse };
    }
    try {
      const res = await apiFetch(`/api/courses/${encodeURIComponent(courseId)}/co-lecturers`, {
        method: 'PATCH',
        body: JSON.stringify({ sharedWith }),
      });
      const data = await res.json().catch(() => ({})) as { course?: CourseProfile; error?: string };
      if (!res.ok) {
        return { success: false, error: data?.error || 'Could not update co-lecturers.' };
      }
      if (data?.course) {
        const updated = normalizeCourses([data.course])[0];
        setCourses(prev => prev.map(c => (c.id === updated.id ? updated : c)));
        void syncAllCloudState();
        return { success: true, course: updated };
      }
      return { success: false, error: 'Could not update co-lecturers.' };
    } catch {
      return { success: false, error: 'Network error while updating co-lecturers.' };
    }
  }, [apiFetch, isDemoMode, syncAllCloudState]);

  const handleWeekChange = useCallback((week: string) => {
    courseEditedAtRef.current = Date.now();
    setSelectedWeek(week);
    saveUserCoursePref(activeCourse, week);
    if (activeCourse.trim()) {
      const matched = coursesRef.current.find(c => c.courseName.trim().toUpperCase() === activeCourse.trim().toUpperCase());
      if (matched) {
        const updated: CourseProfile = { ...matched, selectedWeek: week, updatedAt: Date.now() };
        setCourses(prev => prev.map(c => (c.id === matched.id ? updated : c)));
        persistCourseToServer(updated);
      }
    }
  }, [activeCourse, persistCourseToServer, saveUserCoursePref]);

  const handleIntegrationTypeChange = useCallback((nextType: IntegrationType) => {
    setIntegrationType(nextType);
    void apiFetch('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ integrationType: nextType }),
    }).catch(() => { /* ignore */ });
  }, [apiFetch]);

  const handleAdminEmailChange = useCallback((email: string) => {
    const trimmed = email.trim();
    setAdminEmail(trimmed);
    void apiFetch('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ adminEmail: trimmed }),
    }).catch(() => { /* ignore */ });
  }, [apiFetch]);

  const syncKnownStudentsToCloud = useCallback((students: PreRegisteredStudent[], targetCourseName?: string) => {
    if (!authTokenRef.current) return;
    courseEditedAtRef.current = Date.now();
    const courseLabel = (targetCourseName ?? activeCourseRef.current).trim();
    if (!courseLabel) return;
    const existing = coursesRef.current.find(
      c => c.courseName.trim().toUpperCase() === courseLabel.toUpperCase()
    );
    const now = Date.now();
    if (existing) {
      const updatedCourse: CourseProfile = { ...existing, students, updatedAt: now };
      setCourses(prev => prev.map(c => (c.id === updatedCourse.id ? updatedCourse : c)));
      persistCourseToServer(updatedCourse);
    } else if (isDemoMode) {
      const created: CourseProfile = {
        id: `DEMO_${toCourseKey(courseLabel)}`,
        courseName: courseLabel,
        selectedWeek: selectedWeek || 'W1',
        students,
        ownerId: currentUserId || 'admin',
        createdBy: currentAdminName || 'admin',
        sharedWith: [],
        createdAt: now,
        updatedAt: now,
      };
      setCourses(prev => [...prev, created]);
    } else {
      void apiFetch('/api/courses', {
        method: 'POST',
        body: JSON.stringify({
          courseName: courseLabel,
          selectedWeek: selectedWeek || 'W1',
          students,
        }),
      })
        .then(r => (r.ok ? r.json() : null))
        .then((resData: { course?: CourseProfile } | null) => {
          if (resData?.course) {
            const saved = normalizeCourses([resData.course])[0];
            setCourses(prev => [...prev.filter(c => c.id !== saved.id), saved]);
          }
        })
        .catch(() => { /* ignore */ });
    }
  }, [apiFetch, currentAdminName, currentUserId, isDemoMode, persistCourseToServer, selectedWeek, toCourseKey]);

  const handleUpdateKnownStudents = useCallback((students: PreRegisteredStudent[]) => {
    setKnownStudents(students);
    syncKnownStudentsToCloud(students);
  }, [syncKnownStudentsToCloud]);

  const handleDeleteHistoryItem = useCallback((timestamp: number, studentId: string) => {
    setTeacherHistory(prev => prev.filter(h => !(h.timestamp === timestamp && h.studentId === studentId)));
    void apiFetch(`/api/history/item?timestamp=${encodeURIComponent(timestamp)}&studentId=${encodeURIComponent(studentId)}`, {
      method: 'DELETE',
    }).catch(() => { /* ignore */ });
  }, [apiFetch]);

  const handleClearTeacherHistory = useCallback(() => {
    setTeacherHistory([]);
    void apiFetch('/api/history', { method: 'DELETE' }).catch(() => { /* ignore */ });
  }, [apiFetch]);

  const effectiveStudentCourse = scannedStudentSession.courseName || courseNameParam || activeCourse || '';
  const effectiveStudentCourseId = scannedStudentSession.courseId || courseIdParam || '';
  const effectiveStudentWeek = scannedStudentSession.week || weekParam || selectedWeek;

  // Load course roster when viewing Student QR check-in or switching active course
  useEffect(() => {
    if (isDemoMode) return;
    let cancelled = false;
    const loadRoster = async () => {
      const courseFilter = effectiveStudentCourse;
      const cidFilter = resolveCourseId(courseFilter, effectiveStudentCourseId);
      if (!courseFilter && !cidFilter) return;
      if (!isAuthenticated && !scannedStudentSession.checkinToken) return;

      // If authenticated and already have course students locally, sync immediately while verifying server
      if (isAuthenticated && courseFilter) {
        const localCourse =
          (cidFilter ? coursesRef.current.find(c => c.id === cidFilter) : undefined) ||
          coursesRef.current.find(c => normCourseKey(c.courseName) === normCourseKey(courseFilter));
        if (localCourse && Array.isArray(localCourse.students)) {
          setKnownStudents(localCourse.students);
        }
      }

      try {
        const params = new URLSearchParams();
        if (courseFilter) params.set('course', courseFilter);
        if (cidFilter) params.set('courseId', cidFilter);
        const res = isAuthenticated
          ? await apiFetch(`/api/student/roster?${params.toString()}`, { cache: 'no-store' })
          : await fetch(`/api/student/roster?${params.toString()}`, {
              cache: 'no-store',
              headers: scannedStudentSession.checkinToken
                ? { 'x-checkin-token': scannedStudentSession.checkinToken }
                : {},
            });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data?.students)) {
          setKnownStudents(data.students);
        }
      } catch { /* ignore */ }
    };
    void loadRoster();
    return () => { cancelled = true; };
  }, [isDemoMode, isAuthenticated, effectiveStudentCourse, effectiveStudentCourseId, scannedStudentSession.checkinToken, apiFetch, resolveCourseId]);

  const formatCloudPayload = useCallback((r: Student) => {
    const targetWeek = r.week || selectedWeek || 'W1';
    return {
      'Student ID': r.studentId,
      'Name': r.name,
      'Course Name': r.courseName || 'General Session',
      'Week': targetWeek,
      'Status': r.status,
      '[Course Name Here]': r.courseName || 'General Session',
      '[Date Here 1]': new Date(r.timestamp).toLocaleDateString(),
      '[Status Here]': r.status,
      [targetWeek]: r.status,
      'Reason': r.absenceReason || '',
      'Timestamp': new Date(r.timestamp).toISOString(),
    };
  }, [selectedWeek]);

  const syncToAirtable = useCallback(async (records: Record<string, Student>) => {
    if (isDemoMode || integrationType !== 'airtable') return;

    const aToken = localStorage.getItem('airtable-token');
    const baseId = localStorage.getItem('airtable-base-id');
    const tableName = localStorage.getItem('airtable-table-name') || 'Attendance';

    if (!aToken || !baseId) return;

    const airtableRecords = Object.values(records).map(r => ({
      fields: formatCloudPayload(r),
    }));

    try {
      await fetch(`https://api.airtable.com/v0/${baseId}/${tableName}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ records: airtableRecords }),
      });
    } catch (err) {
      console.error('Airtable sync failed', err);
    }
  }, [formatCloudPayload, integrationType, isDemoMode]);

  const checkAndClearForNewDay = useCallback(() => {
    if (isDemoMode) return;
    const today = new Date().toISOString().slice(0, 10);
    const lastScanDate = localStorage.getItem(LAST_SCAN_DATE_KEY);
    if (lastScanDate && lastScanDate !== today) {
      setAttendanceList([]);
    }
  }, [isDemoMode]);

  useEffect(() => {
    const timer = setTimeout(() => {
      checkAndClearForNewDay();
    }, 0);
    return () => clearTimeout(timer);
  }, [checkAndClearForNewDay]);

  const fetchFirebaseLiveAttendance = useCallback(async () => {
    if (isDemoMode || view !== 'teacher' || !isAuthenticated || !authTokenRef.current) return;
    const cid = resolveCourseId(activeCourse || '');
    if (!activeCourse.trim() && !cid && currentUserRole !== 'admin') {
      setAttendanceList([]);
      return;
    }
    try {
      const qs = new URLSearchParams();
      if (activeCourse) qs.set('course', activeCourse);
      if (cid) qs.set('courseId', cid);
      const res = await apiFetch(`/api/attendance/live?${qs.toString()}`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      const liveStudents: Student[] = Array.isArray(data?.students) ? data.students : [];
      setAttendanceList(liveStudents);
      if (liveStudents.length > 0) {
        setTeacherHistory(prev => {
          const combined = [...liveStudents, ...prev];
          return combined
            .filter((item, index, self) => index === self.findIndex(t => t.studentId === item.studentId && t.timestamp === item.timestamp))
            .sort((a, b) => b.timestamp - a.timestamp);
        });
      }
    } catch {
      console.warn('Polling failed');
    }
  }, [isDemoMode, view, isAuthenticated, activeCourse, currentUserRole, apiFetch, resolveCourseId]);

  useEffect(() => {
    if (!isDemoMode && view === 'teacher' && isAuthenticated) {
      const timer = setTimeout(() => {
        void fetchFirebaseLiveAttendance();
      }, 0);
      const interval = setInterval(() => {
        void fetchFirebaseLiveAttendance();
      }, 6000);
      return () => {
        clearTimeout(timer);
        clearInterval(interval);
      };
    }
  }, [fetchFirebaseLiveAttendance, view, isAuthenticated, isDemoMode]);

  const sendTestAdminEmail = useCallback(async (targetEmail?: string): Promise<{ success: boolean; message: string }> => {
    if (isDemoMode) {
      return {
        success: true,
        message: `Demo Sandbox: Simulated test email previewed for ${targetEmail || adminEmail || 'demo-admin@university.edu'} (no real email sent).`,
      };
    }
    try {
      const res = await apiFetch('/api/admin/test-email', {
        method: 'POST',
        body: JSON.stringify({ targetEmail, publicAppUrl: getPublicAppUrl() }),
      });
      const data = await res.json();
      return { success: Boolean(data?.success), message: data?.message || 'Test failed.' };
    } catch {
      return { success: false, message: 'Network error reaching server.' };
    }
  }, [adminEmail, apiFetch, isDemoMode]);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then((regs) => {
        regs.forEach((reg) => {
          void reg.update().catch(() => { /* ignore */ });
        });
      }).catch(() => { /* ignore */ });
    }
  }, []);

  const handleLogin = async (
    usernameOrEmail: string,
    password: string
  ): Promise<{
    success: boolean;
    message?: string;
    requiresActivationPin?: boolean;
    username?: string;
    challengeToken?: string;
  }> => {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ usernameOrEmail, password }),
      });
      const data = await readJsonSafe<{
        success?: boolean;
        message?: string;
        requiresActivationPin?: boolean;
        username?: string;
        challengeToken?: string;
        token?: string;
        user?: AppUser;
        session?: AdminSessionActivity;
      }>(res);

      if (!data) {
        if (isDevPreviewOrigin()) {
          return {
            success: false,
            message: 'This preview link requires your developer Google login. On mobile, please open the Shared App URL (ais-pre-...) instead.',
          };
        }
        if (res.status === 405) {
          return {
            success: false,
            message: 'Sign-in API returned HTTP 405 (static-only host). Please redeploy the latest update or open the live full-stack Shared App URL.',
          };
        }
        return {
          success: false,
          message: `Sign-in server returned an unexpected response (HTTP ${res.status}). Please refresh and try again.`,
        };
      }

      if (!res.ok || !data?.success || !data?.token || !data?.user) {
        return {
          success: false,
          requiresActivationPin: Boolean(data?.requiresActivationPin),
          username: data?.username,
          challengeToken: data?.challengeToken,
          message: data?.message || 'Invalid User Name / Email or Password.',
        };
      }

      hasInitializedUserPrefRef.current = false;
      courseEditedAtRef.current = 0;
      authTokenRef.current = data.token;
      setAuthToken(data.token);
      setIsAuthenticated(true);
      setCurrentAdminName(data.user.username);
      setCurrentUserId(data.user.id);
      setCurrentUserRole(data.user.role === 'admin' ? 'admin' : 'lecturer');
      if (data.session?.id) {
        setActiveSessionId(data.session.id);
      }
      localStorage.setItem(AUTH_KEY, 'true');
      localStorage.setItem(AUTH_TOKEN_KEY, data.token);
      setView('teacher');
      if (data.session) {
        setAdminSessions(prev => [data.session!, ...prev]);
      }
      return { success: true };
    } catch {
      if (isDevPreviewOrigin()) {
        return {
          success: false,
          message: 'Mobile sign-in is blocked on the ais-dev preview URL. Please open the Shared App URL (ais-pre-...) on mobile.',
        };
      }
      return { success: false, message: 'Network error while signing in. Please check your connection and try again.' };
    }
  };

  const handleSignUp = async (
    username: string,
    email: string,
    password: string
  ): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({
          username,
          email,
          password,
          publicAppUrl: getPublicAppUrl(),
        }),
      });
      const data = await readJsonSafe<{ success?: boolean; message?: string }>(res);
      if (!data) {
        return {
          success: false,
          message: isDevPreviewOrigin()
            ? 'Please open the Shared App URL (ais-pre-...) to register on mobile.'
            : `Registration server returned an unexpected response (HTTP ${res.status}).`,
        };
      }
      return {
        success: Boolean(data?.success),
        message: data?.message || 'Registration failed.',
      };
    } catch {
      return { success: false, message: 'Network error during sign up.' };
    }
  };

  const handleRequestPasswordReset = async (
    usernameOrEmail: string
  ): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ usernameOrEmail }),
      });
      const data = await readJsonSafe<{ success?: boolean; message?: string }>(res);
      if (!data) {
        return {
          success: false,
          message: `Password reset server returned an unexpected response (HTTP ${res.status}).`,
        };
      }
      return {
        success: Boolean(data.success),
        message:
          data.message ||
          'If an active account matches that username or email, a 6-digit password reset PIN has been sent.',
      };
    } catch {
      return { success: false, message: 'Network error while requesting password reset.' };
    }
  };

  const handleConfirmPasswordReset = async (params: {
    usernameOrEmail: string;
    pin: string;
    newPassword: string;
  }): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(params),
      });
      const data = await readJsonSafe<{ success?: boolean; message?: string }>(res);
      if (!data) {
        return {
          success: false,
          message: `Password reset server returned an unexpected response (HTTP ${res.status}).`,
        };
      }
      return {
        success: Boolean(res.ok && data.success),
        message: data.message || 'Could not reset password.',
      };
    } catch {
      return { success: false, message: 'Network error while updating password.' };
    }
  };

  const handleRequestAccountDeletion = async (params: {
    usernameOrEmail: string;
    reason: string;
  }): Promise<{ success: boolean; message: string }> => {
    if (isDemoMode) {
      return {
        success: true,
        message: 'Demo Sandbox: Simulated account deletion request logged in demo state.',
      };
    }
    try {
      const res = await apiFetch('/api/auth/delete-request', {
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify(params),
      });
      const data = await readJsonSafe<{ success?: boolean; message?: string }>(res);
      if (!data) {
        return {
          success: false,
          message: `Server returned an unexpected response (HTTP ${res.status}).`,
        };
      }
      return {
        success: Boolean(data?.success),
        message: data?.message || 'Could not submit deletion request.',
      };
    } catch {
      return { success: false, message: 'Network error submitting deletion request.' };
    }
  };

  // Admin Control Center Actions
  const handleDeleteUser = useCallback(async (userId: string) => {
    const targetUser = registeredUsers.find(u => u.id === userId);
    if (!targetUser || targetUser.role === 'admin' || targetUser.username.toLowerCase() === 'admin') return;
    setRegisteredUsers(prev => prev.filter(u => u.id !== userId));
    if (isDemoMode) return;
    await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}`, { method: 'DELETE' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode, registeredUsers]);

  const handleActivateWithPin = async (
    usernameOrEmail: string,
    pin: string,
    challengeToken?: string
  ): Promise<{ success: boolean; signedIn?: boolean; message: string }> => {
    try {
      const res = await fetch('/api/auth/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ usernameOrEmail, pin, challengeToken }),
      });
      const data = await readJsonSafe<{
        success?: boolean;
        message?: string;
        token?: string;
        user?: AppUser;
        session?: AdminSessionActivity;
      }>(res);

      if (res.ok && data?.success && data?.token && data?.user) {
        hasInitializedUserPrefRef.current = false;
        courseEditedAtRef.current = 0;
        authTokenRef.current = data.token;
        setAuthToken(data.token);
        setIsAuthenticated(true);
        setCurrentAdminName(data.user.username);
        setCurrentUserId(data.user.id);
        setCurrentUserRole(data.user.role === 'admin' ? 'admin' : 'lecturer');
        if (data.session?.id) {
          setActiveSessionId(data.session.id);
        }
        localStorage.setItem(AUTH_KEY, 'true');
        localStorage.setItem(AUTH_TOKEN_KEY, data.token);
        setView('teacher');
        if (data.session) {
          setAdminSessions(prev => [data.session!, ...prev]);
        }
        return {
          success: true,
          signedIn: true,
          message: data.message || 'Account activated and ready to use!',
        };
      }

      return {
        success: Boolean(res.ok && data?.success),
        signedIn: false,
        message: data?.message || 'Could not verify Activation PIN.',
      };
    } catch {
      return { success: false, signedIn: false, message: 'Network error while verifying Activation PIN.' };
    }
  };

  const handleActivateUser = useCallback(async (userId: string): Promise<{
    success: boolean;
    emailSent?: boolean;
    email?: string;
    pin?: string;
    error?: string;
  }> => {
    const now = Date.now();
    if (isDemoMode) {
      const target = registeredUsers.find(u => u.id === userId);
      const demoPin = String(Math.floor(100000 + Math.random() * 900000));
      setRegisteredUsers(prev =>
        prev.map(u =>
          u.id === userId
            ? {
                ...u,
                status: 'approved_pending_pin',
                approvedAt: u.approvedAt || now,
                activationSentAt: now,
                activationExpiresAt: now + 24 * 60 * 60 * 1000,
              }
            : u
        )
      );
      setAdminNotifications(prev =>
        prev.map(n => (n.type === 'user_signup' && n.userId === userId ? { ...n, read: true } : n))
      );
      return {
        success: true,
        emailSent: false,
        email: target?.email || '',
        pin: demoPin,
      };
    }
    try {
      const res = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/activate`, { method: 'POST' });
      const data = await readJsonSafe<{
        success?: boolean;
        status?: AppUser['status'];
        approvedAt?: number;
        activatedAt?: number;
        alreadyActive?: boolean;
        emailSent?: boolean;
        email?: string;
        pin?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data?.success) {
        return { success: false, error: data?.error || 'Could not approve user.' };
      }
      const nextStatus: AppUser['status'] = data.alreadyActive ? 'active' : (data.status || 'approved_pending_pin');
      setRegisteredUsers(prev =>
        prev.map(u =>
          u.id === userId
            ? {
                ...u,
                status: nextStatus,
                approvedAt: data.approvedAt || u.approvedAt || now,
                activatedAt: data.activatedAt || u.activatedAt,
              }
            : u
        )
      );
      setAdminNotifications(prev =>
        prev.map(n => (n.type === 'user_signup' && n.userId === userId ? { ...n, read: true } : n))
      );
      return {
        success: true,
        emailSent: Boolean(data.emailSent),
        email: data.email,
        pin: data.pin,
      };
    } catch {
      return { success: false, error: 'Network error while approving account.' };
    }
  }, [apiFetch, isDemoMode, registeredUsers]);

  const handleResendActivationEmail = useCallback(async (user: AppUser): Promise<{
    sent: boolean;
    activationUrl: string;
    pin?: string;
    email?: string;
    error?: string;
  }> => {
    if (isDemoMode) {
      return {
        sent: false,
        activationUrl: '',
        pin: String(Math.floor(100000 + Math.random() * 900000)),
        email: user.email,
      };
    }
    try {
      const res = await apiFetch(`/api/admin/users/${encodeURIComponent(user.id)}/resend-activation`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const data = await res.json();
      return {
        sent: Boolean(data?.sent),
        activationUrl: '',
        pin: data?.pin,
        email: data?.email || user.email,
        error: data?.error,
      };
    } catch {
      return { sent: false, activationUrl: '', error: 'Network error while resending PIN.' };
    }
  }, [apiFetch, isDemoMode]);

  const handleResetUserPassword = useCallback(async (params: {
    userId: string;
    newPassword: string;
    activateAccount?: boolean;
  }): Promise<{ success: boolean; error?: string }> => {
    if (isDemoMode) {
      const now = Date.now();
      setRegisteredUsers(prev =>
        prev.map(u =>
          u.id === params.userId
            ? {
                ...u,
                status: params.activateAccount ? 'active' : u.status,
                activatedAt: params.activateAccount ? (u.activatedAt || now) : u.activatedAt,
              }
            : u
        )
      );
      return { success: true };
    }
    try {
      const res = await apiFetch(`/api/admin/users/${encodeURIComponent(params.userId)}/reset-password`, {
        method: 'POST',
        body: JSON.stringify({
          newPassword: params.newPassword,
          activateAccount: Boolean(params.activateAccount),
        }),
      });
      const data = await readJsonSafe<{
        success?: boolean;
        status?: AppUser['status'];
        activatedAt?: number;
        error?: string;
      }>(res);
      if (!res.ok || !data?.success) {
        return { success: false, error: data?.error || 'Could not reset password.' };
      }
      setRegisteredUsers(prev =>
        prev.map(u =>
          u.id === params.userId
            ? {
                ...u,
                status: data.status || u.status,
                activatedAt: data.activatedAt || u.activatedAt,
              }
            : u
        )
      );
      void syncAllCloudState();
      return { success: true };
    } catch {
      return { success: false, error: 'Network error while resetting password.' };
    }
  }, [apiFetch, isDemoMode, syncAllCloudState]);

  const handleRevokeSession = useCallback(async (sessionId: string) => {
    const now = Date.now();
    setAdminSessions(prev =>
      prev.map(s => (s.id === sessionId ? { ...s, status: 'signed_out', lastActiveTime: now } : s))
    );
    if (isDemoMode) return;
    await apiFetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}/revoke`, { method: 'POST' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleClearInactiveSessions = useCallback(async () => {
    const staleThreshold = Date.now() - 2 * 60 * 1000;
    setAdminSessions(prev => prev.filter(s => s.status === 'active' && (s.lastActiveTime || 0) >= staleThreshold));
    if (isDemoMode) return;
    await apiFetch('/api/admin/sessions/inactive', { method: 'DELETE' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleMarkNotificationRead = useCallback(async (notifId: string) => {
    setAdminNotifications(prev => prev.map(n => (n.id === notifId ? { ...n, read: true } : n)));
    if (isDemoMode) return;
    await apiFetch(`/api/admin/notifications/${encodeURIComponent(notifId)}/read`, { method: 'PATCH' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleMarkAllNotificationsRead = useCallback(async () => {
    setAdminNotifications(prev => prev.map(n => ({ ...n, read: true })));
    if (isDemoMode) return;
    await apiFetch('/api/admin/notifications/read-all', { method: 'POST' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleClearNotifications = useCallback(async () => {
    setAdminNotifications([]);
    if (isDemoMode) return;
    await apiFetch('/api/admin/notifications', { method: 'DELETE' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleMarkUserNotificationRead = useCallback(async (notifId: string) => {
    setUserNotifications(prev => prev.map(n => (n.id === notifId ? { ...n, read: true } : n)));
    if (isDemoMode) return;
    await apiFetch(`/api/user/notifications/${encodeURIComponent(notifId)}/read`, { method: 'PATCH' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleMarkAllUserNotificationsRead = useCallback(async () => {
    setUserNotifications(prev => prev.map(n => ({ ...n, read: true })));
    if (isDemoMode) return;
    await apiFetch('/api/user/notifications/read-all', { method: 'POST' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleClearUserNotifications = useCallback(async () => {
    setUserNotifications([]);
    if (isDemoMode) return;
    await apiFetch('/api/user/notifications', { method: 'DELETE' }).catch(() => { /* ignore */ });
  }, [apiFetch, isDemoMode]);

  const handleNewSession = useCallback(async () => {
    setAttendanceList([]);
    if (isDemoMode) {
      if (activeCourse.trim()) {
        demoLiveByCourseRef.current[normCourseKey(activeCourse)] = [];
      }
      setDemoNotice(`Started a fresh live session for ${activeCourse || 'General Session'}.`);
      return;
    }
    const cid = resolveCourseId(activeCourse || '');
    const qs = new URLSearchParams();
    if (activeCourse) qs.set('course', activeCourse);
    if (cid) qs.set('courseId', cid);
    await apiFetch(`/api/attendance/session?${qs.toString()}`, {
      method: 'DELETE',
    }).catch(() => { /* ignore */ });
  }, [activeCourse, apiFetch, isDemoMode, resolveCourseId]);

  const handleEnterKiosk = useCallback(() => {
    setIsKioskMode(true);
    setView('student');
  }, []);

  const handleIssueQrToken = useCallback(async (params: {
    courseName: string;
    courseId?: string;
    week: string;
    requirePin?: boolean;
    rotatePin?: boolean;
    geoLat?: number;
    geoLng?: number;
    geoRad?: number;
  }): Promise<{
    success: boolean;
    qrToken?: string;
    iat?: number;
    exp?: number;
    pinRequired?: boolean;
    pin?: string;
  }> => {
    if (isDemoMode) {
      const now = Date.now();
      if (params.rotatePin) {
        demoPinRef.current = String(Math.floor(1000 + Math.random() * 9000));
      }
      const pinReq = params.requirePin !== false;
      return {
        success: true,
        qrToken: `demo_qr_${now}`,
        iat: now,
        exp: now + 15000,
        pinRequired: pinReq,
        pin: pinReq ? demoPinRef.current : '',
      };
    }
    try {
      const res = await apiFetch('/api/qr/token', {
        method: 'POST',
        body: JSON.stringify(params),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { success: false };
      }
      return {
        success: true,
        qrToken: data.qrToken,
        iat: data.iat,
        exp: data.exp,
        pinRequired: Boolean(data.pinRequired),
        pin: data.pin || '',
      };
    } catch {
      return { success: false };
    }
  }, [apiFetch, isDemoMode]);

  const addStudent = async (
    name: string,
    studentId: string,
    email: string,
    status: string,
    courseName: string,
    overrideTimestamp?: number,
    absenceReason?: string,
    week?: string,
    requireRegistered = false,
    overrideCourseId?: string,
    checkinToken?: string,
    pin?: string
  ): Promise<{ success: boolean; message: string; code?: string }> => {
    checkAndClearForNewDay();

    const targetWeek = week || selectedWeek || 'W1';
    const normSubmittedId = studentId.trim().replace(/\s+/g, '').toUpperCase();

    if (isDemoMode) {
      const cleanCourse = (courseName || activeCourse || 'General Session').trim();
      const normalizedStatus = status.trim().toUpperCase() || 'P';
      if (
        normalizedStatus === 'P' &&
        attendanceList.some(
          s => s.studentId.trim().replace(/\s+/g, '').toUpperCase() === normSubmittedId && s.status.trim().toUpperCase() === 'P'
        )
      ) {
        return { success: false, message: 'Attendance already recorded for this student ID.' };
      }
      const cleanName = name.trim().toUpperCase();
      const studentData: Student = {
        name: cleanName,
        studentId: normSubmittedId,
        email: email || `${normSubmittedId}@student.edu.my`,
        status: normalizedStatus,
        timestamp: overrideTimestamp || Date.now(),
        courseName: cleanCourse,
        courseId: overrideCourseId || resolveCourseId(cleanCourse) || undefined,
        absenceReason,
        week: targetWeek,
      };
      setAttendanceList(prev => {
        const next = [
          { ...studentData },
          ...prev.filter(s => s.studentId.trim().replace(/\s+/g, '').toUpperCase() !== normSubmittedId),
        ];
        demoLiveByCourseRef.current[normCourseKey(cleanCourse)] = next;
        return next;
      });
      setTeacherHistory(prev => [
        studentData,
        ...prev.filter(t => !(t.studentId.trim().replace(/\s+/g, '').toUpperCase() === normSubmittedId && t.timestamp === studentData.timestamp)),
      ]);
      if (!requireRegistered) {
        const existingIdx = knownStudents.findIndex(s => s.id.trim().replace(/\s+/g, '').toUpperCase() === normSubmittedId);
        let nextKnown: PreRegisteredStudent[] | null = null;
        if (existingIdx === -1) {
          nextKnown = [...knownStudents, { id: normSubmittedId, name: cleanName }];
        } else if (knownStudents[existingIdx].name.trim().toUpperCase() !== cleanName) {
          nextKnown = knownStudents.map((s, idx) => (idx === existingIdx ? { ...s, name: cleanName } : s));
        }
        if (nextKnown) {
          setKnownStudents(nextKnown);
          syncKnownStudentsToCloud(nextKnown, cleanCourse);
        }
      }
      return { success: true, message: 'Demo Sandbox: Attendance recorded locally (live database untouched).' };
    }

    if (requireRegistered) {
      if (
        status === 'P' &&
        attendanceList.some(
          s => s.studentId.trim().replace(/\s+/g, '').toUpperCase() === normSubmittedId && s.status === 'P'
        )
      ) {
        return { success: false, message: 'Attendance already recorded for this student ID.' };
      }
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (isKioskMode && authToken) {
          headers.Authorization = `Bearer ${authToken}`;
        }
        const res = await fetch('/api/student/checkin', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            name,
            studentId: normSubmittedId,
            email,
            status,
            courseName,
            courseId: overrideCourseId || effectiveStudentCourseId || resolveCourseId(courseName) || '',
            week: targetWeek,
            checkinToken,
            pin,
            deviceNonce: getOrCreateStudentDeviceNonce(),
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          return {
            success: false,
            message: data?.message || 'Submission failed.',
            code: typeof data?.code === 'string' ? data.code : undefined,
          };
        }
        const savedRecord: Student = data.record || {
          name,
          studentId: normSubmittedId,
          email,
          status,
          timestamp: overrideTimestamp || Date.now(),
          courseName,
          week: targetWeek,
        };
        setAttendanceList(prev => [
          { ...savedRecord },
          ...prev.filter(s => s.studentId.trim().replace(/\s+/g, '').toUpperCase() !== normSubmittedId),
        ]);
        setTeacherHistory(prev =>
          [savedRecord, ...prev.filter(t => !(t.studentId === savedRecord.studentId && t.timestamp === savedRecord.timestamp))]
        );
        if (integrationType === 'airtable') {
          await syncToAirtable({ [normSubmittedId]: savedRecord });
        }
        localStorage.setItem(LAST_SCAN_DATE_KEY, new Date().toISOString().slice(0, 10));
        return { success: true, message: data.message || 'Record submitted successfully.' };
      } catch {
        return { success: false, message: 'Connection lost. Please try again.' };
      }
    }

    const normStudentId = studentId.trim().replace(/\s+/g, '').toUpperCase();
    if (
      status.trim().toUpperCase() === 'P' &&
      attendanceList.some(
        s => s.studentId.trim().replace(/\s+/g, '').toUpperCase() === normStudentId && s.status.trim().toUpperCase() === 'P'
      )
    ) {
      return { success: false, message: 'Attendance already recorded for this student ID.' };
    }

    try {
      const resolvedCourseId = resolveCourseId(courseName, overrideCourseId);
      const res = await apiFetch('/api/attendance/manual', {
        method: 'POST',
        body: JSON.stringify({
          name,
          studentId: normStudentId,
          email,
          status: status.trim().toUpperCase(),
          courseName,
          courseId: resolvedCourseId || undefined,
          overrideTimestamp,
          absenceReason,
          week: targetWeek,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        return { success: false, message: data?.message || 'Failed to record attendance.' };
      }
      const studentData: Student = data.record || {
        name,
        studentId: normStudentId,
        email,
        status: status.trim().toUpperCase(),
        timestamp: overrideTimestamp || Date.now(),
        courseName,
        absenceReason,
        week: targetWeek,
      };
      const savedNormId = (studentData.studentId || normStudentId).trim().replace(/\s+/g, '').toUpperCase();
      setAttendanceList(prev => [
        { ...studentData },
        ...prev.filter(s => s.studentId.trim().replace(/\s+/g, '').toUpperCase() !== savedNormId),
      ]);
      setTeacherHistory(prev =>
        [studentData, ...prev.filter(t => !(t.studentId.trim().replace(/\s+/g, '').toUpperCase() === savedNormId && t.timestamp === studentData.timestamp))]
      );

      if (integrationType === 'airtable') {
        await syncToAirtable({ [savedNormId]: studentData });
      }

      const cleanId = savedNormId;
      const cleanName = name.trim().toUpperCase();
      const existingIdx = knownStudents.findIndex(s => s.id.trim().replace(/\s+/g, '').toUpperCase() === cleanId);
      let nextKnown: PreRegisteredStudent[] | null = null;
      if (existingIdx === -1) {
        nextKnown = [...knownStudents, { id: cleanId, name: cleanName }];
      } else if (knownStudents[existingIdx].name.trim().toUpperCase() !== cleanName) {
        nextKnown = knownStudents.map((s, idx) => (idx === existingIdx ? { ...s, name: cleanName } : s));
      }
      if (nextKnown) {
        setKnownStudents(nextKnown);
        syncKnownStudentsToCloud(nextKnown, courseName);
      }

      localStorage.setItem(LAST_SCAN_DATE_KEY, new Date().toISOString().slice(0, 10));
      return { success: true, message: data.message || 'Record submitted successfully.' };
    } catch {
      return { success: false, message: 'Connection lost. Please try again.' };
    }
  };

  const onRemoveStudents = async (ids: string[], courseName: string) => {
    const norm = (val: string) => val.trim().replace(/\s+/g, '').toUpperCase();
    const removeSet = new Set(ids.map(norm));
    setAttendanceList(prev => {
      const next = prev.filter(s => !removeSet.has(norm(s.studentId)));
      if (isDemoMode) {
        demoLiveByCourseRef.current[normCourseKey(courseName)] = next;
      }
      return next;
    });
    const now = Date.now();
    const removals: Student[] = ids.map(id => {
      const nid = norm(id);
      const student =
        attendanceList.find(s => norm(s.studentId) === nid) ||
        knownStudents.find(k => norm(k.id) === nid);
      return {
        studentId: id,
        name: student?.name || 'Unknown',
        email: `${id}@student.edu.my`,
        status: 'A',
        timestamp: now,
        courseName,
        absenceReason: 'Lecturer Override',
        week: selectedWeek || 'W1',
      };
    });

    if (removals.length > 0) {
      setTeacherHistory(prev => [...removals, ...prev]);
    }

    if (isDemoMode) return;

    await apiFetch('/api/attendance/remove', {
      method: 'POST',
      body: JSON.stringify({
        removals,
        courseName,
        courseId: resolveCourseId(courseName) || undefined,
      }),
    }).catch(() => { /* ignore */ });

    if (integrationType === 'airtable') {
      const airtableMap: Record<string, Student> = {};
      removals.forEach(r => { airtableMap[r.studentId] = r; });
      await syncToAirtable(airtableMap);
    }
  };

  const onBulkStatusUpdate = async (ids: string[], status: string, courseName: string, absenceReason?: string) => {
    const norm = (val: string) => val.trim().replace(/\s+/g, '').toUpperCase();
    const targetNormIds = Array.from(new Set(ids.map(norm).filter(Boolean)));
    if (targetNormIds.length === 0) return;

    const now = Date.now();
    const week = selectedWeek || 'W1';
    const nextStatus = status.trim().toUpperCase();
    const records: Student[] = [];
    const updatePayload: Record<string, Student> = {};

    const existingByNorm = new Map<string, Student>();
    for (const s of attendanceList) {
      existingByNorm.set(norm(s.studentId), s);
    }

    const knownByNorm = new Map<string, PreRegisteredStudent>();
    for (const k of knownStudents) {
      knownByNorm.set(norm(k.id), k);
    }

    for (const nid of targetNormIds) {
      const existing = existingByNorm.get(nid);
      const known = knownByNorm.get(nid);
      if (existing) {
        const updateData: Student = {
          ...existing,
          status: nextStatus,
          timestamp: now,
          courseName,
          absenceReason: nextStatus === 'P' ? '' : absenceReason,
          week,
        };
        records.push(updateData);
        updatePayload[existing.studentId] = updateData;
      } else if (known) {
        const updateData: Student = {
          name: known.name.trim(),
          studentId: nid,
          email: `${nid}@student.edu.my`,
          status: nextStatus,
          timestamp: now,
          courseName,
          absenceReason: nextStatus === 'P' ? '' : absenceReason,
          week,
        };
        records.push(updateData);
        updatePayload[nid] = updateData;
      }
    }

    if (records.length > 0) {
      const updatedNormSet = new Set(records.map(r => norm(r.studentId)));
      setAttendanceList(prev => {
        const next = [
          ...records,
          ...prev.filter(s => !updatedNormSet.has(norm(s.studentId))),
        ];
        if (isDemoMode) {
          demoLiveByCourseRef.current[normCourseKey(courseName)] = next;
        }
        return next;
      });
      setTeacherHistory(prev => [...records, ...prev]);
      if (isDemoMode) return;
      await apiFetch('/api/attendance/bulk', {
        method: 'POST',
        body: JSON.stringify({
          records,
          courseName,
          courseId: resolveCourseId(courseName) || undefined,
          week,
        }),
      }).catch(() => { /* ignore */ });
      if (integrationType === 'airtable') {
        await syncToAirtable(updatePayload);
      }
    }
  };

  const handleUpdateMatrixCell = useCallback(async (params: {
    studentId: string;
    name: string;
    courseName: string;
    week: string;
    status: 'P' | 'A' | 'M' | 'E';
    absenceReason?: string;
  }): Promise<{ success: boolean; message?: string }> => {
    if (isDemoMode) {
      const saved: Student = {
        studentId: params.studentId.trim().toUpperCase(),
        name: params.name.trim().toUpperCase(),
        email: `${params.studentId.trim().toUpperCase()}@student.edu.my`,
        courseName: params.courseName,
        courseId: resolveCourseId(params.courseName) || undefined,
        week: params.week.toUpperCase(),
        status: params.status,
        absenceReason: params.status === 'P' ? '' : params.absenceReason,
        timestamp: Date.now(),
      };
      setTeacherHistory(prev => [saved, ...prev]);
      const isCurrentWeek =
        params.week.toUpperCase() === (selectedWeek || 'W1').toUpperCase() &&
        normCourseKey(params.courseName) === normCourseKey(activeCourseRef.current);
      if (isCurrentWeek) {
        setAttendanceList(prev => {
          const next = [{ ...saved }, ...prev.filter(s => s.studentId !== saved.studentId)];
          demoLiveByCourseRef.current[normCourseKey(params.courseName)] = next;
          return next;
        });
      }
      return { success: true };
    }
    try {
      const isCurrentWeek =
        params.week.toUpperCase() === (selectedWeek || 'W1').toUpperCase() &&
        normCourseKey(params.courseName) === normCourseKey(activeCourseRef.current);
      const res = await apiFetch('/api/attendance/matrix-cell', {
        method: 'PUT',
        body: JSON.stringify({
          ...params,
          courseId: resolveCourseId(params.courseName) || undefined,
          updateLiveSession: isCurrentWeek,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success || !data?.record) {
        return { success: false, message: data?.error || 'Failed to update week record.' };
      }
      const saved = data.record as Student;
      setTeacherHistory(prev => [saved, ...prev]);
      if (isCurrentWeek) {
        setAttendanceList(prev => [{ ...saved }, ...prev.filter(s => s.studentId !== saved.studentId)]);
      }
      if (integrationType === 'airtable') {
        await syncToAirtable({ [saved.studentId]: saved });
      }
      return { success: true };
    } catch {
      return { success: false, message: 'Network error updating matrix cell.' };
    }
  }, [apiFetch, integrationType, isDemoMode, resolveCourseId, selectedWeek, syncToAirtable]);

  const handleSendTestRecord = async (courseName: string): Promise<{ success: boolean; message: string }> => {
    if (isDemoMode) {
      return {
        success: true,
        message: `Demo Sandbox: Simulated cloud sync check passed for "${courseName || 'Demo Session'}" (no live sheet modified).`,
      };
    }
    try {
      const res = await apiFetch('/api/queue/test', {
        method: 'POST',
        body: JSON.stringify({
          courseName: courseName || 'Connectivity Test',
          week: selectedWeek || 'W1',
        }),
      });
      const data = await res.json();
      if (integrationType === 'airtable' && data?.success) {
        const testRecord: Student = {
          name: 'CONNECTION TEST',
          studentId: 'TEST999',
          email: 'test@student.edu.my',
          status: 'P',
          timestamp: Date.now(),
          courseName: courseName || 'Connectivity Test',
          absenceReason: '',
          week: selectedWeek || 'W1',
        };
        await syncToAirtable({ TEST999: testRecord });
      }
      return { success: Boolean(data?.success), message: data?.message || 'Cloud test failed.' };
    } catch {
      return { success: false, message: 'Cloud test failed.' };
    }
  };

  const handleCheckPendingRecords = async (): Promise<{ success: boolean; message: string; count: number }> => {
    if (isDemoMode) {
      return {
        success: true,
        message: 'Demo Sandbox: 0 pending records in simulated sync queue.',
        count: 0,
      };
    }
    try {
      const res = await apiFetch('/api/queue', { cache: 'no-store' });
      const data = await res.json();
      return {
        success: Boolean(data?.success),
        message: data?.message || 'Status check failed.',
        count: typeof data?.count === 'number' ? data.count : 0,
      };
    } catch {
      return { success: false, message: 'Status check failed.', count: 0 };
    }
  };

  const handleClearPendingQueue = async (): Promise<{ success: boolean; message: string }> => {
    if (isDemoMode) {
      return { success: true, message: 'Demo Sandbox: Simulated sync queue cleared.' };
    }
    try {
      const res = await apiFetch('/api/queue', { method: 'DELETE' });
      const data = await res.json();
      return { success: Boolean(data?.success), message: data?.message || 'Failed to clear queue.' };
    } catch {
      return { success: false, message: 'Failed to clear queue.' };
    }
  };

  const handleForceSync = async (): Promise<{ success: boolean; message: string; syncedCount: number; errorCount: number; total: number }> => {
    if (isDemoMode) {
      return {
        success: true,
        message: 'Demo Sandbox: Simulated cloud sync complete.',
        syncedCount: attendanceList.length,
        errorCount: 0,
        total: attendanceList.length,
      };
    }
    try {
      const res = await apiFetch('/api/queue/sync', {
        method: 'POST',
        body: JSON.stringify({ week: selectedWeek }),
      });
      const data = await res.json();
      if (integrationType === 'airtable' && Array.isArray(data?.records) && data.records.length > 0) {
        const map: Record<string, Student> = {};
        for (const rec of data.records as Student[]) {
          map[rec.studentId] = rec;
        }
        await syncToAirtable(map);
        return {
          success: true,
          message: 'Synced pending records to Airtable.',
          syncedCount: data.records.length,
          errorCount: 0,
          total: data.records.length,
        };
      }
      return {
        success: Boolean(data?.success),
        message: data?.message || 'Sync complete.',
        syncedCount: data?.syncedCount || 0,
        errorCount: data?.errorCount || 0,
        total: data?.total || 0,
      };
    } catch {
      return { success: false, message: 'Trigger failed.', syncedCount: 0, errorCount: 0, total: 0 };
    }
  };

  const handleDemoRoleSwitch = useCallback((nextRole: 'admin' | 'lecturer') => {
    if (!isDemoMode || nextRole === currentUserRole) return;
    if (nextRole === 'admin') {
      setCurrentUserRole('admin');
      setCurrentAdminName('admin');
      setCurrentUserId('admin');
      setDemoNotice('Switched to Admin Demo view (full Control Center & Settings access).');
    } else {
      setCurrentUserRole('lecturer');
      setCurrentAdminName('dr_sara');
      setCurrentUserId('demo_lect_sara');
      const accessible = coursesRef.current.filter(
        c => c.ownerId === 'demo_lect_sara' || (c.sharedWith || []).includes('demo_lect_sara')
      );
      if (accessible.length > 0 && !accessible.some(c => normCourseKey(c.courseName) === normCourseKey(activeCourseRef.current))) {
        handleSelectCourse(accessible[0]);
      }
      setDemoNotice('Switched to Lecturer Demo view (signed in as dr_sara).');
    }
  }, [currentUserRole, handleSelectCourse, isDemoMode]);

  const handleDemoSimulateScan = async () => {
    if (!isDemoMode) return;
    const targetCourse = activeCourse.trim() || courses[0]?.courseName || '';
    if (!targetCourse) {
      setDemoNotice('No active subject selected. Create a subject or click "Reset Demo".');
      return;
    }
    const matchedCourse = courses.find(c => normCourseKey(c.courseName) === normCourseKey(targetCourse));
    const roster = knownStudents.length > 0 ? knownStudents : (matchedCourse?.students || []);
    if (roster.length === 0) {
      setDemoNotice(`No registered students in ${targetCourse} yet. Add students or click "Reset Demo".`);
      return;
    }
    const norm = (val: string) => val.trim().replace(/\s+/g, '').toUpperCase();
    const presentIds = new Set(
      attendanceList.filter(s => s.status.trim().toUpperCase() === 'P').map(s => norm(s.studentId))
    );
    const nextStudent = roster.find(s => !presentIds.has(norm(s.id)));
    if (!nextStudent) {
      setDemoNotice(`All ${roster.length} students in ${targetCourse} are checked in for ${selectedWeek}. Click "New Session" or open Tablet Mode.`);
      return;
    }
    const res = await addStudent(
      nextStudent.name,
      nextStudent.id,
      `${norm(nextStudent.id)}@student.edu.my`,
      'P',
      targetCourse,
      undefined,
      undefined,
      selectedWeek,
      true
    );
    if (res.success) {
      setView('teacher');
      setIsKioskMode(false);
      setDemoNotice(`Simulated QR scan: ${nextStudent.name} (${nextStudent.id}) checked in for ${selectedWeek}.`);
    } else {
      setDemoNotice(res.message);
    }
  };

  const [kioskToken] = useState(() => Date.now().toString());

  return (
    <div className="min-h-screen bg-gray-100 flex flex-col font-sans antialiased">
      {isDemoMode && (
        <div className="bg-slate-900 text-white border-b border-slate-800 px-3 sm:px-5 py-2.5">
          <div className="max-w-7xl mx-auto flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-3 min-w-0">
              <span className="inline-flex items-center self-start px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/30 text-indigo-200 text-[10px] font-bold uppercase tracking-wider shrink-0">
                Interactive Demo Sandbox
              </span>
              <p className="text-xs text-slate-300 truncate">
                {demoNotice || 'Sample data only — changes stay in this browser tab and never touch your live database or Google Sheets.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <div className="flex items-center bg-slate-800 p-0.5 rounded-lg border border-slate-700" role="group" aria-label="Demo Role Switcher">
                <button
                  type="button"
                  onClick={() => handleDemoRoleSwitch('admin')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors ${
                    currentUserRole === 'admin' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Admin
                </button>
                <button
                  type="button"
                  onClick={() => handleDemoRoleSwitch('lecturer')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors ${
                    currentUserRole === 'lecturer' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Lecturer
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handleDemoSimulateScan()}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold transition-colors whitespace-nowrap"
              >
                Simulate Student Scan
              </button>
              <button
                type="button"
                onClick={handleDemoReset}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-bold transition-colors whitespace-nowrap"
              >
                Reset Demo
              </button>
              <button
                type="button"
                onClick={handleDemoExit}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white text-[11px] font-bold transition-colors whitespace-nowrap"
              >
                Exit Demo
              </button>
            </div>
          </div>
        </div>
      )}
      {view === 'teacher' ? (
        isAuthenticated ? (
          <div className="flex-1 p-2 sm:p-4 overflow-x-hidden overflow-y-auto relative">
            <TeacherView
              attendanceList={attendanceList}
              onRemoveStudents={onRemoveStudents}
              onBulkStatusUpdate={onBulkStatusUpdate}
              onNewSession={handleNewSession}
              scriptUrl={scriptUrl}
              onScriptUrlChange={handleScriptUrlChange}
              scriptSecret={scriptSecret}
              scriptSecretConfigured={scriptSecretConfigured}
              scriptSecretFromEnv={scriptSecretFromEnv}
              onScriptSecretChange={handleScriptSecretChange}
              onOpenKiosk={handleEnterKiosk}
              onManualAdd={(name, id, email, status, courseName, reason) => addStudent(name, id, email, status, courseName, undefined, reason)}
              addStudent={addStudent}
              onLogout={handleLogout}
              knownStudents={knownStudents}
              onSendTestRecord={handleSendTestRecord}
              onCheckPendingRecords={handleCheckPendingRecords}
              onClearPendingQueue={handleClearPendingQueue}
              onForceSync={handleForceSync}
              onUpdateKnownStudents={handleUpdateKnownStudents}
              courseName={activeCourse}
              onCourseChange={handleCourseChange}
              courses={courses}
              onSelectCourse={handleSelectCourse}
              onAddCourse={handleAddCourse}
              onDeleteCourse={handleDeleteCourse}
              onFetchSheetTabs={handleFetchSheetTabs}
              onCheckSheetTabOwnership={handleCheckSheetTabOwnership}
              onSyncSheetCourses={handleSyncSheetCourses}
              onAssignCourseOwner={handleAssignCourseOwner}
              onUpdateCourseCoLecturers={handleUpdateCourseCoLecturers}
              coLecturerOptions={coLecturerOptions}
              selectedWeek={selectedWeek}
              onWeekChange={handleWeekChange}
              currentAdminName={currentAdminName}
              currentUserId={currentUserId}
              currentUserRole={currentUserRole}
              integrationType={integrationType}
              onIntegrationTypeChange={handleIntegrationTypeChange}
              firebaseDatabaseUrl={firebaseDatabaseUrl}
              teacherHistory={teacherHistory}
              onUpdateMatrixCell={handleUpdateMatrixCell}
              onDeleteHistoryItem={handleDeleteHistoryItem}
              onClearTeacherHistory={handleClearTeacherHistory}
              registeredUsers={registeredUsers}
              adminSessions={adminSessions}
              adminNotifications={adminNotifications}
              userNotifications={userNotifications}
              adminEmail={adminEmail}
              onAdminEmailChange={handleAdminEmailChange}
              onDeleteUser={handleDeleteUser}
              onActivateUser={handleActivateUser}
              onResendActivationEmail={handleResendActivationEmail}
              onResetUserPassword={handleResetUserPassword}
              onRevokeSession={handleRevokeSession}
              onClearInactiveSessions={handleClearInactiveSessions}
              onMarkNotificationRead={handleMarkNotificationRead}
              onMarkAllNotificationsRead={handleMarkAllNotificationsRead}
              onClearNotifications={handleClearNotifications}
              onMarkUserNotificationRead={handleMarkUserNotificationRead}
              onMarkAllUserNotificationsRead={handleMarkAllUserNotificationsRead}
              onClearUserNotifications={handleClearUserNotifications}
              onSendTestAdminEmail={sendTestAdminEmail}
              onRequestAccountDeletion={handleRequestAccountDeletion}
              onIssueQrToken={handleIssueQrToken}
            />
          </div>
        ) : (
          <LoginView
            onLogin={handleLogin}
            onSignUp={handleSignUp}
            onActivateWithPin={handleActivateWithPin}
            onRequestPasswordReset={handleRequestPasswordReset}
            onConfirmPasswordReset={handleConfirmPasswordReset}
            activationNotice={activationNotice}
            onDismissActivationNotice={() => setActivationNotice(null)}
          />
        )
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center p-3 sm:p-4 bg-gray-100">
          <div className="w-full max-w-md bg-white rounded-3xl shadow-xl p-5 sm:p-6 border border-gray-100">
            <StudentView
              markAttendance={(name, id, email, scannedWeek, scannedCourse, scannedCid, checkinTok, pin) =>
                addStudent(
                  name,
                  id,
                  email,
                  'P',
                  scannedCourse || effectiveStudentCourse || 'General Session',
                  undefined,
                  undefined,
                  scannedWeek || effectiveStudentWeek,
                  true,
                  scannedCid || effectiveStudentCourseId,
                  checkinTok,
                  pin
                )
              }
              token={token || (isKioskMode ? kioskToken : '')}
              qrSig={qrSigParam}
              pinRequired={pinParam}
              courseName={effectiveStudentCourse || undefined}
              courseId={effectiveStudentCourseId || undefined}
              week={effectiveStudentWeek}
              geoConstraints={latParam && lngParam ? { lat: parseFloat(latParam), lng: parseFloat(lngParam), radius: radParam ? parseFloat(radParam) : 150 } : undefined}
              bypassRestrictions={isKioskMode}
              isOfflineScan={isOfflineScan}
              isDemoMode={isDemoMode}
              knownStudents={knownStudents}
              onSessionScanned={(session) => {
                setScannedStudentSession(session);
              }}
              onSwitchToTeacher={() => {
                setIsKioskMode(false);
                setScannedStudentSession({});
                setView('teacher');
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
};

const App: React.FC = () => {
  const [isClassroomStandalone] = useState(
    () => new URLSearchParams(window.location.search).get('view') === 'classroom'
  );
  if (isClassroomStandalone) {
    return <StandaloneClassroomView />;
  }
  return <MainApp />;
};

export default App;
