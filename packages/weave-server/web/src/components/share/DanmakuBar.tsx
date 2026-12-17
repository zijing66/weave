import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronUp } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { formatStamp } from '@/lib/hook-payload';
import type { ShareDanmakuRow } from '@/lib/api';
import { danmakuStyleOf } from './DanmakuOverlay';
import { NAME_KEY, SHARE_INVALIDATE_PREFIX, guestFetch, randomGuestName } from './share-data';
import { DANMAKU_TTL_MS, danmakuFresh, readHistory, writeHistory } from './danmaku-history';

/** 弹幕飞行时长（与 .share-danmaku-fly 的 animationDuration 一致）：超时强摘兜底——
 *  条目被挤出渲染窗时 DOM 卸载、animationend 永不触发，没有超时就会滞留 state、
 *  之后又滑回渲染窗动画重播（「循环乱飞」）。 */
const DANMAKU_FLY_MS = 12_000;

export function DanmakuBar({ shareId, name, onName, light }: { shareId: string; name: string; onName: (n: string) => void; light: boolean }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [editingName, setEditingName] = useState(false);
  const [text, setText] = useState('');
  // flying：待发射的弹幕（横飞动画进行中）；history：本地历史（IndexedDB，
  // 刷新不丢——服务端账 10 分钟滚动，本地是长账）。游标 = 本地最大 seq，
  // 服务端只发增量。
  const [flying, setFlying] = useState<Array<{ row: ShareDanmakuRow; at: number }>>([]);
  const [history, setHistory] = useState<ShareDanmakuRow[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  // 已吸收的 seq（同步更新）：并发拉拍重叠、进页游标回卷都靠它挡重——
  // 同一行无论被几拍带回，飞层与历史都只进一次
  const seenRef = useRef<Set<number>>(new Set());
  // 本地历史读完才开拉：否则首拍带着空纪元回全量窗、随后又被本地历史
  // 回卷游标，下一拍整批重拉重飞
  const [historyLoaded, setHistoryLoaded] = useState(false);
  // 抽屉高度（px，拖顶边调）：默认 160、最小 120、最大半个视口
  const [drawerH, setDrawerH] = useState(160);
  const lastSeq = useRef(0);
  // 服务端游标纪元（弹幕行自带）：daemon 重启即换——换纪元 = 本地历史作废重拉
  // （旧 seq 对新账没有意义，否则就会出现「一进页历史又冒出来」的重放）。
  const epochRef = useRef('');
  const drawerRef = useRef<HTMLDivElement | null>(null);
  // 进页先读本地历史（历史即出画），游标从历史最大 seq 起算——首拍只拉增量
  useEffect(() => {
    let alive = true;
    void readHistory(shareId).then((saved) => {
      if (!alive) return;
      if (saved && saved.rows.length > 0) {
        epochRef.current = saved.epoch;
        lastSeq.current = Math.max(...saved.rows.map((d) => d.seq));
        seenRef.current = new Set(saved.rows.map((d) => d.seq));
        setHistory(saved.rows);
      }
      setHistoryLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, [shareId]);
  // 抽屉开着时新弹幕进来 → 钉底（最新在下方可见）
  useEffect(() => {
    if (drawerOpen) drawerRef.current?.scrollTo({ top: drawerRef.current.scrollHeight });
  }, [drawerOpen, history.length]);

  // 拖顶边改抽屉高度：向下拖 = 变高，收尾一次性算好（拖动中只改 state）
  const startResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = drawerRef.current?.clientHeight ?? 160;
    const maxH = Math.floor(window.innerHeight / 2);
    const onMove = (ev: PointerEvent): void => {
      setDrawerH(Math.max(120, Math.min(maxH, startH + (startY - ev.clientY))));
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  const absorb = useCallback(
    (rows: ShareDanmakuRow[], opts: { reset?: boolean; src?: string } = {}): void => {
      // 纪元变化（或 reset）= 旧账作废：飞层清掉、历史从这份重记。**不带
      // epochRef 非空前置**——daemon 重启后 seq 归零，新账 seq=1 会被旧纪元的
      // seen/lastSeq 当已见丢弃（实测自己发的弹幕消失）；服务端回了行就是
      // 权威纪元，对不上本地记的一律换账。
      const incomingEpoch = rows[0]?.epoch ?? '';
      const reset = opts.reset === true || (incomingEpoch !== '' && incomingEpoch !== epochRef.current);
      if (reset) {
        epochRef.current = incomingEpoch;
        seenRef.current = new Set();
        const fresh = rows.slice(-6);
        for (const d of fresh) seenRef.current.add(d.seq);
        console.debug('[danmaku] reset', { src: opts.src, epoch: incomingEpoch, n: rows.length });
        setFlying(fresh.map((row) => ({ row, at: Date.now() })));
        const cutoff = Date.now() - DANMAKU_TTL_MS;
        const kept = rows.filter((d) => danmakuFresh(d, cutoff));
        setHistory(kept);
        writeHistory(shareId, kept, incomingEpoch);
        lastSeq.current = rows.length > 0 ? Math.max(...rows.map((d) => d.seq)) : 0;
        return;
      }
      if (rows.length === 0) return;
      const fresh = rows.filter((r) => Number.isFinite(r.seq) && !seenRef.current.has(r.seq));
      console.debug('[danmaku] absorb', {
        src: opts.src ?? 'poll',
        n: rows.length,
        fresh: fresh.length,
        seen: seenRef.current.size,
        lastSeq: lastSeq.current,
        seqs: rows.map((d) => d.seq),
      });
      if (fresh.length === 0) return;
      for (const d of fresh) seenRef.current.add(d.seq);
      lastSeq.current = Math.max(lastSeq.current, ...fresh.map((d) => d.seq));
      // 进飞层前再按 seq 挡一道（flying 里已有 = 还在飞，不重发）。每条带
      // 入队时刻，渲染时超时强摘（见渲染段）——不靠 animationend 兜底。
      const nowMs = Date.now();
      setFlying((prev) => {
        const inFlight = new Set(prev.map((e) => e.row.seq));
        const add = fresh.filter((d) => !inFlight.has(d.seq));
        if (add.length !== fresh.length) console.debug('[danmaku] in-flight dedupe', { drop: fresh.length - add.length });
        return [...prev, ...add.map((d) => ({ row: d, at: nowMs }))].slice(-6);
      });
      setHistory((prev) => {
        const cutoff = Date.now() - DANMAKU_TTL_MS;
        const next = [...prev, ...fresh].filter((d) => danmakuFresh(d, cutoff));
        writeHistory(shareId, next, epochRef.current);
        return next;
      });
    },
    [shareId],
  );

  // 增量拉取：零轮询——弹幕 POST 落库即广播 invalidate('share.danmaku')，访客
  // SSE 把它桥成 window 事件（SHARE_INVALIDATE_PREFIX），这里接住拉增量；首拍
  // 自拉，其余全靠帧。带 epoch：服务端纪元变了回全量，本地按 reset 重记。
  const danmakuQuery = useQuery({
    queryKey: ['share-danmaku', shareId],
    queryFn: async () => {
      const data = await guestFetch<{ danmaku: ShareDanmakuRow[] }>(
        `/api/share/${shareId}/danmaku?after=${lastSeq.current}&epoch=${encodeURIComponent(epochRef.current)}`,
      );
      return data.danmaku;
    },
    enabled: historyLoaded,
    staleTime: 0,
    retry: false,
  });
  useEffect(() => {
    if (danmakuQuery.data) absorb(danmakuQuery.data);
  }, [danmakuQuery.data, absorb]);
  useEffect(() => {
    const onInvalidate = (): void => {
      void queryClient.refetchQueries({ queryKey: ['share-danmaku', shareId] });
    };
    window.addEventListener(SHARE_INVALIDATE_PREFIX + 'share.danmaku', onInvalidate);
    return () => window.removeEventListener(SHARE_INVALIDATE_PREFIX + 'share.danmaku', onInvalidate);
  }, [shareId, queryClient]);

  const send = useCallback(async () => {
    const body = text.trim();
    if (!body || sending || !historyLoaded) return;
    setSending(true);
    try {
      // POST 响应自带本条 row：就地发射（零延迟），不再另发 GET——那一路与失效
      // 帧拉增量并发时同批重叠，是重复弹幕的源头之一。其他窗口靠 invalidate 帧跟上。
      const r = await guestFetch<{ danmaku: ShareDanmakuRow }>(`/api/share/${shareId}/danmaku`, {
        method: 'POST',
        body: JSON.stringify({ text: body, sender: name.trim() || undefined }),
      });
      setText('');
      absorb([r.danmaku], { src: 'send' });
    } catch {
      // 发送失败静默（下一条再试）
    }
    setSending(false);
  }, [shareId, text, name, sending, absorb, historyLoaded]);

  const commitName = (): void => {
    const next = name.trim().slice(0, 24) || randomGuestName();
    onName(next);
    try {
      localStorage.setItem(NAME_KEY, next);
    } catch {
      // 隐私模式写不进：本次会话内仍生效
    }
    setEditingName(false);
  };

  return (
    <div className="relative shrink-0 border-t border-edge/[0.08] bg-neutral-950/95 px-3 pb-1.5 pt-1">
      {/* 横飞层：新弹幕从右侧进场、匀速左移飞出（子弹幕流）。**fixed 全视口**——
          纵向落点 = style.y 视口高度百分比（全屏随机，与主框飞层同布局）；外观
          （颜色/字号/透明度/速度）= 后端广播时随机的 style（各端统一）。动画
          结束即摘，超时强摘兜底（被挤出渲染窗的条目收不到 animationend）。 */}
      <div className="pointer-events-none fixed inset-0 z-40 overflow-hidden" aria-hidden>
        {(() => {
          const nowMs = Date.now();
          // 渲染前按 seq 去重（最后防线）+ 超时强摘：飞完的、收不到动画结束
          // 事件的，到点一律出列——state 里不留残影，不会滑回重播
          const seenFly = new Set<number>();
          const flyRows = flying.filter(({ row, at }) => {
            if (nowMs - at > DANMAKU_FLY_MS + 500) return false;
            if (seenFly.has(row.seq)) return false;
            seenFly.add(row.seq);
            return true;
          });
          if (flyRows.length !== flying.length) {
            const expired = flying.length - flyRows.length;
            window.setTimeout(() => {
              const keepAt = Date.now() - DANMAKU_FLY_MS - 500;
              setFlying((prev) => prev.filter((e) => e.at > keepAt));
            }, 0);
            if (expired > 0) console.debug('[danmaku] render expire/dedupe', { expired });
          }
          return flyRows.map(({ row: d }) => {
            const st = danmakuStyleOf(d, light);
            return (
              <div
                key={d.seq}
                className="share-danmaku-fly absolute whitespace-nowrap rounded-full px-2.5 py-1 shadow-mac"
                style={{
                  top: `${st.topPct}vh`,
                  animationDuration: `${(12 + st.speedIdx * 2)}s`,
                  color: st.color,
                  fontSize: `${st.fontSize}px`,
                  opacity: st.opacity,
                  background: st.pillBg,
                  border: st.pillBorder,
                }}
                onAnimationEnd={() => setFlying((prev) => prev.filter((x) => x.row.seq !== d.seq))}
              >
                <span
                  className="mr-1.5 rounded px-1 py-px text-10 font-medium"
                  style={{ background: light ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)' }}
                >
                  {d.sender}
                </span>
                {d.text}
              </div>
            );
          });
        })()}
      </div>
      {/* 历史收纳条：回到文档流（贴输入框上沿、不盖对话文字），高度只比图标
          上下各多 1px；整条可点，矮梯形拉手，点击展开历史抽屉（本窗口收过的
          弹幕，sessionStorage 持久；升序钉底 = 最新） */}
      <Tooltip
        label={`${t('share.danmakuHistory')}${history.length > 0 ? ` (${history.length})` : ''}`}
        className="relative z-10 mx-auto -mb-px flex w-full"
      >
        <button
          type="button"
          onClick={() => setDrawerOpen((v) => !v)}
          className="flex w-full items-center justify-center py-px text-neutral-500 transition-colors hover:bg-neutral-900/80 hover:text-neutral-200"
          style={{ clipPath: 'polygon(0 100%, 6px 0, calc(100% - 6px) 0, 100% 100%)' }}
          aria-label={t('share.danmakuWall')}
        >
          <ChevronUp className={`h-3 w-3 transition-transform duration-200 ${drawerOpen ? 'rotate-180' : ''}`} />
        </button>
      </Tooltip>
      {drawerOpen && (
        <div
          className="absolute inset-x-0 bottom-full flex min-h-[120px] flex-col overflow-hidden rounded-t-xl border border-b-0 border-edge/[0.08] bg-neutral-950/95 shadow-mac"
          style={{ height: drawerH }}
          ref={drawerRef}
        >
          {/* 顶边拖拽把手：贴住抽屉上沿，光标 ns-resize */}
          <div
            onPointerDown={startResize}
            className="h-1.5 shrink-0 cursor-ns-resize"
            aria-hidden
          />
          <div className="flex shrink-0 items-center justify-between px-3 py-1.5 text-10 text-neutral-500">
            <span>{t('share.danmakuWall')}</span>
            <button type="button" onClick={() => setDrawerOpen(false)} className="text-neutral-500 hover:text-neutral-200">
              ×
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-2">
            {history.length === 0 && <p className="py-2 text-xs text-neutral-600">—</p>}
            {history.map((d) => (
              <p key={d.seq} className="flex min-w-0 items-baseline gap-1.5 text-xs">
                <span className="shrink-0 text-10 text-neutral-600">{formatStamp(d.at)}</span>
                <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">{d.sender}</span>
                <span className="min-w-0 break-words text-neutral-300">{d.text}</span>
              </p>
            ))}
          </div>
        </div>
      )}
      <div className="flex items-center gap-2">
        {editingName ? (
          <input
            value={name}
            autoFocus
            maxLength={24}
            onChange={(e) => onName(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => e.key === 'Enter' && commitName()}
            className="w-28 shrink-0 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
          />
        ) : (
          <Tooltip label={t('share.danmakuRename')}>
            <button
              type="button"
              onClick={() => setEditingName(true)}
              className="shrink-0 rounded bg-sky-500/15 px-1.5 py-1 text-10 font-medium text-sky-300 transition-colors hover:bg-sky-500/25"
            >
              {name || '…'}
            </button>
          </Tooltip>
        )}
        <input
          value={text}
          maxLength={200}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void send()}
          placeholder={t('share.danmakuPlaceholder')}
          className="min-w-0 flex-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-600"
        />
        <button
          type="button"
          disabled={sending || !text.trim()}
          onClick={() => void send()}
          className="shrink-0 rounded bg-blue-600 px-2.5 py-1 text-xs text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
        >
          {t('share.danmakuSend')}
        </button>
      </div>
    </div>
  );
}
