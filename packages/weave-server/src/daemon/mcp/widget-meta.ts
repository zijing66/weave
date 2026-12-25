/**
 * MCP Apps `_meta` widget 声明的唯一解析实现在 harness `shared/widget-meta.ts`
 * （tools/list 工具声明与转录 `tool_result.mcpMeta._meta` 共用）；此文件保留
 * 旧引用路径做 re-export。
 */
export { connectDomainsOf, displayModeOf, displayModesOf, toolVisibilityOf, widgetMetaOf } from '@weavecode/harness';
