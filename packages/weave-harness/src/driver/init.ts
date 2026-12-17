/**
 * init 面
 */

import type { InitContext, InitPipeline } from '../init/pipeline.js';

/** init 槽类型：以 InitContext 构造 InitPipeline 子类（图① InitTemplateClass）。 */
export type InitTemplateClass = new (ctx: InitContext) => InitPipeline;
