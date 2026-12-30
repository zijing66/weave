import type { SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import { tokenizeQuery, type TFunc } from './query';
import {
  GROUP_LIMIT,
  SEARCH_GROUPS,
  type PaletteGroups,
  type PaletteRow,
  type SearchGroup,
} from './types';

export function firstTermOf(q: string): string {
  for (const t of tokenizeQuery(q)) {
    if (t.text.startsWith(':') || t.text.startsWith('-')) continue;
    if (t.text) return t.text;
  }
  return q;
}

/** 会话名命中的区间（大小写不敏感的子串定位；文件路的 ranges 服务端已给）。 */
function rangesOf(label: string, q: string): [number, number][] {
  if (!q) return [];
  const at = label.toLowerCase().indexOf(q.toLowerCase());
  return at >= 0 ? [[at, q.length]] : [];
}

function footerRow(group: SearchGroup, groups: PaletteGroups, t: TFunc): PaletteRow | null {
  const g = groups[group];
  if (g.error) {
    return {
      key: `footer:${group}`,
      groupId: group,
      kind: 'footer',
      label: t('search.loadFailed'),
      ranges: [],
      projectId: 0,
      sessionId: null,
      footer: { group, state: 'error', onActivate: g.retry },
    };
  }
  if (!g.hasMore) return null;
  const count = g.items.length;
  const state = g.loadingMore
    ? 'loading'
    : g.pending && count < GROUP_LIMIT
      ? 'pending'
      : 'more';
  const label =
    state === 'loading'
      ? t('search.loadingMore')
      : state === 'pending'
        ? t('search.searching')
        : t('search.loadMore');
  return {
    key: `footer:${group}`,
    groupId: group,
    kind: 'footer',
    label,
    ranges: [],
    meta: t('search.loadedCount', { count }),
    projectId: 0,
    sessionId: null,
    footer: {
      group,
      state,
      onActivate: state === 'more' ? g.loadMore : () => undefined,
    },
  };
}

export function buildRows(opts: {
  query: string;
  searchQ: string;
  localSessions: SessionRow[];
  sessions: SessionRow[] | null;
  groups: PaletteGroups;
  t: TFunc;
}): PaletteRow[] {
  const { query, searchQ, localSessions, sessions, groups, t } = opts;
  const out: PaletteRow[] = [];
  if (!query.trim()) {
    for (const s of localSessions) {
      out.push({
        key: `local:${s.sessionId}`,
        groupId: 'sessions',
        kind: 'result',
        label: sessionLabel(s.title, s.sessionId),
        ranges: [],
        projectId: s.projectId ?? 0,
        sessionId: s.sessionId,
      });
    }
    return out;
  }
  const needle = firstTermOf(searchQ);
  const seen = new Set<string>();
  const add = (row: PaletteRow): void => {
    if (seen.has(row.key)) return;
    seen.add(row.key);
    out.push(row);
  };

  for (const group of SEARCH_GROUPS) {
    if (group === 'sessions') {
      for (const s of groups.sessions.items) {
        const label = s.title ?? sessionLabel(null, s.sessionId);
        add({
          key: `s:${s.sessionId}`,
          groupId: 'sessions',
          kind: 'result',
          label,
          ranges: rangesOf(label, needle),
          projectId: s.projectId ?? 0,
          sessionId: s.sessionId,
        });
      }
    } else if (group === 'messages') {
      for (const m of groups.messages.items) {
        const session = m.sessionId
          ? (sessions ?? []).find((s) => s.sessionId === m.sessionId)
          : undefined;
        const meta = session?.title ?? undefined;
        add({
          key: `m:${m.hitId || `${m.eventId}:${m.sessionId ?? ''}`}`,
          groupId: 'messages',
          kind: 'result',
          label: m.text,
          ranges: [[m.offset, needle.length]],
          detail: m.text,
          meta: meta ?? (m.clipped ? '…' : undefined),
          metaFull: meta,
          copyText: m.text,
          projectId: m.projectId,
          sessionId: m.sessionId ?? null,
        });
      }
    } else if (group === 'files') {
      for (const f of groups.files.items) {
        const name = f.path.replace(/\/+$/, '').split('/').pop() ?? f.path;
        add({
          key: `f:${f.projectId}:${f.path}`,
          groupId: 'files',
          kind: 'result',
          label: f.path,
          ranges: f.ranges,
          meta: name,
          metaFull: f.path,
          copyText: f.path,
          projectId: f.projectId,
          sessionId: null,
          path: f.path,
          fileKind: f.kind,
        });
      }
    } else {
      for (const c of groups.content.items) {
        const name = c.path.split('/').pop() ?? c.path;
        add({
          key: `c:${c.hitId || `${c.projectId}:${c.path}:${c.line}:${c.offset}`}`,
          groupId: 'content',
          kind: 'result',
          label: c.text,
          ranges: [[c.offset, needle.length]],
          meta: `${name}${c.line ? `:${c.line}` : ''}`,
          metaFull: c.path,
          copyText: c.text,
          projectId: c.projectId,
          sessionId: null,
          path: c.path,
          fileKind: 'file',
        });
      }
    }
    const footer = footerRow(group, groups, t);
    if (footer) add(footer);
  }
  return out;
}
