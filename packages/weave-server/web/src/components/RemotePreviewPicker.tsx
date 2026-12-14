import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, Globe, Monitor, X } from 'lucide-react';
import { api, type LaunchStateEntry, type PeerRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';

/**
 * 远程预览选择器：对端 → 对端项目 → 该项目的活实例（有预览地址的）。
 * 只读，选中即开画面 pane。
 */

export interface RemotePreviewPick {
  peerId: string;
  peerName: string;
  instanceId: string;
  label: string;
  transport?: 'webrtc' | 'jpeg';
  source?: 'browser' | 'desktop';
}

export function RemotePreviewPicker({
  open,
  onPick,
  onClose,
}: {
  open: boolean;
  onPick: (pick: RemotePreviewPick) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [peers, setPeers] = useState<PeerRow[] | null>(null);
  const [peer, setPeer] = useState<PeerRow | null>(null);
  const [projects, setProjects] = useState<Array<{ id: number; name: string }> | null>(null);
  const [project, setProject] = useState<{ id: number; name: string } | null>(null);
  const [entries, setEntries] = useState<LaunchStateEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPeer(null);
    setProject(null);
    setProjects(null);
    setEntries(null);
    setError(null);
    setPeers(null);
    api
      .listPeers()
      .then((r) => setPeers(r.peers.filter((p) => p.enabled)))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [open]);

  if (!open) return null;

  const loadProjects = (p: PeerRow): void => {
    setPeer(p);
    setProjects(null);
    setError(null);
    api
      .peerProjects(p.id)
      .then((r) => setProjects(r.projects))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };

  const loadInstances = (p: { id: number; name: string }): void => {
    if (!peer) return;
    setProject(p);
    setEntries(null);
    setError(null);
    api
      .peerLaunchState(peer.id, p.id)
      .then((r) => setEntries(r.entries))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };

  const back = (): void => {
    if (project) {
      setProject(null);
      setEntries(null);
    } else if (peer) {
      setPeer(null);
      setProjects(null);
    }
    setError(null);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="w-full max-w-sm rounded-xl border border-edge/[0.1] bg-neutral-900 p-4 shadow-mac">
        <div className="mb-3 flex items-center gap-1.5">
          {(peer || project) && (
            <button type="button" onClick={back} className="rounded p-0.5 text-neutral-400 hover:bg-edge/[0.06]">
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
          )}
          <Globe className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
          <p className="min-w-0 flex-1 truncate text-sm text-neutral-100">
            {project?.name ?? peer?.name ?? t('preview.remoteTitle')}
          </p>
          <button type="button" aria-label={t('common.close')} onClick={onClose} className="rounded p-0.5 text-neutral-500 hover:text-neutral-200">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        {error && <p className="mb-2 text-11 text-red-300">{error}</p>}
        <div className="max-h-[50vh] overflow-y-auto">
          {!peer && (
            <>
              {peers === null && <p className="py-3 text-11 text-neutral-500">{t('preview.loading')}</p>}
              {peers?.length === 0 && <p className="py-3 text-11 text-neutral-500">{t('preview.noPeers')}</p>}
              <ul className="space-y-1">
                {peers?.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => loadProjects(p)}
                      className="flex w-full items-center gap-2 rounded-lg border border-edge/[0.08] px-2.5 py-2 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]"
                    >
                      <Globe className="h-3.5 w-3.5 text-neutral-500" />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <span className="shrink-0 text-10 text-neutral-500">{p.host}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {peer && !project && (
            <>
              {projects === null && !error && <p className="py-3 text-11 text-neutral-500">{t('preview.loading')}</p>}
              {projects?.length === 0 && <p className="py-3 text-11 text-neutral-500">{t('preview.noProjects')}</p>}
              <ul className="space-y-1">
                {projects?.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => loadInstances(p)}
                      className="w-full truncate rounded-lg border border-edge/[0.08] px-2.5 py-2 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]"
                    >
                      {p.name}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {peer && project && (
            <>
              {entries === null && !error && <p className="py-3 text-11 text-neutral-500">{t('preview.loading')}</p>}
              {entries?.every((e) => e.live.length === 0) && (
                <p className="py-3 text-11 text-neutral-500">{t('preview.noInstances')}</p>
              )}
              <ul className="space-y-1">
                {entries?.map((e) =>
                  e.live.map((inst) => (
                    <li key={inst.id}>
                      <button
                        type="button"
                        disabled={!inst.preview.available}
                        onClick={() =>
                          onPick({
                            peerId: peer.id,
                            peerName: peer.name,
                            instanceId: inst.id,
                            label: `${peer.name} · ${e.entry.name}`,
                            transport: inst.preview.transport,
                            source: inst.preview.source,
                          })
                        }
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg border border-edge/[0.08] px-2.5 py-2 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]',
                          !inst.preview.available && 'cursor-not-allowed opacity-60',
                        )}
                      >
                        <Monitor className="h-3.5 w-3.5 text-neutral-500" />
                        <span className="min-w-0 flex-1 truncate">{e.entry.name}</span>
                        <span className="shrink-0 text-10 text-neutral-500">
                          {inst.preview.available
                            ? inst.preview.transport === 'webrtc'
                              ? 'WebRTC'
                              : 'JPEG'
                            : inst.preview.reason === 'no-process'
                              ? t('launch.previewNoProcess')
                              : inst.preview.reason === 'no-browser'
                                ? t('launch.previewNoBrowser')
                                : t('launch.previewNoWindowCapture')}
                        </span>
                      </button>
                    </li>
                  )),
                )}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
