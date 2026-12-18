import { useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, Monitor, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { ScreenTarget } from '@/components/popup/core/screen-target';

/**
 * 实时画面 pane（只读）：优先视频轨，起不来自动切二进制帧通道（ack 背压）。
 * 状态机保证每一步都有出口，断流退避重连，失败不空白。
 */

type PreviewState =
  | 'starting'
  | 'negotiating'
  | 'awaiting-first-frame'
  | 'streaming'
  | 'reconnecting'
  | 'failed'
  | 'closed';

const MAX_RETRIES = 3;

type ResolutionValue = 'smooth' | 'standard' | 'sharp';
const RES_PRESETS: Record<ResolutionValue, { maxWidth: number; quality: number; fps: number }> = {
  smooth: { maxWidth: 640, quality: 50, fps: 10 },
  standard: { maxWidth: 1280, quality: 60, fps: 15 },
  sharp: { maxWidth: 1920, quality: 80, fps: 20 },
};

function initialTransport(target: ScreenTarget): 'webrtc' | 'jpeg' {
  return target.transport ?? (target.source === 'browser' || !target.source ? 'webrtc' : 'jpeg');
}

export function ScreenPane({ target, onClose }: { target: ScreenTarget; onClose: () => void }) {
  const t = useT();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [transport, setTransport] = useState<'webrtc' | 'jpeg'>(initialTransport(target));
  const [state, setState] = useState<PreviewState>('starting');
  const [detail, setDetail] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  /** 桌面源：可重选的窗口候选（定位歧义 / 窗口消失后的出口）。 */
  const [windows, setWindows] = useState<Array<{ id: number; title?: string }>>([]);
  const [windowId, setWindowId] = useState<number | null>(null);
  /** 失败后重试。 */
  const [nonce, setNonce] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const [fit, setFit] = useState(true);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [resolution, setResolution] = useState<ResolutionValue>('standard');
  const pendingConfigRef = useRef<{ maxWidth: number; quality: number; fps: number } | null>(null);

  useEffect(() => {
    setTransport(initialTransport(target));
    setHasFrame(false);
    setNatural(null);
    pendingConfigRef.current = null;
    setWindows([]);
    setWindowId(null);
    setState('starting');
    setDetail(null);
  }, [target]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let pc: RTCPeerConnection | null = null;
    let closed = false;
    let stopped = false;
    let retries = 0;
    let firstFrame = false;
    let switched = false;
    let timers: ReturnType<typeof setTimeout>[] = [];
    let mediaVideo: HTMLVideoElement | null = null;
    const clearTimers = (): void => {
      for (const timer of timers) clearTimeout(timer);
      timers = [];
    };
    const teardownVideo = (): void => {
      const video = mediaVideo ?? videoRef.current;
      if (!video) return;
      const stream = video.srcObject as MediaStream | null;
      video.onloadeddata = null;
      video.srcObject = null;
      stream?.getTracks().forEach((track) => track.stop());
      mediaVideo = null;
    };
    const schedule = (ms: number, fn: () => void): void => {
      timers.push(setTimeout(fn, ms));
    };
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const query = target.target
      ? `target=${encodeURIComponent(target.target)}&projectId=${target.projectId ?? 0}`
      : `instanceId=${encodeURIComponent(target.instanceId)}`;

    const fail = (text: string): void => {
      clearTimers();
      stopped = true;
      try {
        ws?.close();
      } catch {
        // ignore
      }
      if (wsRef.current === ws) wsRef.current = null;
      pc?.close();
      pc = null;
      teardownVideo();
      setState('failed');
      setDetail(text);
    };

    /** 视频轨起不来：自动切画面帧通道（只切一次，不打扰用户）。 */
    const fallback = (): void => {
      if (switched || closed) return;
      switched = true;
      clearTimers();
      try {
        ws?.close();
      } catch {
        // ignore
      }
      if (wsRef.current === ws) wsRef.current = null;
      pc?.close();
      pc = null;
      teardownVideo();
      setTransport('jpeg');
    };

    const connectJpeg = (): void => {
      if (closed) return;
      setState(retries === 0 ? 'starting' : 'reconnecting');
      setDetail(null);
      firstFrame = false;
      clearTimers();
      schedule(5_000, () => setState((s) => (s === 'starting' ? 'negotiating' : s)));
      schedule(15_000, () => setState((s) => (s === 'negotiating' ? 'awaiting-first-frame' : s)));
      schedule(30_000, () => {
        if (firstFrame || stopped) return;
        fail(t('preview.timeout'));
      });
      const socket = new WebSocket(
        target.peerId
          ? `${proto}://${location.host}/federation/screen/ws?peerId=${encodeURIComponent(target.peerId)}&${query}`
          : `${proto}://${location.host}/screen/ws?${query}`,
      );
      socket.binaryType = 'arraybuffer';
      ws = socket;
      wsRef.current = socket;
      socket.onopen = () => {
        if (pendingConfigRef.current) {
          socket.send(JSON.stringify({ type: 'config', ...pendingConfigRef.current }));
          pendingConfigRef.current = null;
        }
        if (target.source !== 'desktop') return;
        socket.send(JSON.stringify({ type: 'windows' }));
        if (windowId !== null) socket.send(JSON.stringify({ type: 'select-window', windowId }));
      };
      socket.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data) as {
              type?: string;
              status?: string;
              detail?: string;
              error?: string;
              windows?: Array<{ id: number; title?: string }>;
            };
            if (msg.type === 'windows') setWindows(msg.windows ?? []);
            else if (msg.type === 'error') setDetail(msg.error ?? t('preview.failed'));
            else if (msg.type === 'status' && msg.status === 'failed') fail(msg.detail ?? t('preview.failed'));
            else if (msg.type === 'status' && msg.status === 'closed') {
              stopped = true;
              setState('closed');
              setDetail(msg.detail ?? null);
            }
          } catch {
            // 非 JSON 文本忽略
          }
          return;
        }
        const jpeg = new Blob([ev.data as ArrayBuffer], { type: 'image/jpeg' });
        void createImageBitmap(jpeg).then((bitmap) => {
          const canvas = canvasRef.current;
          if (closed || !canvas) {
            bitmap.close();
            return;
          }
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          setNatural((prev) => (prev && prev.w === bitmap.width && prev.h === bitmap.height ? prev : { w: bitmap.width, h: bitmap.height }));
          canvas.getContext('bitmaprenderer')?.transferFromImageBitmap(bitmap);
          if (!firstFrame) {
            firstFrame = true;
            setHasFrame(true);
            setState('streaming');
          }
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ack' }));
        });
      };
      socket.onclose = () => {
        if (closed || switched || stopped) return;
        if (retries >= MAX_RETRIES) {
          fail(t('preview.disconnected'));
          return;
        }
        retries += 1;
        setState('reconnecting');
        schedule(500 * 2 ** retries, connectJpeg);
      };
      socket.onerror = () => socket.close();
    };

    const connectWebrtc = (): void => {
      if (closed) return;
      setState('starting');
      setDetail(null);
      firstFrame = false;
      clearTimers();
      schedule(5_000, () => setState((s) => (s === 'starting' ? 'negotiating' : s)));
      schedule(20_000, () => {
        if (!firstFrame) fallback();
      });
      const socket = new WebSocket(
        target.peerId
          ? `${proto}://${location.host}/federation/screen/signal?peerId=${encodeURIComponent(target.peerId)}&${query}`
          : `${proto}://${location.host}/screen/signal?${query}`,
      );
      ws = socket;
      wsRef.current = socket;
      const peer = new RTCPeerConnection({ iceServers: [] });
      pc = peer;
      const markFrame = (): void => {
        if (firstFrame) return;
        firstFrame = true;
        setHasFrame(true);
        setState('streaming');
      };
      peer.ontrack = (ev) => {
        if (closed || switched) return;
        const video = videoRef.current;
        if (!video) return;
        mediaVideo = video;
        video.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
        video.onloadeddata = () => {
          if (closed) return;
          if (video.videoWidth && video.videoHeight) setNatural({ w: video.videoWidth, h: video.videoHeight });
          markFrame();
        };
        void video.play().then(() => {
          if (!closed) markFrame();
        }).catch(() => {});
      };
      peer.onicecandidate = (ev) => {
        if (ev.candidate && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'candidate', candidate: ev.candidate.candidate, mid: ev.candidate.sdpMid ?? '0' }));
        }
      };
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed') fallback();
      };
      socket.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'answer' && typeof msg.sdp === 'string') {
          void peer.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => {});
        } else if (msg.type === 'candidate' && typeof msg.candidate === 'string') {
          void peer.addIceCandidate({ candidate: msg.candidate, sdpMid: String(msg.mid ?? '0') }).catch(() => {});
        } else if (msg.type === 'failed' || (msg.type === 'pcstate' && msg.state === 'failed')) {
          fallback();
        }
      };
      socket.onclose = () => {
        if (!closed && !switched && !firstFrame) fallback();
      };
      socket.onerror = () => socket.close();
    };

    if (transport === 'webrtc') connectWebrtc();
    else connectJpeg();

    return () => {
      closed = true;
      clearTimers();
      try {
        ws?.close();
      } catch {
        // ignore
      }
      if (wsRef.current === ws) wsRef.current = null;
      pc?.close();
      pc = null;
      teardownVideo();
    };
  }, [target, transport, t, nonce]);

  /** 失败详情的人话：macOS 权限拒绝给去系统设置的指引（pane 在观看端，开不了 A 的设置）。 */
  const detailText = (raw: string | null): string | null =>
    raw?.startsWith('permission-denied')
      ? t('preview.permissionDenied')
      : raw?.startsWith('window-minimized')
        ? t('preview.windowMinimized')
        : raw;

  const applyResolution = (value: ResolutionValue): void => {
    setResolution(value);
    pendingConfigRef.current = RES_PRESETS[value];
    if (transport === 'jpeg' && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', ...pendingConfigRef.current }));
      pendingConfigRef.current = null;
    } else if (transport === 'webrtc') {
      setTransport('jpeg');
    }
  };

  const statusText =
    state === 'starting'
      ? t('preview.starting')
      : state === 'negotiating'
        ? t('preview.negotiating')
        : state === 'awaiting-first-frame'
          ? t('preview.awaiting')
          : state === 'reconnecting'
            ? t('preview.reconnecting')
            : state === 'failed'
              ? (detailText(detail) ?? t('preview.failed'))
              : state === 'closed'
                ? (detailText(detail) ?? t('preview.closed'))
                : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex shrink-0 items-center gap-2 border-b border-edge/[0.08] px-2 py-1"
        style={{ backgroundColor: 'rgb(var(--w-neutral-900, 23 23 23) / var(--floating-opacity, 1))' }}
      >
        <Monitor className="h-3.5 w-3.5 shrink-0 text-neutral-300" />
        <span className="min-w-0 flex-1 truncate text-11 text-neutral-100">{target.label}</span>
        <div className="flex min-w-0 shrink items-center gap-1 overflow-hidden">
          {statusText && (
            <span className={cn('shrink-0 text-11', state === 'failed' ? 'text-red-300' : 'text-neutral-200')}>
              {statusText}
            </span>
          )}
          {state === 'failed' && (
            <button
              type="button"
              onClick={() => {
                setHasFrame(false);
                setDetail(null);
                setState('starting');
                setNonce((n) => n + 1);
              }}
              className="shrink-0 rounded bg-edge/[0.12] px-1.5 py-0.5 text-10 text-neutral-100 hover:bg-edge/[0.2]"
            >
              {t('preview.retry')}
            </button>
          )}
          {target.source === 'desktop' && windows.length > 1 && (
            <select
              value={windowId ?? ''}
              onChange={(e) => {
                const id = e.target.value ? Number(e.target.value) : null;
                setWindowId(id);
                setDetail(null);
                setState('starting');
                if (id !== null && state !== 'failed' && wsRef.current?.readyState === WebSocket.OPEN) {
                  wsRef.current.send(JSON.stringify({ type: 'select-window', windowId: id }));
                } else {
                  setNonce((n) => n + 1);
                }
              }}
              className="max-w-40 shrink-0 rounded bg-edge/[0.12] px-0.5 py-0.5 text-10 text-neutral-100"
            >
              <option value="">{t('preview.windowAuto')}</option>
              {windows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.title || `#${w.id}`}
                </option>
              ))}
            </select>
          )}
          <Tooltip label={t('preview.resolution')}>
            <select
              aria-label={t('preview.resolution')}
              value={resolution}
              onChange={(e) => applyResolution(e.target.value as ResolutionValue)}
              className="max-w-24 shrink-0 rounded bg-edge/[0.12] px-0.5 py-0.5 text-10 text-neutral-100"
            >
              <option value="smooth">{t('settings.previewSmooth')}</option>
              <option value="standard">{t('settings.previewStandard')}</option>
              <option value="sharp">{t('settings.previewSharp')}</option>
            </select>
          </Tooltip>
          <Tooltip label={fit ? t('preview.sizeActual') : t('preview.sizeFit')}>
            <button
              type="button"
              aria-label={fit ? t('preview.sizeActual') : t('preview.sizeFit')}
              onClick={() => setFit((v) => !v)}
              className="shrink-0 rounded p-0.5 text-neutral-200 hover:bg-edge/[0.12] hover:text-white"
            >
              {fit ? <Maximize2 className="h-3.5 w-3.5" /> : <Minimize2 className="h-3.5 w-3.5" />}
            </button>
          </Tooltip>
        </div>
        <Tooltip label={t('preview.closePane')} className="shrink-0">
          <button
            type="button"
            aria-label={t('preview.closePane')}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="rounded p-1 text-neutral-200 hover:bg-edge/[0.12] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
      <div className={cn('relative min-h-0 flex-1 bg-black', fit ? 'overflow-hidden' : 'overflow-auto')}>
        <div className={cn(fit ? 'h-full w-full' : 'flex min-h-full min-w-full items-center justify-center')}>
          {transport === 'webrtc' ? (
            <video
              ref={videoRef}
              muted
              playsInline
              autoPlay
              className={cn('block', fit ? 'h-full w-full object-contain' : 'max-w-none shrink-0')}
              style={!fit && natural ? { width: natural.w, height: natural.h } : undefined}
            />
          ) : (
            <canvas
              ref={canvasRef}
              className={cn('block', fit ? 'h-full w-full object-contain' : 'max-w-none shrink-0')}
              style={!fit && natural ? { width: natural.w, height: natural.h } : undefined}
            />
          )}
        </div>
        {!hasFrame && (
          <div className="absolute inset-0 grid place-items-center text-xs text-neutral-300">
            {state === 'failed' ? (detailText(detail) ?? t('preview.failed')) : t('preview.waiting')}
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/40 px-3 py-1 text-10 text-neutral-300">
          {t('preview.readonlyHint')}
        </div>
      </div>
    </div>
  );
}
