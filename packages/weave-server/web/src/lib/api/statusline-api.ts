/** statusline 面的方法（读写项目/全局配置与出厂默认）。 */

import type { Harness } from '@weavecode/core/harness';
import { apiFetch, API_BASE } from './client';
import type { StatuslineConfig } from './statusline';

const harnessQuery = (harness?: Harness): string =>
  harness ? `?harness=${encodeURIComponent(harness)}` : '';

export const statuslineApi = {
  getStatusline: (
    projectId: number,
    harness?: Harness,
  ): Promise<{
    config: StatuslineConfig;
    script: string;
    globalConfig: StatuslineConfig;
    /** 宿主渲染脚本已算好的块事实（今天 = git 三块），没有缓存即 null。 */
    facts: Record<string, Record<string, string>> | null;
    /** 该项目已接入的 harness 全量（缺省聚合口径的响应面）。 */
    harnesses: Harness[];
  }> =>
    apiFetch<{
      config: StatuslineConfig;
      script: string;
      globalConfig: StatuslineConfig;
      facts: Record<string, Record<string, string>> | null;
      harnesses: Harness[];
    }>(`/projects/${projectId}/statusline${harnessQuery(harness)}`),
  putStatusline: (
    projectId: number,
    config: StatuslineConfig,
    harness?: Harness,
  ): Promise<Response> =>
    fetch(`${API_BASE}/projects/${projectId}/statusline${harnessQuery(harness)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    }),
  /** Global statusline template (harness-independent; optional harness validates surface). */
  getGlobalStatusline: (
    harness?: Harness,
  ): Promise<{ config: StatuslineConfig; harnesses: Harness[] }> =>
    apiFetch<{ config: StatuslineConfig; harnesses: Harness[] }>(
      `/statusline/global${harnessQuery(harness)}`,
    ),
  /** Shipped factory defaults for the statusline panel's 恢复出厂. */
  getFactoryStatusline: (): Promise<StatuslineConfig> =>
    apiFetch<{ config: StatuslineConfig }>('/statusline/default').then((r) => r.config),
  putGlobalStatusline: (config: StatuslineConfig, harness?: Harness): Promise<Response> =>
    fetch(`${API_BASE}/statusline/global${harnessQuery(harness)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    }),
};
