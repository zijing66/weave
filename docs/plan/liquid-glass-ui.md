# liquid-glass 风格引入评估与待办（2026-12-20）

> 状态：**待排期 / 未开工**。评估对象：<https://github.com/bilalgursen/liquid-glass>（MIT）。
> 结论：技术上可引入，但不建议整体换皮；推荐先做 Tailwind v4 迁移与小组件试点，再决定是否扩大范围。

## 一、评估结论

- **可引入的部分**：React 19 已满足（weave 为 `19.2.8`）；`@/` alias 已有；liquid-glass 的共享 WebGL2 引擎、CSS 回退、`prefers-reduced-motion`、离屏停绘都适合桌面端。
- **硬前提**：liquid-glass 要求 **Tailwind CSS v4**，weave 当前是 **Tailwind 3.4.19**（`packages/weave-server/package.json`、`packages/weave-server/web/tailwind.config.js`、`postcss.config.js`）。迁移涉及 350 个 `.tsx`、312 个使用 `className` 的文件，以及 `themeTokens` 插件（17 个色系 × 11 档变量翻转）。
- **主题对接**：liquid-glass 大量使用 `dark:` 与 `data-[glass-tone=...]`；weave 用 `[data-theme='dark'/'light']` + CSS 变量，需把 Tailwind `dark` 变体映射到 `[data-theme=dark]`，不能依赖默认 `prefers-color-scheme`。
- **布局约束**：liquid-glass 规范是「玻璃只用于控件，面板用普通元素」，控件行 40/48px、玻璃按钮间距 ≥8px；weave 是 28–32px 紧凑行、等宽字体、表格/终端/长列表，不能直接全量套用。
- **性能/兼容**：玻璃需要 DOM 快照 + WebGL2；复杂 dashboard 与移动端 PWA（Android Edge/Chrome、iOS Safari）需实测帧率、内存、耗电；终端/iframe/滚动容器背景快照要单独验证。
- **组件规模**：liquid-glass 约 40 个文件、2.26 万行、1.3MB 源码；组件要求按原样复制，不可简化引擎与 shader。
- **依赖风险**：`@ui-sdk/core` / `@ui-sdk/react` 为 beta（liquid-glass 固定 `0.1.0-beta.13`，npm 最新 `0.1.0-beta.26`），`GlassButton` / `GlassTabs` / `GlassSelect` / `GlassDialog` 等依赖它们；`@ui-sdk/core` 未压缩约 7.1MB / 848 文件，`@ui-sdk/react` 约 3.8MB / 252 文件，实际包体需构建后实测。

## 二、开源合规

| 项目 | 许可证 | 与 weave Apache-2.0 兼容性 | 义务 |
| --- | --- | --- | --- |
| liquid-glass | MIT，Copyright (c) 2026 Bilal Abdullah Gürşen | 兼容 | 保留版权声明与 MIT 全文；复制文件保留文件头 |
| `@ui-sdk/core` / `@ui-sdk/react` | Apache-2.0（Vercel Labs ui） | 兼容 | 保留 LICENSE；如有 NOTICE 需保留 |
| `radix-ui` | MIT | 兼容 | 保留版权与许可 |
| `class-variance-authority` | Apache-2.0 | 兼容 | 保留 LICENSE/NOTICE |
| `cn` | MIT | 兼容 | 保留版权与许可 |
| `three` | MIT | 兼容 | 如实际引入则保留许可 |
| `@hugeicons/react` / `@hugeicons/core-free-icons` | MIT | 兼容 | 可选图标集，保留许可 |

- liquid-glass 内含多处上游 MIT 改编/移植：`glass-wave-renderer.ts` / `glass-wave-model.ts` 来自 Jakub Antalik（MIT，文件头带完整声明，要求 `COPY THIS FILE VERBATIM, this notice included`）；`engine.ts` / `glass-layer.tsx` / `glass-card.tsx` 等参考 Glass HQ liquid-glass、Glisse、Liquid Glass Studio、glimm 等 MIT 项目；`glass-carousel.tsx` 参考 Arc UI、Chánh Đại；`glass-action-button.tsx` 参考 glimm。
- 无 GPL/AGPL/EPL 等 copyleft 风险。
- 落地动作：
  1. 复制文件保留原文件头注释与上游归属；
  2. 在根 `THIRD_PARTY_NOTICES.md` 增加 liquid-glass 章节（MIT 全文 + 版权人 + 上游改编部分归属），引入 `@ui-sdk/*` 时补 Apache-2.0 声明；
  3. 确认 npm 发布包携带声明——`packages/weave-server/package.json` 的 `files` 与 `scripts/pack-weave.mjs` 已包含 `THIRD_PARTY_NOTICES.md`，沿用现有机制；
  4. 实施前跑完整依赖许可证扫描（`pnpm licenses list` 或等价工具），确认 `@ui-sdk/*` 传递依赖无意外许可证。

## 三、待办路线（未开工）

### 阶段 0：技术验证（先做，不改主干）
- 分支上把 web 升到 Tailwind v4，配置 `dark` 变体到 `[data-theme=dark]`，跑 `npx tsc --noEmit`、前端构建与关键页面回归。
- 只复制 3–5 个组件试点：`GlassButton`、`GlassDialog`、`GlassInput`、`Switch`、`GlassCard`（小卡片）。
- 桌面 + 移动端实测：首屏体积、WebGL context 数、滚动帧率、内存、终端/iframe 背景快照。
- 把 MIT 声明补进 `THIRD_PARTY_NOTICES.md`。

### 阶段 1：控件层替换
- 顶部工具栏、主操作按钮、Tabs、弹窗确认、Toast、设置页开关/输入框。
- 保留现有 `Dialog` / `AnchorPopover` / `ConfirmDialog` 调用契约，内部逐步替换或包装，避免两套弹层体系。
- 终端、会话列表、表格、状态栏继续用现有紧凑样式，不套玻璃。

### 阶段 2：视觉统一
- 统一玻璃色调与 weave 主题变量（`--w-*`）映射，补 `dark` 变体。
- 按需引入 `GlassSelect` / `GlassMenu` / `GlassPopover`，先确认 `@ui-sdk` beta 稳定性。

### 不推荐的路线
- 整个 dashboard 一次性换成 liquid-glass 风格：Tailwind v4 迁移 + 350 个 tsx 回归 + 密集布局重排 + 移动端 WebGL 性能验证，成本与风险偏高。
- 只抄 CSS 做「伪玻璃」：如果只需视觉接近，可用现有 `backdrop-filter` + 渐变/描边/阴影，成本低很多，但没有液体折射、弹簧、gooey 动效。

## 四、粗略工作量

- 合规与依赖准备：0.5–1 天
- Tailwind v4 迁移与回归：1–3 天（取决于 `themeTokens` 与 312 个 className 文件的兼容情况）
- 3–5 个组件试点 + 桌面/移动实测：1–2 天
- 全量控件替换：1–2 周以上，移动端性能需单独验收

## 五、待确认点

- [ ] 是否接受 Tailwind v4 迁移作为前置工程？
- [ ] 目标范围：仅控件/弹层，还是包含项目卡等视觉面？
- [ ] 移动端 PWA 的 WebGL2 性能是否达到可接受门槛？
- [ ] `@ui-sdk/*` beta 是否锁定 `0.1.0-beta.13`，还是跟随最新 beta？
- [ ] 是否保留现有 `Dialog` / `AnchorPopover` / `ConfirmDialog` 作为唯一弹层入口（推荐）？
