import { useCallback, type RefObject } from 'react';
import { api } from '@/lib/api';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import type { TFunc } from '@/i18n/t';
import { ATTACH_ATTR, ATTACH_PENDING_ATTR, isRewindCommand, serializeDraft } from './draft-editor';
import type { StagedFile } from './attach';

/** ESC 键帽点完歇几秒：连点会连发好几记（宿主的 ESC 后面接 rewind，连发会把
 *  刚开的那层菜单也退掉）。冷却只为防连发，与「能不能点」无关。 */
const ESC_COOLDOWN_S = 3;

/** 对话面板的动作域：发送入口（含 `/rewind` 分流）、回退落定回填、附件对账、
 *  worktree 重试/修补、关闭确认、停止/硬中断/回车键帽。 */
export function useConvActions(deps: {
  sessionId: string;
  asking: boolean;
  draft: string;
  draftRef: RefObject<HTMLDivElement | null>;
  setDraftText: (text: string) => void;
  setRewindOpen: (open: boolean) => void;
  send: () => void;
  reload: { conversation: () => Promise<void>; rewinds: () => Promise<void> };
  refreshMessages: () => Promise<void>;
  staged: StagedFile[];
  unstage: (item: StagedFile) => void;
  fb: ActionFeedback;
  t: TFunc;
  show: (kind: 'success' | 'error' | 'info', msg: string) => void;
  refresh: () => Promise<string | null>;
  setConfirming: (confirming: boolean) => void;
  onClose?: () => void;
  onInterrupt: (sessionId: string) => void;
  setEscCooldown: (seconds: number) => void;
  setCtrlCCooldown: (seconds: number) => void;
}) {
  const {
    sessionId,
    asking,
    draft,
    draftRef,
    setDraftText,
    setRewindOpen,
    send,
    reload,
    refreshMessages,
    staged,
    unstage,
    fb,
    t,
    show,
    refresh,
    setConfirming,
    onClose,
    onInterrupt,
    setEscCooldown,
    setCtrlCCooldown,
  } = deps;

  /** 发送入口（回车与按钮共用）：`/rewind` 是 weave 自己的回退入口——不投给
   *  宿主（投过去只是让 TUI 弹面板、网页这边毫无反馈），改开选择器，由服务端
   *  读屏把宿主面板驱动完。 */
  const submit = (): void => {
    if (asking) return;
    if (isRewindCommand(serializeDraft(draftRef.current))) {
      setDraftText('');
      setRewindOpen(true);
      return;
    }
    send();
  };

  /** 回退跑完：转录被就地改写（事件账不变），补拉对话与回退锚点；被回退的那条
   *  原文回到输入框（TUI 里的回填已由服务端清掉），改完即可直接重发。 */
  const onRewindDone = (prompt: string, cleared: boolean): void => {
    setRewindOpen(false);
    if (cleared && prompt) {
      setDraftText(prompt);
      const el = draftRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        const sel = window.getSelection();
        if (sel) {
          const r = document.createRange();
          r.selectNodeContents(el);
          r.collapse(false);
          sel.removeAllRanges();
          sel.addRange(r);
        }
      }
    }
    void reload.conversation();
    void reload.rewinds();
    void refreshMessages();
  };

  /** 用户编辑正文后的对账：占位与暂存格是同一条附件的两个面（1:1）——胶囊被
   *  退格/剪切/撤销删掉时，暂存格随之撤掉（反向的「撤格摘胶囊」在 unstage 里）。
   *  只挂在 onInput：程序性重写（出队回填/快照还原/发送清空）不走这里，不会把
   *  那些场景下暂时不在正文里的附件误撤掉。 */
  const reconcilePlaced = (el: HTMLDivElement): void => {
    const ids = new Set(
      Array.from(el.querySelectorAll(`[${ATTACH_ATTR}]`)).map((n) => n.getAttribute(ATTACH_ATTR) ?? ''),
    );
    const pending = new Set(
      Array.from(el.querySelectorAll(`[${ATTACH_PENDING_ATTR}]`)).map(
        (n) => n.getAttribute(ATTACH_PENDING_ATTR) ?? '',
      ),
    );
    for (const s of staged) {
      if (s.state === 'uploading') {
        if (!pending.has(s.key)) unstage(s);
        continue;
      }
      if (s.state === 'done' && s.upload && !ids.has(s.upload.id)) unstage(s);
    }
  };

  // B5 并回冲突卡的两枚 AI 通道（2026-11-10 裁决「冲突闭环恒走 AI」，不摆人工
  // git 操作面）：重试 = 再扫一轮合并梯；修补 = 在 worktree 原地重开会话并投递
  // 带冲突现场的修补 prompt。
  const retryWorktreeMerge = useCallback(() => {
    void fb.run(
      'wt-retry',
      async () => {
        const r = await api.retrySessionWorktreeMerge(sessionId);
        if (r.merged) {
          show('success', t('tasks.worktreeRetryDone'));
        } else {
          show(
            'error',
            t('tasks.worktreeRetryStill', {
              detail: r.message ?? t(`tasks.worktreeStatus.${r.status ?? 'conflict'}` as Parameters<typeof t>[0]),
            }),
          );
        }
        await refresh();
      },
      { fail: (e) => t('tasks.worktreeRetryFailed', { error: errorText(e) }) },
    );
  }, [fb, sessionId, show, t, refresh]);

  const dispatchWorktreeRepair = useCallback(() => {
    void fb.run(
      'wt-repair',
      async () => {
        await api.repairSessionWorktree(sessionId);
        show('success', t('tasks.worktreeRepairDone'));
        await refresh();
      },
      { fail: (e) => t('tasks.worktreeRepairFailed', { error: errorText(e) }) },
    );
  }, [fb, sessionId, show, t, refresh]);

  /** 真销毁（关）：输入框里还有未提交内容时先问一句。只有浮窗的关闭钮走这条路——
   *  ESC、最小化钮、点蒙版都走挂起，不销毁。 */
  const requestClose = (): void => {
    if (draft.trim() || staged.length > 0) setConfirming(true);
    else onClose?.();
  };

  const interruptNow = (): void => {
    onInterrupt(sessionId);
    setEscCooldown(ESC_COOLDOWN_S);
  };

  const pressCtrlC = (): void => {
    void fb.run(
      `ctrlC:${sessionId}`,
      async () => {
        await api.pressSessionCtrlC(sessionId);
      },
      { fail: (e) => t('tasks.ctrlCFailed', { error: errorText(e) }) },
    );
    setCtrlCCooldown(ESC_COOLDOWN_S);
  };

  const pressEnter = (): void => {
    void fb.run(
      `pressEnter:${sessionId}`,
      async () => {
        await api.pressSessionEnter(sessionId);
      },
      { fail: (e) => t('tasks.enterFailed', { error: errorText(e) }) },
    );
  };

  return {
    submit,
    onRewindDone,
    reconcilePlaced,
    retryWorktreeMerge,
    dispatchWorktreeRepair,
    requestClose,
    interruptNow,
    pressCtrlC,
    pressEnter,
  };
}
