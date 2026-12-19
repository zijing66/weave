import type {
  SearchContentHit,
  SearchFileHit,
  SearchMessageHit,
  SearchSessionHit,
} from '@/lib/api';

export const SEARCH_GROUPS = ['sessions', 'messages', 'files', 'content'] as const;
export type SearchGroup = (typeof SEARCH_GROUPS)[number];
export const GROUP_LIMIT = 20;

export interface GroupData<T> {
  items: T[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  truncated: boolean;
  pending: boolean;
  skippedProjects: number;
  pageCount: number;
  loadMore: () => void;
  retry: () => void;
}

export interface PaletteGroups {
  sessions: GroupData<SearchSessionHit>;
  messages: GroupData<SearchMessageHit>;
  files: GroupData<SearchFileHit>;
  content: GroupData<SearchContentHit>;
}

export type FooterState = 'more' | 'loading' | 'error' | 'pending';

export interface PaletteRow {
  key: string;
  groupId: SearchGroup;
  kind: 'result' | 'footer';
  /** 主文本（高亮区间对它而言）。 */
  label: string;
  /** 高亮区间 [起点, 长度]（对 `label`）。 */
  ranges: [number, number][];
  /** 副文本（聊天命中窗口 / 项目名）。 */
  detail?: string;
  /** 右侧固定展示的短文本（文件行 = 文件名；聊天行 = 会话名）。 */
  meta?: string;
  /** 悬停 tooltip 的完整文本（可选中复制的那份）。 */
  metaFull?: string;
  /** 复制按钮写入剪贴板的内容（文件行 = 完整路径）。 */
  copyText?: string;
  /** 跳转参数。 */
  projectId: number;
  sessionId: string | null;
  /** 文件组的落点：有它 = Enter 直接弹文件浏览器（不再只跳项目视图）。 */
  path?: string;
  fileKind?: 'file' | 'dir';
  footer?: {
    group: SearchGroup;
    state: FooterState;
    onActivate: () => void;
  };
}
