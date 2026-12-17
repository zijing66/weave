import type { ProjectFileEntry } from '@/lib/api';
import { Tooltip } from '@/components/ui/tooltip';
import { HeadBadge, dirBadge, iconFor, segmentsOf, sizeText } from './entry-display';

/** 文件行内容：图标 + 命中高亮名字 + 尾注（搜索态摆相对目录，否则摆 submodule/size）。 */
export function FileEntryRowContent({
  entry,
  searching,
  dir,
}: {
  entry: ProjectFileEntry;
  searching: boolean;
  dir: string;
}) {
  const name = entry.kind === 'dir' ? `${entry.name}/` : entry.name;
  // 高亮区间是对整条路径算的，落到名字上要平移
  const offset = entry.path.length - entry.name.length;
  const ranges = entry.ranges
    ?.map(([s, l]) => [s - offset, l] as [number, number])
    .filter(([s, l]) => s >= 0 && s + l <= entry.name.length);
  return (
    <>
      {iconFor(entry)}
      <span className="min-w-0 flex-1 truncate font-mono">
        {segmentsOf(name, ranges).map((seg, k) =>
          seg.hit ? (
            <span key={k} className="text-amber-300">
              {seg.text}
            </span>
          ) : (
            <span key={k}>{seg.text}</span>
          ),
        )}
      </span>
      {/* 搜索范围是当前目录的子树：size 那个槽位空着，正好摆相对当前
          目录的所在路径——同名文件只有它能区分（浏览模式的目录上下文
          就是面包屑，不需要）。 */}
      {searching ? (
        (() => {
          const full = entry.path.slice(0, entry.path.length - entry.name.length);
          const rel = dir && full.startsWith(`${dir}/`) ? full.slice(dir.length + 1) : full;
          const trimmed = rel.endsWith('/') ? rel.slice(0, -1) : rel;
          const badge = dirBadge(rel);
          const mark = badge ? <span className="font-mono text-10 text-neutral-600">{badge}</span> : null;
          return (
            <>
              {entry.head && <HeadBadge head={entry.head} />}
              {/* 被收头的徽标悬停揭示完整相对路径（组件 tooltip，overflow 裁不掉） */}
              {mark &&
                (badge !== trimmed ? (
                  <Tooltip label={trimmed} className="shrink-0">
                    {mark}
                  </Tooltip>
                ) : (
                  <span className="shrink-0">{mark}</span>
                ))}
            </>
          );
        })()
      ) : (
        <>
          {entry.head && <HeadBadge head={entry.head} />}
          {entry.size != null && (
            <span className="shrink-0 text-10 tabular-nums text-neutral-600">
              {sizeText(entry.size)}
            </span>
          )}
        </>
      )}
    </>
  );
}
