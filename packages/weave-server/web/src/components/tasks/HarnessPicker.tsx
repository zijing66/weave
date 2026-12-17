import { useT } from '@/i18n/I18nProvider';
import { useBackPop } from '@/lib/back-pop';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import type { ProjectHarness } from '@/lib/api';
import { Switch } from '@/components/ui/switch';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { HarnessIcon } from './HarnessIcon';

/**
 * 新建会话的 harness 选择：贴在「新建会话」按钮下方的卡片弹层（同项目列表的
 * 终端弹层那套——锚在按钮上、点外面/滚动/Esc 收）。**项目选中的 harness 全列**，
 * 起不了的（无 resume 裸 bin / 宿主版本低于闸）置灰并在行内说明原因——只有一个
 * 也照样展开，选哪个恒由用户点。
 * 底部两枚开关（态都由父层持有，面板收起再开不丢）：「worktree 隔离」（B5 最小切片，
 * 独立 git worktree）与「headless」（B4 Agent Runtime，起在 Runtime Host、Web 终端交互）。
 */
export function HarnessPicker({
  harnesses,
  anchor,
  worktree,
  onWorktreeChange,
  headless,
  onHeadlessChange,
  headlessImplied = false,
  onPick,
  onClose,
}: {
  harnesses: ProjectHarness[];
  /** 打开它的那枚按钮：它自己那一击归它的 onClick 做开合切换，这里不抢。 */
  anchor: HTMLElement;
  /** worktree 隔离开关的当前态（父层持有）。 */
  worktree: boolean;
  onWorktreeChange: (v: boolean) => void;
  /** headless 开关的当前态（父层持有）。 */
  headless: boolean;
  onHeadlessChange: (v: boolean) => void;
  /** 终端预设 = Web 终端：新会话恒起 headless，开关退成说明文字。 */
  headlessImplied?: boolean;
  onPick: (harness: ProjectHarness['id']) => void;
  onClose: () => void;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();

  // 移动端返回键/侧滑 = 收起弹层
  useBackPop(true, () => {
    onClose();
    return true;
  });

  return (
    <AnchorPopover anchor={anchor} onClose={onClose} className="w-64 p-1">
      <p className="px-2 pb-1 pt-0.5 text-10 text-neutral-500">{t('tasks.harnessPickTitle')}</p>
      <ul className="space-y-1 pb-1">
        {harnesses.map((harness) => {
          const label = catalog.labelOf(harness.id);
          const why = !harness.canStartSession
            ? harness.minVersion
              ? t('tasks.harnessVersionLow', {
                  version: harness.version ?? '?',
                  min: harness.minVersion,
                })
              : t('tasks.harnessNoStart')
            : null;
          return (
            <li key={harness.id}>
              <button
                type="button"
                disabled={!harness.canStartSession}
                title={why ?? label}
                onClick={() => onPick(harness.id)}
                className={
                  harness.canStartSession
                    ? 'flex w-full items-center gap-2 rounded-lg border border-edge/[0.06] bg-edge/[0.02] px-2.5 py-2 text-left transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.06]'
                    : 'flex w-full cursor-not-allowed items-center gap-2 rounded-lg border border-edge/[0.04] bg-transparent px-2.5 py-2 text-left opacity-45'
                }
              >
                <HarnessIcon harness={harness.id} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-neutral-200">{label}</span>
                  {why && <span className="mt-0.5 block text-10 leading-tight text-neutral-500">{why}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {/* worktree 隔离（B5 最小切片）：开关态由父层持有，面板重开不丢 */}
      <div className="flex items-center justify-between gap-2 border-t border-edge/[0.06] px-2 py-1.5">
        <span className="min-w-0 truncate text-10 text-neutral-500">
          {t('tasks.worktreeToggle')}
        </span>
        <Switch checked={worktree} onChange={onWorktreeChange} title={t('tasks.worktreeToggleTip')} />
      </div>
      {/* headless（B4）：起在 Runtime Host，不开外部终端窗，Web 终端交互。
          终端预设 = Web 终端时这不是选项而是前提（恒开），只作说明。 */}
      <div className="flex items-center justify-between gap-2 px-2 pb-1.5 pt-0.5">
        <span className="min-w-0 truncate text-10 text-neutral-500">
          {t('tasks.headlessToggle')}
        </span>
        {headlessImplied ? (
          <span className="shrink-0 text-10 text-neutral-400">{t('tasks.headlessImplied')}</span>
        ) : (
          <Switch checked={headless} onChange={onHeadlessChange} title={t('tasks.headlessToggleTip')} />
        )}
      </div>
    </AnchorPopover>
  );
}
