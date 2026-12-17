/** 搜索输入的防抖窗（FilePicker 同款）。 */
export const SEARCH_DEBOUNCE_MS = 120;

/** 三栏宽度的 localStorage 键（比例持久：重开浏览器还在，随窗口缩放跟着走）。 */
export const SPLIT_KEY = 'weave:file-browser-split';

/** 触屏长按 = 右键的等价动作（ProjectList 同款参数）。 */
export const LONG_PRESS_MS = 450;
export const LONG_PRESS_SLOP = 8;

/** 未命中缓存的预览请求驻留窗：选中即时跟手（高亮与缓存内容同拍换），重活
 *  （清旧栏 + 发请求）驻留到点仍是选中才做——划过跳过、停下即加载。 */
export const HOVER_LOAD_MS = 80;

/** 本地缓存条数（目录列表 / 预览正文各一份，纯省往返）。 */
export const DIR_CACHE_MAX = 30;
export const TEXT_CACHE_MAX = 12;

/** 缓存写一条：超上限就丢最旧（Map 的插入序就是使用序，重插即最近使用）。 */
export function cacheSet<T>(cache: Map<string, T>, key: string, value: T, max: number): T {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return value;
}
