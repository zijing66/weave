import { useCallback, useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { api, type StatuslineConfig } from '@/lib/api';
import { buildPreviewItems, type StatuslineTokens } from '@/lib/statusline-preview';
import { useStatuslineVocabulary } from '@/lib/statusline-vocabulary';
import { registerInvalidator } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';
import { PowerlineRow } from '@/components/StatuslinePanel';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { contextWindowOf } from './use-session-controls';
import { Tooltip } from '@/components/ui/tooltip';

/** Token 数 → 紧凑读数（与生成脚本 `humanize` 同形：M 留一位、k 去 `.0`）。 */
function humanizeTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

/**
 * 对话页底部的状态栏条：把项目的 statusline 配置按**当下手里的数据**渲染出来。
 * **只读**——配置的入口在个性化配置里（同一份 StatuslinePanel），对话页不再开第二处。
 *
 * 数据 = weave 自己知道的那份（项目/会话/模型/时刻）∪ 宿主渲染脚本算好落在缓存里的
 * 那份（git 三块，`surface.facts`）——context/tokens/cost 只活在宿主 statusline
 * stdin 里，dashboard 这一侧没有，那些块整块不出现（`buildPreviewItems` 只渲染
 * 给了 token 的块）。这与生成脚本「format 解析成空即丢掉」同口径：宁可少一块，
 * 也不摆一块空壳。
 */
export function StatuslineBar({
  projectId,
  sessionName,
  model,
  effort,
  contextTokens,
  contextPercent,
  contextWindow,
  inset,
}: {
  projectId: number;
  /** 会话显示名（title 回退）。 */
  sessionName: string | null;
  /** 当前模型**真名**（网关模型 ID，与宿主 statusline 的 display_name 同一形态）；
   *  别名只是分类标签，不上这条。 */
  model: string | null;
  /** 推理档位（hook 事件自带的 `effort.level`）：`thinking` 块的事实。 */
  effort: string | null;
  /** 上一轮完成时的上下文占用（转录 usage 求和）：`context` 块的 `used`。 */
  contextTokens: number | null;
  /** 同一读数按窗口档位（200k/1M）折成的百分比：`context` 块的 `percent` 与 `bar`。 */
  contextPercent: number | null;
  /** 宿主报的上下文窗口大小；缺省按模型真名档位推。 */
  contextWindow?: number | null;
  /** 嵌在对话壳内（Web 终端覆盖层的裁切边界 = 本条所在壳）：不吃面板负边距，
   *  溢出会被壳裁掉半行。 */
  inset?: boolean;
}) {
  const t = useT();
  const vocabulary = useStatuslineVocabulary();
  const [config, setConfig] = useState<StatuslineConfig | null>(null);
  // 宿主渲染脚本算好落在缓存里的块事实（git 三块）——weave 不自己探测 git
  const [facts, setFacts] = useState<StatuslineTokens | null>(null);

  const load = useCallback(() => {
    api
      .getStatusline(projectId)
      .then((r) => {
        setConfig(r.config);
        setFacts((r.facts as StatuslineTokens | null) ?? null);
      })
      .catch(() => {
        setConfig(null);
        setFacts(null);
      });
  }, [projectId]);

  useEffect(load, [load]);

  // 配置被写（本窗口或别的窗口改了全局模板）→ 重拉
  useEffect(() => registerInvalidator('statusline', load), [load]);

  // 项目名/路径取既有的 ['projects'] 缓存域（App 已拉过，同一 key 直接命中）
  const projects = useQuery(PROJECTS_QUERY).data;
  const project = projects?.find((p) => p.id === projectId);

  if (!config || !vocabulary) return null;

  const now = new Date();
  const tokens: StatuslineTokens = {
    ...(facts ?? {}),
    time: { time: `${pad(now.getHours())}:${pad(now.getMinutes())}` },
  };
  if (project?.name) tokens.project = { name: project.name, path: project.path ?? project.name };
  if (sessionName) tokens.session = { name: sessionName };
  if (model) tokens.model = { model };
  if (effort) tokens.thinking = { level: effort };
  // context 块：used = 转录读数，total = 窗口档位（[1M] 标注 = 1M，否则 200k），
  // percent/bar 由调用方给的百分比现算——宿主 stdin 的 context_window weave 拿不到，
  // 这三样是同一事实的可靠替代（humanize 与生成脚本同形：M 留一位、k 去 .0）。
  if (contextTokens != null && contextPercent != null) {
    const total = contextWindowOf(model, contextWindow);
    tokens.context = {
      used: humanizeTokens(contextTokens) ?? '',
      total: humanizeTokens(total) ?? '',
      percent: String(contextPercent),
      remaining: String(100 - contextPercent),
    };
  }

  // 行数跟配置走：配置摆几行、滤完非空有几行就摆几行，不设硬封顶——
  // 封顶只在「配置行数 > 封顶」时咬人（曾把 git 行整行砍掉）。挤不挤由配置自己负责。
  const lines = config.lines
    .map((row) => buildPreviewItems(config, row, vocabulary, tokens))
    .filter((items) => items.length > 0);
  // 一块都渲染不出来（还没配、或配置里的块都要宿主 stdin 的字段）→ 不摆空条
  if (lines.length === 0) return null;

  return (
    // 贴边：面板本体是 p-3，负边距吃掉内边距铺满一条；壳内形态（inset）不吃
    // 负边距——壳没有内边距，负边距会把溢出半行送进壳的 overflow-hidden 里裁掉
    <Tooltip label={t('statusline.barTitle')} side="top" className="block">
    <div
      className={cn(
        'mt-1.5 shrink-0 overflow-x-auto overflow-y-hidden border-t border-edge/[0.06] bg-neutral-950/50 py-1',
        inset ? 'px-3' : '-mx-3 -mb-3 px-3',
      )}
    >
      {/* 整条一起横滚（行不各滚各的）：块多/路径长时不折行——折了 powerline 的块
          就断了；`w-max` 让这条按最宽那行撑开，各行左侧始终对齐 */}
      <div className="flex w-max flex-col gap-0.5 text-10 leading-4">
        {lines.map((items, i) => (
          <PowerlineRow key={i} items={items} config={config} />
        ))}
      </div>
    </div>
    </Tooltip>
  );
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
