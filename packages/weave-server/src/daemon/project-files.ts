/**
 * 项目文件索引：对话页的路径补全面。**不常驻、不 watch**——打开选择器那一拍
 * （`?fresh=1`）先端核过指纹的旧账（毫秒级）、同时在后台重建，跟进的请求搭在飞
 * 的车拿新账；开着的期间靠 git 指纹（`.git/index`）重验 + 硬窗兜底；**重建
 * 结果落盘**（`<dataDir>/cache/index/<projectId>.json`，可弃档）当下一次进程启动
 * 的 L2（项目有 `.weave` 时落 `<project>/.weave/cache/file-index.json`，否则回落
 * `<dataDir>/cache/index/<projectId>.json`），省掉冷启动后第一次补全/粘贴认引用的整棵重建。
 * 理由：重建是事实、watch 是猜测（事件会漏，漏了就永远陈旧），而枚举一个项目
 * 比 Everything 那种枚举整个卷便宜三四个数量级，常驻索引不划算。
 */
export {
  MAX_INDEX_FILES,
  INDEX_VERSION,
  type FileIndexSnapshot,
  type DirChildren,
  type FileIndex,
  type PathHit,
  type PrevIndex,
  type MatchResult,
  type MatchJob,
} from './project-index-types.js';
export { hydrateIndex, buildIndex, updateIndexFrom } from './project-index-build.js';
export {
  setFileIndexRoot,
  projectFileIndex,
  peekCachedIndex,
  peekSearchIndex,
  searchIndexFor,
  refreshDir,
  clearFileIndexCache,
  pruneFileIndexes,
  removeProjectFileIndex,
} from './project-file-service.js';
export {
  type IgnoreSource,
  type DirLayerEntry,
  listDirOf,
  listDirLayer,
  attachIgnoreMarks,
} from './project-dir-layer.js';
export { startMatch, matchPaths } from './project-file-match.js';
