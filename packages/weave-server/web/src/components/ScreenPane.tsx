import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Globe, Loader2, Maximize2, Minimize2, Minus, Monitor, Network, Server, Signal, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { Combobox } from '@/components/ui/combobox';
import { cn } from '@/lib/utils';
import { targetKeyOf, type ScreenTarget } from '@/components/popup/core/screen-target';

/**
 * 实时画面 pane（只读）：优先视频轨，起不来自动切二进制帧通道（ack 背压）。
 * 状态机保证每一步都有出口，断流退避重连，失败不空白。
 */

type PreviewState =
  | 'starting'
  | 'negotiating'
  | 'capture-starting'
  | 'awaiting-first-frame'
  | 'streaming'
  | 'reconnecting'
  | 'stalled'
  | 'failed'
  | 'closed';

type ConnectionPathId = 'lan' | 'ipv6' | 'nat' | 'relay';
type ConnectionPathStatus = 'connected' | 'probing' | 'interrupted' | 'unused' | 'standby' | 'failed';
type ConnectionPathState = { status: ConnectionPathStatus; latencyMs?: number; order?: number };
type ConnectionPaths = Record<ConnectionPathId, ConnectionPathState>;

const MAX_RETRIES = 3;

function initialConnectionPaths(transport: 'webrtc' | 'jpeg'): ConnectionPaths {
  return transport === 'webrtc'
    ? {
        lan: { status: 'unused' },
        ipv6: { status: 'unused' },
        nat: { status: 'unused' },
        relay: { status: 'standby' },
      }
    : {
        lan: { status: 'unused' },
        ipv6: { status: 'unused' },
        nat: { status: 'unused' },
        relay: { status: 'probing', order: 1 },
      };
}

function pathOfCandidate(candidate: string): ConnectionPathId | null {
  const parts = candidate.split(' ');
  const type = parts[parts.indexOf('typ') + 1];
  const address = parts[4] ?? '';
  const ipv6 = address.includes(':');
  if (type === 'relay') return 'relay';
  if (type === 'srflx' || type === 'prflx') return ipv6 ? 'ipv6' : 'nat';
  if (type === 'host') return ipv6 ? 'ipv6' : 'lan';
  return null;
}

type ResolutionValue = 'smooth' | 'standard' | 'sharp';
const RES_PRESETS: Record<ResolutionValue, { maxWidth: number; quality: number; fps: number }> = {
  smooth: { maxWidth: 640, quality: 50, fps: 10 },
  standard: { maxWidth: 1280, quality: 60, fps: 15 },
  sharp: { maxWidth: 1920, quality: 80, fps: 20 },
};

function initialTransport(target: ScreenTarget): 'webrtc' | 'jpeg' {
  return target.transport ?? (target.source === 'browser' || !target.source ? 'webrtc' : 'jpeg');
}

function ScreenPaneInner({ target, onClose }: { target: ScreenTarget; onClose: () => void }) {
  const t = useT();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [transport, setTransport] = useState<'webrtc' | 'jpeg'>(initialTransport(target));
  const [state, setState] = useState<PreviewState>('starting');
  const [detail, setDetail] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [captureReady, setCaptureReady] = useState(false);
  const [paths, setPaths] = useState<ConnectionPaths>(() => initialConnectionPaths(initialTransport(target)));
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
    setCaptureReady(false);
    setNatural(null);
    pendingConfigRef.current = null;
    setWindows([]);
    setWindowId(null);
    setState('starting');
    setDetail(null);
    setPaths(initialConnectionPaths(initialTransport(target)));
  }, [target]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let pc: RTCPeerConnection | null = null;
    let closed = false;
    let stopped = false;
    let retries = 0;
    let firstFrame = false;
    let switched = false;
    let pathSeq = 0;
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
    const scopeQuery = target.scope ? `&scope=${encodeURIComponent(target.scope)}` : '';
    const query = target.target
      ? `target=${encodeURIComponent(target.target)}&projectId=${target.projectId ?? 0}${scopeQuery}`
      : `instanceId=${encodeURIComponent(target.instanceId)}${scopeQuery}`;

    const markProbing = (id: ConnectionPathId): void => {
      setPaths((prev) => {
        if (prev[id].status === 'connected') return prev;
        const order = prev[id].order ?? ++pathSeq;
        return { ...prev, [id]: { status: 'probing', order } };
      });
    };

    const readWebrtcStats = async (peer: RTCPeerConnection): Promise<void> => {
      try {
        const stats = await peer.getStats();
        let pair: Record<string, unknown> | null = null;
        stats.forEach((raw) => {
          const report = raw as Record<string, unknown>;
          if (report.type !== 'candidate-pair' || report.state !== 'succeeded') return;
          if (!pair || report.nominated === true) pair = report;
        });
        if (!pair) return;
        const pairReport = pair as Record<string, unknown>;
        const local =
          typeof pairReport.localCandidateId === 'string'
            ? (stats.get(pairReport.localCandidateId) as Record<string, unknown> | undefined)
            : undefined;
        const remote =
          typeof pairReport.remoteCandidateId === 'string'
            ? (stats.get(pairReport.remoteCandidateId) as Record<string, unknown> | undefined)
            : undefined;
        const type = String(remote?.candidateType ?? local?.candidateType ?? 'host');
        const address = String(remote?.address ?? remote?.ip ?? local?.address ?? local?.ip ?? '');
        let id: ConnectionPathId = 'lan';
        if (type === 'relay') id = 'relay';
        else if (type === 'srflx' || type === 'prflx') id = address.includes(':') ? 'ipv6' : 'nat';
        else if (address.includes(':')) id = 'ipv6';
        const latencyMs =
          typeof pairReport.currentRoundTripTime === 'number'
            ? Math.round(pairReport.currentRoundTripTime * 1000)
            : undefined;
        setPaths((prev) => {
          const order = prev[id].order ?? ++pathSeq;
          return {
            lan: id === 'lan' ? { status: 'connected', latencyMs, order } : { status: 'unused' },
            ipv6: id === 'ipv6' ? { status: 'connected', latencyMs, order } : { status: 'unused' },
            nat: id === 'nat' ? { status: 'connected', latencyMs, order } : { status: 'unused' },
            relay: id === 'relay' ? { status: 'connected', latencyMs, order } : { status: 'standby' },
          };
        });
      } catch {
        // stats 拿不到就保留当前状态
      }
    };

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
      setPaths((prev) => {
        const next = { ...prev };
        for (const id of Object.keys(next) as ConnectionPathId[]) {
          if (next[id].status === 'probing' || next[id].status === 'interrupted') next[id] = { ...next[id], status: 'failed' };
        }
        return next;
      });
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
      setCaptureReady(false);
      setPaths(initialConnectionPaths('jpeg'));
      firstFrame = false;
      clearTimers();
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
        setPaths((prev) => ({ ...prev, relay: { ...prev.relay, status: 'connected' } }));
        if (!firstFrame) setState('negotiating');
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
            else if (msg.type === 'status' && msg.status === 'starting') {
              if (!firstFrame) setState('capture-starting');
            } else if (msg.type === 'status' && msg.status === 'streaming') {
              setCaptureReady(true);
              if (!firstFrame) setState('awaiting-first-frame');
            } else if (msg.type === 'status' && msg.status === 'stalled') {
              setState('stalled');
              setDetail(msg.detail ?? null);
            } else if (msg.type === 'status' && msg.status === 'failed') fail(msg.detail ?? t('preview.failed'));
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
            setCaptureReady(true);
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
        setPaths((prev) => ({ ...prev, relay: { ...prev.relay, status: 'probing' } }));
        schedule(500 * 2 ** retries, connectJpeg);
      };
      socket.onerror = () => socket.close();
    };

    const connectWebrtc = (): void => {
      if (closed) return;
      setState('starting');
      setDetail(null);
      setPaths(initialConnectionPaths('webrtc'));
      firstFrame = false;
      clearTimers();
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
      socket.onopen = () => {
        if (!closed && !switched && !firstFrame) setState('negotiating');
      };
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
        if (ev.candidate) {
          const path = pathOfCandidate(ev.candidate.candidate);
          if (path) markProbing(path);
        }
        if (ev.candidate && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'candidate', candidate: ev.candidate.candidate, mid: ev.candidate.sdpMid ?? '0' }));
        }
      };
      peer.onicegatheringstatechange = () => {
        if (!firstFrame && peer.iceGatheringState === 'gathering') setState('negotiating');
      };
      peer.oniceconnectionstatechange = () => {
        if (firstFrame) return;
        if (peer.iceConnectionState === 'checking') setState('negotiating');
        else if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') {
          setState('awaiting-first-frame');
        } else if (peer.iceConnectionState === 'disconnected') setState('reconnecting');
      };
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'connecting') {
          if (!firstFrame) setState('negotiating');
        } else if (peer.connectionState === 'connected') {
          if (!firstFrame) setState('awaiting-first-frame');
          void readWebrtcStats(peer);
          schedule(800, () => void readWebrtcStats(peer));
        } else if (peer.connectionState === 'disconnected') {
          setState('reconnecting');
          setPaths((prev) => {
            const next = { ...prev };
            for (const id of Object.keys(next) as ConnectionPathId[]) {
              if (next[id].status === 'connected') next[id] = { ...next[id], status: 'interrupted' };
            }
            return next;
          });
        } else if (peer.connectionState === 'failed') {
          fallback();
        }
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
    state === 'starting' || state === 'negotiating' || state === 'capture-starting' || state === 'awaiting-first-frame'
      ? t('preview.negotiating')
      : state === 'reconnecting'
        ? t('preview.reconnecting')
        : state === 'stalled'
          ? (detailText(detail) ?? t('preview.stalled'))
          : state === 'failed'
            ? (detailText(detail) ?? t('preview.failed'))
            : state === 'closed'
              ? (detailText(detail) ?? t('preview.closed'))
              : null;

  const statusLabel = (status: ConnectionPathStatus): string =>
    status === 'connected'
      ? t('preview.connConnected')
      : status === 'probing'
        ? t('preview.connProbing')
        : status === 'interrupted'
          ? t('preview.connInterrupted')
          : status === 'failed'
            ? t('preview.connFailed')
            : status === 'standby'
              ? t('preview.connStandby')
              : t('preview.connUnused');

  type ConnectionRow = {
    id: string;
    label: string;
    icon: ReactNode;
    status: ConnectionPathStatus;
    order: number;
    latencyMs?: number;
  };

  const pathRows: ConnectionRow[] = [
    {
      id: 'lan',
      label: t('preview.connLan'),
      icon: <Globe className="h-3.5 w-3.5 shrink-0" />,
      status: paths.lan.status,
      order: paths.lan.order ?? 0,
      latencyMs: paths.lan.latencyMs,
    },
    {
      id: 'ipv6',
      label: t('preview.connIpv6'),
      icon: <Network className="h-3.5 w-3.5 shrink-0" />,
      status: paths.ipv6.status,
      order: paths.ipv6.order ?? 0,
      latencyMs: paths.ipv6.latencyMs,
    },
    {
      id: 'nat',
      label: t('preview.connNat'),
      icon: <Network className="h-3.5 w-3.5 shrink-0" />,
      status: paths.nat.status,
      order: paths.nat.order ?? 0,
      latencyMs: paths.nat.latencyMs,
    },
    {
      id: 'relay',
      label: transport === 'jpeg' && !target.peerId ? t('preview.connLocal') : t('preview.connRelay'),
      icon: <Server className="h-3.5 w-3.5 shrink-0" />,
      status: paths.relay.status,
      order: paths.relay.order ?? 0,
      latencyMs: paths.relay.latencyMs,
    },
  ];
  const stageRows: ConnectionRow[] = [];
  if (transport === 'jpeg') {
    const serviceConnected = paths.relay.status === 'connected';
    if (
      serviceConnected ||
      captureReady ||
      state === 'capture-starting' ||
      state === 'awaiting-first-frame' ||
      state === 'streaming' ||
      state === 'stalled'
    ) {
      const captureStatus: ConnectionPathStatus =
        captureReady || state === 'awaiting-first-frame' || state === 'streaming' || state === 'stalled'
          ? 'connected'
          : state === 'failed' || state === 'closed'
            ? 'failed'
            : 'probing';
      stageRows.push({
        id: 'capture',
        label: t('preview.stageCaptureStart'),
        icon: <Signal className="h-3.5 w-3.5 shrink-0" />,
        status: captureStatus,
        order: 2,
      });
    }
    if (captureReady || state === 'awaiting-first-frame' || state === 'streaming' || state === 'stalled') {
      const frameStatus: ConnectionPathStatus =
        state === 'awaiting-first-frame'
          ? 'probing'
          : state === 'stalled'
            ? 'interrupted'
            : state === 'failed' || state === 'closed'
              ? 'failed'
              : 'connected';
      stageRows.push({
        id: 'frame',
        label: t('preview.stageFirstFrame'),
        icon: <Monitor className="h-3.5 w-3.5 shrink-0" />,
        status: frameStatus,
        order: 3,
      });
    }
  }
  const visibleRows = [...pathRows, ...stageRows]
    .filter((row) => row.status !== 'unused' && row.status !== 'standby')
    .sort((a, b) => a.order - b.order);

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
            <Combobox
              value={windowId === null ? '' : String(windowId)}
              onChange={(value) => {
                const id = value ? Number(value) : null;
                setWindowId(id);
                setDetail(null);
                setState('starting');
                if (id !== null && state !== 'failed' && wsRef.current?.readyState === WebSocket.OPEN) {
                  wsRef.current.send(JSON.stringify({ type: 'select-window', windowId: id }));
                } else {
                  setNonce((n) => n + 1);
                }
              }}
              options={windows.map((w) => ({ value: String(w.id), label: w.title || `#${w.id}` }))}
              placeholder={t('preview.windowAuto')}
              clearLabel={t('preview.windowAuto')}
              className="max-w-40 shrink-0 px-1 py-0.5 text-10"
            />
          )}
          <Combobox
            value={resolution}
            onChange={(value) => applyResolution(value as ResolutionValue)}
            options={[
              { value: 'smooth', label: t('settings.previewSmooth') },
              { value: 'standard', label: t('settings.previewStandard') },
              { value: 'sharp', label: t('settings.previewSharp') },
            ]}
            clearable={false}
            title={t('preview.resolution')}
            className="max-w-24 shrink-0 px-1 py-0.5 text-10"
          />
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
          <div className="pointer-events-none absolute inset-0 grid place-items-center p-4">
            <div className="w-full max-w-[340px] rounded-2xl border border-white/10 bg-neutral-950/90 p-4 text-neutral-100 shadow-2xl backdrop-blur">
              <div className="flex items-center gap-2 text-12 font-medium">
                {state === 'failed' || state === 'closed' ? (
                  <X className="h-4 w-4 shrink-0 text-red-300" />
                ) : (
                  <Signal className="h-4 w-4 shrink-0 animate-pulse text-neutral-200" />
                )}
                <span className="min-w-0 flex-1 truncate">{statusText ?? t('preview.waiting')}</span>
              </div>
              {visibleRows.length > 0 && (
                <div className="mt-3 space-y-2">
                  {visibleRows.map((row) => {
                    const connected = row.status === 'connected';
                    const probing = row.status === 'probing';
                    const interrupted = row.status === 'interrupted';
                    const failed = row.status === 'failed';
                    return (
                      <div key={row.id} className="flex items-center gap-2 text-11">
                        <span
                          className={cn(
                            'shrink-0',
                            connected ? 'text-emerald-400' : interrupted ? 'text-amber-300' : 'text-neutral-500',
                          )}
                        >
                          {row.icon}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-neutral-200">{row.label}</span>
                        {connected && row.latencyMs != null && (
                          <span className="shrink-0 tabular-nums text-10 text-neutral-400">{row.latencyMs} ms</span>
                        )}
                        <span className="flex shrink-0 items-center gap-1">
                          {connected ? (
                            <span className="grid h-4 w-4 place-items-center rounded-full bg-emerald-500 text-neutral-950">
                              <Check className="h-3 w-3" strokeWidth={3} />
                            </span>
                          ) : probing ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-neutral-300" />
                          ) : interrupted ? (
                            <Minus className="h-3.5 w-3.5 text-amber-300" />
                          ) : failed ? (
                            <X className="h-3.5 w-3.5 text-red-300" />
                          ) : (
                            <Minus className="h-3.5 w-3.5 text-neutral-600" />
                          )}
                          <span
                            className={cn(
                              'w-14 text-right text-11',
                              connected
                                ? 'text-emerald-300'
                                : interrupted
                                  ? 'text-amber-300'
                                  : failed
                                    ? 'text-red-300'
                                    : 'text-neutral-500',
                            )}
                          >
                            {statusLabel(row.status)}
                          </span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/40 px-3 py-1 text-10 text-neutral-300">
          {t('preview.readonlyHint')}
        </div>
      </div>
    </div>
  );
}

export function ScreenPane(props: { target: ScreenTarget; onClose: () => void }) {
  return <ScreenPaneInner key={targetKeyOf(props.target)} {...props} />;
}
