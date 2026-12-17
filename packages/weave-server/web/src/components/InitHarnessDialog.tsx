import { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { Dialog } from '@/components/ui/dialog';
import { HarnessIcon } from './tasks/HarnessIcon';
import type { Harness } from '@weavecode/core/harness';

/**
 * 首接项目的 harness 勾选弹窗（添加项目 / 首启引导 / 右键补装共用）：选好清单后
 * 由父层走 POST /projects/:id/init 的静默子进程 init（与「立即同步」同一链路，
 * 不再开终端敲命令）。至少勾一个才能确认；已接入项（existing）禁用展示。
 */
/** 尚未接入的 harness（全仓名单 ∖ existing）——弹窗初始勾选与「无可补装」判据。 */
export function pendingHarnessesOf(order: readonly Harness[], existing: readonly Harness[]): Harness[] {
  return order.filter((h) => !existing.includes(h));
}

export function InitHarnessDialog({
  projectName,
  existing,
  initial,
  onConfirm,
  onClose,
}: {
  projectName: string;
  /** 已接入清单：这些项禁用展示（不可取消勾选），确认清单不回落它们。 */
  existing?: Harness[];
  /** 初始勾选（右键补装 = 全量未接入项；缺省 = 空，不替用户猜）。 */
  initial?: Harness[];
  onConfirm: (harnesses: Harness[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const [picked, setPicked] = useState<Harness[]>(() => initial ?? []);

  const toggle = (h: Harness): void => {
    if (existing?.includes(h)) return;
    setPicked((cur) => (cur.includes(h) ? cur.filter((x) => x !== h) : [...cur, h]));
  };

  return (
    <Dialog
      open
      onClose={onClose}
      zIndex={65}
      icon={<Sparkles className="h-4 w-4 text-mac-accent" />}
      title={t('project.initHarnessTitle', { name: projectName })}
      showClose={false}
      footer={
        <>
          <button
            onClick={onClose}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.cancel')}
          </button>
          <button
            disabled={picked.length === 0}
            onClick={() => {
              onConfirm(picked);
              onClose();
            }}
            className="rounded-lg bg-mac-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            {t('project.initHarnessConfirm')}
          </button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-neutral-400">{t('project.initHarnessDesc')}</p>
      <ul className="space-y-1 pt-2.5">
        {catalog.descriptors.map((d) => {
          const h = d.harness;
          const on = picked.includes(h);
          const done = existing?.includes(h) ?? false;
          return (
            <li key={h}>
              <button
                type="button"
                onClick={() => toggle(h)}
                aria-disabled={done}
                className={
                  done
                    ? 'flex w-full items-center gap-2 rounded-lg border border-edge/[0.04] bg-edge/[0.02] px-2.5 py-2 text-left opacity-55'
                    : on
                      ? 'flex w-full items-center gap-2 rounded-lg border border-mac-accent/40 bg-mac-accent/[0.08] px-2.5 py-2 text-left'
                      : 'flex w-full items-center gap-2 rounded-lg border border-edge/[0.06] bg-edge/[0.02] px-2.5 py-2 text-left transition-colors hover:border-edge/[0.16]'
                }
              >
                <HarnessIcon harness={h} />
                <span className="min-w-0 flex-1 text-xs text-neutral-200">{d.label}</span>
                {done ? (
                  <span className="shrink-0 text-10 text-neutral-500">{t('project.initHarnessExisting')}</span>
                ) : (
                  <span
                    className={
                      on
                        ? 'size-3.5 shrink-0 rounded-full bg-mac-accent'
                        : 'size-3.5 shrink-0 rounded-full border border-edge/[0.2]'
                    }
                  />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
