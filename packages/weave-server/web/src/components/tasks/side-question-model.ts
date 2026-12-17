import type { SideQuestionRow } from '@/lib/api';
import type { ConvImageEntry } from '@/lib/conv-image';

/** 一页多少条（历史很短，10 条够一次翻到底）。 */
export const PAGE = 10;

export const MENU_W = 168;
/** 分享菜单项数比对话面板少（无 HTML/Markdown 导出），高度上限取同款 132：
 *  择向判据略大无害（与 conv-widgets 的 MENU_H 同口径）。 */
export const MENU_H = 132;

/** 触屏双击开菜单的两枚门槛（与对话面板同口径）：两击落在同一条折叠条、
 *  间隔不超过 DOUBLE_TAP_MS；位移超过 TAP_SLOP 就当是滚动。 */
export const DOUBLE_TAP_MS = 300;
export const TAP_SLOP = 8;

export const stamp = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** 导出用时刻戳：本地 `YYYY-MM-DD HH:mm:ss`。展示用的 `stamp` 是给人扫的短形
 *  （当天只给时分），粘到别处会失去日期。 */
export const fullStamp = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
};

/** 复制的正文：一问一答各一段、段间空行（形状与对话导出一致）。没等到回答的
 *  只有问那一段。角色文案由调用方给（i18n 不写进纯函数）。 */
export const rowsText = (
  rows: readonly SideQuestionRow[],
  labels: { ask: string; answer: string },
): string =>
  rows
    .flatMap((r) => {
      const ask = `[${fullStamp(r.askedAt)}] ${labels.ask}\n${r.question}`;
      if (r.status !== 'answered') return [ask];
      const at = fullStamp(r.answeredAt ?? r.askedAt);
      return [ask, `[${at}] ${labels.answer}\n${r.answer ?? ''}`];
    })
    .join('\n\n');

/** 出图的条目：一问一答两条，角色沿用对话那套 user/assistant 配色；旁路面板里
 *  「问 / 答」是分节标题，出图没有分节，改挂成 meta 行的 tag（信息不丢）。 */
export const rowsImageEntries = (
  rows: readonly SideQuestionRow[],
  askLabel: string,
  answerLabel: string,
): ConvImageEntry[] =>
  rows.flatMap((r) => {
    const ask: ConvImageEntry = {
      role: 'user',
      at: r.askedAt,
      text: r.question,
      tags: [{ kind: 'name', text: askLabel }],
    };
    if (r.status !== 'answered') return [ask];
    return [
      ask,
      {
        role: 'assistant',
        at: r.answeredAt ?? r.askedAt,
        text: r.answer ?? '',
        tags: [{ kind: 'name', text: answerLabel }],
      },
    ];
  });

/** 弹出菜单两副面孔：折叠条右键（进多选）/ 底栏分享（复制 | 下载）。分享那份的
 *  形状与定位方式与对话面板同款（右沿对齐 + 择向弹，见 conv-widgets 的 ConvMenu）。 */
export type SideMenu =
  | { kind: 'row'; x: number; y: number; id: number }
  | { kind: 'share'; right: number; top?: number; bottom?: number; up: boolean };

/** 合并多页（按 id 去重、新页覆盖旧页——同一条的 status 会从 pending 变 answered）。 */
export function mergeSideQuestionPages(pages: readonly (readonly SideQuestionRow[])[]): SideQuestionRow[] {
  const byId = new Map<number, SideQuestionRow>();
  for (const page of pages) for (const r of page) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}

/** 单行并入（发送回执/乐观回显）：同 id 覆盖、按 id 倒序。 */
export function upsertSideQuestionRows(
  rows: readonly SideQuestionRow[],
  row: SideQuestionRow,
): SideQuestionRow[] {
  const byId = new Map<number, SideQuestionRow>();
  for (const r of rows) byId.set(r.id, r);
  byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}
