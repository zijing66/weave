import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, RotateCcw, X } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useToast } from '@/components/Toast';
import type { RewindPickerOption, RewindPickerView, RewindPoint } from '@weavecode/harness';
import { api } from '@/lib/api';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';

type Phase =
  | { kind: 'opening' }
  /** 列表屏；`preparing` = 正在进确认屏读宿主的选项。 */
  | { kind: 'ready'; view: RewindPickerView; preparing: boolean }
  /** 确认屏：选项是宿主自己渲染的那几项，原样摆出来。 */
  | { kind: 'options'; view: RewindPickerView; prompt: string; options: RewindPickerOption[] }
  /** 无面板通道（codex）：转录驱动的回退点清单，选中直接 revert。 */
  | { kind: 'direct'; points: RewindPoint[] }
  | { kind: 'error'; message: string };

/**
 * `/rewind` 选择器：宿主把回退做成一扇只能**读屏 + 打键**的模态界面，故这里
 * 先请服务端把面板打开、读回当前一屏的条目；选中一条后再进确认屏，
 * **把宿主真正给的那几项原样摆出来**（同一条列表头上，消息有没有挂文件改动
 * 会决定有没有代码档，weave 不自己编档位）。选完由服务端按屏上文案驱动提交。
 *
 * 落点不可逆（回退会 fork 对话），所以只提供「选条目 + 选选项 + 确认」，
 * 关掉这扇窗会顺手把宿主面板 Esc 掉（除非已经提交成功）。
 */
export function RewindPicker({
  sessionId,
  onClose,
  onDone,
}: {
  sessionId: string;
  onClose: () => void;
  /** 回退完成：`prompt` = 被回退到的那条消息原文；`cleared` = TUI 输入框里的回填
   *  已被清掉（此时原文只在这一点上，调用方可以放心填回 web 输入框）。 */
  onDone: (prompt: string, cleared: boolean) => void;
}) {
  const t = useT();
  const fb = useActionFeedback();
  const { show } = useToast();
  const [phase, setPhase] = useState<Phase>({ kind: 'opening' });
  const [picked, setPicked] = useState<number | null>(null);
  const [option, setOption] = useState<string | null>(null);
  /** 已提交成功：卸载时不再补 Esc（面板已被宿主自己关掉）。 */
  const settled = useRef(false);
  /** 列表滚到最新（底部）：面板打开时焦点通常停在最新的 (current) 上，不滚动
   *  用户看见的是最旧几条，点「最新的消息」没反应——它根本不在视口里。 */
  const listRef = useRef<HTMLUListElement | null>(null);
  const itemCount = phase.kind === 'ready' || phase.kind === 'options' ? phase.view.items.length : 0;
  useEffect(() => {
    if (itemCount === 0) return;
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [itemCount]);

  /** 面板路径（读屏打键）：direct 不可用时的兜底，也是代码档（claude）唯一入口。 */
  const openPanel = useCallback((): void => {
    api.rewindOpen(sessionId).then(
      (view) => {
        setPhase({ kind: 'ready', view, preparing: false });
      },
      async (e: unknown) => {
        // 面板开不了 → 回落转录驱动的回退点清单，选中直接 revert。
        const msg = errorText(e);
        try {
          const r = await api.rewindPoints(sessionId);
          if (r.supported && r.points && r.points.length > 0) {
            setPhase({ kind: 'direct', points: r.points });
            return;
          }
        } catch {
          /* points 也拿不到：报 open 的原始错误 */
        }
        setPhase({ kind: 'error', message: msg });
      },
    );
  }, [sessionId]);

  useEffect(() => {
    let alive = true;
    // direct 优先：回退点清单转录驱动、执行键在手（结构化通道，零读屏）。
    // points 拿不到 / 为空 → 回落宿主面板。
    api.rewindPoints(sessionId).then(
      (r) => {
        if (!alive) return;
        if (r.supported && r.points && r.points.length > 0) {
          setPhase({ kind: 'direct', points: r.points });
          return;
        }
        openPanel();
      },
      () => {
        if (alive) openPanel();
      },
    );
    return () => {
      alive = false;
    };
  }, [sessionId, openPanel]);

  /** 关窗：撤掉宿主面板（已提交则不用管）。服务端 cancel 会读屏打 Esc、一直打
   *  到屏上面板消失——等它落定再拆弹窗，按钮 loading 兜住这段（最长几秒）。 */
  const [closing, setClosing] = useState(false);
  const close = useCallback((): void => {
    if (settled.current || closing) {
      onClose();
      return;
    }
    setClosing(true);
    api.rewindCancel(sessionId)
      .catch(() => {})
      .finally(() => onClose());
  }, [onClose, sessionId, closing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  const view = phase.kind === 'ready' || phase.kind === 'options' ? phase.view : null;
  const busy =
    phase.kind === 'opening' ||
    fb.stateOf('rewindCommit') === 'loading' ||
    fb.stateOf('rewindRevert') === 'loading';

  /** 选中一条 → 进确认屏，读回宿主给的选项。preparing 期间再点 = 改选另一条：
   *  前一次 prepare 打的键已把面板焦点移走，服务端 prepare 重读屏会按「内容变了」
   *  409——点新条目前先取消上一次在飞，落定后才发这一次（跟手，不吞点击）。 */
  const pickRef = useRef(0);
  const pick = (index: number): void => {
    if (phase.kind !== 'ready' || fb.stateOf('rewindCommit') === 'loading') return;
    const seq = ++pickRef.current;
    setPhase({ kind: 'ready', view: phase.view, preparing: true });
    setPicked(index);
    setOption(null);
    api.rewindPrepare(sessionId, index).then(
      (res) => {
        if (pickRef.current !== seq) return; // 已被更新的点击取代（孤儿回包丢弃）
        setPhase({ kind: 'options', view: phase.view, ...res });
        setOption(res.options.find((o) => o.selected && !o.cancel)?.label ?? null);
      },
      (e: unknown) => {
        if (pickRef.current !== seq) return;
        setPhase({ kind: 'error', message: errorText(e) });
      },
    );
  };

  const commit = (): void => {
    if (!option || busy) return;
    void fb.run(
      'rewindCommit',
      async () => {
        const res = await api.rewindCommit(sessionId, option);
        settled.current = true;
        show('success', res.cleared ? t('tasks.rewindDoneCleared') : t('tasks.rewindDone'));
        // 回退那一刻转录零写入，气泡的「已回退」标记要等下一条消息落盘才读得到
        show('info', t('tasks.rewindNotice'));
        onDone(res.prompt, res.cleared);
      },
      { fail: (e) => t('tasks.rewindFailed', { error: errorText(e) }) },
    );
  };

  /** 直接回退（无面板通道）：执行键原样送回，宿主裁持久对话历史。 */
  const revert = (point: RewindPoint): void => {
    if (!point.turnId || busy) return;
    void fb.run(
      'rewindRevert',
      async () => {
        await api.rewindRevert(sessionId, point.turnId!);
        settled.current = true;
        show('success', t('tasks.rewindDone'));
        show('info', t('tasks.rewindNotice'));
        onDone(point.text, false);
      },
      { fail: (e) => t('tasks.rewindFailed', { error: errorText(e) }) },
    );
  };

  const picks = phase.kind === 'options' ? phase.options.filter((o) => !o.cancel) : [];

  /** 确认屏退回列表（Esc 一层只退一屏——服务端在终端那侧同样留着列表屏）。 */
  const backToList = (): void => {
    if (phase.kind !== 'options') return;
    setPhase({ kind: 'ready', view: phase.view, preparing: false });
    setOption(null);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
      onClick={close}
    >
      <div
        className="flex w-full max-w-md flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 pb-1">
          <p className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-neutral-200">
            <RotateCcw className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            {t('tasks.rewindTitle')}
          </p>
          <Tooltip label={t('tasks.messagesClose')} side="top">
            <button
              type="button"
              aria-label={t('tasks.messagesClose')}
              onClick={close}
              disabled={closing}
              className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200 disabled:opacity-50"
            >
              {closing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
            </button>
          </Tooltip>
        </div>
        <p className="pb-2 text-11 leading-relaxed text-neutral-500">{t('tasks.rewindHint')}</p>

        {phase.kind === 'opening' && (
          <p className="flex items-center justify-center gap-1.5 py-8 text-11 text-neutral-500">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t('tasks.rewindOpening')}
          </p>
        )}

        {phase.kind === 'error' && (
          <p className="rounded border border-amber-500/20 bg-amber-950/20 px-2 py-2 text-11 leading-relaxed text-amber-300">
            {phase.message}
          </p>
        )}

        {phase.kind === 'direct' && (
          <>
            <ul className="max-h-64 min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border border-edge/[0.06] bg-edge/[0.02] p-1">
              {phase.points.map((p) => (
                <li key={p.index}>
                  <button
                    type="button"
                    disabled={!p.turnId || busy}
                    onClick={() => revert(p)}
                    className={cn(
                      'flex w-full items-baseline gap-1.5 rounded px-1.5 py-1 text-left text-xs transition-colors',
                      'text-neutral-300 hover:bg-edge/[0.06]',
                      !p.turnId && 'cursor-default text-neutral-600',
                    )}
                  >
                    <span className="shrink-0 text-10 text-neutral-600">{p.index + 1}</span>
                    <span className="min-w-0 flex-1 truncate">{p.text}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="pt-2 text-10 leading-relaxed text-neutral-500">
              {t('tasks.rewindDirectHint')}
            </p>
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={closing}
                onClick={() => {
                  setPhase({ kind: 'opening' });
                  openPanel();
                }}
                className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-50"
              >
                {t('tasks.rewindPanelEntry')}
              </button>
              <button
                type="button"
                disabled={closing}
                onClick={close}
                className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-50"
              >
                {closing && <Loader2 className="h-3 w-3 animate-spin" />}
                {t('tasks.convCancel')}
              </button>
            </div>
          </>
        )}

        {view && (
          <>
            {view.moreAbove > 0 && (
              <p className="pb-1 text-10 text-neutral-600">
                {t('tasks.rewindMoreAbove', { n: view.moreAbove })}
              </p>
            )}
            <ul
              ref={listRef}
              className="max-h-64 min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border border-edge/[0.06] bg-edge/[0.02] p-1"
            >
              {view.items.map((item) => {
                const selectable = item.text !== null;
                const on = picked === item.index;
                const committing = fb.stateOf('rewindCommit') === 'loading';
                return (
                  <li key={item.index}>
                    <button
                      type="button"
                      disabled={!selectable || committing}
                      aria-pressed={on}
                      onClick={() => pick(item.index)}
                      className={cn(
                        'flex w-full items-baseline gap-1.5 rounded px-1.5 py-1 text-left text-xs transition-colors',
                        on ? 'bg-amber-500/[0.12] text-neutral-100' : 'text-neutral-300',
                        selectable && !on && 'hover:bg-edge/[0.06]',
                        !selectable && 'cursor-default text-neutral-600',
                      )}
                    >
                      <span className="shrink-0 text-10 text-neutral-600">{item.index + 1}</span>
                      <span className="min-w-0 flex-1 truncate">
                        {item.text ?? t('tasks.rewindCurrent')}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {view.moreBelow > 0 && (
              <p className="pt-1 text-10 text-neutral-600">
                {t('tasks.rewindMoreBelow', { n: view.moreBelow })}
              </p>
            )}

            {phase.kind === 'ready' && phase.preparing && (
              <p className="flex items-center gap-1.5 pt-2 text-11 text-neutral-500">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t('tasks.rewindPreparing')}
              </p>
            )}

            {phase.kind === 'options' && (
              <>
                <p className="pt-2 text-10 leading-relaxed text-neutral-500">
                  {t('tasks.rewindOption')}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {picks.map((o) => (
                    <button
                      key={o.label}
                      type="button"
                      disabled={busy}
                      aria-pressed={option === o.label}
                      onClick={() => setOption(o.label)}
                      className={cn(
                        'rounded border px-2 py-0.5 text-11 transition-colors disabled:opacity-40',
                        option === o.label
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                          : 'border-edge/[0.1] text-neutral-300 hover:border-edge/20',
                      )}
                    >
                      {o.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={backToList}
                    className="rounded border border-edge/[0.1] px-2 py-0.5 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-40"
                  >
                    {t('tasks.rewindBackToList')}
                  </button>
                </div>
              </>
            )}

            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={closing}
                onClick={close}
                className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-50"
              >
                {closing && <Loader2 className="h-3 w-3 animate-spin" />}
                {t('tasks.convCancel')}
              </button>
              <button
                type="button"
                disabled={phase.kind !== 'options' || !option || busy}
                onClick={commit}
                className="inline-flex items-center gap-1 rounded bg-amber-700/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-amber-600 disabled:opacity-40"
              >
                {t('tasks.rewindConfirm')}
                {fb.stateOf('rewindCommit') === 'loading' && (
                  <Loader2 className="h-3 w-3 animate-spin" />
                )}
              </button>
            </div>
          </>
        )}

        {phase.kind === 'error' && (
          <div className="mt-2 flex justify-end">
            <button
              type="button"
              onClick={close}
              className="rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-300 transition-colors hover:border-edge/20"
            >
              {t('tasks.messagesClose')}
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
