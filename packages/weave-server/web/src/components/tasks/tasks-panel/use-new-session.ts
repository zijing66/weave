import { useCallback } from 'react';
import { api, type SessionRow } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import type { AwaitGate } from '@/lib/await-gate';
import { useHarnessCatalog } from '@/lib/harness-catalog';

export function useNewSession({
  projectId,
  webMode,
  superagent = false,
  isDesktop,
  firstTurnHarnesses,
  sessionsRef,
  gate,
  fb,
  setSelectedId,
  setPaneOpen,
  clearNameFilter,
}: {
  projectId: number;
  webMode: boolean;
  superagent?: boolean;
  isDesktop: boolean;
  firstTurnHarnesses: ReadonlySet<Harness>;
  sessionsRef: { current: SessionRow[] | null };
  gate: { current: AwaitGate };
  fb: ActionFeedback;
  setSelectedId: (sessionId: string | null) => void;
  setPaneOpen: (open: boolean) => void;
  clearNameFilter: () => void;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const { show } = useToast();

  /** 等新会话行落进列表（或超时）：新建会话的 loading 挂到这时为止——spawn 是异步的
   *  （新窗 pane 起来、宿主再发 SessionStart 才落行），POST 一返回就收圈等于
   *  「点完看不出有没有生效」，用户会再点一次起出第二个。 */
  const waitNewSession = useCallback(
    (known: ReadonlySet<string>): Promise<void> =>
      gate.current.wait(
        `new:${projectId}`,
        () => sessionsRef.current?.some((s) => !known.has(s.sessionId)) === true,
      ),
    [gate, projectId, sessionsRef],
  );

  /** 新建会话：在项目**已打开的终端**里起一个新会话（服务端把 harness 裸 bin
      打进该项目既有 pane 的分屏；没有已开终端时 409——按钮也据此置灰）。
      fb 键按项目隔离：loading 在途吞连点，防重复 spawn。
      headless 分支的 loading 都挂到「这个实例的卡片进列表」为止（2026-12-10 用户
      裁决：卡片进列表才收圈）。卡片是哪一张随 harness 的 `cardAt` 走、不认 harness
      名：起手即有身份的等真行（无 precreate 的宿主绑定要等首个 hook SessionStart，
      实测 ~5.7s；<lg 的右栏由跟移在真行落地时弹）；卡片要等首条消息的以启动条目为
      卡片——首条消息从条目的对话发出，等条目进列表再选中挂对话，不自动开终端。
      外部终端分支 loading 挂到新会话行进列表为止（同开终端口径）；不落会话行的
      harness（生命周期表里没有会话标记事件）没有新行可等，POST 回即收圈。 */
  const runNewSession = useCallback(
    (harness: Harness | undefined, opts: { worktree: boolean; headless: boolean; primaryProjectId?: number | null }): void => {
      void fb.run(
        `newSession:${projectId}`,
        async () => {
          // 新会话卡片要落进列表（等转绿/跟移都看得到它）：名称过滤先清掉
          clearNameFilter();
          const ctxOpts = superagent ? { primaryProjectId: opts.primaryProjectId ?? null } : undefined;
          if (opts.headless || webMode) {
            // headless（B4）：Runtime Host 持 PTY。**停在对话面**——实例即会话。
            const res = await api.startHeadlessSession(projectId, harness, ctxOpts);
            if (superagent) show('info', t('tasks.projectContextSavedPending'));
            if (harness !== undefined && firstTurnHarnesses.has(harness)) {
              await gate.current.wait(`newHeadless:${projectId}`, () =>
                sessionsRef.current?.some(
                  (s) => s.sessionId === res.instanceId && s.placeholder === true,
                ) === true,
              );
              setSelectedId(res.instanceId);
              if (!isDesktop) setPaneOpen(true);
              return;
            }
            setSelectedId(res.instanceId);
            await gate.current.wait(`newHeadless:${projectId}`, () =>
              sessionsRef.current?.some((s) => s.webInstanceId === res.instanceId) === true,
            );
            return;
          }
          const known = new Set((sessionsRef.current ?? []).map((s) => s.sessionId));
          await api.startProjectSession(projectId, harness, opts.worktree, ctxOpts);
          if (superagent) show('info', t('tasks.projectContextSavedPending'));
          if (harness && catalog.get(harness)?.lifecycle.sessionMarkers.length === 0) return;
          await waitNewSession(known);
        },
        { fail: (e) => t('tasks.newSessionFailed', { error: errorText(e) }) },
      );
    },
    [fb, projectId, t, show, waitNewSession, webMode, superagent, isDesktop, firstTurnHarnesses, clearNameFilter, gate, sessionsRef, setSelectedId, setPaneOpen, catalog],
  );

  /** 起会话在途（spawn 要几秒）：按钮同置灰——只转圈不禁用的话，看着像没反应又点一次。
      连点的真去重在 `fb.run`（loading 吞重复调用），这里只是把同一事实摆到按钮上。 */
  const newSessionBusy = fb.stateOf(`newSession:${projectId}`) === 'loading';

  return { runNewSession, newSessionBusy };
}
