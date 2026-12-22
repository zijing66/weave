import { MAX_INDEX_FILES } from '../project-index-types.js';

export { MAX_INDEX_FILES };
export const MAX_INDEX_FILE_BYTES = 1_048_576;
export const MAX_SYMBOLS_PER_FILE = 20_000;
export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 500;
export const MIN_PROVIDER_INSTALL_COMMAND =
  'weave arch providers install @weavecode/weave-provider-typescript';

export function clampLimit(raw: unknown, fallback = DEFAULT_PAGE_LIMIT, max = MAX_PAGE_LIMIT): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}
