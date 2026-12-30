import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Search } from 'lucide-react';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import type { ProjectRow, SessionRow } from '@/lib/api';
import { navigate } from '@/lib/route';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { useSessionStatus } from '@/components/tasks/session-status-store';
import { sessionLabel } from '@/lib/hook-payload';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Overlay } from '@/components/ui/overlay';
import { useDebouncedQuery } from '@/components/file-browser/useDebouncedQuery';
import { ResultGroups } from './command-palette/ResultGroups';
import { buildRows, firstTermOf } from './command-palette/rows';
import { handoffConvTextFilter } from '@/lib/conv-text-filter-handoff';
import {
  completeConditionKindOf,
  findScopeConflict,
  hasSearchTerms,
  isBareQuery,
  resolveProjectIds,
  suggestFor,
  tokenAtCursor,
  tokenStartAt,
  tokenizeQuery,
  valueSuggests,
  type SuggestItem,
} from './command-palette/query';
import { usePaletteSearch } from './command-palette/use-palette-search';
import { SEARCH_GROUPS, type PaletteRow } from './command-palette/types';

/**
 * 全局搜索弹层（Ctrl/Cmd+K）：会话名 / 聊天记录 / 文件名 / 文件内容四路分组懒加载。
 * 查询语法解析在服务端——范围筛选 `:project:项目名` / `:session:会话名`（会话
 * 与项目级联、更精确的会话优先，冲突时标红项目 token 且不检索），内容范围
 * `:file` 文件名 / `:content` 文件内容 / `:chat-message` 会话内容；补全面板
 * 辅助敲法（`:` 一级候选，`:project:`/`:session:` 二级值候选）。
 * 四路各一条 useInfiniteQuery（TanStack Query 管防抖后的请求、取消与分页），
 * 每组末尾有「加载更多」行；只有最后一个非空组在用户滚动后触底自动续拉。
 * 空查询只出本地会话候选，零请求。聊天/会话行点击 = 行内展开上下文预览
 * （不再直接跳会话——历史太多滚不回去）；预览里的「打开会话」/ Shift+Enter 才跳。
 */

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  /** 文件结果落定：弹项目文件浏览器并定位到该条（目录 = 落在该目录）。 */
  onOpenFile?: (row: { projectId: number; path: string; kind: 'file' | 'dir' }) => void;
}

/** 镜像层渲染：完整限定词画成胶囊（内边距用负外边距抵消，宽度与输入框文本一致，光标不偏）；冲突的 :project: 染红。 */
function renderMirror(
  query: string,
  ranges: Array<[number, number]>,
  projects: ProjectRow[],
  sessions: SessionRow[] | null,
) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const tok of tokenizeQuery(query)) {
    if (tok.start > at) parts.push(query.slice(at, tok.start));
    const raw = query.slice(tok.start, tok.end);
    const kind = completeConditionKindOf(tok.text, projects, sessions);
    if (kind) {
      const conflict = ranges.some(([s, e]) => s <= tok.start && tok.end <= e);
      parts.push(
        <span
          key={tok.start}
          className={cn(
            'rounded-full px-1 -mx-1 ring-1 ring-inset',
            conflict
              ? 'bg-red-500/15 text-red-300 ring-red-500/40'
              : kind === 'project'
                ? 'bg-cyan-500/15 text-cyan-200 ring-cyan-500/40'
                : kind === 'session'
                  ? 'bg-violet-500/20 text-violet-200 ring-violet-500/40'
                  : 'bg-amber-500/15 text-amber-200 ring-amber-500/40',
          )}
        >
          {raw}
        </span>,
      );
    } else {
      parts.push(raw);
    }
    at = tok.end;
  }
  if (at < query.length) parts.push(query.slice(at));
  return parts;
}

export function CommandPalette({ open, onClose, onOpenFile }: CommandPaletteProps) {
  const t = useT();
  const uiMode = useUiMode();
  const touch = uiMode.input === 'touch';
  const directChatJump = uiMode.layout === 'mobile' || touch;
  const { sessions } = useSessionStatus();
  const [query, setQuery] = useState('');
  const [caret, setCaret] = useState(0);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [suggestDismissed, setSuggestDismissed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const projects = useQuery(PROJECTS_QUERY).data ?? [];
  const queryTokens = useMemo(() => tokenizeQuery(query), [query]);
  const projectFilterIds = useMemo(
    () => resolveProjectIds(queryTokens, projects),
    [queryTokens, projects],
  );
  const conflict = useMemo(
    () => findScopeConflict(query, projects, sessions, sessionLabel),
    [query, projects, sessions],
  );
  const bare = useMemo(() => isBareQuery(query), [query]);
  const hasTerms = useMemo(() => hasSearchTerms(query), [query]);
  const debouncedQ = useDebouncedQuery(query);
  const searchable = open && debouncedQ !== '' && !bare && hasTerms && !conflict;
  const groups = usePaletteSearch({ open, q: debouncedQ, enabled: searchable });

  useEffect(() => {
    if (open) {
      setQuery('');
      setCaret(0);
      setActiveKey(null);
      setPreviewKey(null);
      setSuggestDismissed(false);
      if (!touch) requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, touch]);

  const localSessions = useMemo(
    () => (query.trim() ? [] : (sessions ?? []).slice(0, 8)),
    [query, sessions],
  );

  const suggests = useMemo(() => {
    if (suggestDismissed) return [];
    const token = tokenAtCursor(query, caret);
    return (
      suggestFor(token, t) ??
      valueSuggests(token, sessions, projects, projectFilterIds, t) ??
      []
    );
  }, [query, caret, t, sessions, projects, projectFilterIds, suggestDismissed]);
  useEffect(() => setSuggestIdx(0), [suggests.length]);
  useEffect(() => setSuggestDismissed(false), [query, caret]);

  const applySuggest = useCallback(
    (item: SuggestItem) => {
      const at = tokenStartAt(query, caret);
      const head = query.slice(0, at);
      const next = head + item.insert + query.slice(caret);
      setQuery(next);
      const nextCaret = (head + item.insert).length;
      setCaret(nextCaret);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [query, caret],
  );

  const rows = useMemo<PaletteRow[]>(() => {
    if (query.trim() !== '' && (conflict || bare || !hasTerms)) return [];
    return buildRows({
      query,
      searchQ: debouncedQ,
      localSessions,
      sessions,
      groups,
      t,
    });
  }, [query, conflict, bare, hasTerms, debouncedQ, localSessions, sessions, groups, t]);

  useEffect(() => {
    if (rows.length === 0) {
      setActiveKey(null);
      return;
    }
    setActiveKey((cur) => (cur && rows.some((r) => r.key === cur) ? cur : rows[0]!.key));
  }, [rows]);

  useEffect(() => {
    if (previewKey && !rows.some((r) => r.key === previewKey)) setPreviewKey(null);
  }, [rows, previewKey]);

  const activeIndex = Math.max(
    0,
    rows.findIndex((r) => r.key === activeKey),
  );

  useEffect(() => {
    listRef.current
      ?.querySelector('[data-active="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeKey, rows]);

  useEffect(() => {
    if (mirrorRef.current && inputRef.current) {
      mirrorRef.current.scrollLeft = inputRef.current.scrollLeft;
    }
  }, [query, conflict]);

  const openSession = useCallback(
    (row: PaletteRow | undefined) => {
      if (!row || !row.sessionId) return;
      if (row.groupId === 'messages') {
        const needle = firstTermOf(debouncedQ);
        if (needle) handoffConvTextFilter(row.sessionId, needle);
      }
      navigate({
        kind: 'project',
        projectId: row.projectId,
        category: 'tasks',
        sessionId: row.sessionId,
      });
      onClose();
    },
    [debouncedQ, onClose],
  );

  const togglePreview = useCallback((row: PaletteRow | undefined) => {
    if (!row || row.kind === 'footer') return;
    setPreviewKey((cur) => (cur === row.key ? null : row.key));
  }, []);

  const activate = useCallback(
    (row: PaletteRow | undefined) => {
      if (!row) return;
      if (row.kind === 'footer' && row.footer) {
        row.footer.onActivate();
        return;
      }
      if ((row.groupId === 'files' || row.groupId === 'content') && row.path) {
        onOpenFile?.({ projectId: row.projectId, path: row.path, kind: row.fileKind ?? 'file' });
        onClose();
        return;
      }
      if (directChatJump && row.groupId === 'messages' && row.sessionId) {
        openSession(row);
        return;
      }
      togglePreview(row);
    },
    [directChatJump, onClose, onOpenFile, openSession, togglePreview],
  );

  const suggestsOpen = suggests.length > 0;
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (suggestsOpen) setSuggestDismissed(true);
        else if (previewKey) setPreviewKey(null);
        else onClose();
      } else if (e.key === 'ArrowDown' && suggestsOpen) {
        e.preventDefault();
        setSuggestIdx((i) => Math.min(i + 1, suggests.length - 1));
      } else if (e.key === 'ArrowUp' && suggestsOpen) {
        e.preventDefault();
        setSuggestIdx((i) => Math.max(i - 1, 0));
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (rows.length === 0) return;
        if (activeIndex < rows.length - 1) {
          setActiveKey(rows[activeIndex + 1]!.key);
        } else {
          const last = rows[rows.length - 1];
          if (
            last?.kind === 'footer' &&
            last.footer &&
            (last.footer.state === 'more' || last.footer.state === 'pending')
          ) {
            last.footer.onActivate();
          }
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (activeIndex > 0) setActiveKey(rows[activeIndex - 1]!.key);
      } else if ((e.key === 'Enter' || e.key === 'Tab') && suggestsOpen && !e.shiftKey) {
        e.preventDefault();
        applySuggest(suggests[Math.min(suggestIdx, suggests.length - 1)]!);
      } else if (e.key === 'Enter') {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button')) return;
        e.preventDefault();
        const row = rows[activeIndex];
        if (e.shiftKey) openSession(row);
        else activate(row);
      }
    },
    [
      rows,
      activeIndex,
      activate,
      openSession,
      onClose,
      suggestsOpen,
      suggests,
      suggestIdx,
      applySuggest,
      previewKey,
    ],
  );

  const groupList = SEARCH_GROUPS.map((id) => groups[id]);
  const settled = groupList.every(
    (g) => !g.loading && !g.loadingMore && !g.pending && !g.hasMore && !g.error,
  );
  const anyItems = groupList.some((g) => g.items.length > 0);
  const anyError = groupList.some((g) => g.error !== null);
  const anySkipped = groupList.some((g) => g.skippedProjects > 0 || g.truncated);
  const showEmpty =
    searchable &&
    debouncedQ !== '' &&
    !suggestsOpen &&
    !conflict &&
    rows.length === 0 &&
    settled &&
    !anyItems &&
    !anyError &&
    !anySkipped;
  const pendingDebounce = query.trim() !== '' && debouncedQ !== query.trim();
  const searching =
    !conflict &&
    !bare &&
    hasTerms &&
    query.trim() !== '' &&
    (pendingDebounce || groupList.some((g) => g.loading || g.loadingMore || g.pending));

  if (!open) return null;

  return (
    <Overlay
      open={open}
      onClose={onClose}
      zIndex={50}
      containerClassName="inset-0 flex items-start justify-center pt-[10vh] px-3"
    >
      <div
        onKeyDown={onKeyDown}
        className="relative w-[640px] max-w-full rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac overflow-hidden flex flex-col max-h-[76vh]"
      >
        <div className="shrink-0 flex items-center gap-2 px-3.5 h-11 border-b border-edge/[0.06]">
          <Search className="h-4 w-4 text-neutral-500 shrink-0" />
          <div className="relative min-w-0 flex-1">
            <div
              ref={mirrorRef}
              aria-hidden
              className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre rounded-md border border-transparent px-2 py-1 text-xs text-neutral-200"
            >
              {renderMirror(query, conflict?.projectRanges ?? [], projects, sessions ?? null)}
            </div>
            <Input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCaret(e.target.selectionStart ?? e.target.value.length);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Backspace' && e.key !== 'Delete') return;
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                const el = e.currentTarget;
                if (el.selectionStart !== el.selectionEnd) return;
                const at = el.selectionStart ?? 0;
                for (const tok of tokenizeQuery(query)) {
                  if (!completeConditionKindOf(tok.text, projects, sessions ?? [])) continue;
                  let start = tok.start;
                  let end = tok.end;
                  if (query[end] === ' ') end += 1;
                  else if (start > 0 && query[start - 1] === ' ') start -= 1;
                  const hit =
                    e.key === 'Backspace'
                      ? at > tok.start && at <= end
                      : at >= tok.start && at < tok.end;
                  if (!hit) continue;
                  e.preventDefault();
                  setQuery(query.slice(0, start) + query.slice(end));
                  setCaret(start);
                  requestAnimationFrame(() => {
                    inputRef.current?.focus();
                    inputRef.current?.setSelectionRange(start, start);
                  });
                  return;
                }
              }}
              onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
              onClick={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
              onScroll={(e) => {
                if (mirrorRef.current) mirrorRef.current.scrollLeft = e.currentTarget.scrollLeft;
              }}
              placeholder={t('search.placeholder')}
              className="w-full bg-transparent text-xs text-transparent caret-neutral-200 placeholder:text-neutral-600 focus:border-edge/[0.08] focus:outline-none selection:bg-blue-500/30 selection:text-neutral-100"
            />
          </div>
          {searching && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-neutral-500" />}
        </div>
        {conflict && (
          <div className="shrink-0 border-b border-edge/[0.06] px-3.5 py-1.5 text-11 text-red-400">
            {t('search.scopeConflict', {
              session: conflict.sessionTitle,
              project: conflict.projectName,
            })}
          </div>
        )}
        {suggestsOpen && (
          <div className="shrink-0 border-b border-edge/[0.06] px-2.5 py-1">
            {suggests.map((item, i) => (
              <button
                key={item.key}
                type="button"
                onMouseEnter={() => setSuggestIdx(i)}
                onClick={() => applySuggest(item)}
                className={cn(
                  'flex w-full flex-col items-start rounded-md px-2 text-left text-11',
                  touch ? 'min-h-11 py-2' : 'py-1',
                  i === suggestIdx ? 'bg-edge/[0.1] text-neutral-100' : 'text-neutral-400',
                )}
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  {item.code && <code className="shrink-0 font-mono text-neutral-200">{item.code}</code>}
                  <span className="truncate">{item.label}</span>
                </span>
                {item.hint && (
                  <span className="w-full truncate text-10 text-neutral-500">{item.hint}</span>
                )}
              </button>
            ))}
          </div>
        )}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          <ResultGroups
            t={t}
            touch={touch}
            queryEmpty={query.trim() === ''}
            searchQ={debouncedQ}
            rows={rows}
            groups={groups}
            activeKey={activeKey}
            onActive={setActiveKey}
            onActivate={activate}
            onOpenSession={openSession}
            previewKey={previewKey}
            onCollapsePreview={() => setPreviewKey(null)}
            listRef={listRef}
            showEmpty={showEmpty}
            hidden={conflict !== null || bare || !hasTerms}
          />
        </div>
        <footer className="shrink-0 border-t border-edge/[0.06] px-3.5 py-1.5 text-11 text-neutral-600">
          {t('search.hintNavigate')}
        </footer>
      </div>
    </Overlay>
  );
}
