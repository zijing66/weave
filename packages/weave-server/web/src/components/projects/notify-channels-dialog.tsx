import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type NotifyChannelRow, type NotifyTargets, type ProjectRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { NotifyChannelSelect } from '@/components/tasks/notify-channel-select';
import { Overlay } from '@/components/ui/overlay';
import { Loader2 } from 'lucide-react';

/** 启用通道清单（disabled 通道不参与扇出，不列）；缓存与其它消费方共用原始响应。 */
const NOTIFY_CHANNELS_QUERY = {
  queryKey: ['notify-channels'],
  queryFn: () => api.listNotifyChannels(),
  select: (r: { channels: NotifyChannelRow[] }) => r.channels.filter((c) => c.enabled),
  staleTime: 0,
  retry: false,
} as const;

/** 项目级通知通道弹层：三态（全部启用 / 不接收 / 指定）+ 指定态勾选，保存一次 PUT。 */
export function NotifyChannelsDialog({
  project,
  onClose,
}: {
  project: ProjectRow;
  onClose: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const channelsQuery = useQuery(NOTIFY_CHANNELS_QUERY);
  const selectionQuery = useQuery({
    queryKey: ['project-notify-channels', project.id],
    queryFn: () => api.getProjectNotifyChannels(project.id),
    staleTime: 0,
    retry: false,
  });
  const [draft, setDraft] = useState<{ channelIds: string[] | null; targets: NotifyTargets } | null>(null);
  const [busy, setBusy] = useState(false);
  const channels = channelsQuery.data ?? (channelsQuery.isError ? [] : null);
  const initial = selectionQuery.data
    ? { channelIds: selectionQuery.data.channelIds, targets: selectionQuery.data.targets ?? null }
    : null;
  const channelIds = draft ? draft.channelIds : (initial?.channelIds ?? null);
  const targets = draft ? draft.targets : (initial?.targets ?? null);
  const setChannelIds = (ids: string[] | null): void => setDraft({ channelIds: ids, targets });
  const setTargets = (next: NotifyTargets): void => setDraft({ channelIds, targets: next });

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.putProjectNotifyChannels(project.id, { channelIds, targets });
      await queryClient.invalidateQueries({ queryKey: ['project-notify-channels', project.id] });
      show('success', t('project.notifyChannelsSaved'));
      onClose();
    } catch (err) {
      show('error', t('project.notifyChannelsSaveFailed', { error: errorText(err) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Overlay
      open
      onClose={onClose}
      containerClassName="inset-0 flex items-center justify-center p-4"
      backdrop="bg-black/50"
    >
      <div className="w-full max-w-sm rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac">
        <p className="truncate pb-1 text-xs font-medium text-neutral-200">
          {t('project.notifyChannelsTitle', { name: project.name })}
        </p>
        <p className="pb-2 text-11 leading-relaxed text-neutral-500">{t('project.notifyChannelsHint')}</p>
        <NotifyChannelSelect
          channels={channels}
          value={channelIds}
          onChange={setChannelIds}
          targets={targets}
          onTargetsChange={setTargets}
          disabled={busy}
        />
        <div className="mt-3 flex gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded border border-edge/[0.08] px-2.5 py-1 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.05]"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void save()}
            className="flex-1 rounded bg-blue-600/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
          >
            {busy && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
            {t('common.save')}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
