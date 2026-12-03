# 插件债务修复方案（任务6·阶段A 终版）

> 输入 = `docs/plugin-lifecycle-audit.md` §6；设计稿经主线逐条亲验落点后合并（修正一处：见 ②）。
> 阶段B 实施等 peer 批文；每债独立 commit；「不做清单」见 §5。

## 1. 必修 ①：loader 浅扫不滤文件条目（幽灵 rejected）

- **落点**：`packages/weave-server/src/hooks/plugin-loader.ts:167`（loadRoot 的 readdir；:175-185 循环）。
- **亲验补强**：幽灵条目不止重启触发——installer 写完 installed.json 后 hooks-admin.ts:170 立即 `reloadAll()`，**首装当场中招**。
- **改法**（只动 loadRoot，约 6 行）：
  - `readdir(normalizedRoot, { withFileTypes: true })`；
  - 循环头加 `if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;`（带 symlink 判定 = 现行为只少文件项，不回归「symlink 装插件」；与深度路径 `discoverWeavePackDirs` 的纯 `isDirectory()` 判据差异是有意的——浅层历史行为保持）。
  - `loadOne` 对「目录但无 manifest → rejected」语义不动（有意错误上报）；`?t=` 热重载与 priorIds 级联删不受影响（过滤发生在 loadOne 之前；文件条目从不入 plugins 表，级联集合只会更干净，幽灵无规则行删无可删）。
  - `loadToolkitRoot` 不动（亲验：discoverWeavePackDirs 已 `withFileTypes` + `isDirectory()` 过滤，toolkit-scan.ts:288-293）。
- **测试**（plugin-loader.test.ts 追加 2 例）：① 根里混 installed.json/sources.json + 正常插件 → list 只含真插件 id；② 同根 loadRoot 两次（模拟 installer 重扫）→ 插件仍 active、规则数不变（覆盖 priorIds 路径）。
- **回滚**：revert 单 commit，幽灵条目只在 loader 内存，无持久化残留。

## 2. 必修 ②：exportPlugin / searchPlugins 接线（推荐案 (c)：REST + `<a download>` 链接）

**候选对比**：(a) 纯 REST（最小兑现，dashboard 无入口）｜(b) UI 按钮 + apiFetch（client.ts 写死 JSON 流程，拉二进制要新写裸 fetch 路径，改动反而大）｜**(c) REST + `<a href download>` 链接（推荐）**——同源链接自动带会话 cookie（先例：LoginPage 的 /cert 链接），零 client.ts 改动，前端 ≈5 行 JSX + 2 条 i18n。

**亲验修正（对设计稿的一处改判）**：设计稿建议 UI 链接按 `scope === 'user'` 收口防 404——**不成立**：market 工具包来源的插件也是 `scope='user'`（plugin-loader.ts:657 `provenance === 'builtin' ? 'builtin' : 'user'`），但不在全局根里，按 scope 收口仍出死链。改判：**路由按 `LoadedPluginInfo.dir` 导出**（loader 扫描自带字段，id 服务端自查、不收用户路径），全 scope 通用、UI 不收口、零死链。builtin/market/project 插件都可导出，恰好覆盖「导出产可分发目录」的完整承诺。

**改法**：
1. `plugin-installer.ts` 新增 `exportPluginZip(pluginId, opts?)`（紧邻 exportPlugin，不新建文件）：从 opts.root ?? globalPluginRoot() 递归打包（复用 exportPlugin 的剔除谓词：跳 node_modules/`.git` 段），store 法 zip Buffer（local header + central directory + EOCD；CRC32 用 `zlib.crc32`——亲验本机 Node v24 可用，仓依赖 node:sqlite 已锚定 Node ≥22）；20MB 保险闸。**既有 `exportPlugin` 一字不动**。
2. `hooks-admin.ts` 加两段（rescan 块 ：198-210 之后；uninstall/toggle regex 均带后缀锚无冲突；`isOwnedPath` 已认领 `/hooks/` 前缀亲验 hooks-routes.ts:130-149；auth 门 server.ts:444 早于 ：493 调用，天然门内）：
   - `GET /hooks/plugins/:id/export`：先查 `deps.hookPlugins.list()` 按 id 取 `dir`（查不到再退 globalPluginRoot/<id>）→ `exportPluginZip`；404 `{error}`；成功 → `content-type: application/zip` + `content-disposition: attachment; filename="<id>.zip"` + `res.end(buf)`（二进制直写不走 sendJson；id kebab-case 无转义风险）。
   - `GET /hooks/plugins/search?term=`：转发 `searchPlugins(term)` → `sendJson(res, 200, { results })`；term 缺省空串 = 拉全量。
3. web `HooksPluginsSection.tsx`：插件行操作区（:192-206 卸载 ✕ 旁）加一枚 `<a href="/api/hooks/plugins/<id>/export" download>` 图标链（`p.status !== 'rejected'` 才渲染）；i18n 加 `hooks.plugins.export` / `exportTip` 两键（dict/hooks.ts 中英两段，紧邻 ：140-145 / :299-304 的 uninstall 键）。
4. **search 同批接 REST、不做 UI**：PLUGIN-SPEC:169 承诺了搜索，REST 十行即兑现；结果 `PluginIndexEntry.url` 可直接喂 `POST /hooks/plugins {src}` 的 git 通道（脚本/MCP 旅程成立）；UI 搜索无落点（批 6 已撤安装输入框），做 UI 等于重开安装入口设计——**另议**。
5. MCP 面**不加** export/search（REST 已够 MCP 客户端经 HTTP 调，不扩面）。

**测试**：installer.test.ts 加 zip 单测（PK\x03\x04 头 + **回程用既有读侧** `extractZipForPreview`/`readZipEntry`（zip-preview.ts:93/:172 亲验在位）断言条目含 weave-plugin.json、内容一致、node_modules 不在）；hooks-server.test.ts 的 `/hooks/plugins API` describe 加 export 200/zip 头/disposition、未知 id 404、search 200 空结果（无 sources.json 零 fetch）。

**回滚**：revert 单 commit，新端点纯只读无状态。

## 3. 顺手修 ③④⑤⑥（文档漂移）

| # | 落点（亲验） | 改法 |
|---|---|---|
| ③ | PLUGIN-SPEC.md:149「默认 10s」→ 5s（权威 types.ts:182 default(5_000) 亲验）；:84 示例值 10000 是显式覆写可留，注释补「（默认 5000）」 | 一句话 |
| ④ | PLUGIN-SPEC.md:89-90,240 与 SKILL.md:78,118 九事件清单 → 改指 `HARNESS_EVENT_UNION`（weave-core/src/harness.ts:143，当前 claude17∪codex11 亲验），删手抄清单防再漂移 | 换指针 |
| ⑤ | PLUGIN-SPEC.md:158,258-259（顺修 `.weave/plugins//` 双斜杠笔误）+ SKILL.md:141 路径半句 → `<数据目录>/data/plugins/`（权威 paths.ts dataRoots） | 补一级 |
| ⑥ | SKILL.md:141「dashboard 安装支持本地目录/git URL」→「安装走 MCP `install_plugin` 或 REST `POST /hooks/plugins`；dashboard 入口 = 内置仓 + 资源市场」；:153 导出半句 → 与 ② 口径联动（**commit 顺序 ② → ⑥**） | 改口 |
| — | weave-templates 同步：改 SKILL.md 后 `pnpm --filter @weavecode/templates build`（copy-templates 先清后拷 dist）；活 daemon 走 src 侧链接即时生效 | build 一次 |

## 4. Commit 切分（阶段B，每债一 commit）

1. `fix(plugins): loadRoot 过滤非目录条目` — plugin-loader.ts + 测试
2. `feat(plugins): export/search 接 REST 面（zip 导出流 + 搜索端点）` — plugin-installer.ts、hooks-admin.ts + 两测试文件
3. `feat(web): 插件行导出链接` — HooksPluginsSection.tsx + dict/hooks.ts（web 另跑自己的 tsc）
4. `docs: PLUGIN-SPEC timeoutMs/事件值域/扫描路径对齐`（③④⑤ 可合一个 docs commit 或拆三，实施时按 diff 量定）
5. `docs(skill): 入口描述对齐批 6 现状 + templates dist 同步`（⑥，依赖 2/3 落地）

顺序依赖：2 → 3 → 5；其余独立。全量回归：server 测试 + web tsc 双绿。

## 5. 不做清单（防范围膨胀）

- **checksum 安装通道校验**（审计 #2）：维持「一期存在性占位」现状——不在本轮档位，`PluginIndexEntry.checksum` 注释原样。
- **⑧ mod 版本闸 warning 前端可视化**：数据已随 `ToolkitToggleResult.warnings` 返回、纯 UI 增强非债务修正，后补零数据成本。
- **⑨ watcher 1s 限定独立文档句**：行为是设计（缺根不挂 watcher 防上溯空转、rescan 兜底、测试 :574 已固化）；随 ⑤⑥ 改扫描位置时顺带校准半句，不独立成债。
- **search UI**：无界面落点，重开安装入口设计另议（§2.4）。
- **MCP 面 export/search**：REST 已够，不扩面。
- **dispatcher / installer 写盘形态 / exportPlugin 既有签名**：一律不动。
