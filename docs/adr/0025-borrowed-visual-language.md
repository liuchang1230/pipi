# ADR 0025：借 percho 的三条视觉语言（hairline / 边缘淡出 / 状态扫光）+ 空态构造稿

Status: **accepted**（2026-10-19）。用户要求「参考 [percho](https://github.com/Jaxton07/percho) 优化外观」。percho 与我们是同一个引擎（`@earendil-works/pi-coding-agent`）的两个 GUI，但它走 Tailwind 4 + 语义 token 体系，我们走 `shared/theme-tokens.ts` 生成 CSS 变量 + 手写 `styles.css`。**不移植框架、不搬组件树**，只把它的视觉语言里三条与框架无关的规矩拿过来，再给空会话一张字标。

## 动机

我们的 chrome 层次全压在一句 `border-bottom: 1px solid var(--border)` 上：聊天头、输入栏、预览头都是硬线；滚动容器是硬裁切（长转录顶部被切掉半行字，看着像「上面还有东西但被挡住了」）；工作状态是一个旋转的圆圈（只说「在忙」，不说「在往前走」）；空会话只有一行灰色提示（`.chat-placeholder`），第一印象像没加载完。

percho 的 `docs/ui.md` 把这套语言写成了规矩（「浮层/卡片无边框」「非必要不画结构分隔线」「滚动边界使用 `.edge-fade`」「状态只用一枚着色 glyph」），实现落在 `packages/desktop/src/renderer/src/styles/globals.css`（`.edge-fade` / `.fade-rule` / `.shimmer-sweep`）与 `lib/use-edge-fade.ts`、`components/chat/WordmarkConstruct.tsx`。这些做法与我们的 token 体系**不冲突**，因为它们的输入只有「文本色 + 语义 token + 一个滚动容器」。

## 决策

1. **hairline 取代硬分隔线。** `.chat-header` / `.chat-input-wrap` / `.viewer-header` 的 `border` 换成 `::before/::after` 一条**中段实、两头渐隐**的 1px（`--hairline` = `color-mix(in srgb, var(--text) 15%, transparent)`）。规则写在 `styles.css` 末尾的「视觉语言」区块，靠源码顺序覆盖旧声明——不删旧规则，任何一条想回退只删对应覆盖行。
2. **边缘淡出只淡化「真的还有一边」的那一侧。** 新模块 `src/renderer/src/panes/edge-fade.ts`：纯判定 `edgeFadeFor(几何, edges, slop)` + 接线 `useEdgeFade(ref, edges, contentVersion)`。三条硬契约：**只读容器只写 `data-*`**（滚动期间零 React 渲染）、**不拦滚动不改 scrollTop**（`transcript-viewport` 对 scrollTop 的所有权是 2026-10-14 定的，见 ADR 0017）、**不溢出的容器不挂属性**（否则整段内容被一起糊掉）。聊天流只淡**上沿**：下沿贴着输入框，在那里淡出会压暗读者正在读的最后一行。
3. **工作中状态行 = 一枚着色圆点 + 文字扫光。** `.chat-turn-spinner` 的转圈删除，改用 `.chat-turn-dot`（accent 点，`busy-pulse`）+ `.sweep-text`（`background-clip: text` 的光带，行程 200% → -100%，无缝循环）。扫光只扫文字本身，背景不动；`prefers-reduced-motion` 下退回实心文字。
4. **空态 = 构造稿字标（`components/ChatHero.tsx`）。** 空心描边「pipi」+ cap/x-height/base/desc 规线 + φ 圆 + 规线标注，颜色全走 `--text` / `--text-dim` / `--accent`，深浅主题各自成立。它**绝对定位**在 `.chat-pane-transcript` 上、`pointer-events: none`，输入框与滚动区一个字都不动 —— percho 的做法是把 Composer 搬到页面中央，那会碰我们的贴底跟随，不值得为一个空态去赌。几何不是凭感觉写的：字面宽 176px 是 headless Chrome 量 `getBBox()` 得到的，cap 带取 196px（两侧各 10px）。

## 后果

- 视觉层次不再靠「到处都是框线」：分隔线弱下去以后，卡片/浮层的 `--shadow-soft` / `--shadow-pop` 才真正承担层次。
- 空态从「一行说明」变成一张能认出来的稿子；空态提示文案仍是 `EMPTY_TRANSCRIPT_HINT` 那条真话（`chat-transcript-wait.ts`），只是换了容器。
- **代价与已知边界**：
  - `mask-image` 会让滚动容器多一个合成层；我们的转录按「挂载预算」最多挂 60 条，但**远距离滚动的帧率没有真机测过**（percho 同款用法，风险可接受，出问题就把 `.edge-fade` 从 `.chat-scroll` 上摘掉——它是独立类，摘掉即回退）。
  - 只借了**语言**，没借**结构**：不引入 Tailwind、不改 token 命名、不做 i18n、不搬 UI 插件/桌宠、不搬按回合 diff 芯片（我们的右栏 `ChangesView` 已经是同类东西）。这些是各自独立的产品决策，要做得单独立项。
  - 空态字标是按「系统字体 + 内置 Inter」排的：非 macOS 平台字形由 Inter/Segoe 兜底，构造线与字框对齐、但不会完美贴住字形轮廓（percho 的 `WordmarkConstruct` 有同样的注记）。
- 回归：`panes/__tests__/edge-fade.test.ts`（9 例：不溢出 / 中间 / 贴顶 / 贴底 / 亚像素残量 / `edges` 单侧 / `syncEdgeFade` 写属性、删属性、内容缩回）。`npm run typecheck`、`npm test`（1905 passed）、`npm run build` 全绿。

## 补记（2026-10-20）：全量 token 换皮

第一刀只动了三条视觉规矩，用户当场反馈「没看出区别」——判断是对的：hairline／扫光／空态都是**局部**改动，而眼睛第一眼读的是**配色与字号**。于是把 percho 的设计 token 整体搬进 `shared/theme-tokens.ts`（`styles.css` 的颜色全部由它生成，所以换 token 就是全 app 换皮）。

| 概念 | 我们旧值（macOS 系统色板） | 现在（percho） |
|---|---|---|
| canvas / `--bg` | light `#f2f2f7`，dark `#1c1c1e` | light `#ffffff`，dark `#17171a` |
| surface / `--bg-panel` | `#ffffff` / `#242426` | `#ffffff` / `#212126` |
| 强调色 / `--accent` | 系统蓝 `#0071e3` / `#0a84ff` | 紫 `#7c3aed` / `#8b5cf6` |
| 用户气泡 / `--bubble` | 强调色 16% 透明 + 边框 | 中性 `#f0f0f2` / `#38383f`，无边框 |
| 文本三阶 | `--text` / `--text-dim`（两阶） | 再加 `--ink-2` / `--ink-faint` / `--ink-working` |
| 阴影 | soft `0 1px 2px`；pop 黑投影 + 白描边环 | soft `0 0 14px -2px`；pop `0 4px 16px`；dialog `0 12px 40px` |
| hover | 半透明黑/白叠层 | 实心锌灰（`#f4f4f5` / `#2b2b31`） |
| 圆角 `--radius-xl` | 14px | 16px |
| 内容层 | 复用 `--bg-input` / `--border` | 新增 `--markdown-*`、`--scrollbar-*`、`--rule`、`--lg-*` |

配套的组件层改动（都是「换 token 后必须跟着改」的部分，不是重新设计）：

1. **markdown**：标题去掉下划线；引用改中性竖线（不再用强调色）；行内 code 与代码块走 `--markdown-code-*`，代码块**无边框 + `--shadow-soft`**；链接改成「带颜色的下划线」（`--markdown-link-decoration`），hover 换色。
2. **用户气泡**：中性底 + `--radius-xl`／右下 `--radius-md` + `shadow-soft`，不再有边框。
3. **结构性分隔线**：侧栏／主区／diff 列表的 `border-right`、标签栏与侧栏头的 `border-bottom` 全部换成 hairline（1px 渐变条纹，两端渐隐）。用 background-image 而不是伪元素——这些容器里有绝对定位子元素，加 `position: relative` 会换掉它们的定位祖先。
4. **输入框**：`surface` 底 + **0.5px** 边框 + `--shadow-soft` + 20px 圆角（percho 的 `rounded-[20px] border-[0.5px] bg-surface shadow-soft`），焦点只把边框抬到 `--border-strong` 并加一圈 12% 强调色。
5. **语义色收编**：diff 的绿/红（原来写死 GitHub 色 `#3fb950` / `#f85149` / `#4ade80` / `#f87171`）与「✓ 已完成」的 `#4caf72` 统一走 `--success` / `--danger`；对话框用 `--shadow-dialog` 且去掉边框。

**故意不跟 percho 的一处：字号。** percho 的 markdown 正文是 15px／行高 1.75，用户气泡也是 15px；我们在 2026-10-17 已按用户反馈把聊天正文从 14px 收到 13.5px（「偏大」）。同一件事三天内反转两次不对，所以**保持 13.5px**，只换颜色与层级。要跟随 percho 只需改 `DESIGN_SCALE.font.chat` 与 `.chat-bubble.user` 的字号，一处两行。

对比度自查（WCAG，`node` 现场算，不是估的）：正文 14.4:1（dark）/ 17.7:1（light）；`--text-dim` 6.4:1 / 4.8:1；用户气泡内文字 9.3:1 / 15.6:1。偏低的两个：dark 强调色 4.22:1、light `--ink-faint` 2.56:1（percho 用它做 11px 元信息，本仓库目前只在需要「更弱一档」时才会用到）；light 的 `--success` 3.77:1 用在 12px 状态字上——三者都是 percho 的原值，若要全部过 4.5:1 就得偏离它的设计，留作显式取舍。

## 补记（2026-10-20）：去掉 Windows/Linux 的原生菜单栏

用户：「软件上方的『项目』『编辑』『视图』『窗口』『帮助』这些按钮感觉不需要」。那是 Electron 的应用菜单，在 Windows/Linux 上**永远占窗口顶部一整行**，而里面每一个动作在界面里都有入口（侧边栏的「打开项目 / 连接远程」、标签栏的「新建会话」、预览面板的开关、主题按钮、`/settings` 与模型配置对话框）。

- **非 macOS**：`Menu.setApplicationMenu(null)`，不做菜单栏（与 percho 同一选择：`if (process.platform !== "darwin") Menu.setApplicationMenu(null)`）。
- **macOS 保留**：菜单在系统顶栏、不占窗口高度，而且是 Cmd+C/V/Q 与「退出/关于」的平台载体，删掉会破坏苹果平台惯例。
- **快捷键不丢**：菜单原本是这些键的唯一载体，所以把「按键 → 工作台命令」抽成纯函数 `src/main/workbench-accelerators.ts` 的 `workbenchActionFor`，由主进程用**本窗口的** `webContents.on("before-input-event")` 兑现（不是系统级全局快捷键）。接管的是原菜单里的全部组合：`Ctrl+O / Ctrl+Shift+O / Ctrl+N / Ctrl+W / Ctrl+Shift+P / Ctrl+Shift+L / Ctrl+, / Ctrl+/`，外加 `F11` 切换全屏。
- **刻意不接管**：无修饰键的键、`Ctrl+C/V/X/A/Z`（Chromium 自己在输入框与页面上处理，菜单里那些 `role:*` 只是「能从菜单点到的同一动作」）、`Ctrl+R`（生产里刷新会丢掉聊天状态，菜单原本也没有这一项）。
- 守护：`src/main/__tests__/workbench-accelerators.test.ts`（6 例：原菜单快捷键全在、`Shift` 不串档、编辑动作放行、打字/刷新放行、带 `Alt` 不接管、macOS 的 ⌘ 与 Ctrl 等价）。
