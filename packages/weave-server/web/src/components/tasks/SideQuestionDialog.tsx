import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Overlay } from '@/components/ui/overlay';
import { MessageCircleQuestion, X } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useToast } from '@/components/Toast';
import { api, type SideQuestionRow } from '@/lib/api';
import { copyImage, copyText, type CopyImageResult } from '@/lib/clipboard';
import { imageFileName, renderConversationImage } from '@/lib/conv-image';
import { saveBlob } from '@/lib/file-download';
import { usePullLoad } from '@/lib/pull-load';
import { useBackPop } from '@/lib/back-pop';
import { cssRect } from '@/lib/font-scale';
import { useUiMode } from '@/lib/ui-mode';
import { useTheme } from '@/lib/theme';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import {
  DOUBLE_TAP_MS,
  MENU_H,
  TAP_SLOP,
  fullStamp,
  rowsImageEntries,
  rowsText,
  type SideMenu,
} from './side-question-model';
import { useSideQuestions } from './use-side-questions';
import { SideQuestionRowItem } from './side-question-row';
import { SideQuestionComposer } from './side-question-composer';
import { SideQuestionMenu } from './side-question-menu';

/**
 * 旁路会话（claude = `/btw`）：问一句不打扰主回合的话，回答只落在这里。
 *
 * 为什么得有这扇弹窗：宿主的侧问开着 `skipTranscript`——问题与回答**都不落
 * 任何文件**，宿主面板的历史也只在它自己的内存里。所以 weave 发出去的问句由
 * 自己记（服务端 `side_questions`），回答由之后那条采集事件认领回来。
 *
 * 发送恒走层② 终端击键（旁路只活在 TUI 里），服务端只收「用户的原文」——
 * 命令文法归 harness 能力面。
 *
 * 每条旁路是一根**折叠条**：头部一行（时刻 + 问句摘要 + 状态），点开才是完整
 * 问答；最新那条缺省展开（新发出去的也自动展开）。复制与「选中分享」
 * 与对话面板同口径——右键（触屏双击）开菜单进多选，底栏换工具条，出图复用
 * `renderConversationImage` 那套 canvas 卡片。
 */
export function SideQuestionDialog({
  sessionId,
  label,
  onClose,
}: {
  sessionId: string;
  /** 会话显示名（标题回退 id 短前缀）。 */
  label: string;
  onClose: () => void;
}) {
  const t = useT();
  const fb = useActionFeedback();
  const { show } = useToast();
  const theme = useTheme();
  const { rows, headDone, loadingEarlier, loadEarlier, mergeRow } = useSideQuestions(sessionId);
  const [draft, setDraft] = useState('');
  /** 展开的折叠条（缺省只展开最新那条；缺省靠下面那个「新到即展开」的 effect 落）。 */
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const seenMax = useRef(0);
  /** 多选态：点折叠条即勾选，底栏换成工具条。 */
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<number>>(() => new Set());
  const [menu, setMenu] = useState<SideMenu | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  /** 手指这会儿落在哪条折叠条上（判断这一击是不是轻点：位移超阈值即作废）。 */
  const tap = useRef<{ id: number; x: number; y: number } | null>(null);
  /** 上一次轻点：同一条、间隔够短 = 双击，开菜单。 */
  const lastTap = useRef<{ id: number; at: number } | null>(null);
  const coarse = useUiMode().input === 'touch';

  // 新发出去的那条自动展开（缺省展开最新的就是这条）；接口倒序，rows[0] 即最新。
  // 只认严格更新的 id：翻更早的页不会把旧条重新弹开，用户手收的那条也不再弹。
  useEffect(() => {
    const max = rows?.[0]?.id;
    if (max === undefined || max <= seenMax.current) return;
    seenMax.current = max;
    setOpened((prev) => new Set(prev).add(max));
  }, [rows]);

  // Esc 逐层退：菜单 → 多选态 → 关弹窗（与对话面板同口径，别一把关掉）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (menu) setMenu(null);
      else if (selecting) {
        setSelecting(false);
        setPicked(new Set());
      } else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, selecting, onClose]);

  // 移动端返回键/侧滑逐层退：菜单 → 多选态 → 关弹窗（与 ESC 同一顺序）
  useBackPop(true, () => {
    if (menu) {
      setMenu(null);
      return true;
    }
    if (selecting) {
      setSelecting(false);
      setPicked(new Set());
      return true;
    }
    onClose();
    return true;
  });

  // 菜单外点一下就关（并吞掉这一下：否则同一击会顺手把折叠条展开/收起）
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-side-menu]')) return;
      e.stopPropagation();
      setMenu(null);
    };
    const close = (): void => setMenu(null);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('contextmenu', dismiss, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('contextmenu', dismiss, true);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  const pull = usePullLoad({
    axis: 'top',
    getEdge: () => (threadRef.current?.scrollTop ?? 1) <= 1,
    onFire: () => void loadEarlier(),
    enabled: rows !== null && !headDone && !loadingEarlier,
  });

  const thread = rows === null ? null : [...rows].reverse();
  const tailKey = thread && thread.length > 0 ? String(thread[thread.length - 1]!.id) : undefined;
  const lastTail = useRef<string | undefined>(undefined);
  // 新行（刚发出去 / 刚认领到）贴底；翻更早时不动视线
  useLayoutEffect(() => {
    if (tailKey === undefined || tailKey === lastTail.current) return;
    lastTail.current = tailKey;
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tailKey]);

  const busy = fb.stateOf('sideAsk') === 'loading';
  const send = (): void => {
    const question = draft.trim();
    if (!question || busy) return;
    void fb.run(
      'sideAsk',
      async () => {
        const { sideQuestion } = await api.askSideQuestion(sessionId, question);
        mergeRow(sideQuestion);
        setDraft('');
      },
      { fail: (e) => t('tasks.sideFailed', { error: errorText(e) }) },
    );
  };

  const toggleOpen = (id: number): void =>
    setOpened((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const togglePick = (id: number): void =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const enterSelect = (id?: number): void => {
    setMenu(null);
    setSelecting(true);
    if (id !== undefined) setPicked(new Set([id]));
  };

  /** 勾上的行（顺序 = 对话序）。全选的范围 = 已加载的全部条目，不随过滤变。 */
  const pickedRows = (thread ?? []).filter((r) => picked.has(r.id));
  const allPicked = thread !== null && thread.length > 0 && thread.every((r) => picked.has(r.id));
  const toggleAll = (): void =>
    setPicked(allPicked ? new Set() : new Set((thread ?? []).map((r) => r.id)));

  const copyRows = (chosen: readonly SideQuestionRow[]): void => {
    if (chosen.length === 0) return;
    const text = rowsText(chosen, {
      ask: t('tasks.sideRoleAsk'),
      answer: t('tasks.sideRoleAnswer'),
    });
    // 复制失败不静默：要让用户看得见（还可手动选中文本复制）
    void copyText(text).then((ok) =>
      show(
        ok ? 'success' : 'error',
        ok ? t('tasks.convCopyOk', { n: chosen.length }) : t('tasks.convCopyFailed'),
      ),
    );
  };

  /** 选中 → 图片：canvas 文本卡片，复制 / 系统分享面板 / 下载 PNG（与对话面板
   *  同一套：复制路径把渲染函数交给 `copyImage`，write 在用户手势内先落子）。 */
  const shareImage = (to: 'clipboard' | 'share' | 'download'): void => {
    const chosen = pickedRows;
    if (chosen.length === 0) return;
    setMenu(null);
    void fb.run(
      'sideImg',
      async () => {
        const render = (): Promise<Blob> =>
          renderConversationImage(
            rowsImageEntries(chosen, t('tasks.sideRoleAsk'), t('tasks.sideRoleAnswer')),
            { stamp: fullStamp, theme },
          );
        if (to === 'share') {
          let blob: Blob;
          try {
            blob = await render();
          } catch (e) {
            throw new Error(t('tasks.convImgFailed', { error: errorText(e) }));
          }
          try {
            // 用户取消面板（AbortError）不报错不邀功：面板本身就是反馈
            await navigator.share({
              files: [new File([blob], imageFileName(label), { type: 'image/png' })],
            });
          } catch (e) {
            if ((e as DOMException)?.name !== 'AbortError') throw e;
          }
        } else if (to === 'download') {
          let blob: Blob;
          try {
            blob = await render();
          } catch (e) {
            throw new Error(t('tasks.convImgFailed', { error: errorText(e) }));
          }
          saveBlob(blob, imageFileName(label));
          show('success', t('tasks.convImgSaved'));
        } else {
          let copied: CopyImageResult;
          try {
            copied = await copyImage(render);
          } catch (e) {
            throw new Error(t('tasks.convImgFailed', { error: errorText(e) }));
          }
          if (copied === 'ok') show('success', t('tasks.convImgOk', { n: chosen.length }));
          else if (copied === 'insecure') throw new Error(t('tasks.convImgCopyInsecure'));
          else throw new Error(t('tasks.convImgCopyFailed'));
        }
      },
      { fail: errorText },
    );
  };

  /** 分享菜单与对话面板同款择向：下方放得下就向下弹，否则向上弹；右沿对齐按钮
      （旁路弹窗底栏在下沿，窄窗时向上是常态，但择向不用猜）。全程 CSS 域
      （量纲纪律见 lib/font-scale.ts）。 */
  const openShareMenu = (e: React.MouseEvent<HTMLButtonElement>): void => {
    const r = cssRect(e.currentTarget.getBoundingClientRect());
    const roomBelow = window.innerHeight - r.bottom;
    const up = roomBelow < MENU_H + 8;
    setMenu({
      kind: 'share',
      right: Math.max(8, window.innerWidth - r.right),
      ...(up
        ? { bottom: window.innerHeight - r.top + 4 }
        : { top: r.bottom + 4 }),
      up,
    });
  };

  /** 触屏双击开菜单（桌面走右键）。多选只是菜单里的一项，双击也只开菜单。 */
  const onPressDown = (id: number) => (e: React.PointerEvent): void => {
    if (!coarse || selecting || e.button !== 0) return;
    tap.current = { id, x: e.clientX, y: e.clientY };
  };
  const onPressMove = (e: React.PointerEvent): void => {
    const p = tap.current;
    if (!p) return;
    if (Math.abs(e.clientX - p.x) > TAP_SLOP || Math.abs(e.clientY - p.y) > TAP_SLOP) {
      tap.current = null;
    }
  };
  const onPressUp = (id: number) => (e: React.PointerEvent): void => {
    const p = tap.current;
    tap.current = null;
    if (!p || p.id !== id) return;
    const now = Date.now();
    const prev = lastTap.current;
    lastTap.current = { id, at: now };
    if (!prev || prev.id !== id || now - prev.at > DOUBLE_TAP_MS) return;
    lastTap.current = null;
    setMenu({ kind: 'row', x: e.clientX, y: e.clientY, id });
  };
  const cancelTap = (): void => {
    tap.current = null;
  };

  /** 每根折叠条的交互面：桌面右键开菜单，触屏双击同效；多选态里点条即勾选。 */
  const rowProps = (id: number): React.HTMLAttributes<HTMLLIElement> => ({
    onContextMenu: (e) => {
      if (selecting) return;
      // 触屏不压原生长按：那条路是「选中文字 + 系统复制」，自家菜单走双击
      if (coarse) return;
      e.preventDefault();
      setMenu({ kind: 'row', x: e.clientX, y: e.clientY, id });
    },
    onPointerDown: onPressDown(id),
    onPointerMove: onPressMove,
    onPointerUp: onPressUp(id),
    onPointerCancel: cancelTap,
    onClick: selecting ? () => togglePick(id) : undefined,
  });

  return (
    <>
      <Overlay
        open
        onClose={onClose}
        dismissible={false}
        closeOnBackdrop
        zIndex={50}
        containerClassName="inset-0 flex items-center justify-center p-4"
        backdrop="bg-black/50"
      >
          <div
            className={cn(
              'relative flex w-full flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac',
              // <lg 整屏单列（与作答弹窗同口径：移动端没有拖窗口这回事）
              // h-[90%] 不用 90dvh：根 zoom 下视口单位被二次放大（见 index.css #root 注）
              'max-h-full lg:h-[32rem] lg:w-[36rem] max-lg:h-[90%]',
            )}
          >
            <div className="flex items-center justify-between gap-2 pb-2">
              <p className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-neutral-200">
                <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                {t('tasks.sideTitle')} · {label}
              </p>
              <Tooltip label={t('tasks.messagesClose')} side="top">
                <button
                  type="button"
                  aria-label={t('tasks.messagesClose')}
                  onClick={onClose}
                  className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
            <p className="pb-2 text-11 leading-relaxed text-neutral-500">{t('tasks.sideHint')}</p>

            <div
              ref={threadRef}
              onScroll={pull.syncEdge}
              onWheel={(e) => pull.wheel(e.deltaY, e.deltaMode)}
              onTouchStart={(e) => pull.touchStart(e.touches[0]?.clientY ?? 0)}
              onTouchMove={(e) => pull.touchMove(e.touches[0]?.clientY ?? 0)}
              onTouchEnd={pull.touchEnd}
              onTouchCancel={pull.touchEnd}
              className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border border-edge/[0.06] bg-edge/[0.02] p-2"
            >
              {pull.px > 0 && (
                <div
                  className="pointer-events-none absolute inset-x-0 top-0 flex justify-center text-10 text-neutral-500"
                  style={{ transform: `translateY(${pull.px}px)` }}
                >
                  {loadingEarlier ? t('tasks.sideLoading') : t('tasks.sidePullOlder')}
                </div>
              )}
              {thread === null ? (
                <p className="py-6 text-center text-11 text-neutral-500">
                  {t('tasks.sideLoading')}
                </p>
              ) : thread.length === 0 ? (
                <p className="py-6 text-center text-11 text-neutral-500">{t('tasks.sideEmpty')}</p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {thread.map((row) => (
                    <SideQuestionRowItem
                      key={row.id}
                      row={row}
                      open={opened.has(row.id)}
                      selecting={selecting}
                      picked={picked.has(row.id)}
                      onToggleOpen={() => toggleOpen(row.id)}
                      onCopy={() => copyRows([row])}
                      rowProps={rowProps(row.id)}
                    />
                  ))}
                </ul>
              )}
            </div>

            <SideQuestionComposer
              selecting={selecting}
              pickedCount={picked.size}
              allPicked={allPicked}
              threadLen={thread === null ? null : thread.length}
              imgState={fb.stateOf('sideImg')}
              onToggleAll={toggleAll}
              onOpenShareMenu={openShareMenu}
              onCancelSelect={() => {
                setSelecting(false);
                setPicked(new Set());
              }}
              draft={draft}
              busy={busy}
              onDraftChange={setDraft}
              onSend={send}
            />
          </div>
      </Overlay>

      {/* 菜单挂在 body 上（弹窗 z-50 之上的一层）：坐标按视口定位 */}
      {menu && (
        <SideQuestionMenu
          menu={menu}
          pickedRows={pickedRows}
          onCopy={copyRows}
          onShareImage={shareImage}
          onEnterSelect={enterSelect}
        />
      )}
    </>
  );
}
