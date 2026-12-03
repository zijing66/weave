# 手法库跨重装存活机制（设计取舍）

> 状态：已落地（2026-12-01，commit 579bc954）。单点实现 `packages/weave-server/src/rpg/handbook-survival.ts`。

## 问题

手法库 `<data>/superagent/weave/agents/handbook/`（MEMORY.md 索引 + 单事实单文件）随数据仓存放。weave 重装（重装程序不删数据目录以外的形态除外）或全删数据目录后积攒记忆全丢，物化链路无备份/恢复口子。

## 候选与取舍

| 候选 | 结论 | 理由 |
|---|---|---|
| (a) 迁出重装作用域（`local/` + symlink/指针） | **否** | `local/` 分档语义 = 本机身份（不迁移）——手法库是「要跟着数据走的记忆」，语义错位；Windows symlink 需特权、跨盘易断，引入脆弱性 |
| (b) 重装自动备份+恢复 | **取**（主路） | 纯增量：scaffoldCoordinator 首装检测快照即合并；与「同名巩固 = 新者胜」语义天然对齐；无新概念（快照落 `local/handbook-backup/`——重装 weave 程序不删数据目录的最常见形态下它活着） |
| (c) 导出/导入端点 | **取**（兜底） | 全删数据目录的重装，作用域内无处可躲——人工一键回灌是唯一诚实答案 |

## 快照拍点

- **scaffoldCoordinator 完成时**：整目录覆盖式快照（先清旧快照防已删条目变僵尸）进 `local/handbook-backup/`。
- **learn / prune / import 成功后**：同步刷新快照（手法库体量小：单文件 ≤8k 正文 + 20 条滑动窗口，不值得增量）。

## 恢复合并语义（与既有约定对齐）

1. **同名巩固保留原 createdAt** ⇒ 重装场景两侧 createdAt 恒同刻 ⇒ 判不出新旧 = **现状优先不动**（库里的同名条目是重装后重新巩固的更新认识）。备份侧 createdAt 确实更晚（手改/带时间戳导入）才覆盖，覆盖时保留库侧原 createdAt。
2. **只补缺、不删除**——库里没有的备份条目补进，库里有的绝不因恢复而消失。
3. **坏文件原样进库**，`list()` 如实进 `broken`，不伪造（对齐 handbook.ts 既有语义）。
4. **MEMORY.md 索引不进快照恢复**——恢复后由 `RpgHandbookRepository` 下次 learn 时 regen（单行一事实）。

## 端点

- `GET /rpg/handbook/export` → `{ entries: [{name, raw}] }`（MEMORY.md 不进导出）
- `POST /rpg/handbook/import` `{ entries }` → 与自动恢复同语义；name 带路径分隔符拒绝（防逃逸）；导入后 regen 索引 + 刷快照

## 测试

`src/rpg/__tests__/handbook-survival.test.ts` 8 例：快照覆盖式（防僵尸）/ 空库不触发恢复 / 重装恢复全量回来自检 / 索引单行一事实 / 新者胜保留原 createdAt / 现状优先 / broken 如实 / 导出导入 + 路径逃逸。
