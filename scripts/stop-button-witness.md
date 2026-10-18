# 停止按钮消失 — 真机取证指引（已装好探针，等真实复现）

## 现状
- 用户症状：agent 正在回复（消息在动），输入框右侧的「■ 停止」按钮有时不在。
- 按钮是 `isStreaming` 的纯渲染（`{isStreaming && <button className="chat-btn stop">}`），
  所以症状 = store 的 `isStreaming` 在回合中途变 false，或从未变 true。
- 端到端探针（WSL 真链路、120/400/600 行长输出、steer 追发）**未能复现**：
  按钮覆盖完整输出窗口。异常必在真实环境的某个未覆盖维度。

## 已装的探针（chatStore.ts，标记 `[stop-btn]`，清理时 grep 这个前缀）
在 `isStreaming` 的每个关键写点与丢弃点留痕，写入 `%APPDATA%/pipi/pipi-debug.log`：
- `agent_start` — 流式开始（按钮出现）
- `settled liveStreamingMsgs=N liveId=… turn=…` — **关键行**：settle 时如果还有
  streaming 气泡（liveStreamingMsgs>0），说明消息还会继续动而没有按钮 = 用户症状的机制
- `message_end DROPPED owner=…` — 结束帧匹配不到气泡被丢弃（气泡卡在 streaming）
- `rpc_reconnecting wasStreaming=…` — 掉线重连窗口
- `exited code=… wasStreaming=…` — 进程退出
- `retainTabs DROPPED tab=… wasStreaming=…` — tabs:update 把活 tab 的聊天状态删了

## 用户操作
正常使用 app（重点是远程 SSH 会话），一旦看到「消息在动但没按钮」：
1. 不用关 app，继续记下当时的会话/标签。
2. 之后把日志段发给助手：
   `grep -E "stop-btn|rpc-send.*abort" %APPDATA%/pipi/pipi-debug.log | tail -50`

## 判读表
| 日志形状 | 结论 |
| --- | --- |
| `settled … liveStreamingMsgs>0` | pi 在回合中途发了 agent_settled（远端 pi 版本/扩展行为差异）|
| `message_end DROPPED` 且此后无 agent_start | 结束帧丢失，气泡永远 streaming |
| `retainTabs DROPPED … wasStreaming=true` | tabs:update 竞态删了活 tab 状态（渲染层）|
| `rpc_reconnecting … wasStreaming=true` | SSH 瞬断被静默重连 |
| 以上都没有，但症状仍在 | 下探渲染层订阅断档（onRpcEvent off 后未重挂）|
