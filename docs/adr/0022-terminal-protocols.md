# ADR 0022 — 终端协议：OSC 52（远程剪贴板）与 OSC 7501（程序状态）

日期：2026-10-17 · 状态：已实施 · 关联：ADR 0007（捆绑 pi 与升级核对）、ADR 0009（不追最新）

## 背景

pi 1.1.0 / 1.2.0 各加了一条**只有终端配合才生效**的协议。pipi 的终端是 xterm.js
（本地、WSL、SSH 三路共用），不接就是静默失效——不是报错，是功能看起来不存在：

1. **OSC 52**（1.2.0，`PI_CLIPBOARD_OSC52=1`）：pi 在远端机器上跑时够不着本机剪贴板；
   设了这个变量它会把要复制的文本用 OSC 52 发给"终端"。xterm.js **默认忽略** OSC 52，
   所以升级前远程会话里的 `/copy` 与选中复制必然是断的。
2. **OSC 7501**（1.1.0，Program Status Protocol）：pi 用它报 idle/working/blocked/
   done/error。默认是"先问终端支不支持，支持才发"；终端不应答，pi 就一声不响。
   而终端标签里的 pi 对 app 完全不可见（只有 pty 里的字节），这条协议是零成本的信息源。

## 决策

### 1. 两个变量都进 `piEnv()` / `piShellPrefix()`，不散落在 spawn 点

`src/main/pi-env.ts` 是"app 告诉 pi 的每一件事"的唯一出口（本地 pty、本地 RPC 子进程、
SDK worker、WSL 与 SSH 的命令前缀）。新变量只许加在这里：加在别处等于"某条路径上静默
不生效"。`approval-gate.test.ts` 的注入完整性扫描继续兜底（谁绕开 combiner，谁红）。

- `PI_CLIPBOARD_OSC52=1`：无条件开。pi 仍先写它自己的本地剪贴板，OSC 52 只是多一条通道；
  终端不认就被忽略，而我们的终端认。
- `PI_PROGRAM_STATUS=1`：用协议自带的覆盖，而不是应答支持探测。**实测**（1.3.0，node-pty
  里真起一个 pi，按协议回了完整的 `OSC 7501;?` 应答）：pi 仍不发报告；改覆盖后
  idle/working/done 三态立刻照常上报。探测应答的处理器仍保留在 TerminalPane 里——协议上
  是对的，pi 修好握手后自动可用。

### 2. 解析在渲染层、纯函数、可单测

`src/renderer/src/terminal-protocol.ts` 只做解析（无 DOM、无 IPC），因为协议的坑全在边界：
base64 与 padding、控制字符、`msg`/`title` 的长度上限、malformed pair、未知 state、
`id` 语法。副作用在 `TerminalPane`：

- OSC 52 → `window.api.clipboard.writeText`（走 main 的 `clipboard` 模块，因为渲染进程的
  `navigator.clipboard` 要求文档聚焦，而"用户正看着别的标签"是常态）。
- OSC 7501 → `useTabsStore.programStatus[tabId]` → 标签上的一个小圆点（tooltip 带 msg）。

### 3. 生命周按协议来

- `working`/`blocked`/`idle` 在 pty 进程退出时清掉；`done`/`error` 故意留着。
- 用户**回到那个标签**就是协议说的"看过了"时刻 → 这时才清 `done`/`error`。
- 状态按标签存、随标签关闭删除；`setTabs` 顺带丢弃已不存在标签的记录（防泄漏）。

## 安全边界（协议正文要求，写在这里防止后人放宽）

- **OSC 52 的读请求（`c;?`）一律不回。** 回了就等于让远端程序读用户的剪贴板；
  我们只写不读。单条限长 1 MB，main 侧再兜 200 KB。
- **OSC 7501 的 `msg`/`title` 不当标记渲染**，解码后含控制字符就整条丢弃（协议规定），
  UI 只把它放进 tooltip 的纯文本。
- 支持应答里不含任何来自报告的内容（协议明确要求）。

## 验证

- `terminal-protocol.test.ts`：20 例（52 的读请求/空/坏 base64/超长；7501 的 query、
  working/blocked/done/clear、未知 state、malformed pair、控制字符、长度上限、id 语法、
  重复 key、应答形状）。
- 端到端（真 pi 1.3.0 in node-pty，用 app 的 env）：`idle` → `working` → `done` 三条报告
  全部被**我们的解析器**接受，0 条被丢弃。
- `approval-gate.test.ts` 新增两个变量的注入断言（含 WSL/SSH 前缀形式）。

## 后果

- 远程 `/copy`、选中复制、`nvim`/`tmux` 的 OSC 52 现在能落到用户剪贴板。
- 终端标签有了工作状态（运行中/等待授权/已完成/失败），本地与远程同源。
- 代价：`PI_PROGRAM_STATUS=1` 跳过握手——如果将来上游改了报告语法，我们不再有"终端
  不支持"这个天然保险，只能靠解析器的丢弃逻辑（已按协议做严格校验）。
