import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import QRCode from 'qrcode';
import { BrandLogoIcon } from './icons/BrandLogoIcon';
import { XMarkIcon } from './icons/XMarkIcon';
import {
  buildAttendanceQrUrl,
  getClassroomChannelName,
  getClassroomStorageKey,
  isDemoClassroomMode,
  postClassroomWindowClosed,
  readClassroomSyncState,
  requestAdaptiveFullscreen,
  toPublicAppBaseUrl,
  type ClassroomSyncPayload,
} from '../utils/classroomWindow';

export interface ClassroomDisplayProps {
  courseName: string;
  selectedWeek: string;
  qrData: string;
  currentTime: Date;
  qrErrorCorrection?: 'L' | 'M' | 'Q' | 'H';
  qrMargin?: number;
  geoPending?: boolean;
  pinRequired?: boolean;
  classroomPin?: string;
  pinDisplayMode?: 'hidden' | 'flash' | 'visible';
  pinVisibleUntil?: number;
  checkedInCount?: number;
  totalStudentsCount?: number;
  onClose: () => void;
  onToggleFullscreen?: () => void;
  isFullscreen?: boolean;
}

export const ClassroomDisplay: React.FC<ClassroomDisplayProps> = ({
  courseName,
  selectedWeek,
  qrData,
  currentTime,
  qrErrorCorrection = 'M',
  qrMargin = 2,
  geoPending = false,
  pinRequired = false,
  classroomPin = '',
  pinDisplayMode = 'hidden',
  pinVisibleUntil = 0,
  checkedInCount,
  totalStudentsCount,
  onClose,
  onToggleFullscreen,
  isFullscreen = false,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const qrSlotRef = useRef<HTMLDivElement | null>(null);
  const [qrImageUrl, setQrImageUrl] = useState<string>('');

  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerHeight : 800
  );
  const [slotDims, setSlotDims] = useState<{ width: number; height: number }>({
    width: 480,
    height: 480,
  });

  useEffect(() => {
    const updateContainer = () => {
      const el = containerRef.current;
      const nextHeight = el ? el.clientHeight || window.innerHeight : window.innerHeight;
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));

      const slot = qrSlotRef.current;
      if (slot) {
        const w = slot.clientWidth;
        const h = slot.clientHeight;
        setSlotDims((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };

    updateContainer();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        updateContainer();
      });
      if (containerRef.current) observer.observe(containerRef.current);
      if (qrSlotRef.current) observer.observe(qrSlotRef.current);
    }

    window.addEventListener('resize', updateContainer);
    window.addEventListener('orientationchange', updateContainer);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateContainer);
      window.removeEventListener('orientationchange', updateContainer);
    };
  }, []);

  const isTinyHeight = viewportHeight > 0 && viewportHeight < 460;
  const isCompactHeight = viewportHeight > 0 && viewportHeight < 620;

  const availableSide = Math.floor(Math.min(slotDims.width, slotDims.height));
  const qrCardSize = availableSide > 0 ? Math.max(112, Math.min(availableSide, 840)) : 320;
  const qrPadding = Math.max(6, Math.round(qrCardSize * 0.045));
  const qrBorderRadius = Math.max(14, Math.round(qrCardSize * 0.075));
  const qrInnerRadius = Math.max(8, qrBorderRadius - qrPadding);
  const qrBorderWidth = qrCardSize < 220 ? 4 : 8;

  useEffect(() => {
    if (!qrData || geoPending) return;
    let cancelled = false;

    void QRCode.toDataURL(
      qrData,
      {
        width: 720,
        margin: qrMargin,
        errorCorrectionLevel: qrErrorCorrection.toLowerCase() as 'low' | 'medium' | 'quartile' | 'high',
      },
      (err, url) => {
        if (err) {
          console.error(err);
          return;
        }
        if (!cancelled && url) {
          setQrImageUrl(url);
        }
      }
    );

    return () => {
      cancelled = true;
    };
  }, [qrData, qrErrorCorrection, qrMargin, geoPending]);

  return (
    <div
      ref={containerRef}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed inset-0 h-[100dvh] w-screen overflow-hidden bg-gray-900/95 backdrop-blur-lg z-[100] flex flex-col justify-between px-3 py-2.5 sm:px-6 sm:py-4 select-none print:hidden animate-in fade-in duration-300"
    >
      <div className="fixed top-3 right-3 sm:top-5 sm:right-5 z-20 flex items-center gap-2">
        {onToggleFullscreen && typeof document !== 'undefined' && document.fullscreenEnabled && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            className="flex items-center justify-center w-9 h-9 sm:w-11 sm:h-11 bg-white/10 hover:bg-white/20 border border-white/15 text-white rounded-xl sm:rounded-2xl active:scale-95 transition-all"
          >
            {isFullscreen ? (
              <svg className="w-4 h-4 sm:w-5 sm:h-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9 3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5 5.25 5.25" />
              </svg>
            ) : (
              <svg className="w-4 h-4 sm:w-5 sm:h-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
              </svg>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          title="Close Classroom View"
          aria-label="Close Classroom View"
          className="flex items-center justify-center w-9 h-9 sm:w-11 sm:h-11 bg-white/10 hover:bg-white/20 border border-white/15 text-white rounded-xl sm:rounded-2xl active:scale-95 transition-all"
        >
          <XMarkIcon className="w-5 h-5 sm:w-6 sm:h-6" />
        </button>
      </div>

      <header className="w-full flex items-center justify-center px-20 sm:px-28 pt-0.5 shrink-0">
        <div className="flex items-center justify-center gap-2.5 sm:gap-4 min-w-0">
          <div
            className={`flex items-center justify-center bg-gradient-to-br from-brand-primary to-brand-secondary text-white rounded-2xl shadow-lg shrink-0 transition-all ${
              isTinyHeight ? 'w-9 h-9 rounded-xl' : 'w-12 h-12'
            }`}
          >
            <BrandLogoIcon className={isTinyHeight ? 'w-5 h-5' : 'w-7 h-7'} />
          </div>
          <div className="min-w-0 text-left">
            <span
              className={`block font-black text-white tracking-tight leading-none truncate ${
                isTinyHeight ? 'text-sm sm:text-lg' : 'text-lg sm:text-2xl'
              }`}
            >
              SMART ATTENDANCE
            </span>
            <span
              className={`block text-[10px] font-bold text-white/55 uppercase tracking-[0.2em] truncate ${
                isTinyHeight ? 'mt-0.5' : 'mt-1.5'
              }`}
            >
              Classroom View
            </span>
          </div>
        </div>
      </header>

      <main
        className="flex-1 min-h-0 w-full flex flex-col items-center justify-center overflow-hidden"
        style={{
          gap: isTinyHeight ? '8px' : isCompactHeight ? '12px' : '18px',
          paddingTop: isTinyHeight
            ? '12px'
            : isCompactHeight
              ? 'clamp(18px, 4dvh, 36px)'
              : 'clamp(28px, 5.5dvh, 64px)',
          paddingBottom: isTinyHeight ? '4px' : '8px',
        }}
      >
        <div className="w-full max-w-5xl text-center text-white shrink-0 px-2">
          <p
            className="font-bold text-brand-light uppercase tracking-[0.28em] opacity-75 leading-none"
            style={{
              fontSize: 'clamp(0.625rem, min(2vw, 1.5dvh), 0.875rem)',
              marginBottom: isTinyHeight ? '2px' : '6px',
            }}
          >
            Join Session
          </p>
          <h2
            className="font-bold px-2 sm:px-4 line-clamp-2 break-words whitespace-normal leading-[1.12] max-w-4xl mx-auto"
            style={{
              fontSize: 'clamp(1.05rem, min(4.8vw, 4.4dvh), 3rem)',
              marginBottom: isTinyHeight ? '4px' : isCompactHeight ? '8px' : '12px',
            }}
          >
            {courseName || 'General Session'}
          </h2>
          <div className="flex items-center justify-center gap-2 sm:gap-2.5 flex-wrap">
            <div
              className="flex items-center gap-2 sm:gap-3 bg-white/5 rounded-full border border-white/10"
              style={{
                padding: isTinyHeight ? '3px 12px' : '6px 18px',
              }}
            >
              <span className="w-2 h-2 bg-red-500 rounded-full animate-pulse shrink-0"></span>
              <p
                className="font-mono font-bold tracking-tight tabular-nums leading-none"
                style={{ fontSize: 'clamp(0.875rem, min(3.4vw, 2.5dvh), 1.5rem)' }}
              >
                {currentTime.toLocaleTimeString([], { hour12: false })}
              </p>
            </div>
            <span
              className="font-bold uppercase tracking-widest rounded-full bg-white/10 border border-white/15 text-amber-300 leading-none"
              style={{
                fontSize: 'clamp(0.625rem, min(2vw, 1.4dvh), 0.75rem)',
                padding: isTinyHeight ? '5px 12px' : '8px 16px',
              }}
            >
              {selectedWeek.replace(/^W(\d+)$/i, 'WEEK $1')}
            </span>
            {typeof checkedInCount === 'number' && (
              <span
                className="font-bold uppercase tracking-widest rounded-full bg-emerald-500/15 border border-emerald-400/35 text-emerald-200 leading-none tabular-nums"
                style={{
                  fontSize: 'clamp(0.625rem, min(2vw, 1.4dvh), 0.75rem)',
                  padding: isTinyHeight ? '5px 12px' : '8px 16px',
                }}
              >
                Checked In: {checkedInCount}
                {typeof totalStudentsCount === 'number' && totalStudentsCount > 0
                  ? ` / ${totalStudentsCount}`
                  : ''}
              </span>
            )}
            {pinRequired && (() => {
              const nowMs = currentTime.getTime();
              const flashRemaining = pinDisplayMode === 'flash' ? Math.ceil((pinVisibleUntil - nowMs) / 1000) : 0;
              const isDisplayRequested =
                pinDisplayMode === 'visible' || (pinDisplayMode === 'flash' && flashRemaining > 0);
              if (isDisplayRequested) {
                return (
                  <span
                    className="font-mono font-black uppercase tracking-widest rounded-full bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 leading-none tabular-nums"
                    style={{
                      fontSize: 'clamp(0.7rem, min(2.4vw, 1.7dvh), 1rem)',
                      padding: isTinyHeight ? '4px 12px' : '7px 16px',
                    }}
                  >
                    PIN: {classroomPin || '••••'}{pinDisplayMode === 'flash' ? ` (${flashRemaining}s)` : ''}
                  </span>
                );
              }
              return (
                <span
                  className="font-bold uppercase tracking-widest rounded-full bg-amber-500/15 border border-amber-400/35 text-amber-200 leading-none"
                  style={{
                    fontSize: 'clamp(0.625rem, min(2vw, 1.4dvh), 0.75rem)',
                    padding: isTinyHeight ? '5px 12px' : '8px 16px',
                  }}
                >
                  PIN Required · Ask Lecturer
                </span>
              );
            })()}
          </div>
        </div>

        <div
          ref={qrSlotRef}
          className="flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden px-2"
        >
          <div
            onContextMenu={(e) => e.preventDefault()}
            className="bg-white shadow-2xl aspect-square flex items-center justify-center relative border-brand-primary/10 shrink-0 select-none"
            style={{
              width: `${qrCardSize}px`,
              height: `${qrCardSize}px`,
              padding: `${qrPadding}px`,
              borderRadius: `${qrBorderRadius}px`,
              borderWidth: `${qrBorderWidth}px`,
              WebkitTouchCallout: 'none',
            }}
          >
            {geoPending || !qrImageUrl ? (
              <div className="flex flex-col items-center justify-center text-center p-4 gap-3">
                <div className="animate-spin h-9 w-9 border-4 border-indigo-600 border-t-transparent rounded-full"></div>
                <p className="text-xs sm:text-sm font-bold text-gray-700">
                  {geoPending ? 'Locking classroom geolocation...' : 'Preparing live QR code...'}
                </p>
              </div>
            ) : (
              <img
                src={qrImageUrl}
                alt="Live Attendance QR Code"
                draggable={false}
                onContextMenu={(e) => e.preventDefault()}
                className="w-full h-full object-contain pointer-events-none select-none"
                style={{
                  borderRadius: `${qrInnerRadius}px`,
                  imageRendering: 'pixelated',
                }}
              />
            )}
          </div>
        </div>
      </main>

      <footer className="w-full max-w-6xl mx-auto text-center pt-1 sm:pt-2 shrink-0">
        <p className="text-[10px] sm:text-xs font-semibold text-white/60 tracking-wide">
          Developed with <span className="text-rose-400" aria-label="love">♥</span> by{' '}
          <span className="font-bold text-white/85">VERSED PLT</span> · Copyright © {new Date().getFullYear()}
        </p>
      </footer>
    </div>
  );
};

export const StandaloneClassroomView: React.FC = () => {
  const [urlParams] = useState(() => new URLSearchParams(window.location.search));
  const [syncState, setSyncState] = useState<ClassroomSyncPayload>(() => {
    const stored = readClassroomSyncState();
    const urlCourse = urlParams.get('c') || '';
    const urlCid = urlParams.get('cid') || '';
    const urlWeek = urlParams.get('w') || 'W1';
    const urlOffline = urlParams.get('offline') === 'true';
    const latStr = urlParams.get('lat');
    const lngStr = urlParams.get('lng');
    const hasUrlGeo = Boolean(latStr && lngStr && !Number.isNaN(Number(latStr)) && !Number.isNaN(Number(lngStr)));

    if (stored && stored.active) {
      return stored;
    }

    return {
      active: true,
      geoPending: false,
      baseUrl: toPublicAppBaseUrl(window.location.origin + window.location.pathname),
      courseName: urlCourse,
      courseId: urlCid || undefined,
      selectedWeek: urlWeek,
      isOfflineMode: urlOffline,
      isGeoEnabled: hasUrlGeo,
      teacherLocation: hasUrlGeo ? { lat: Number(latStr), lng: Number(lngStr) } : null,
      qrErrorCorrection: isDemoClassroomMode()
        ? 'M'
        : (localStorage.getItem('qr-error-correction') as 'L' | 'M' | 'Q' | 'H') || 'M',
      qrMargin: isDemoClassroomMode() ? 2 : parseInt(localStorage.getItem('qr-margin') || '2', 10),
      updatedAt: Date.now(),
    };
  });

  const [currentTime, setCurrentTime] = useState(() => new Date());
  const [fallbackBootIat] = useState<number>(() => Date.now());
  const [fallbackToken, setFallbackToken] = useState<{
    qrToken?: string;
    qrTokenIat?: number;
    qrTokenExpiresAt?: number;
    pinRequired?: boolean;
    classroomPin?: string;
  }>({});
  const effectiveToken =
    syncState.qrToken && (!fallbackToken.qrTokenIat || (syncState.qrTokenIat || 0) >= fallbackToken.qrTokenIat)
      ? syncState.qrToken
      : fallbackToken.qrToken;
  const effectiveIat =
    syncState.qrToken && (!fallbackToken.qrTokenIat || (syncState.qrTokenIat || 0) >= fallbackToken.qrTokenIat)
      ? syncState.qrTokenIat
      : fallbackToken.qrTokenIat;
  const effectivePinRequired =
    syncState.pinRequired !== undefined ? syncState.pinRequired : fallbackToken.pinRequired;
  const effectivePin = syncState.classroomPin || fallbackToken.classroomPin;

  const qrData = useMemo(() => {
    if (!effectiveToken && !isDemoClassroomMode()) {
      return '';
    }
    return buildAttendanceQrUrl({
      baseUrl: syncState.baseUrl,
      selectedWeek: syncState.selectedWeek,
      courseName: syncState.courseName,
      courseId: syncState.courseId,
      isOfflineMode: syncState.isOfflineMode,
      isGeoEnabled: syncState.isGeoEnabled,
      teacherLocation: syncState.teacherLocation,
      qrToken: effectiveToken,
      qrTokenIat: effectiveIat || fallbackBootIat,
      pinRequired: effectivePinRequired,
    });
  }, [
    syncState.baseUrl,
    syncState.selectedWeek,
    syncState.courseName,
    syncState.courseId,
    syncState.isOfflineMode,
    syncState.isGeoEnabled,
    syncState.teacherLocation,
    effectiveToken,
    effectiveIat,
    effectivePinRequired,
    fallbackBootIat,
  ]);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() => Boolean(document.fullscreenElement));

  const handleCloseWindow = useCallback(() => {
    postClassroomWindowClosed();
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        void document.exitFullscreen().catch(() => { /* ignore */ });
      }
    } catch { /* ignore */ }
    window.close();
    // If browser prevented window.close() because tab wasn't opened by script, return to main route
    setTimeout(() => {
      if (!window.closed) {
        window.location.href = isDemoClassroomMode()
          ? `${window.location.pathname}?demo=1`
          : window.location.pathname;
      }
    }, 150);
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => { /* ignore */ });
    } else {
      void requestAdaptiveFullscreen();
    }
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    // Attempt automatic fullscreen when browser permissions/kiosk mode allow it on extended display open
    if (!document.fullscreenElement) {
      void requestAdaptiveFullscreen().catch(() => { /* ignore */ });
    }
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const syncTokenMetaRef = useRef<{ qrToken?: string; qrTokenIat?: number; pinRequired?: boolean; classroomPin?: string }>({});
  const fallbackIatRef = useRef<number>(0);

  useEffect(() => {
    syncTokenMetaRef.current = {
      qrToken: syncState.qrToken,
      qrTokenIat: syncState.qrTokenIat,
      pinRequired: syncState.pinRequired,
      classroomPin: syncState.classroomPin,
    };
    fallbackIatRef.current = fallbackToken.qrTokenIat || 0;
  }, [syncState.qrToken, syncState.qrTokenIat, syncState.pinRequired, syncState.classroomPin, fallbackToken.qrTokenIat]);

  useEffect(() => {
    const refreshFallbackTokenIfNeeded = () => {
      const { qrToken, qrTokenIat, pinRequired, classroomPin } = syncTokenMetaRef.current;
      if (isDemoClassroomMode()) {
        const tokenAge = Date.now() - (qrTokenIat || 0);
        const fallbackAge = Date.now() - fallbackIatRef.current;
        if (qrToken && tokenAge < 15000) return;
        if (fallbackIatRef.current && fallbackAge < 15000) return;
        const now = Date.now();
        setFallbackToken({
          qrToken: `demo_qr_${now}`,
          qrTokenIat: now,
          qrTokenExpiresAt: now + 60000,
          pinRequired: Boolean(pinRequired),
          classroomPin: classroomPin || '4829',
        });
      } else if (typeof BroadcastChannel !== 'undefined' && (!qrToken || Date.now() - (qrTokenIat || 0) >= 16000)) {
        try {
          const ch = new BroadcastChannel(getClassroomChannelName());
          ch.postMessage({ type: 'CLASSROOM_REQUEST_STATE' });
          ch.close();
        } catch {
          // Ignore channel errors
        }
      }
    };

    refreshFallbackTokenIfNeeded();
    const timer = setInterval(() => {
      setCurrentTime(new Date());
      refreshFallbackTokenIfNeeded();
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const mergeSyncPayload = (prev: ClassroomSyncPayload, incoming: ClassroomSyncPayload): ClassroomSyncPayload => ({
      ...prev,
      ...incoming,
      qrToken: incoming.qrToken || prev.qrToken,
      qrTokenIat: incoming.qrTokenIat ?? prev.qrTokenIat,
      qrTokenExpiresAt: incoming.qrTokenExpiresAt ?? prev.qrTokenExpiresAt,
      classroomPin: incoming.pinRequired === false ? '' : (incoming.classroomPin || prev.classroomPin),
    });

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(getClassroomChannelName());
      channel.onmessage = (event: MessageEvent<{ type?: string; payload?: ClassroomSyncPayload }>) => {
        if (!event?.data) return;
        if (event.data.type === 'CLASSROOM_STATE_UPDATE' && event.data.payload) {
          if (event.data.payload.active === false) {
            window.close();
            return;
          }
          const incoming = event.data.payload;
          setSyncState((prev) => mergeSyncPayload(prev, incoming));
        }
      };
      try {
        channel.postMessage({ type: 'CLASSROOM_REQUEST_STATE' });
      } catch {
        // Ignore
      }
    }

    const storageKey = getClassroomStorageKey();
    const onStorage = (e: StorageEvent) => {
      if (e.key === storageKey && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue) as ClassroomSyncPayload;
          if (parsed.active === false) {
            window.close();
            return;
          }
          setSyncState((prev) => mergeSyncPayload(prev, parsed));
        } catch {
          // Ignore invalid JSON
        }
      }
    };

    const onBeforeUnload = () => {
      postClassroomWindowClosed();
    };

    window.addEventListener('storage', onStorage);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      channel?.close();
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  return (
    <ClassroomDisplay
      courseName={syncState.courseName}
      selectedWeek={syncState.selectedWeek}
      qrData={qrData}
      currentTime={currentTime}
      qrErrorCorrection={syncState.qrErrorCorrection}
      qrMargin={syncState.qrMargin}
      geoPending={Boolean(syncState.geoPending)}
      pinRequired={Boolean(effectivePinRequired)}
      classroomPin={effectivePin || ''}
      pinDisplayMode={syncState.pinDisplayMode || 'hidden'}
      pinVisibleUntil={syncState.pinVisibleUntil || 0}
      checkedInCount={syncState.checkedInCount}
      totalStudentsCount={syncState.totalStudentsCount}
      onClose={handleCloseWindow}
      onToggleFullscreen={handleToggleFullscreen}
      isFullscreen={isFullscreen}
    />
  );
};
