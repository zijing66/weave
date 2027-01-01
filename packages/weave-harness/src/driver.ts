import type { Harness } from '@weavecode/core';
import type { CaptureSurface, EventSource, LogSource } from './driver/capture.js';
import type { PluginStateSurface, Detector, PluginSurface } from './driver/plugins.js';
import type { InitTemplateClass } from './driver/init.js';
import type { AssetSurface } from './driver/assets.js';
import type { ResumeCommandSpec } from './driver/resume.js';
import type { BlockingPromptSpec, MessagingSurface } from './driver/messaging.js';
import type { StatuslineSurface } from './driver/statusline.js';
import type { ConfigSurface } from './driver/config.js';
import type { EditsSurface, UsageSurface } from './driver/edits.js';
import type { WidgetsSurface, ImagesSurface, PromptOriginsSurface, NarrationSurface } from './driver/widgets.js';
import type { RecapSurface } from './driver/recap.js';
import type { CommandsSurface, ProvisionSurface } from './driver/commands.js';
import type { LivenessSurface } from './driver/liveness.js';
import type { RewindSurface } from './driver/rewind.js';
import type {
  SessionTitleSurface,
  MemorySinkSurface,
  AuthProbeSurface,
  TranscriptProbeSurface,
  SessionModelsSurface,
} from './driver/session.js';
import type { ActivitySurface } from './driver/activity.js';
import type { TranscriptProjectorSurface } from './driver/transcript.js';
import type { ToolPreviewSurface } from './driver/tool-preview.js';
import type { ArtifactsSurface } from './driver/artifacts.js';


/**
 * 抽象定义的家：能力接口 + HarnessDriver + HarnessRegistry + supports
 * （槽清单以本处 HarnessCapability 为唯一权威）。
 * 依赖硬约束：本包仅依赖 @weavecode/core（永不依赖 server/cli，防 statusline/i18n 成环）。
 */

/** 可插拔能力槽——driver 声明持有哪些，注册表按能力检索。 */
export type HarnessCapability =
  | 'init'
  | 'events'
  | 'assets'
  | 'resume'
  | 'detect'
  | 'plugins'
  | 'pluginState'
  | 'messaging'
  | 'questions'
  | 'capture'
  | 'statusline'
  | 'logs'
  | 'config'
  | 'edits'
  | 'images'
  | 'promptOrigins'
  | 'narration'
  | 'commands'
  | 'provision'
  | 'liveness'
  | 'rewind'
  | 'activity'
  | 'usage'
  | 'widgets'
  | 'recap';

/** 单个 harness 的驱动：id/displayName 必填，能力槽按批次补齐。 */
export interface HarnessDriver {
  id: Harness;
  displayName: string;
  capabilities: readonly HarnessCapability[];
  init?: InitTemplateClass;
  events?: EventSource;
  assets?: AssetSurface;
  resume?: ResumeCommandSpec;
  detect?: Detector;
  plugins?: PluginSurface;
  pluginState?: PluginStateSurface;
  messaging?: MessagingSurface;
  questions?: BlockingPromptSpec;
  capture?: CaptureSurface;
  statusline?: StatuslineSurface;
  logs?: LogSource;
  config?: ConfigSurface;
  edits?: EditsSurface;
  images?: ImagesSurface;
  promptOrigins?: PromptOriginsSurface;
  narration?: NarrationSurface;
  commands?: CommandsSurface;
  provision?: ProvisionSurface;
  liveness?: LivenessSurface;
  rewind?: RewindSurface;
  activity?: ActivitySurface;
  usage?: UsageSurface;
  widgets?: WidgetsSurface;
  recap?: RecapSurface;
  /** 不入 capabilities 清单——无 web 面，消费点仅 server 两处（dispatcher diff 采纳 / PATCH rename RPC）。 */
  titles?: SessionTitleSurface;
  /** 不入 capabilities 清单——无 web 面，消费点仅编排引擎的记忆出口（memory-exit 分发）。 */
  memorySink?: MemorySinkSurface;
  /** 认证态探测（首装引导消费）；缺席 = 该 harness 无认证闸（引导卡不显示认证行）。 */
  authProbe?: AuthProbeSurface;
  /** 转录探测面（非能力槽）；缺席 = 该 harness 无转录事实探测。 */
  transcriptProbe?: TranscriptProbeSurface;
  /** 转录投影面（非能力槽）；缺席 = 该 harness 不参与版本化事实索引。 */
  transcriptProjector?: TranscriptProjectorSurface;
  /** 工具调用展示面（非能力槽）；缺席 = 该 harness 不产出工具调用展示模型。 */
  toolPreview?: ToolPreviewSurface;
  /** 输出产物面（非能力槽）；缺席 = 该 harness 不从转录提取产出文档路径。 */
  artifacts?: ArtifactsSurface;
  /** 会话模型目录面（非能力槽）；缺席 = 该 harness 的模型候选只有 core 静态别名表。 */
  sessionModels?: SessionModelsSurface;
}

/**
 * 能力槽注册表：先到先得（同 id 重复注册抛错，对齐插件先加载者胜）；
 * `register` 返回 disposer 恢复注册前快照（cordis effect 语义）。
 */
export class HarnessRegistry {
  private readonly drivers = new Map<Harness, HarnessDriver>();

  /** 注册驱动；重复 id 抛错。disposer 幂等，只移除自己注册的那份（不误删后继同 id 注册）。 */
  register(driver: HarnessDriver): () => void {
    if (this.drivers.has(driver.id)) {
      throw new Error(`harness driver already registered: ${driver.id}`);
    }
    this.drivers.set(driver.id, driver);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.drivers.get(driver.id) === driver) this.drivers.delete(driver.id);
    };
  }

  /** 按 id 取驱动，缺失返回 undefined。 */
  get(id: Harness): HarnessDriver | undefined {
    return this.drivers.get(id);
  }

  /** 全部驱动（注册顺序的快照数组）。 */
  all(): HarnessDriver[] {
    return [...this.drivers.values()];
  }

  /** 声明了该能力的驱动（按注册顺序）。 */
  byCapability(capability: HarnessCapability): HarnessDriver[] {
    return this.all().filter((d) => d.capabilities.includes(capability));
  }

  /** 取某 harness 的 init 槽类型；未注册或未补槽返回 undefined。 */
  initFor(id: Harness): InitTemplateClass | undefined {
    return this.drivers.get(id)?.init;
  }

  /** 按 id 移除驱动；返回是否存在。 */
  unregister(id: Harness): boolean {
    return this.drivers.delete(id);
  }
}

/** driver 是否声明拥有该能力。 */
export function supports(driver: HarnessDriver, capability: HarnessCapability): boolean {
  return driver.capabilities.includes(capability);
}


export * from './driver/capture.js';
export * from './driver/plugins.js';
export * from './driver/init.js';
export * from './driver/assets.js';
export * from './driver/resume.js';
export * from './driver/messaging.js';
export * from './driver/statusline.js';
export * from './driver/config.js';
export * from './driver/edits.js';
export * from './driver/widgets.js';
export * from './driver/recap.js';
export * from './driver/commands.js';
export * from './driver/liveness.js';
export * from './driver/rewind.js';
export * from './driver/session.js';
export * from './driver/activity.js';
export * from './driver/transcript.js';
export * from './driver/tool-preview.js';
export * from './driver/artifacts.js';
