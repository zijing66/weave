import { Check } from 'lucide-react';
import type { NotifyChannelRow, NotifyTargets } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** 应用通道：目标群按项目/会话级指定（通道本身只存认证）。 */
const APP_KINDS: readonly string[] = ['feishu-app', 'dingtalk-app'];

/**
 * 外发通知通道选择（级联：全局启用池 → 项目 → 会话）：单选态 + 指定态下的
 * 通道勾选；应用通道勾选后就地填目标群（会话级可空 = 继承项目）。
 * value 语义与服务端一致——null = 会话级继承项目 / 项目级不接收（默认），
 * [] = 不接收，[id…] = 只发。allowInherit = 会话级（首档「跟随项目」）；
 * 项目级的「全部启用通道」是显式存全量 id 的快捷态。
 */
export function NotifyChannelSelect({
  channels,
  value,
  onChange,
  targets,
  onTargetsChange,
  allowInherit = false,
  disabled = false,
}: {
  /** 启用通道清单（disabled 通道不参与扇出，不列）。null = 清单未载。 */
  channels: NotifyChannelRow[] | null;
  value: string[] | null;
  onChange: (ids: string[] | null) => void;
  /** 应用通道目标群（channelId → 群 id）。 */
  targets: NotifyTargets;
  onTargetsChange: (targets: NotifyTargets) => void;
  allowInherit?: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const picked = new Set(value ?? []);
  const allIds = channels?.map((c) => c.id) ?? null;
  const isAll = value != null && value.length > 0 && allIds != null && allIds.every((id) => picked.has(id));
  const mode: 'inherit' | 'all' | 'off' | 'custom' =
    value === null ? (allowInherit ? 'inherit' : 'off') : value.length === 0 ? 'off' : !allowInherit && isAll ? 'all' : 'custom';

  const setMode = (next: 'inherit' | 'all' | 'off' | 'custom'): void => {
    if (next === 'inherit') onChange(null);
    else if (next === 'all') onChange(allIds ?? []);
    else if (next === 'off') onChange([]);
    else onChange(allIds ?? []);
  };

  const toggle = (id: string): void => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };

  const setTarget = (id: string, target: string): void => {
    const next = { ...(targets ?? {}) };
    if (target.trim()) next[id] = target;
    else delete next[id];
    onTargetsChange(Object.keys(next).length > 0 ? next : null);
  };

  const Option = ({
    current,
    label,
    onSelect,
  }: {
    current: 'inherit' | 'all' | 'off' | 'custom';
    label: string;
    onSelect: () => void;
  }) => (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex-1 rounded-md border px-1.5 py-1 text-11 transition-colors disabled:opacity-40',
        mode === current
          ? 'border-blue-400/50 bg-blue-500/10 text-neutral-100'
          : 'border-edge/[0.08] text-neutral-400 hover:border-edge/[0.16]',
      )}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-1.5">
      <div className="flex gap-1.5">
        {allowInherit && (
          <Option current="inherit" label={t('tasks.notifyChannelInherit')} onSelect={() => setMode('inherit')} />
        )}
        {!allowInherit && (
          <Option current="all" label={t('tasks.notifyChannelAll')} onSelect={() => setMode('all')} />
        )}
        <Option current="off" label={t('tasks.notifyChannelOff')} onSelect={() => setMode('off')} />
        <Option current="custom" label={t('tasks.notifyChannelCustom')} onSelect={() => setMode('custom')} />
      </div>
      {mode === 'custom' && (
        <ul className="space-y-0.5">
          {channels !== null && channels.length === 0 && (
            <li className="text-10 text-neutral-500">{t('tasks.notifyChannelNone')}</li>
          )}
          {channels?.map((c) => {
            const on = picked.has(c.id);
            return (
              <li key={c.id}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => toggle(c.id)}
                  className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-11 text-neutral-300 hover:bg-edge/[0.05] disabled:opacity-40"
                >
                  <span
                    className={cn(
                      'flex h-3 w-3 shrink-0 items-center justify-center rounded border',
                      on ? 'border-blue-400 bg-blue-500 text-black' : 'border-edge/20',
                    )}
                  >
                    {on && <Check className="h-2 w-2" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                </button>
                {on && APP_KINDS.includes(c.kind) && (
                  <div className="ml-5 mt-0.5 pb-1">
                    <Input
                      value={targets?.[c.id] ?? ''}
                      disabled={disabled}
                      onChange={(e) => setTarget(c.id, e.target.value)}
                      placeholder={
                        allowInherit ? t('tasks.notifyTargetInherit') : t('tasks.notifyTargetPlaceholder')
                      }
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
