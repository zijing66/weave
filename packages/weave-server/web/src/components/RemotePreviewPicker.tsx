import { useEffect, useState } from 'react';
import { Globe, Monitor } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { api, type PeerRow } from '@/lib/api';
import type { ScreenTarget } from '@/components/popup/core/screen-target';
import { useT } from '@/i18n/I18nProvider';
import { PreviewPickerDialog, type PreviewPickerOption } from '@/components/preview/PreviewPickerDialog';
import { screenTargetOfRemote } from '@/components/preview/preview-target';

/**
 * 远程预览选择器：对端 → 对端项目 → 该项目的活实例（有预览地址的）。
 * 只读，选中即开画面 pane。
 */
export function RemotePreviewPicker({
  open,
  onPick,
  onClose,
}: {
  open: boolean;
  onPick: (target: ScreenTarget) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [peer, setPeer] = useState<PeerRow | null>(null);
  const [project, setProject] = useState<{ id: number; name: string } | null>(null);

  useEffect(() => {
    if (open) return;
    setPeer(null);
    setProject(null);
  }, [open]);

  const peersQuery = useQuery({
    queryKey: ['federation', 'peers', 'preview-picker'],
    queryFn: () => api.listPeers(),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
  });
  const projectsQuery = useQuery({
    queryKey: ['federation', 'peer-projects', 'preview-picker', peer?.id],
    queryFn: () => api.peerProjects(peer!.id),
    enabled: open && peer != null,
    staleTime: 0,
    gcTime: 0,
  });
  const entriesQuery = useQuery({
    queryKey: ['federation', 'peer-launch-state', 'preview-picker', peer?.id, project?.id],
    queryFn: () => api.peerLaunchState(peer!.id, project!.id),
    enabled: open && peer != null && project != null,
    staleTime: 0,
    gcTime: 0,
  });

  const activeQuery = !peer ? peersQuery : !project ? projectsQuery : entriesQuery;
  const activeError = activeQuery.error
    ? activeQuery.error instanceof Error
      ? activeQuery.error.message
      : String(activeQuery.error)
    : null;

  const back = (): void => {
    if (project) setProject(null);
    else if (peer) setPeer(null);
  };

  let options: PreviewPickerOption[];
  let emptyText: string;
  if (!peer) {
    const peers = (peersQuery.data?.peers ?? []).filter((p) => p.enabled);
    emptyText = t('preview.noPeers');
    options = peers.map((p) => ({
      key: p.id,
      icon: <Globe className="h-3.5 w-3.5 text-neutral-500" />,
      label: p.name,
      meta: p.host,
      onClick: () => setPeer(p),
    }));
  } else if (!project) {
    const projects = projectsQuery.data?.projects ?? [];
    emptyText = t('preview.noProjects');
    options = projects.map((p) => ({
      key: String(p.id),
      label: p.name,
      onClick: () => setProject(p),
    }));
  } else {
    const entries = entriesQuery.data?.entries ?? [];
    emptyText = t('preview.noInstances');
    options = entries.flatMap((e) =>
      e.live.map((inst) => ({
        key: inst.id,
        icon: <Monitor className="h-3.5 w-3.5 text-neutral-500" />,
        label: e.entry.name,
        disabled: !inst.preview.available,
        meta: inst.preview.available
          ? t('preview.available')
          : inst.preview.reason === 'no-process'
            ? t('launch.previewNoProcess')
            : inst.preview.reason === 'no-browser'
              ? t('launch.previewNoBrowser')
              : t('launch.previewNoWindowCapture'),
        onClick: () =>
          onPick(
            screenTargetOfRemote({
              peerId: peer.id,
              instanceId: inst.id,
              label: `${peer.name} · ${e.entry.name}`,
              transport: inst.preview.transport,
              source: inst.preview.source,
            }),
          ),
      })),
    );
  }

  return (
    <PreviewPickerDialog
      open={open}
      onClose={onClose}
      title={project?.name ?? peer?.name ?? t('preview.remoteTitle')}
      icon={<Globe className="h-3.5 w-3.5 shrink-0 text-neutral-400" />}
      onBack={peer || project ? back : undefined}
      error={activeError}
      loading={activeQuery.isLoading}
      emptyText={emptyText}
      options={options}
    />
  );
}
