import type { GatewayEntryRow, GatewayModelRow } from '@/lib/api';

/** 档案折叠条展开态的编辑草稿（authToken 预填恒空——凭据不出行集，留空 = 保持现值由后端补）。 */
export interface ProfileDraft {
  baseUrl: string;
  authToken: string;
  wireFormat: string;
  modelsUrl?: string;
  models: GatewayModelRow[];
}

/** 「新建」虚拟档案的折叠条 id（不在档案清单里，保存时以草稿里的名字落库）。 */
export const NEW_PROFILE_ID = '__new__';

/** 档案存值 → 展开态草稿（首展预填与「重置」同一份）。 */
export function draftOfGateway(g: GatewayEntryRow, defaultWireFormat: string): ProfileDraft {
  return {
    baseUrl: g.baseUrl,
    authToken: g.authToken,
    wireFormat: g.wireFormat || defaultWireFormat,
    modelsUrl: g.modelsUrl ?? '',
    models: (g.models ?? []).map((m) => ({ ...m })),
  };
}
