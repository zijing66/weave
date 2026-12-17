import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Cpu, HardDrive, MemoryStick, Share2, Trash2 } from 'lucide-react';
import { cssRect } from '@/lib/font-scale';
import { api } from '@/lib/api';
import { useToast } from '@/components/Toast';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { useMetrics } from '@/hooks/use-metrics';

/** 分享徽标小菜单：管理分享（开 ShareDialog）/ 取消全部（二次确认后清该会话
 *  所有分享）。**portal + fixed 贴锚**（锚 = 触发按钮矩形，右缘对齐、下侧偏移）
 *  ——徽标在 overflow/滚动容器里，文档流 absolute 会被裁、坐标不随根 zoom 校正
 *  （与 Tooltip 同一套两步定位：渲染后量实际尺寸，越界夹回视口）。点外面收起。 */
export function ShareBadgeMenu({
  sessionId,
  shareCount,
  onManage,
  onCleared,
}: {
  sessionId: string;
  shareCount: number;
  onManage: () => void;
  onCleared: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const ref = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // 锚 = 触发它的按钮（菜单挂进按钮相邻位置，向前找兄弟拿不到就退回父行）
  const anchorRect = (): DOMRect | null => {
    const el = ref.current?.parentElement?.querySelector<HTMLElement>('[data-share-badge-anchor]');
    return el?.getBoundingClientRect() ?? null;
  };
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const rect = anchorRect();
    if (!rect) return;
    // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
    const r = cssRect(rect);
    const w = 160;
    const h = 76; // 两行菜单的毛估；越界夹回已按视口算
    const left = Math.min(Math.max(r.right - w, 8), window.innerWidth - w - 8);
    const top = r.bottom + 6 + h <= window.innerHeight - 8 ? r.bottom + 6 : r.top - 6 - h;
    setPos({ left, top });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 点外面收起（弹确认框期间不收——ConfirmDialog 在 portal，会误判在外面）。
  // contains 必须连 **portal 菜单本体**一起判：它挂在 document.body，不在 ref
  // 的子树里——只查 ref 的话点菜单第一下就被当「点外面」收起，按钮永远点不到。
  useEffect(() => {
    if (confirming) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      const inMenu = menuRef.current?.contains(target) ?? false;
      const inAnchor = ref.current?.parentElement?.contains(target) ?? false;
      if (!inMenu && !inAnchor) onCleared();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [confirming, onCleared]);
  const revokeAll = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await api.revokeSessionShares(sessionId);
      show('success', t('share.clearedAll', { n: r.removed }));
      onCleared();
    } catch (e) {
      show('error', errorText(e));
    }
    setBusy(false);
  };
  return (
    <>
      <div ref={ref} />
      {createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', left: pos?.left ?? -9999, top: pos?.top ?? -9999, width: 160 }}
            className="z-30 overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900 shadow-mac"
          >
            <button
              type="button"
              onClick={onManage}
              className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-neutral-200 transition-colors hover:bg-edge/[0.06]"
            >
              <Share2 className="h-3 w-3 text-neutral-400" />
              {t('share.manage')}
            </button>
            <button
              type="button"
              disabled={busy || shareCount === 0}
              onClick={() => setConfirming(true)}
              className="flex w-full items-center gap-1.5 border-t border-edge/[0.06] px-2.5 py-1.5 text-left text-xs text-red-300 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3 w-3" />
              {t('share.revokeAll')}
            </button>
          </div>,
          document.body,
        )}
      {confirming && (
        <ConfirmDialog
          open
          title={t('share.revokeAllTitle')}
          message={t('share.revokeAllMessage', { n: shareCount })}
          confirmLabel={t('share.revokeAll')}
          onConfirm={() => void revokeAll()}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  );
}

/** 会话卡资源芯片：该会话 Agent 进程的 CPU / 内存 / 磁盘 IO 速率（同一份 metrics
 *  帧切出，60s 粒度；Web 终端实例才带进程口径——没采到不摆空壳）。 */
export function SessionResourceChip({ sessionId }: { sessionId: string }) {
  const metrics = useMetrics();
  const agent = metrics?.agents.find((a) => a.harnessSessionId === sessionId);
  if (!agent || (agent.cpuPercent === undefined && agent.memRssBytes === undefined)) return null;
  const io = agent.diskBytesPerSec;
  const mem = agent.memRssBytes ?? 0;
  return (
    <span className="ml-auto inline-flex max-w-full min-w-0 items-center gap-2 rounded-full border border-edge/[0.06] bg-edge/[0.04] px-2 py-1 text-10 leading-none tabular-nums">
      <span className="inline-flex items-center gap-1 text-neutral-500">
        <Cpu className="h-3 w-3" aria-hidden="true" />
        {agent.cpuPercent === undefined ? '—' : `${agent.cpuPercent}%`}
      </span>
      {mem > 0 && (
        <span className="inline-flex items-center gap-1 text-emerald-400">
          <MemoryStick className="h-3 w-3" aria-hidden="true" />
          {mem < 1024 * 1024 ? `${(mem / 1024).toFixed(1)} KB` : mem < 1024 * 1024 * 1024 ? `${(mem / 1024 / 1024).toFixed(0)} MB` : `${(mem / 1024 / 1024 / 1024).toFixed(1)} GB`}
        </span>
      )}
      <span className="inline-flex items-center gap-1 text-violet-300">
        <HardDrive className="h-3 w-3" aria-hidden="true" />
        {io === undefined ? '—' : fmtIo(io)}
      </span>
    </span>
  );
}

function fmtIo(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
}
