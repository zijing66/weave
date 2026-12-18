# 响应式布局与输入模式重规划计划（布局模式 × 交互模式）

> 2026-12-18 起草。范围：`packages/weave-server/web` 前端。目标是把「移动 / 桌面」从两个散落的媒体查询布尔值，收敛成**布局模式**与**交互模式**两个正交维度；支持移动端接键鼠、大屏平板、横竖屏旋转与分屏。服务端 API、数据模型、SSE 协议不变。

## 1. 背景与问题

现状建立在两个布尔值上：

- `isDesktop = useMediaQuery('(min-width: 1024px)')`：同时决定布局（几栏、抽屉/inline、弹窗形态）和部分交互。
- `coarse = useMediaQuery('(pointer: coarse)')`（以及散写的 `(pointer: fine)`）：决定 tooltip、右键/长按、拖拽传感器、活动面板形态等。

由此产生四类问题：

1. **大屏平板落进缝隙**：768–1023 被当手机单列；1024–1366 直接套桌面三栏（左栏 224 + 会话列表 288，对话仅剩约 512；活动列要求面板 ≥640，1024–1150 退化成底部块；终端 `absolute inset-0` 覆盖对话）。
2. **混合输入设备失真**：平板接鼠标仍可能被判 coarse → tooltip 失效、右键菜单被拦、拖拽走长按传感器；触屏笔记本判 fine → 触屏长按/双击菜单缺失。移动端接键鼠是正常场景，不能漏。
3. **横竖屏旋转/分屏**：iPad 竖 768 ↔ 横 1024 跨 `lg`，`isDesktop` 翻转导致子树卸载、状态丢失；`activityOpen` 只在挂载时初始化一次；弹窗容量/预览墙容量不随旋转重算；安全区四边变化未处理。
4. **门控分裂**：`COARSE_QUERY` 归口在 `lib/use-media-query.ts`，但组件里大量裸写 `(pointer: coarse)` / `(pointer: fine)`，两套判据并存。

## 2. 核心模型：两轴正交

### 2.1 布局模式（Layout）

决定「几栏、抽屉还是 inline、弹窗全屏还是居中、活动面板侧列还是底部、弹窗容量」。

- 用户偏好：`auto | mobile | tablet | desktop`。
- 生效值：`mobile | tablet | desktop`。
- 自动判定（调研结论，采用窗口尺寸类而非单一宽度/短边）：
  - `compact`：`width < 600` 或 `height < 480` → `mobile`；
  - `medium`：`600 ≤ width < 1024` 且 `height ≥ 480` → `tablet`；
  - `expanded`：`width ≥ 1024` 且 `height ≥ 480` → `desktop`。
  - 依据：Material 3 窗口尺寸类（compact `<600`、medium `600–839`、expanded `≥840`，高度 compact `<480`）、Apple size classes（compact/regular）与响应式设计实践；本应用三栏布局的最小可用宽度约 1024，故 medium 上界取 1024。
  - 手机横屏（如 844×390）因 `height < 480` 仍判 compact，不会误入平板；iPad 竖屏 768×1024 落 medium（tablet），横屏 1024×768 落 expanded（desktop），旋转允许档位变化，但必须保留状态、不卸载核心区域。
  - tablet 档布局：可折叠左栏 + 会话列表/对话两栏，活动/终端可切换右栏或下沉；不直接套桌面三栏。
- 手动覆盖：`localStorage` 按设备/浏览器保存，系统设置 → 通用 → 界面布局，即时生效，不进服务端 `settings`，避免手机切换影响桌面。
- 旋转稳定性：布局档位可按窗口尺寸类变化，但状态、草稿、滚动锚点、焦点必须保留；核心区域不得因档位变化卸载重挂。

### 2.2 交互模式（Interaction）

决定「hover、tooltip、右键菜单、拖拽、快捷键、键盘导航、发送键序、虚拟键帽、触控目标」。

- 用户偏好：`auto | touch | pointer`（`pointer` = 键鼠/触控板交互）。
- 自动判定（调研结论：last-input-wins，不设短超时）：
  - 能力信号：`(any-pointer: fine)`、`(any-hover: hover)`（MDN / web.dev 推荐用 `any-*` 覆盖混合设备，`pointer`/`hover` 只反映主指针）；
  - 最近输入：`pointerdown` 的 `pointerType`（`mouse`/`pen` → pointer；`touch` → touch）；`keydown` 的物理键码/修饰键/导航键（`e.code` 非空、Ctrl/Meta/Alt、Tab/方向键/Esc）→ pointer/keyboard；
  - 键盘无断开事件：不做 30–60s 超时（超时会造成模式抖动，社区 `what-input` 等采用最近输入切换）；保持当前模式直到下一次 touch/pointer 输入或页面重载；
  - 有 `any-pointer: fine` 时默认 pointer；纯触屏设备上物理键盘信号切到 pointer，触摸事件切回 touch；
  - 软键盘与硬件键盘不可完全区分：以物理键码/修饰键为强信号，普通字母键不单独作强判据。
- 手动覆盖：`localStorage` 按设备保存，系统设置 → 通用 → 交互方式；手动值优先于自动判定。
- 旋转稳定性：交互模式与视口方向无关，旋转不改变。

### 2.3 组合矩阵

| 布局 \ 交互 | 触屏 | 键鼠（pointer） |
|---|---|---|
| **移动布局** | 手机默认：单列、点按 tooltip、长按/双击菜单、触屏拖拽、虚拟键帽 | **手机接键鼠**：仍单列，但 hover、右键、快捷键、键盘导航、鼠标拖拽、发送键序下拉按桌面端 |
| **平板布局** | 平板竖屏默认：可折叠左栏 + 两栏，触屏手势、点按 tooltip、长按菜单 | 平板接键鼠：两栏布局 + 完整键鼠交互 |
| **桌面布局** | 平板横屏纯触屏：多栏，但保留触屏手势、点按 tooltip、长按菜单、大触控目标 | 桌面默认：多栏 + 完整键鼠交互 |

**移动布局 + 键鼠交互是一等组合**，任何交互能力不得绑定布局模式。

## 3. 判断逻辑收敛

### 3.1 唯一入口

新增 `web/src/lib/ui-mode.ts`（纯函数 + 类型）与 `web/src/lib/use-ui-mode.tsx`（Provider/Hook）：

```ts
type LayoutPreference = 'auto' | 'mobile' | 'tablet' | 'desktop';
type LayoutMode = 'mobile' | 'tablet' | 'desktop';
type InputPreference = 'auto' | 'touch' | 'pointer';
type InputMode = 'touch' | 'pointer';

interface ViewportInfo {
  width: number;
  height: number;
  shortSide: number;
  orientation: 'portrait' | 'landscape';
  widthClass: 'compact' | 'medium' | 'expanded';
  heightClass: 'compact' | 'regular';
}

interface InputCapabilities {
  finePointer: boolean;   // any-pointer: fine
  hover: boolean;         // any-hover: hover
  touch: boolean;         // any-pointer: coarse
  keyboard: boolean;      // 最近物理键信号
}

interface UiMode {
  layoutPref: LayoutPreference;
  layout: LayoutMode;
  inputPref: InputPreference;
  input: InputMode;
  viewport: ViewportInfo;
  capabilities: InputCapabilities;
}
```

- `useUiMode()` 从根级 `UiModeProvider` 读；**全站只挂一套监听器**，组件不得各自 `matchMedia` / 读 `window.innerWidth` 判模式。
- 纯函数导出供单测：`resolveLayoutMode(pref, viewport)`、`resolveInputMode(pref, capabilities, recentInput)`、`isPhysicalKeyboardEvent(e)`、`tierOf(viewport)`。
- 阈值/常量只在此模块定义并导出，组件不写魔法数字。

### 3.2 监听与旋转/分屏契约

- 监听：`window.resize`、`orientationchange`、`visualViewport.resize`、根元素 `ResizeObserver`；用 `requestAnimationFrame` 去抖合并。
- 不能只监听 `orientationchange`：iPad 分屏、Stage Manager、折叠屏展开只触发连续 resize；iOS 旋转后视口尺寸有异步稳定期，需在 rAF 后复测。
- `orientation` 由 `width >= height` 派生；布局按窗口尺寸类（宽 + 高），不按 orientation 分支（RPG 的 `@media (orientation: landscape)` 保留为场景专属样式，不推广到主布局）。
- 旋转/分屏时档位可能变化（如 iPad 竖屏 medium ↔ 横屏 expanded）：允许布局重排，但核心区域不得卸载重挂，状态必须保留；手机横屏因高度 compact 仍保持 mobile。
- 旋转/尺寸变化时的状态归一化（集中在一个 effect 或事件处理里）：
  - 关闭 transient tooltip / popover / 进行中的拖拽；
  - 归一化 `mobilePanel` 抽屉态、`activityOpen` 用户覆盖态；
  - 重算 popup / preview wall 容量；已有 pane 超容量时重排或滚动，不静默丢弃；
  - 清理/修正 back-pop 历史标记；
  - 保留草稿、滚动锚点、焦点；核心区域不因模式切换卸载重挂。
- 终端：`TerminalView` 已有 `ResizeObserver` + 120ms 防抖；补充隐藏/0 尺寸 pane 不把 cols/rows 算成 0，重排后逐个 resize。
- 安全区：`env(safe-area-inset-*)` 四边铺到顶栏、抽屉、输入区、浮球、弹窗；横屏刘海会移到左右。

### 3.3 设置项落点

- 系统设置 → 通用（`settings/GeneralSettingsSection.tsx`，与「界面缩放」同一节）。
- 两项：**界面布局**（自动 / 移动 / 平板 / 桌面）、**交互方式**（自动 / 触屏 / 键鼠）。
- 纯本机显示偏好，照 `fontScale` 先例：`localStorage`、即时生效、不进保存流程、不写服务端 `settings`。
- 依据：Chrome 深色模式指南推荐「系统/自动默认 + 手动覆盖」并持久化本机偏好；界面模式属于设备/浏览器级偏好，不应全局同步。
- 存储键：`weave:ui-layout`、`weave:ui-input`；值非法回落 `auto`。
- 切换后不刷新页面；弹窗/抽屉做状态归一化，不丢表单输入。

## 4. 现有门控盘点与归类

### 4.1 归布局（改用 `layout` / 容器宽度）

| 位置 | 现状 | 迁移 |
|---|---|---|
| `app-shell/dashboard.tsx:74` | `isDesktop` | 读 `useUiMode().layout` |
| `app-shell/sidebar.tsx:41-53` | `isDesktop` 互斥渲染 inline / 抽屉 | 同一 DOM 优先；至少状态提升 + 切换归一化 |
| `tasks/TasksPanel.tsx:67,232,281-298` | `isDesktop` 列表/右栏 | 布局模式 |
| `tasks/tasks-panel/TasksDetailPane.tsx:214-259` | 全屏右侧层 | 布局模式 |
| `tasks/SessionMessages.tsx:153-158` | `activityOpen` 挂载时读 `lg && !coarse` | 默认值随布局模式派生，不锁死初值；用户覆盖单独存 |
| `tasks/conv-activity-pane.tsx:37-100` | coarse 走全屏 modal | 按布局模式/容器宽度决定侧列 vs 底部 vs 全屏；交互能力不参与 |
| `tasks/conv-panel-main.tsx:217-232` | 终端覆盖对话 | 桌面布局下可切换右栏或覆盖；平板档再评估并排 |
| `tasks/use-conv-panel-layout.ts:44-62` | `panelWide` 与 `@container` 双轨 | 统一容器查询 |
| `popup/core/policy.ts:21-42` | `coarse && max-width<1024` | 布局模式 + 实际视口容量 |
| `PreviewWall.tsx:179` | 仅 drop 时读 innerWidth/Height | 订阅视口变化重算容量 |
| `SettingsModal.tsx:132`、`GlobalSettingsModal.tsx:132` | 侧导航 `hidden lg:flex` | 布局模式；窄屏补顶部横向分区条/分段下拉 |
| `FileBrowserModal.tsx:65,539-567`、`DirectoryPickerModal.tsx:71,235`、`SkillDetailDrawer.tsx:236,403,468`、`QuestionAnswer.tsx:53,135-141`、`FilePicker.tsx:81` | `isDesktop` 切三栏/单栏或全屏 | 布局模式 + 同一 DOM CSS 切换 |
| `AiAssistantFab.tsx:74`、`lib/conv-screen.ts:1-5` | 浮球恒贴右下；AI 退场已退役 | 窄屏/整屏对话安全区停靠或让位，补回规则 |

### 4.2 归交互（改用 `input` / capabilities）

| 位置 | 现状 | 迁移 |
|---|---|---|
| `ui/tooltip.tsx:44-46,67,162-165` | coarse 禁 hover；`tap` 仅显式开 | 交互模式：pointer 走 hover/focus，touch 走 tap；两者都支持 |
| `ui/field-hint.tsx:26,42,68-81` | coarse 禁 hover、点击切换 | 同上 |
| `ui/combobox.tsx:63,173` | coarse 不自动聚焦搜索框 | 触屏不自动弹软键盘；键鼠可聚焦；触屏提供手动聚焦入口 |
| `tasks/use-conv-select.ts:74,103-117` | coarse 禁右键、双击开菜单 | 右键与长按/双击并存，按输入方式分流 |
| `tasks/SideQuestionDialog.tsx:78,90-101,288-327` | 同上 | 同上 |
| `tasks/activity-message-popup.tsx:27,107-128` | coarse 点击切换 | 交互模式 |
| `projects/ProjectList.tsx:182-184` | `finePointer ? PointerSensor : TouchSensor` 二选一 | 同时注册 PointerSensor + TouchSensor，按 pointerType 分流 |
| `StatuslinePanel.tsx:79` | 裸 `PointerSensor` | 补 TouchSensor |
| `FilePickerPickedBar.tsx:32`、`shuttle-picked-bar.tsx:31,47`、`share/ConversationView.tsx:165` | `group-hover:opacity-100` | 无 hover 能力时恒显（`max-lg:opacity-100` 或能力类） |
| `conv-composer-actions.tsx:206,216` | 发送键序下拉仅 `isDesktop` | 键鼠交互能力即显示；布局仍可移动 |
| `conv-composer.tsx:306` | 发送判据未排除 `shiftKey` | 修：Shift+Enter 恒换行 |
| `side-question-composer.tsx:95` | Enter 直发、无 Shift 换行、缺 `keyCode===229` | 对齐主输入框判据 |
| `TerminalView.tsx:347-387,439` | coarse 显示虚拟键帽 | 触屏交互显示；键鼠可隐藏/可切换 |
| `use-dashboard-shortcuts.ts:31-66`、`CommandPalette.tsx:161` | 快捷键无触屏入口；打开强制 focus | 补触屏入口；触屏不自动弹软键盘 |
| `QuickAccess.tsx:90,147`、`path-rich-card.tsx:153,177` | 仅 `onContextMenu` | 补粗指针长按 |
| `ui/overlay.tsx` | 无焦点陷阱/初始焦点/关闭恢复/`aria-modal` | 统一补全 |
| `index.css:1013-1020` | 仅 RPG 44px 触控规则 | 触控目标 ≥44px 规则推广到通用控件 |

### 4.3 清理项

- 删除组件内裸 `matchMedia('(pointer: coarse)')` / `(pointer: fine)` / `(min-width: 1024px)` 判模式；`COARSE_QUERY` 仅保留给纯 CSS 对齐或删除。
- 统一右键等价手势口径：非文本表面长按，对话气泡保留双击例外；同步 `docs/DECISIONS.md` 与 `docs/ARCHITECTURE-DETAIL.md` §11。
- 修订 §11 的 `dvh` 与「AI 助手退场」陈旧描述。

## 5. 开发规则补充（拟写入 CLAUDE.md / ARCHITECTURE-DETAIL §11）

1. **布局与交互分离**：布局模式只决定结构（栏数、抽屉/inline、弹窗形态、容量），交互模式只决定输入能力（hover、右键、拖拽、快捷键、tooltip、发送键序、虚拟键帽）。禁止用 `(pointer: coarse)` / `isDesktop` 同时决定两者。
2. **唯一判断入口**：组件不得裸写 `matchMedia` 或 `window.innerWidth` 判模式；一律用 `useUiMode()` / `useViewport()`。纯 CSS 响应式可用 `@container` / Tailwind 断点，但不得与 JS 模式判断各造一套阈值。
3. **手动覆盖优先**：`localStorage` 按设备保存，系统设置即时生效，不写服务端 `settings`；自动模式只是默认值。
4. **混合输入一等公民**：移动布局 + 键鼠交互必须可用；任何 hover-only 交互必须有触屏等价，任何触屏手势必须有键鼠等价；拖拽同时注册 Pointer/Touch 传感器按 `pointerType` 分流。
5. **旋转/分屏稳定**：布局按窗口尺寸类（宽 + 高）与容器宽度，不按 orientation 分支；档位变化不卸载核心区域；状态归一化集中处理；监听 `resize` + `visualViewport.resize` + `ResizeObserver`，不能只靠 `orientationchange`。
6. **触控与安全区**：触控目标 ≥44px；`env(safe-area-inset-*)` 四边处理；根 zoom 下继续走百分比高度链，不新写 `dvh`。
7. **弹层基元**：`Overlay`/`Dialog` 统一焦点陷阱、初始焦点、关闭恢复、`aria-modal`、back-pop；禁止各自 `fixed inset-0`。
8. **测试纪律**：判断逻辑纯函数化并单测（布局解析、交互解析、覆盖优先级、旋转稳定、键盘启发式）；响应式/手势至少覆盖纯函数与关键组件，真机矩阵见 §7。
9. **文档同步**：改门控/断点/手势规则时同步 `docs/ARCHITECTURE-DETAIL.md` §11、`docs/DECISIONS.md` 与 CLAUDE.md 站立规则。

## 6. 分批实施

### 批次 0：判断底座（不改可见行为）

- 新增 `lib/ui-mode.ts` 纯函数 + 单测；新增 `use-ui-mode.tsx` Provider/Hook 与监听。
- 系统设置 → 通用加「界面布局」「交互方式」两项（localStorage、即时生效）。
- 暂不迁移组件；先保证默认自动判定与现状一致（桌面 1024+ 桌面布局、平板 600–1023 tablet 档、手机移动布局）。
- 验收：纯函数单测全绿；web `tsc --noEmit`；设置切换写入 localStorage 且刷新保持。

### 批次 1：布局门控迁移（含 tablet 档）

- 迁移 §4.1 的布局点：dashboard/sidebar/TasksPanel/TasksDetailPane/activity/dialog/popup policy/设置导航。
- 落地三档布局：mobile（单列/抽屉）、tablet（可折叠左栏 + 会话列表/对话两栏，活动/终端可切换或下沉）、desktop（多栏，768+ 自适应）。
- 弹窗/预览墙容量随视口变化重算；已有 pane 超容量重排/滚动。
- 验收：桌面默认视觉与现状一致；移动布局 + 手动桌面布局切换不刷新；iPad 竖/横旋转状态不丢、tablet 档可用。

### 批次 2：交互门控迁移

- 迁移 §4.2：tooltip/field-hint/combobox/右键菜单/拖拽传感器/发送键序/虚拟键帽/快捷键/Overlay 焦点。
- 修 `Shift+Enter` 发送、旁路输入法判据、hover-only 移除钮。
- 验收：移动布局 + 键鼠交互下 hover/右键/快捷键/拖拽/发送键序全部可用；纯触屏不回归。

### 批次 3：旋转/分屏/安全区加固

- `activityOpen` 派生与覆盖态；抽屉/back-pop 清理；滚动锚点保留。
- safe-area 四边、`visualViewport`、软键盘聚焦滚动；终端隐藏 pane 尺寸保护。
- 验收：旋转、iPad 分屏、Stage Manager 连续 resize、软键盘开合、PWA standalone 均无裁切/状态丢失。

### 批次 4：真机打磨与规则落档

- 根据批次 1–3 实测打磨 tablet 档：预览墙 2×2/3×1、活动/终端右栏细节、触控目标与安全区。
- 补组件级响应式/手势测试与真机走查清单。
- 同步 `docs/ARCHITECTURE-DETAIL.md` §11、`docs/DECISIONS.md`、CLAUDE.md。

## 7. 验证矩阵

- 设备/视口：桌面 ≥1440、桌面 1024、平板横 1024×768、平板竖 768×1024、手机竖 390×844、手机横 844×390、折叠屏展开、iPad 分屏/Stage Manager 连续 resize。
- 输入：纯触屏、纯键鼠、触屏 + 蓝牙键盘/鼠标/触控板、触屏笔记本。
- 场景：旋转、软键盘开合、PWA standalone、刘海横屏、弹窗打开时旋转、终端/预览墙打开时旋转。
- 判据：布局不跳变、状态不丢、PTY 尺寸正确、弹窗不裁切、安全区不遮挡、hover/右键/快捷键与触控等价手势均可用。
- 命令：web `npx tsc --noEmit`；相关 vitest `--maxWorkers=1 --dir D:\GitRepo\AIRepo\weave --exclude "**/.claude/**"`；活体验证只读探针，不代启/停 daemon。

## 8. 调研结论与剩余待确认

### 已按市场最佳实践定案

1. **布局断点**：采用三档窗口尺寸类，而非「短边 `<768` 二选一」——compact（`width<600` 或 `height<480`）→ mobile；medium（`600≤width<1024` 且 `height≥480`）→ tablet；expanded（`width≥1024` 且 `height≥480`）→ desktop。依据 Material 3 窗口尺寸类（宽度 compact/medium/expanded + 高度 compact `<480`）、Apple size classes、响应式设计实践；1024 上界与本应用三栏最小可用宽度对齐。
2. **键盘超时**：不设短超时，采用 last-input-wins：物理键信号切 pointer，touch/pointer 输入切回；`any-pointer: fine` / `any-hover: hover` 作为能力兜底。依据 MDN/web.dev 对 `any-*` 的推荐与社区 `what-input` 的最近输入模式。
3. **设置位置与文案**：系统设置 → 通用，两项「界面布局（自动/移动/平板/桌面）」「交互方式（自动/触屏/键鼠）」；`localStorage` 按设备保存、即时生效、不进服务端设置。依据 Chrome 深色模式「自动默认 + 本机手动覆盖」模式。
4. **分批策略**：批次 0 同时落两轴纯函数与设置入口；批次 1 迁布局（含 tablet 档）；批次 2 迁交互；批次 3 旋转/分屏/安全区；批次 4 真机打磨与规则落档。

### 剩余待确认

- **对话气泡的右键等价手势**：已确认采用「非文本表面统一长按 + 对话气泡保留双击例外」。市场通用标准是长按（iOS/Android 上下文菜单、iPad 触控板副键 = 长按/右键），但气泡内长按与原生文本选择冲突，故气泡保留双击例外，不强行统一。
