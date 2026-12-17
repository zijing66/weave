/**
 * 安装属性谓词单点（批 M5）：全 web 只有本模块读 capabilities 原始表。
 * 组件一律经 `capabilitiesOf()` 取 InstallAttrs（品牌位阻止字面构造），
 * 安装目标选择器的 disabled 判定共用 `canInstall`——零第二份属性硬编码。
 */
import type { MessageKey } from '@/i18n/dict';
import {
  FILE_ASSET_CATEGORIES,
  type AssetScope,
  type AssetAgent,
  type FileAssetCategory,
  type InstallCapabilities,
  type InstallCategory,
} from './api';

export type { InstallCategory };

declare const attrsBrand: unique symbol;

/** 某类别在各 harness 面的安装范围（唯一构造点 = capabilitiesOf）。 */
export interface InstallAttrs {
  readonly [attrsBrand]: true;
  surfaces: Array<{
    harness: AssetAgent;
    scopes: AssetScope[];
    dest?: Partial<Record<AssetScope, string>>;
  }>;
}

export interface InstallVerdict {
  ok: boolean;
  /** 拒绝原因词条（ok 时 null）；拖拽提示与按钮 title 共用。 */
  reasonKey: MessageKey | null;
}

/** 取类别的安装属性。`table` = App 启动拉取的 GET /capabilities 响应；
 *  未加载时无面可用（不猜、不静默放行）。 */
export function capabilitiesOf(
  category: InstallCategory,
  table?: InstallCapabilities | null,
): InstallAttrs {
  const surfaces = table?.categories[category]?.surfaces ?? [];
  return { surfaces } as InstallAttrs;
}

/** 唯一判定：harness 面缺失 → 资源不支持目标 harness；面在但 scope 缺 → 范围拒。 */
export function canInstall(
  attrs: InstallAttrs,
  ctx: { scope: AssetScope; harness: AssetAgent },
): InstallVerdict {
  const surface = attrs.surfaces.find((s) => s.harness === ctx.harness);
  if (!surface) {
    return {
      ok: false,
      reasonKey: 'capability.reason.harnessUnsupported',
    };
  }
  if (!surface.scopes.includes(ctx.scope)) {
    return {
      ok: false,
      reasonKey:
        ctx.scope === 'user' ? 'capability.reason.projectOnly' : 'capability.reason.globalOnly',
    };
  }
  return { ok: true, reasonKey: null };
}

/** 卸载门控（§6-4 收编）：与安装共用同一矩阵——harness 在该 scope 有面才可卸
 *  （服务端 uninstall 本就按面抛错，这里只是让 UI 提前说真话）。非单文件资产
 *  类别（树里的 settings/hooks 等只读行）→ 恒 false。 */
export function canUninstall(
  category: string,
  harness: AssetAgent,
  scope: AssetScope,
  table?: InstallCapabilities | null,
): boolean {
  if (!FILE_ASSET_CATEGORIES.includes(category as FileAssetCategory)) return false;
  return canInstall(capabilitiesOf(category as FileAssetCategory, table), { scope, harness }).ok;
}
