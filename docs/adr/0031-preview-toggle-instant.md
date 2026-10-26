# ADR 0031：预览面板的收起/展开是瞬时动作，收起时跳过内容布局

Status: **accepted**（2026-10-21）。修用户报告「打开和关闭右侧文件预览，卡顿严重」。

## 动机

`.viewer` 上有两件互相叠加的代价：

1. **宽度过渡**：`style={{ transition: "width 160ms ease" }}`（2026-08 为「终端出现一两帧
   拉伸」加的）。宽度参与 flex 布局，那 160ms 里中间面板每帧变宽，预览正文在 10 个中间
   宽度上各折行一次；如果中间面板是 xterm，每帧还会 `fit()` + 通知 pty 重画。
2. **收起后仍排布内容**：`.viewer.collapsed` 只是 `width: 0`，文件正文仍在 0 宽下逐字
   折行 —— 一份几千行的文件要几百毫秒。

实测（`scripts/diagnose-viewer-toggle.mjs`，4000 行正文，同一构建上 A/B）：

| 条件 | 收起 | 展开 |
|---|---|---|
| 旧收起 + 旧过渡（≈修前） | 534ms | 132ms |
| 旧收起 + 瞬时 | 618ms | 69ms |
| 新收起 + 旧过渡 | 14ms | 590ms |
| **新收起 + 瞬时（修后）** | **8ms** | **7–14ms** |

## 决策

1. **去掉宽度过渡**：切换是一次布局。原本它想消除的「终端拉伸」由中间面板自己的
   `ResizeObserver`（`TerminalPane.tsx:256-270`）在几何稳定后 fit 一次负责；预览面板里
   那个 180ms 后补发 `window.resize` 的 effect 因此也删掉了（那是给动画配的）。
2. **收起时 `content-visibility: hidden`**：跳过内容的 layout/paint，React 状态与 DOM
   都保留（展开不会重新读取文件）。展开仍是**一次**全量布局（4000 行 ≈ 10ms）。
3. 顺手删掉 `.viewer` 上的 `will-change: width`：`width` 不可合成为动画，这个提示只换来
   一个常驻图层的显存。

## 后果

- 两个方向都落在半帧内（8–14ms），冷启动首轮 83ms 是首次布局本身。
- 代价：收起/展开不再有滑动动效。这是有意的取舍 —— 动效若想保留，正确做法是把预览做成
  **覆盖层**（`transform` 滑入，中间面板宽度到最后才变），那会让中间内容在动画期间被盖住，
  且改动面大得多；用户报的是「卡顿」，不是「缺动效」。
- 回归回路：`scripts/diagnose-viewer-toggle.mjs`（`npm run diagnose:viewer-toggle`），
  旗标 `--with-transition` / `--old-collapse` 可在同一构建上重现修前的两个数字。
- 全量：`typecheck` ✅ ｜ `vitest --maxWorkers=50%` **1992 passed** ✅ ｜ `build` ✅。
