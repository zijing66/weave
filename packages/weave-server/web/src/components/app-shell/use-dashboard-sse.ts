import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  type AssetChangeEvent,
  type AssetEntry,
  type ProjectRow,
} from '@/lib/api';
import {
  registerInvalidator,
  subscribeFrame,
  subscribeHook,
} from '@/lib/sse';
import { sessionLabel } from '@/lib/hook-payload';
import { clearGraphCache } from '@/components/architecture/map/graph/graph-cache';
import { notifyBrowser } from '@/lib/browser-notify';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { useSessionStatus } from '@/components/tasks/session-status-store';
import { projectAssetsKey } from './use-dashboard-data';

/**
 * Dashboard 的 SSE 订阅与失效：项目注册表/工具包失效、项目帧、空闲订阅与待答
 * 提醒（toast + 系统通知）、asset 帧就地 patch 当前项目资产并刷新 MCP/技能/更新。
 * selected 走 ref 读、不进依赖数组——否则每切一次项目就断线重连。
 */
export function useDashboardSse({
  selected,
  projects,
  refreshProjects,
  refreshMcp,
  refreshGlobalSkills,
  refreshPluginRows,
  refreshUpdates,
}: {
  selected: ProjectRow | null;
  projects: ProjectRow[];
  refreshProjects: () => void;
  refreshMcp: (projectId: number) => void;
  refreshGlobalSkills: (projectId: number) => void;
  refreshPluginRows: (projectId: number) => void;
  refreshUpdates: (projectId: number) => void;
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const { sessions: allSessions } = useSessionStatus();
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  // 服务端写操作后推 invalidate('projects')（如 PUT /projects/order 排序落定），
  // 接到既有的重拉函数上——不再写「成功后手动 refresh」的胶水。
  useEffect(() => registerInvalidator('projects', refreshProjects), [refreshProjects]);

  // 架构域失效挂在 dashboard 常驻订阅上，架构面板未挂载时类别徽标与后续查询也能刷新。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let progress = false;
    const off = registerInvalidator('architecture', (frame) => {
      progress = frame.progress === true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (progress) {
          void queryClient.invalidateQueries({ queryKey: ['architecture', 'status'] });
          return;
        }
        void clearGraphCache().finally(() => {
          void queryClient.invalidateQueries({ queryKey: ['architecture'] });
        });
      }, 300);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [queryClient]);

  // 插件启停/安装域变化（invalidate('toolkit')：toolkit 路由 + /plugins/state 与
  // plugin 安装路由）→ 重拉工具行——SkillGrid 徽标与计数同源刷新。
  useEffect(
    () =>
      registerInvalidator('toolkit', () => {
        const target = selected ?? projects[0];
        if (target) refreshPluginRows(target.id);
      }),
    [selected, projects, refreshPluginRows],
  );

  // 项目注册表变更帧：整表重拉后 ProjectList 自然出现新项目。
  useEffect(() => subscribeFrame('project', refreshProjects), [refreshProjects]);

  // 空闲订阅落定（批 2）：dashboard 订阅 toast 提醒——会话订阅的通知已由服务端
  // 注入其线程（message.* 帧走面板弹窗），这里不重复打扰。新挂起待答（AskUserQuestion /
  // 计划 / 权限确认）同样只提醒——刻意不自动弹作答框，作答入口恒为手动点会话行的提问图标
  // （问题面另拉，帧只带计数）。
  useEffect(
    () =>
      subscribeHook(
        (frame) => {
          if (frame.kind === 'watch.fired') {
            if (frame.watcherSessionId != null || typeof frame.targetSessionId !== 'string') return;
            const row = allSessions?.find((s) => s.sessionId === frame.targetSessionId);
            const label = sessionLabel(row?.title ?? null, frame.targetSessionId);
            // 正文按命中的触发类型措辞（session_watches.onEvents 的那一项）
            const body = t(
              frame.reason === 'turnEnd'
                ? 'tasks.watchTurnEnd'
                : frame.reason === 'messageFailed'
                  ? 'tasks.watchMsgFailed'
                  : 'tasks.watchOn',
              { label },
            );
            show('info', body);
            // toast 之外补系统通知：标签页切走/最小化时 toast 看不见，通知才叫「提醒」
            // （tag 与 Web Push 载荷同值——页面开/关两条通道先后到达只显示一条）
            void notifyBrowser(t('tasks.watchNotifyTitle'), body, `weave-watch-${frame.targetSessionId}`);
            return;
          }
          if (typeof frame.sessionId !== 'string') return;
          const row = allSessions?.find((s) => s.sessionId === frame.sessionId);
          const label = sessionLabel(row?.title ?? null, frame.sessionId);
          const body = t('tasks.questionPending', { label });
          show('info', body);
          void notifyBrowser(t('tasks.questionPendingTitle'), body, `weave-question-${frame.sessionId}`);
        },
        ['watch.fired', 'question.pending'],
      ),
    // 旧巨型 handler 的依赖数组漏了 allSessions/t（toast 找会话名用挂载时的旧表）——
    // 拆开后各自补齐，陈旧闭包随之消掉。
    [allSessions, show, t],
  );

  // asset 变更帧：只 patch 命中当前项目的行（selected 走 ref 读、不进依赖数组，
  // 否则每切一次项目就断线重连）。
  useEffect(
    () =>
      subscribeFrame<AssetChangeEvent>('asset', (change) => {
        const sel = selectedRef.current;
        if (!sel || change.projectPath !== sel.path) return;
        const key = projectAssetsKey(sel.id);
        const prev = queryClient.getQueryData<{ assets: AssetEntry[]; home: string }>(key);
        if (prev) {
          const nextAssets = (() => {
            if (change.kind === 'unlink') return prev.assets.filter((a) => a.relPath !== change.relPath);
            const entry: AssetEntry = {
              absPath: change.absPath,
              relPath: change.relPath,
              category: change.category,
              mtimeMs: Date.now(),
              harness: change.harness,
              ...(change.isSymlink ? { isSymlink: true } : {}),
            };
            const idx = prev.assets.findIndex((a) => a.relPath === change.relPath);
            if (idx >= 0) {
              const next = [...prev.assets];
              next[idx] = entry;
              return next;
            }
            return [...prev.assets, entry];
          })();
          queryClient.setQueryData(key, { ...prev, assets: nextAssets });
        } else {
          void queryClient.invalidateQueries({ queryKey: key });
        }
        if (change.category === 'mcp') refreshMcp(sel.id);
        if (change.category === 'skill') refreshGlobalSkills(sel.id);
        // any asset change may affect update availability
        refreshUpdates(sel.id);
      }),
    [refreshMcp, refreshUpdates, refreshGlobalSkills, queryClient],
  );
}
