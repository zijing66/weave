/**
 * harness 元数据目录的纯函数面（无 React/Query 依赖，pet 等独立入口也可消费）：
 * descriptor 由服务端 `/capabilities` 派生下发，web 不再持有数据镜像。
 */
import type {
  Harness,
  HarnessCompaction,
  HarnessSessionControl,
} from '@weavecode/core/harness';
import type { ModelAliasTarget } from '@weavecode/harness';
import type { HarnessDescriptor, InstallCapabilities } from './api';

export interface HarnessCatalog {
  descriptors: readonly HarnessDescriptor[];
  order: readonly Harness[];
  /** 查询是否已落定（成功或失败）。 */
  settled: boolean;
  error: unknown;
  get(harness: string | null | undefined): HarnessDescriptor | undefined;
  labelOf(harness: string | null | undefined): string;
  tooltipOf(harness: string | null | undefined): string;
}

export function catalogOf(
  capabilities: InstallCapabilities | null | undefined,
  state: { settled?: boolean; error?: unknown } = {},
): HarnessCatalog {
  const descriptors = [...(capabilities?.harnesses ?? [])].sort((a, b) => a.order - b.order);
  const byHarness = new Map(descriptors.map((d) => [d.harness, d]));
  return {
    descriptors,
    order: descriptors.map((d) => d.harness),
    settled: state.settled ?? capabilities != null,
    error: state.error ?? null,
    get: (harness) => (harness == null ? undefined : byHarness.get(harness as Harness)),
    labelOf: (harness) => {
      if (harness == null) return '';
      return byHarness.get(harness as Harness)?.label ?? harness;
    },
    tooltipOf: (harness) => {
      if (harness == null) return '';
      return byHarness.get(harness as Harness)?.tooltip ?? harness;
    },
  };
}

/** 「这一笔是压缩收尾」的判据：`end` 与 `endSource` 双双对上才算。 */
export function isCompactionEnd(
  compaction: HarnessCompaction | null | undefined,
  eventType: string,
  rawSource: unknown,
): boolean {
  if (!compaction?.end || !compaction.endSource) return false;
  return eventType === compaction.end && rawSource === compaction.endSource;
}

/**
 * 模式按钮的文字色：按词表**位次**取色，不硬编码模式名——加模式自动落进下一位。
 * bypassPermissions 落在警示红；词表外的模式名认不出 → null。
 */
const MODE_TINTS = ['#cbd5e1', '#38bdf8', '#a78bfa', '#2dd4bf', '#fbbf24', '#f87171'];

export function modeTintOf(modeNames: readonly string[], mode: string | null): string | null {
  if (!mode) return null;
  const i = modeNames.indexOf(mode);
  return i >= 0 ? MODE_TINTS[i % MODE_TINTS.length] : null;
}

/** 模式展示名（原始 permission_mode → 宿主界面文案；缺省原值）。 */
export function modeLabelOf(
  control: Pick<HarnessSessionControl, 'modeLabels'> | null | undefined,
  mode: string | null,
): string | null {
  if (!mode) return null;
  return control?.modeLabels?.[mode] ?? mode;
}

/** 当前模型可用的档位子集：宿主模型目录里该模型声明的档位优先，其次静态
 *  「模型前缀 → 档位」关联；都没有 / 模型未知 = 全梯子。 */
export function effortLevelsForModelOf(
  control: HarnessSessionControl | null | undefined,
  modelName: string | null | undefined,
  models?: readonly ModelAliasTarget[],
): readonly string[] {
  if (!control) return [];
  const all = control.effortLevels;
  const target = modelName
    ? models?.find((m) => m.alias === modelName || m.actual === modelName)
    : undefined;
  if (target?.effortLevels?.length) {
    const allowed = new Set(target.effortLevels);
    const subset = all.filter((l) => allowed.has(l));
    return subset.length > 0 ? subset : all;
  }
  const entries = control.modelEffortLevels;
  if (!entries?.length || !modelName) return all;
  let best: { prefix: string; levels: readonly string[] } | null = null;
  for (const e of entries) {
    if (modelName.startsWith(e.prefix) && (!best || e.prefix.length > best.prefix.length)) {
      best = e;
    }
  }
  return best?.levels ?? all;
}
