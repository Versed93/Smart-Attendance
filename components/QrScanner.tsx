import React, { useRef, useEffect, useState } from 'react';
import jsQR from 'jsqr';
import { XCircleIcon } from './icons/XCircleIcon';
import { isScreenshotOrShareShortcut } from '../utils/qrSecurity';

interface QrScannerProps {
  onScan: (data: string) => void;
  onClose: () => void;
  onSecurityViolation?: (reason: string) => void;
}

export const QrScanner: React.FC<QrScannerProps> = ({ onScan, onClose, onSecurityViolation }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraReadyRef = useRef(false);
  const onViolationRef = useRef(onSecurityViolation);
  const onScanRef = useRef(onScan);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onViolationRef.current = onSecurityViolation;
  }, [onSecurityViolation]);

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    const triggerViolation = (reason: string) => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
      cameraReadyRef.current = false;
      onViolationRef.current?.(reason);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const violationReason = isScreenshotOrShareShortcut(e);
      if (violationReason) {
        e.preventDefault();
        e.stopPropagation();
        triggerViolation(violationReason);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && cameraReadyRef.current) {
        triggerViolation(
          'App switch, screenshot, or sharing detected while scanning QR. QR function blocked.'
        );
      }
    };

    const onBeforePrint = () => {
      triggerViolation('Print / save attempt detected during QR scan. QR function blocked.');
    };

    const onCopyOrCut = (e: ClipboardEvent) => {
      e.preventDefault();
      triggerViolation('Copy or sharing attempt detected during QR scan. QR function blocked.');
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      triggerViolation('Capture or save menu attempt detected during QR scan. QR function blocked.');
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('beforeprint', onBeforePrint);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('copy', onCopyOrCut, true);
    document.addEventListener('cut', onCopyOrCut, true);
    document.addEventListener('contextmenu', onContextMenu, true);

    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('beforeprint', onBeforePrint);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('copy', onCopyOrCut, true);
      document.removeEventListener('cut', onCopyOrCut, true);
      document.removeEventListener('contextmenu', onContextMenu, true);
    };
  }, []);

  useEffect(() => {
    let animationFrameId: number;
    let stream: MediaStream | null = null;
    let isMounted = true;
    cameraReadyRef.current = false;

    const tick = () => {
      if (videoRef.current && videoRef.current.readyState === videoRef.current.HAVE_ENOUGH_DATA && canvasRef.current) {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d');
        
        if (ctx) {
            canvas.height = video.videoHeight;
            canvas.width = video.videoWidth;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(imageData.data, imageData.width, imageData.height, {
              inversionAttempts: "dontInvert",
            });

            if (code) {
                onScanRef.current(code.data);
                return; // Stop scanning after a successful scan
            }
        }
      }
      animationFrameId = requestAnimationFrame(tick);
    };

    const startCamera = async () => {
      try {
        const newStream = await navigator.mediaDevices.getUserMedia({ 
            video: { facingMode: "environment" } 
        });

        if (!isMounted) {
            newStream.getTracks().forEach(track => track.stop());
            return;
        }
        
        stream = newStream;
        streamRef.current = newStream;

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.setAttribute("playsinline", "true"); // Required for iOS
          videoRef.current.play().catch(e => {
              if (e.name !== 'AbortError') {
                  console.error("Video play error:", e);
              }
          });
          cameraReadyRef.current = true;
          animationFrameId = requestAnimationFrame(tick);
        }
      } catch (err) {
        if (isMounted) {
            console.error("Camera Error:", err);
            setError("Could not access camera. Please check permissions.");
        }
      }
    };

    const videoEl = videoRef.current;
    startCamera();

    return () => {
      isMounted = false;
      cameraReadyRef.current = false;
      cancelAnimationFrame(animationFrameId);
      if (stream) {
        stream.getTracks().forEach(track => track.stop());
      }
      streamRef.current = null;
      if (videoEl) {
        videoEl.srcObject = null;
      }
    };
  }, []);

  return (
    <div
      onContextMenu={(e) => e.preventDefault()}
      className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4 select-none print:hidden"
      role="dialog"
      aria-modal="true"
    >
      <div className="relative w-full max-w-lg mx-auto bg-gray-900 rounded-2xl shadow-2xl overflow-hidden aspect-square">
        <video ref={videoRef} className="absolute inset-0 w-full h-full object-cover" playsInline />
        <canvas ref={canvasRef} className="hidden" />

        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
            <div className="w-2/3 h-2/3 border-4 border-white/50 rounded-2xl shadow-inner-strong" style={{ boxShadow: '0 0 0 999px rgba(0,0,0,0.5)' }}></div>
            <p className="mt-6 text-white font-bold bg-black/50 px-4 py-2 rounded-lg">Align QR code within the frame</p>
        </div>

        {error && <div className="absolute bottom-4 left-4 right-4 bg-red-500 text-white text-center p-3 rounded-lg text-sm font-bold">{error}</div>}
        
        <button onClick={onClose} className="absolute top-4 right-4 text-white bg-black/40 rounded-full p-2 hover:bg-black/60 transition-colors" aria-label="Close scanner">
            <XCircleIcon className="w-8 h-8"/>
        </button>
      </div>
    </div>
  );
};
