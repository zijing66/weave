import {
  File as FileIcon,
  FileCode,
  FileImage,
  FileSymlink,
  FileText,
  Folder,
  FolderSymlink,
} from 'lucide-react';
import type { ProjectFileEntry } from '@/lib/api';
import { IMAGE_EXT } from './preview-kind';

/** 根 + 服务端相对路径拼绝对路径：分隔符跟 root 走（本机原生形态），根空时只剩
 *  相对路径。含空格的路径按 OS「复制文件地址」惯例包双引号（`quoted` 缺省开，
 *  展示传 false 免引号）。 */
export const joinAbsPath = (root: string, rel: string, quoted = true): string => {
  if (!root) return rel;
  const sep = root.includes('\\') ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  const full = `${base}${sep}${rel.replaceAll('/', sep)}`;
  return quoted && full.includes(' ') ? `"${full}"` : full;
};

/** 图标按扩展名分组：没必要为图标拉一张语法表。 */
const CODE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|java|kt|c|h|cpp|hpp|cs|rb|php|swift|sh|ps1|sql|toml|yaml|yml)$/i;
const TEXT_EXT = /\.(md|markdown|txt|log|csv|ini|cfg|conf|env)$/i;

/** 条目图标（浏览器与选择器共用）：符号链接/目录/图片/代码/文本/兜底六分支。 */
export function iconFor(entry: ProjectFileEntry) {
  // 符号链接有自己的字形（FolderSymlink/FileSymlink），配色沿用原类型的
  if (entry.symlink) {
    return entry.kind === 'dir' ? (
      <FolderSymlink className="h-3.5 w-3.5 shrink-0 text-blue-300/80" />
    ) : (
      <FileSymlink className="h-3.5 w-3.5 shrink-0 text-amber-300/80" />
    );
  }
  if (entry.kind === 'dir') return <Folder className="h-3.5 w-3.5 shrink-0 text-blue-300/80" />;
  if (IMAGE_EXT.test(entry.name)) return <FileImage className="h-3.5 w-3.5 shrink-0 text-emerald-300/80" />;
  if (CODE_EXT.test(entry.name)) return <FileCode className="h-3.5 w-3.5 shrink-0 text-amber-300/80" />;
  if (TEXT_EXT.test(entry.name)) return <FileText className="h-3.5 w-3.5 shrink-0 text-neutral-400" />;
  return <FileIcon className="h-3.5 w-3.5 shrink-0 text-neutral-500" />;
}

/** 忽略着色（用户裁决 2026-12-01 定稿）：`.gitignore` = 暖黄整行底 + 琥珀字色，
 *  `info/exclude`/全局 excludes = 浅黄整行底、字色字形都不动（同色相按来源分
 *  浓淡 + 有无字色差）。色值走语义令牌（amber 随 themeTokens 深浅翻转），深浅
 *  主题自适应；都不改字形，选中态的蓝底照旧压在上面（底色只是未选中时的行底）。 */
export function ignoredRowClass(entry: ProjectFileEntry): string {
  if (entry.ignored === 'gitignore') return 'bg-amber-500/15 text-amber-400';
  if (entry.ignored === 'exclude') return 'bg-amber-500/[0.07]';
  return '';
}

export function sizeText(bytes: number | undefined): string | null {
  if (bytes == null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 嵌套仓（子模块）徽标：`@918bebb`——一眼认出「这是个别人的仓、钉在这个版本」。 */
export function HeadBadge({ head }: { head: string }) {
  return (
    <span
      title={`submodule @ ${head}`}
      className="shrink-0 rounded bg-violet-500/15 px-1 font-mono text-10 text-violet-300"
    >
      @{head}
    </span>
  );
}

/** 搜索行尾的目录标注：搜索范围是当前目录的子树，命中条目摆出**相对当前目录**
 *  的所在路径——同名文件只有它能区分。太长的只留最深三级（`…/` 收头，完整
 *  路径由行上的 Tooltip 揭示）。 */
export function dirBadge(dir: string): string | null {
  const trimmed = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  if (!trimmed) return null;
  const segs = trimmed.split('/');
  return segs.length <= 3 ? trimmed : `…/${segs.slice(-3).join('/')}`;
}

/** 把命中区间切成「亮 / 暗」交替的片段（区间来自服务端，已按路径下标给好）。 */
export function segmentsOf(name: string, ranges: [number, number][] | undefined): { text: string; hit: boolean }[] {
  if (!ranges || ranges.length === 0) return [{ text: name, hit: false }];
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [start, len] of ranges) {
    if (start > at) out.push({ text: name.slice(at, start), hit: false });
    out.push({ text: name.slice(start, start + len), hit: true });
    at = start + len;
  }
  if (at < name.length) out.push({ text: name.slice(at), hit: false });
  return out;
}
