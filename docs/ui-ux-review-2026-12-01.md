# atlas UI/UX 评审（2026-12-01）

> 范围：`frontend/src` 的 React + Ant Design 管理台，重点为 `pages/Dashboard.tsx`、`pages/Editor.tsx`、`pages/Monitoring.tsx`、`index.css`、`theme/tokens.ts`。
> 方法：`ui-ux-pro-max`（导航/布局/可访问性）、`redesign-existing-projects`（现有产品视觉审计）、`design-system`（三层令牌与组件状态）。
> 边界：静态源码审计；Ant Design 自带弹窗行为未做运行时逐项验证。

## 结论

atlas 在令牌、焦点、异步状态上已有较好基础：`theme/tokens.ts` 是 primitive → semantic 单一事实源，`index.css` 有全局 `:focus-visible`，页面按 `React.lazy` 拆分，Monitoring 用 `Alert` 区分错误/成功，Modal 使用 AntD 默认焦点管理。主要问题是**信息架构**：Dashboard 把 18 个入口平铺成等权按钮；编辑器两个固定 Sider（280px + 320px）没有移动/窄屏策略；视觉上仍以 AntD 默认为主，缺少产品识别。

## 发现

| 编号 | 优先级 | 问题 | 证据 | 影响 | 建议 | 验收 |
|---|---|---|---|---|---|---|
| AT-01 | P1 | Dashboard 入口过载、无分组与主路径 | `pages/Dashboard.tsx` 在一个 `Space wrap` 内渲染 18 个 `Button`（编辑器、监控、审批、等待、记忆、计划、Agent、反思、模型、用量、模板、连接、OpenAPI、用户、嵌入、适配草稿、实验、审计），再叠加 3 张等权卡片 | 新用户无法判断“先做什么”；高频入口（编辑器/监控/审批）与低频管理入口视觉权重相同；每次都要回到 Dashboard 再进入 | 按任务分组：**生产**（编辑器/监控/审批）、**资产**（模型/模板/记忆/连接）、**治理**（用户/审计/嵌入/实验）；高频入口固定在页面壳侧栏或顶栏，Dashboard 只保留概览与“继续上次” | 首屏 3–5 个主入口；低频入口收进“更多”；任何页面可一键回到主路径 |
| AT-02 | P1 | 编辑器固定双 Sider，窄屏无降级 | `pages/Editor.tsx` 使用 `<Sider width={280}>` + `<Sider width={320}>` 包裹画布；`index.css` 无编辑器断点；`editor-content min-width:0` 仅解决 flex 收缩，不解决 600px 固定侧栏 | 1280px 以下画布实际可用宽度被压缩；平板/分屏下节点面板与检查器同时占位 | 两个 Sider 改为可折叠/抽屉：≥1440 双栏；1024–1440 默认收起一个；<1024 用抽屉 + 画布全宽 | 1280 宽度画布 ≥50% 可用；1024 以下可打开/关闭侧栏且画布不被永久挤压 |
| AT-03 | P1 | 缺少持久主导航，页面靠“返回 Dashboard” | Dashboard 是唯一入口；各页通过 `onBack` 回 Dashboard；无侧栏/面包屑/当前页指示 | 多页任务切换成本高；深链能力弱；用户无法知道自己在产品中的位置 | 增加左侧主导航（按 AT-01 分组）或顶部命令面板；页面标题区加面包屑；保留 `onBack` 作为移动端返回 | 任意页面可在 1 次点击内到达编辑器/监控/审批；导航有 `aria-current` |
| AT-04 | P2 | 正文/辅助字号偏小且层级密集 | `index.css` 多处 10–12px；AntD `fontSize:14`、`controlHeight:32`；节点卡 `font-size:12px` | 数据密集页面可读性差；触控目标 32px 低于 44 | 正文保持 14；辅助不低于 12；移动端控件提升到 40–44；节点卡标题 13 | 无 <12px 正文；移动端主要控件 ≥40 |
| AT-05 | P2 | 没有深色模式落地 | `theme/tokens.ts` 注释明确“暗色模式…暂不实现”；`index.css` 只定义亮色语义 | 长时间编辑/监控场景缺少低亮度选项；与 Tier 0 其他产品的明暗能力不一致 | 若产品需要夜间值守，补 `[data-theme="dark"]` 语义覆盖与 AntD `algorithm` 切换；否则在文档中明确“仅亮色” | 明暗切换无闪烁、对比度达标；或明确记录不支持 |
| AT-06 | P2 | 加载占位是纯文字，不是结构骨架 | `App.tsx` 的 `PageFallback` 为 `minHeight:100vh` + `Loading…` | 页面 chunk 加载时出现整屏空白文字，CLS/感知性能差 | 用与页面结构匹配的 Skeleton（标题、卡片、表格行） | 首屏加载不出现整页空白；骨架尺寸接近最终布局 |
| AT-07 | P2 | 触控目标与焦点环在 AntD 组件外不统一 | 全局 `:focus-visible` 已覆盖原生/自定义元素；AntD 自身有焦点样式，但自定义 `.node-palette-item` 等仅 hover | 键盘用户在画布节点/面板上焦点不一致 | 为自定义可交互元素补 `:focus-visible` 与 `aria-pressed/selected`；统一 2px 焦点环 | Tab 遍历画布节点、面板按钮均有可见焦点 |

## 正面证据

- `theme/tokens.ts` 明确三层模型，CSS 只引用 `--atlas-*`，无硬编码色值扩散。
- `index.css` 全局 `:focus-visible` 兜底；`.atlas-node-selected` 有独立选中轮廓。
- `Monitoring.tsx` 使用 `Alert type="error"/"success"`，加载错误与保存结果分态。
- `Editor.tsx` 的 Modal 使用 AntD，默认具备 dialog 语义、Esc 关闭与焦点陷阱（需运行时复核）。
- 页面懒加载，避免一次性加载 20+ 页面与 xyflow。

## 建议实施顺序

1. **AT-01 + AT-03 信息架构**：先定入口分组与持久导航，再改视觉。
2. **AT-02 编辑器响应式**：影响核心生产流程，优先做侧栏折叠。
3. **AT-04/AT-07 可读性与焦点**：低成本全局收益。
4. **AT-05/AT-06 主题与骨架**：按夜间值守需求决定。

## 待确认

- atlas 是否需要在平板/移动端编辑画布？若只支持桌面，AT-02 可降为 P2，但需在界面声明最小分辨率。
- “反思/Loop”与“实验”是否属于同一任务域？当前 18 个入口未表达产品叙事。

## 修复状态（2026-12-01）

| 编号 | 状态 | 落地 |
|---|---|---|
| AT-01 | 已修复 | `Dashboard.tsx` 改为 3 个主入口（编辑器/监控/审批）+ 三张分组卡（生产/资产/治理），角色权限过滤保留；新增 `dashboard.json` 的 `groups.*` 与 `primaryHint`。 |
| AT-02 | 已修复 | 编辑器 ≥1440 双栏展开；1024–1439 默认展开属性面板、节点面板可折叠；≤768 两个 Sider 改为 AntD Drawer，头部提供“节点/属性”开关；移动端头部两条操作带改为单行横向滚动，主操作固定可见。 |
| AT-03 | 已修复 | 新增 `WorkspaceNav.tsx`，登录后所有页面顶部常驻“工作台/编辑器/监控/审批”，当前项带 `aria-current="page"`；切换页面时清空编辑器上下文。 |
| AT-04 | 已修复 | 节点标题 12→13px、分支/调试/问题辅助文本 11→12px；移动端 `.page-content`、编辑器头部按钮、节点面板项最小高度 44px。另修正 AntD Header 固定 64px 导致换行被裁切的问题。 |
| AT-05 | 已修复（2026-12-02） | 新增 `darkSemanticTokens` 与 `html[data-theme="dark"]` 变量覆盖；`buildAntdTheme('dark')` 使用 AntD `darkAlgorithm`；登录页与顶部导航提供 `ThemeToggle`，选择持久化到 `atlas-theme`，首次访问跟随系统；`index.html` 首屏前置脚本消除闪烁；深色 ghost 按钮与 AntD 预设 Tag 文字补对比度。 |
| AT-06 | 已修复 | `PageFallback` 改为与页面结构匹配的 header + block + 3 卡片骨架，带 `role="status"`、`aria-live="polite"`、`aria-label`；`prefers-reduced-motion` 下关闭动画。 |
| AT-07 | 已修复 | `NodePanel` 节点项补 `role="button"`、`tabIndex=0`、Enter/Space 添加节点与 `aria-label`；保留拖拽；补 `:focus-visible` 2px 焦点环。 |

### 运行时补充修复

- **画布高度链**：编辑器 Header 改为自适应高度后，内层 Layout 会塌成 0；`.editor-layout` 改为 `calc(100dvh - 44px)`，桌面 1280×900 画布 538px、375×812 画布 458px。
- **移动画布适配**：`FlowCanvas` 增加 `ResizeObserver` 在容器尺寸变化后重新 `fitView`，并设 `fitViewOptions.padding=0.25`、`minZoom=0.2`，避免移动端首屏裁掉两侧节点。
- **对比度**：主色 `#1677ff`→`#0958d9`，危险色 `#ff4d4f`→`#cf1322`；补 `colorTextSecondary`、`colorTextTertiary`、`colorError/Success/Warning` 与 AntD 预设 Tag 的深色文字覆盖，解决 axe 报出的 9 处对比度问题。
- **导航单行**：`WorkspaceNav` 内部 `Space` 去掉 `wrap`，移动端导航保持 44px 单行横向滚动，避免挤压编辑器画布。
- **清理**：删除编辑器 Layout 内误留的裸文本 `foo`。

### 验证

- `npm run lint`：0 warnings / 0 errors。
- `npm run build`：通过（tsc -b + vite build）。
- `npm test`：76 个文件通过、1 个 bench 文件跳过；1035 passed、2 skipped。
- Playwright 1280×900：Dashboard 3 组、18 个入口、顶部 4 项导航；编辑器双 Sider 中左栏默认折叠、右栏展开，画布 538px；axe WCAG 2A/2AA 0 violations；无 pageerror。
- Playwright 375×812：页面 `scrollWidth=375`，导航 44px 单行，画布 458px，Sider 不渲染；打开节点 Drawer 后 13 个节点项可聚焦，Enter 成功新增节点（3→4）；axe 0 violations；无 pageerror。
- 截图：`/tmp/atlas-dashboard.png`、`/tmp/atlas-editor-1280.png`、`/tmp/atlas-editor-375.png`。

## 第五轮收口：AT-05 深色模式（2026-12-02）

- 主题层：`theme/tokens.ts` 增加 `darkSemanticTokens`，覆盖页面 `#0b1220`、画布 `#0f172a`、容器 `#131c2b`、边框 `#273449`、正文 `#e6edf7`、辅助文字 `#cbd5e1`；`theme/setup.ts` 同时输出 `:root` 与 `html[data-theme="dark"]` 两段 CSS 变量。
- AntD：`buildAntdTheme(mode)` 在 dark 下注入 `theme.darkAlgorithm`，主色 `#1668dc`（白字约 5.2:1）、链接 `#69b1ff`、辅助文字 `#9aa8bc`；ghost 按钮固定 `#ffffff`，修复深色页头“账 号”按钮 1.15:1 的问题。
- 切换与持久化：新增 `ThemeToggle`，登录页右上角与登录后导航右侧可用，`aria-label` 明确“深色模式/浅色模式”；写入 `atlas-theme`，首次访问跟随 `prefers-color-scheme`；`index.html` 内联脚本在首屏前设置主题，无闪烁。
- 视觉修正：登录页根容器改为纵向排列，语言切换从卡片右侧移到卡片下方；AntD 预设 Tag 在深色下统一提亮（`#d3adf7` 等），修复 3.38:1。
- 验证：
  - `npm run build` 通过（tsc -b + vite build）。
  - `npm test`：77 个文件通过、1 个 bench 跳过；1039 passed、2 skipped（新增 `theme.test.ts` 4 例）。
  - `npm run lint`：0 warnings / 0 errors。
  - Playwright 1280×900：登录页切换后 `data-theme=dark`、`localStorage=dark`；登录后导航按钮 `aria-label=浅色模式`；刷新后首帧即 dark；切回 light 后持久化为 `light`；无 pageerror。
  - axe WCAG 2A/2AA：深色 Dashboard 0 violations（修复前 `color-contrast` 2 节点）。
  - 截图：`/tmp/atlas-login-light.png`、`/tmp/atlas-login-dark.png`、`/tmp/atlas-dashboard-dark.png`、`/tmp/atlas-dashboard-light.png`。
- 提交：`feat(web): add dark theme with persisted toggle`。
