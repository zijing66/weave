import type { ProjectRow, SessionRow } from '@/lib/api';
import type { useT } from '@/i18n/I18nProvider';

export type TFunc = ReturnType<typeof useT>;

/** 语法补全候选：`:` 起头的未完 token 给一级候选，`:project:`/`:session:` 给值候选。 */
export interface SuggestItem {
  key: string;
  insert: string;
  label: string;
  /** 一级候选的语法 token（显示在 label 前）。 */
  code?: string;
  /** 重名时的完整路径（灰色小字，显示在 label 下方）。 */
  hint?: string;
}

export interface QueryToken {
  start: number;
  end: number;
  text: string;
}

export interface ScopeConflict {
  projectRanges: Array<[number, number]>;
  sessionTitle: string;
  projectName: string;
}

/** 光标所在 token 起点（引号段内的空格不切 token）。 */
export function tokenStartAt(query: string, caret: number): number {
  let start = 0;
  let inQuote = false;
  for (let i = 0; i < caret; i++) {
    const ch = query[i]!;
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && (ch === ' ' || ch === '\t')) start = i + 1;
  }
  return start;
}

/** 当前光标所在 token（光标前最近的 token 起点到光标之间的串）。 */
export function tokenAtCursor(query: string, caret: number): string {
  return query.slice(tokenStartAt(query, caret), caret);
}

/** 限定值含空白时加引号（服务端 tokenizer 认 `:project:"my app"` 形）。 */
export function quoteValue(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

export function suggestFor(token: string, t: TFunc): SuggestItem[] | null {
  if (token.startsWith(':') && !token.slice(1).includes(':')) {
    const typed = token.slice(1).toLowerCase();
    const items: SuggestItem[] = [
      { key: 'project', insert: ':project:', code: ':project:', label: t('search.filterProject') },
      { key: 'session', insert: ':session:', code: ':session:', label: t('search.filterSession') },
      { key: 'file', insert: ':file ', code: ':file', label: t('search.scopeFile') },
      { key: 'content', insert: ':content ', code: ':content', label: t('search.scopeContent') },
      {
        key: 'chat-message',
        insert: ':chat-message ',
        code: ':chat-message',
        label: t('search.scopeChatMessage'),
      },
    ];
    return items.filter((i) => i.insert.slice(1).startsWith(typed));
  }
  return null;
}

/** 二级选择：`:project:<前缀>` / `:session:<前缀>` 给值候选（落定成完整 token）。 */
export function valueSuggests(
  token: string,
  sessions: SessionRow[] | null,
  projects: ProjectRow[],
  projectFilterIds: ReadonlySet<number>,
  t: TFunc,
): SuggestItem[] | null {
  const pm = /^:project:(.*)$/i.exec(token);
  if (pm) {
    const typed = pm[1]!.replace(/^"/, '').toLowerCase();
    const nameCount = new Map<string, number>();
    for (const p of projects) {
      const k = p.name.toLowerCase();
      nameCount.set(k, (nameCount.get(k) ?? 0) + 1);
    }
    return projects
      .filter((p) => p.name.toLowerCase().includes(typed) || String(p.id) === typed)
      .slice(0, 8)
      .map((p) => ({
        key: `project:${p.id}`,
        insert: `:project:${quoteValue(p.name)} `,
        label: p.name,
        hint: (nameCount.get(p.name.toLowerCase()) ?? 0) > 1 ? p.path : undefined,
      }));
  }
  const sm = /^:session:(.*)$/i.exec(token);
  if (sm) {
    const typed = sm[1]!.replace(/^"/, '').toLowerCase();
    const all = sessions ?? [];
    const titleCount = new Map<string, number>();
    for (const s of all) {
      const k = (s.title ?? t('search.untitled')).toLowerCase();
      titleCount.set(k, (titleCount.get(k) ?? 0) + 1);
    }
    const pool =
      projectFilterIds.size > 0
        ? all.filter((s) => s.projectId != null && projectFilterIds.has(s.projectId))
        : all;
    const items: SuggestItem[] = [];
    for (const s of pool) {
      const display = s.title ?? t('search.untitled');
      if (
        (s.title ?? '').toLowerCase().includes(typed) ||
        display.toLowerCase().includes(typed) ||
        s.sessionId.toLowerCase().includes(typed)
      ) {
        const proj = projects.find((p) => p.id === s.projectId);
        const value = s.title ?? s.sessionId;
        items.push({
          key: `session:${s.sessionId}`,
          insert: `:session:${quoteValue(value)} `,
          label: display,
          hint: (titleCount.get(display.toLowerCase()) ?? 0) > 1 ? proj?.path : undefined,
        });
      }
      if (items.length >= 8) break;
    }
    return items;
  }
  return null;
}

/** 按空白切 token（引号段内不切；text 去引号），带原始区间供标红。 */
export function tokenizeQuery(q: string): QueryToken[] {
  const out: QueryToken[] = [];
  let i = 0;
  while (i < q.length) {
    while (i < q.length && (q[i] === ' ' || q[i] === '\t')) i++;
    if (i >= q.length) break;
    const start = i;
    let text = '';
    let inQuote = false;
    while (i < q.length) {
      const ch = q[i]!;
      if (ch === '"') {
        inQuote = !inQuote;
        i++;
        continue;
      }
      if (!inQuote && (ch === ' ' || ch === '\t')) break;
      text += ch;
      i++;
    }
    out.push({ start, end: i, text });
  }
  return out;
}

/** 查询里的 :project: 值 → 命中的项目 id 集（与服务端 resolveProjectFilter 同口径）。 */
export function resolveProjectIds(tokens: QueryToken[], projects: ProjectRow[]): Set<number> {
  const ids = new Set<number>();
  for (const t of tokens) {
    if (!/^:project:/i.test(t.text)) continue;
    const v = t.text.slice(':project:'.length).toLowerCase();
    if (!v) continue;
    if (/^\d+$/.test(v)) {
      ids.add(Number(v));
      continue;
    }
    for (const p of projects) {
      const last = p.path.replaceAll('\\', '/').split('/').pop()?.toLowerCase();
      if (p.name.toLowerCase() === v || (last !== undefined && last.includes(v))) ids.add(p.id);
    }
  }
  return ids;
}

/** :project: 与 :session: 冲突判定：会话（更精确）不在所选项目内时标红项目 token。 */
export function findScopeConflict(
  query: string,
  projects: ProjectRow[],
  sessions: SessionRow[] | null,
  sessionLabel: (title: string | null, sessionId: string) => string,
): ScopeConflict | null {
  const tokens = tokenizeQuery(query);
  const projectTokens = tokens.filter((t) => /^:project:/i.test(t.text));
  const sessionTokens = tokens.filter((t) => /^:session:/i.test(t.text));
  if (projectTokens.length === 0 || sessionTokens.length === 0) return null;
  const projectIds = resolveProjectIds(projectTokens, projects);
  if (projectIds.size === 0) return null;
  for (const st of sessionTokens) {
    const v = st.text.slice(':session:'.length).toLowerCase();
    if (!v) continue;
    const idLike = /^[0-9a-f][0-9a-f-]{15,}$/i.test(v);
    const matched = (sessions ?? []).filter((s) =>
      idLike ? s.sessionId.toLowerCase() === v : (s.title ?? '').toLowerCase().includes(v),
    );
    if (matched.length === 0) continue;
    if (matched.some((s) => s.projectId != null && projectIds.has(s.projectId))) continue;
    const sample = matched[0]!;
    const proj = projects.find((p) => p.id === sample.projectId);
    return {
      projectRanges: projectTokens.map((t): [number, number] => [t.start, t.end]),
      sessionTitle: sessionLabel(sample.title, sample.sessionId),
      projectName: proj?.name ?? String(sample.projectId ?? ''),
    };
  }
  return null;
}

/** 完整限定词归类（胶囊配色与整体删除用）：内容范围 token 即完整；project/session 需值命中已选项。 */
export function completeConditionKindOf(
  text: string,
  projects: readonly ProjectRow[],
  sessions: readonly SessionRow[] | null,
): 'project' | 'session' | 'scope' | null {
  if (/^-?:(file|content|chat-message)$/i.test(text)) return 'scope';
  const pm = /^:project:(.+)$/i.exec(text);
  if (pm) {
    const v = pm[1]!.toLowerCase();
    return projects.some((p) => p.name.toLowerCase() === v || String(p.id) === v)
      ? 'project'
      : null;
  }
  const sm = /^:session:(.+)$/i.exec(text);
  if (sm) {
    const v = sm[1]!.toLowerCase();
    return (sessions ?? []).some(
      (s) => s.sessionId.toLowerCase() === v || (s.title ?? '').toLowerCase() === v,
    )
      ? 'session'
      : null;
  }
  return null;
}

/** 查询里有没有实际检索词（裸词 / 引号短语）；限定词与排除词不算。 */
export function hasSearchTerms(query: string): boolean {
  return tokenizeQuery(query).some((t) => {
    if (query.slice(t.start, t.end).startsWith('"')) return true;
    const text = t.text;
    if (!text || text.startsWith('-')) return false;
    if (/^:(file|content|chat-message)$/i.test(text)) return false;
    if (/^:(project|session):/i.test(text)) return false;
    return text !== ':';
  });
}

/** 裸限定词（: / :file / :project: / -）还在敲的中间态：不构成可检索查询。 */
export function isBareQuery(query: string): boolean {
  return query
    .trim()
    .split(/\s+/)
    .every(
      (tok) =>
        /^:?$|^-?$/.test(tok) ||
        /^:(file|content|chat-message)?$/i.test(tok) ||
        /^:(project|session):?$/i.test(tok),
    );
}
