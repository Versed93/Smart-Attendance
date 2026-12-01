const DEVICE_NONCE_KEY = 'attendance-student-device-nonce-v1';
const QR_SECURITY_BLOCK_KEY = 'attendance-qr-security-block-v1';
export const QR_SECURITY_BLOCK_DURATION_MS = 120 * 1000;

export interface QrSecurityBlockState {
  reason: string;
  blockedAt: number;
  expiresAt: number;
}

const SHARED_UA_RULES: Array<{ pattern: RegExp; platform: string }> = [
  { pattern: /\bwhatsapp\b/i, platform: 'WhatsApp' },
  { pattern: /\btelegram\b/i, platform: 'Telegram' },
  { pattern: /\b(?:fban|fbav|fb_iab|fb4a|fbsv)\b/i, platform: 'Facebook' },
  { pattern: /\b(?:messenger|orca)\b/i, platform: 'Messenger' },
  { pattern: /\binstagram\b/i, platform: 'Instagram' },
  { pattern: /\b(?:tiktok|bytedancewebview|musical_ly|trill)\b/i, platform: 'TikTok' },
  { pattern: /\bsnapchat\b/i, platform: 'Snapchat' },
  { pattern: /\bline\//i, platform: 'LINE' },
  { pattern: /\b(?:micromessenger|wechat)\b/i, platform: 'WeChat' },
  { pattern: /\b(?:twitter|twitterandroid)\b/i, platform: 'X (Twitter)' },
  { pattern: /\bdiscord\b/i, platform: 'Discord' },
  { pattern: /\bslack\b/i, platform: 'Slack' },
  { pattern: /\bteams\//i, platform: 'Microsoft Teams' },
  { pattern: /\blinkedinapp\b/i, platform: 'LinkedIn' },
  { pattern: /\bpinterest\b/i, platform: 'Pinterest' },
  { pattern: /\bviber\b/i, platform: 'Viber' },
  { pattern: /\bkakaotalk\b/i, platform: 'KakaoTalk' },
  { pattern: /\bqq\//i, platform: 'QQ' },
];

const SHARED_HOST_RULES: Array<{ pattern: RegExp; platform: string }> = [
  { pattern: /(^|\.)wa\.me$|(^|\.)whatsapp\.com$/i, platform: 'WhatsApp' },
  { pattern: /(^|\.)t\.me$|(^|\.)telegram\.org$|(^|\.)telegram\.me$/i, platform: 'Telegram' },
  { pattern: /(^|\.)instagram\.com$/i, platform: 'Instagram' },
  { pattern: /(^|\.)facebook\.com$|(^|\.)fb\.com$|(^|\.)fb\.me$/i, platform: 'Facebook' },
  { pattern: /(^|\.)m\.me$|(^|\.)messenger\.com$/i, platform: 'Messenger' },
  { pattern: /(^|\.)discord\.com$|(^|\.)discordapp\.com$/i, platform: 'Discord' },
  { pattern: /(^|\.)slack\.com$/i, platform: 'Slack' },
  { pattern: /(^|\.)teams\.microsoft\.com$/i, platform: 'Microsoft Teams' },
  { pattern: /(^|\.)mail\.google\.com$|(^|\.)outlook\.live\.com$|(^|\.)outlook\.office\.com$/i, platform: 'Email' },
  { pattern: /(^|\.)line\.me$/i, platform: 'LINE' },
  { pattern: /(^|\.)wechat\.com$/i, platform: 'WeChat' },
  { pattern: /(^|\.)snapchat\.com$/i, platform: 'Snapchat' },
  { pattern: /(^|\.)tiktok\.com$/i, platform: 'TikTok' },
  { pattern: /(^|\.)x\.com$|(^|\.)t\.co$|(^|\.)twitter\.com$/i, platform: 'X (Twitter)' },
  { pattern: /(^|\.)reddit\.com$/i, platform: 'Reddit' },
  { pattern: /(^|\.)linkedin\.com$/i, platform: 'LinkedIn' },
  { pattern: /(^|\.)pinterest\.com$/i, platform: 'Pinterest' },
  { pattern: /(^|\.)photos\.google\.com$|(^|\.)drive\.google\.com$|(^|\.)dropbox\.com$|(^|\.)onedrive\.live\.com$/i, platform: 'Cloud / Photo Share' },
];

export function detectSharedPlatformFromMetadata(params: {
  userAgent?: string;
  referer?: string;
  urlSearch?: string;
}): { blocked: boolean; platform?: string; reason?: string } {
  const ua = String(params.userAgent || '');
  for (const rule of SHARED_UA_RULES) {
    if (rule.pattern.test(ua)) {
      return {
        blocked: true,
        platform: rule.platform,
        reason: `Blocked: Attendance QR cannot be opened inside ${rule.platform}. Scan the live QR code directly in class using your browser.`,
      };
    }
  }

  const ref = String(params.referer || '').trim();
  if (ref) {
    try {
      const refHost = new URL(ref).hostname.toLowerCase();
      for (const rule of SHARED_HOST_RULES) {
        if (rule.pattern.test(refHost)) {
          return {
            blocked: true,
            platform: rule.platform,
            reason: `Blocked: Attendance QR links shared via ${rule.platform} are not permitted. Scan the live QR code directly in class.`,
          };
        }
      }
    } catch {
      // Ignore malformed referrer
    }
  }

  const search = String(params.urlSearch || '').trim();
  if (search) {
    try {
      const qs = new URLSearchParams(search);
      const utmSource = (qs.get('utm_source') || '').trim().toLowerCase();
      if (qs.has('fbclid') || qs.has('igshid') || qs.has('ttclid') || qs.has('twclid')) {
        return {
          blocked: true,
          platform: 'Social Platform',
          reason: 'Blocked: Shared social media links are not permitted. Scan the live QR code directly in class.',
        };
      }
      if (
        /^(whatsapp|telegram|facebook|instagram|messenger|discord|tiktok|snapchat|line|wechat|twitter|x|slack|teams)$/i.test(
          utmSource
        )
      ) {
        return {
          blocked: true,
          platform: utmSource,
          reason: `Blocked: Links shared from ${utmSource} are not permitted. Scan the live QR code directly in class.`,
        };
      }
    } catch {
      // Ignore malformed query string
    }
  }

  return { blocked: false };
}

export function detectBrowserSharedPlatform(): { blocked: boolean; platform?: string; reason?: string } {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { blocked: false };
  }
  return detectSharedPlatformFromMetadata({
    userAgent: navigator.userAgent,
    referer: typeof document !== 'undefined' ? document.referrer : '',
    urlSearch: window.location.search,
  });
}

let memoryDeviceNonce = '';

export function getOrCreateStudentDeviceNonce(): string {
  if (typeof window === 'undefined') return '';
  try {
    const existing = window.localStorage.getItem(DEVICE_NONCE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{16,64}$/.test(existing)) {
      memoryDeviceNonce = existing;
      return existing;
    }
  } catch {
    // Ignore storage error
  }
  if (memoryDeviceNonce) return memoryDeviceNonce;

  const bytes = new Uint8Array(16);
  if (typeof window.crypto !== 'undefined' && typeof window.crypto.getRandomValues === 'function') {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  memoryDeviceNonce = generated;
  try {
    window.localStorage.setItem(DEVICE_NONCE_KEY, generated);
  } catch {
    // Ignore storage error
  }
  return generated;
}

export function getQrSecurityBlock(): (QrSecurityBlockState & { remainingMs: number }) | null {
  if (typeof window === 'undefined') return null;
  const now = Date.now();
  for (const storage of [window.sessionStorage, window.localStorage]) {
    try {
      const raw = storage.getItem(QR_SECURITY_BLOCK_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as QrSecurityBlockState;
      if (parsed && typeof parsed.expiresAt === 'number' && parsed.expiresAt > now && parsed.reason) {
        return {
          ...parsed,
          remainingMs: parsed.expiresAt - now,
        };
      }
      storage.removeItem(QR_SECURITY_BLOCK_KEY);
    } catch {
      // Ignore storage error
    }
  }
  return null;
}

export function triggerQrSecurityBlock(
  reason: string,
  durationMs: number = QR_SECURITY_BLOCK_DURATION_MS
): QrSecurityBlockState {
  const now = Date.now();
  const state: QrSecurityBlockState = {
    reason:
      reason ||
      'Screenshot, photo capture, or sharing attempt detected. QR attendance is blocked.',
    blockedAt: now,
    expiresAt: now + Math.max(15_000, durationMs),
  };
  if (typeof window !== 'undefined') {
    const serialized = JSON.stringify(state);
    try {
      window.sessionStorage.setItem(QR_SECURITY_BLOCK_KEY, serialized);
    } catch {
      // Ignore storage error
    }
    try {
      window.localStorage.setItem(QR_SECURITY_BLOCK_KEY, serialized);
    } catch {
      // Ignore storage error
    }
  }
  return state;
}

export function clearQrSecurityBlock(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(QR_SECURITY_BLOCK_KEY);
  } catch {
    // Ignore
  }
  try {
    window.localStorage.removeItem(QR_SECURITY_BLOCK_KEY);
  } catch {
    // Ignore
  }
}

export function isScreenshotOrShareShortcut(e: KeyboardEvent): string | null {
  const key = (e.key || '').toLowerCase();
  const code = (e.code || '').toLowerCase();
  const mod = e.metaKey || e.ctrlKey;

  if (key === 'printscreen' || code === 'printscreen') {
    return 'Screenshot capture attempt detected (PrintScreen). QR function blocked.';
  }
  if (mod && e.shiftKey && ['3', '4', '5', '6', 's'].includes(key)) {
    return 'Screen capture / share shortcut detected. QR function blocked.';
  }
  if (mod && key === 'p') {
    return 'Print / Save PDF attempt detected. QR function blocked.';
  }
  if (mod && key === 's') {
    return 'Save page / QR image attempt detected. QR function blocked.';
  }
  if (key === 'f12' || (mod && e.shiftKey && ['i', 'j', 'c'].includes(key))) {
    return 'Inspection shortcut detected while QR was active. QR function blocked.';
  }
  if (mod && !e.shiftKey && ['c', 'x'].includes(key)) {
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase();
    const isEditable =
      tag === 'input' || tag === 'textarea' || Boolean(target?.isContentEditable);
    if (!isEditable) {
      return 'Copy / share attempt detected on QR screen. QR function blocked.';
    }
  }
  return null;
}

export function scrubQrUrlFromAddressBar(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const sensitiveKeys = [
      't',
      'sig',
      'pin',
      'c',
      'cid',
      'w',
      'lat',
      'lng',
      'rad',
      'offline',
      'fbclid',
      'igshid',
      'ttclid',
      'twclid',
    ];
    let changed = false;
    for (const k of sensitiveKeys) {
      if (url.searchParams.has(k)) {
        url.searchParams.delete(k);
        changed = true;
      }
    }
    if (changed) {
      const qs = url.searchParams.toString();
      window.history.replaceState({}, '', `${url.pathname}${qs ? `?${qs}` : ''}`);
    }
  } catch {
    // Ignore URL errors
  }
}
