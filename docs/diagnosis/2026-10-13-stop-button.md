# 2026-10-13 §十六 — 停止按钮消失（agent 在回复，输入框右侧没有「■ 停止」）

症状：agent 正在回复（消息在动、工具在跑），输入框右侧的停止按钮有时不在。「大多数情况下有，但有时没有」。

## 状态：排查完成一半，插桩已上线，等真实复现取证

## 已确认的事实（读码 + 探针验证）

1. **按钮是 `isStreaming` 的纯渲染**：`ChatPane.tsx:2772` `{isStreaming && <button className="chat-btn stop">}`；
   输入框 placeholder 与 hint 同源。所以症状 = store 的 `isStreaming` 在回合中途翻 false（或
   `agent_start` 从未到达渲染层）。**消息还在动**说明 RPC 增量事件照常到达并渲染
   （`message_update` 渲染不依赖 isStreaming），只是「回合计数器」丢了。
2. 渲染层 `isStreaming` 的全部写点已穷举（chatStore.ts）：
   - `agent_start` → true（唯一置 true 点）
   - `agent_settled` / `rpc_reconnecting` / `markExited` → false
   - `initMessages` 保留原值（不翻）
   - `retainTabs` 会**整删**聊天状态 → `ensure()` 重建后 false。已核实 main 侧
     `emitTabs` 的成员变更与 rpc/sdk registry 增删同事件循环同步，排除误删活 tab。
   - `get_state` 的 `state_ready` 分支不碰 isStreaming。
3. pi 侧事件语义（本地 1.0.4 读码 + WSL 0.85.1 对照）：
   - `agent_settled` 只在 `_runAgentPrompt` 的 `finally` 发（回合真结束）；
   - 回合中途错误：`message_end(stopReason:error)` → `agent_end` → retry
     → `agent_start`（按钮重新出现），**不会中途 settle**；
   - 每次 `agent.continue()`（工具回合续跑）都重新 `agent_start`；
   - 0.85.1 缺 1.0.4 的 `_isEmittingAgentSettled` 再入保护，但 settle 仍是终态。
4. **端到端探针未复现**：`scripts/diagnose-stop-button.mjs`（WSL 真实 RPC 链路 + CDP
   断言 `.chat-btn.stop` DOM，250–400ms 采样 + MutationObserver 记转变），
   120/400/600 行长输出、steer 追发，按钮全程覆盖输出窗口。5 轮里的「RED」
   全部是采样器在最后一拍的判据误报（最后一帧增量与 settle 同帧落地），非产品缺陷。

## 未覆盖的真实环境变量（探针环境 vs 用户环境）

- 真实 SSH 链路（探针走 WSL）；多标签并发；真实模型的中途重试/断流（远程链路实测 3.3% 回合被上游掐断，见 §十四）；真实扩展负载；视图切换（chat ↔ 终端）时序。

## 已装的取证探针（本次唯一代码改动，`[stop-btn]` 前缀）

`chatStore.ts` 六个点留痕，进 `%APPDATA%/pipi/pipi-debug.log`：
- `agent_start tab=…` — 流式开始
- `settled … liveStreamingMsgs=N liveId=… turn=…` — **关键**：settle 时若
  liveStreamingMsgs>0，气泡还会继续动而没有按钮 = 症状的直接机制
- `message_end DROPPED …` — 结束帧匹配不到气泡（气泡永远 streaming）
- `rpc_reconnecting … wasStreaming=…` — SSH 瞬断静默重连
- `exited … wasStreaming=…` — 进程退出
- `retainTabs DROPPED … wasStreaming=…` — tabs:update 竞态

判读表与用户操作指引：`scripts/stop-button-witness.md`；
一键取证：`scripts/stop-button-evidence.cmd`。

## 工具产物

- `scripts/diagnose-stop-button.mjs` — 反馈回路（红线判据：按钮消失后 pi 仍在输出）；
  需 `npm run build` 后 `node scripts/diagnose-stop-button.mjs <轮数> <行数>`。
- `scripts/pi-midstream-error-probe.mjs` — pi 事件序列探针（假 SSE provider）。
- `docs/diagnosis/stop-button-trace.jsonl` — 探针采样原始数据（600 行压力轮）。

## 下一步

用户正常使用远程会话，症状出现后跑 `scripts/stop-button-evidence.cmd` 把日志段给助手，
按 witness 判读表定位。修完后按 §Phase 6 清理 `[stop-btn]`（grep 前缀即可全找到）。
