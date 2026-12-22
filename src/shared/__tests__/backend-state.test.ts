import { describe, expect, it } from "vitest";
import { decodeBackendState, type BackendState } from "../backend-state";

/**
 * 两个生产端的真实 wire 形状（fixture 就是契约样本）：
 * - SDK worker（src/main/chat-backend/sdk-worker.ts get_state case）：13 字段全量。
 * - pi --mode rpc（rpc-session.ts probeState 消费的原始返回）：4 字段。
 * 字段名与线上一字不差；改名 = 这里先红。
 */

const sdkWire = {
  model: { id: "deepseek-chat", name: "DeepSeek Chat", provider: "deepseek" },
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "one-at-a-time",
  followUpMode: "interrupt",
  sessionFile: "C:\\tmp\\a--b--c--x--y--z--demo--abc123--2026-12-05.jsonl",
  sessionId: "abc123",
  sessionName: "demo",
  autoCompactionEnabled: true,
  messageCount: 108,
  pendingMessageCount: 0,
  modelFallbackMessage: null,
};

const rpcWire = {
  sessionFile: "/home/u/.pi/agent/sessions/--demo--abc123--2026-12-05.jsonl",
  sessionName: "demo",
  thinkingLevel: null,
  model: { id: "kimi-k2", name: "Kimi K2", provider: "moonshot" },
};

describe("decodeBackendState", () => {
  it("SDK worker 13 字段全量解码，字段名与线上一字不差", () => {
    const s = decodeBackendState(sdkWire)!;
    expect(s).toEqual<BackendState>({
      model: { id: "deepseek-chat", name: "DeepSeek Chat", provider: "deepseek" },
      thinkingLevel: "high",
      sessionFile: "C:\\tmp\\a--b--c--x--y--z--demo--abc123--2026-12-05.jsonl",
      sessionName: "demo",
      steeringMode: "one-at-a-time",
      followUpMode: "interrupt",
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      sessionId: "abc123",
      messageCount: 108,
      pendingMessageCount: 0,
      modelFallbackMessage: null,
    });
  });

  it("pi 原生 4 字段：SDK 专属成员缺席（undefined），不伪造值", () => {
    const s = decodeBackendState(rpcWire)!;
    expect(s.model).toEqual({ id: "kimi-k2", name: "Kimi K2", provider: "moonshot" });
    expect(s.thinkingLevel).toBeNull();
    expect(s.sessionFile).toBe("/home/u/.pi/agent/sessions/--demo--abc123--2026-12-05.jsonl");
    expect(s.sessionName).toBe("demo");
    expect(s.steeringMode).toBeUndefined();
    expect(s.followUpMode).toBeUndefined();
    expect(s.isStreaming).toBeUndefined();
    expect(s.isCompacting).toBeUndefined();
    expect(s.autoCompactionEnabled).toBeUndefined();
    expect(s.sessionId).toBeUndefined();
    expect(s.messageCount).toBeUndefined();
    expect(s.pendingMessageCount).toBeUndefined();
    expect(s.modelFallbackMessage).toBeUndefined();
  });

  it("宽容解码：字段类型不对就当它不存在，缺失 ≠ 出错", () => {
    const s = decodeBackendState({
      sessionFile: 42,
      sessionName: "",
      model: "deepseek-chat",
      messageCount: "108",
      thinkingLevel: 5,
      autoCompactionEnabled: "yes",
      steeringMode: null,
      modelFallbackMessage: 0,
    })!;
    expect(s.sessionFile).toBeUndefined();
    expect(s.sessionName).toBeUndefined();
    expect(s.model).toBeUndefined();
    expect(s.messageCount).toBeUndefined();
    expect(s.thinkingLevel).toBeUndefined();
    expect(s.autoCompactionEnabled).toBeUndefined();
    expect(s.steeringMode).toBeUndefined();
    expect(s.modelFallbackMessage).toBeUndefined();
  });

  it("model 显式 null 保留为 null（「当前没有模型」是合法信息）", () => {
    expect(decodeBackendState({ model: null })!.model).toBeNull();
    // model 为空对象保留为对象（与 pi-events state_ready 分支同构）
    expect(decodeBackendState({ model: {} })!.model).toEqual({});
  });

  it("非 record 回执返回 null；空 record 返回全缺席 state（调用方守卫过滤）", () => {
    expect(decodeBackendState(undefined)).toBeNull();
    expect(decodeBackendState(null)).toBeNull();
    expect(decodeBackendState("garbage")).toBeNull();
    expect(decodeBackendState(42)).toBeNull();
    expect(decodeBackendState([1, 2])).toBeNull();
    expect(decodeBackendState({})).toEqual<BackendState>({});
  });

  it("parity：两个生产端经 decode 后，probeState 转发到 state_ready 的三个字段与 ChatPane 消费的成员同源", () => {
    const fromSdk = decodeBackendState(sdkWire)!;
    const fromRpc = decodeBackendState(rpcWire)!;
    // probeState 只读这三个 + sessionFile；对两个后端都必须存在同名字段。
    for (const s of [fromSdk, fromRpc]) {
      expect(s).toHaveProperty("sessionFile");
      expect(s).toHaveProperty("sessionName");
      expect("model" in s).toBe(true);
      expect("thinkingLevel" in s).toBe(true);
    }
    // ChatPane 准入谓词读取的五个成员在 SDK 形状上全部有定义。
    expect(fromSdk.model).toBeTruthy();
    expect(fromSdk.steeringMode).toBeDefined();
    expect(fromSdk.followUpMode).toBeDefined();
    expect(fromSdk.autoCompactionEnabled).toBeDefined();
  });
});
