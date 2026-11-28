/**
 * session-model —— 「这个会话现在用哪个模型」从会话文件里读（最后一条赢）。
 *
 * 这些用例钉住的是模型芯片的**早期填充**：改前它只等 `get_state`（真机 2.16s / 4.58s
 * 的「模型 ▾」），而文件里本来就有 `model_change`。
 */
import { describe, expect, it } from "vitest";
import { sessionModelFromTailText, sessionModelOf } from "../session-model";

const line = (o: unknown) => JSON.stringify(o);
const mc = (provider: string, modelId: string) => ({ type: "model_change", id: `mc-${modelId}`, provider, modelId });
const asst = (model: string, provider?: string) => ({
  type: "message",
  message: { role: "assistant", content: "ok", model, ...(provider ? { provider } : {}) },
});

describe("sessionModelOf", () => {
  it("真实文件形状：model_change 之后跟着用它跑的消息 → 两者一致", () => {
    expect(
      sessionModelOf([
        { type: "session", id: "s" },
        mc("crscu", "glm-5.3-flash"),
        asst("glm-5.3-flash", "crscu"),
        mc("crscu", "deepseek-flash"),
        asst("deepseek-flash", "crscu"),
      ]),
    ).toEqual({ provider: "crscu", modelId: "deepseek-flash" });
  });

  it("刚切了模型还没发消息：以那条 model_change 为准", () => {
    expect(
      sessionModelOf([mc("crscu", "glm-5.3-flash"), asst("glm-5.3-flash", "crscu"), mc("crscu", "deepseek-v4-pro")]),
    ).toEqual({ provider: "crscu", modelId: "deepseek-v4-pro" });
  });

  it("没有 model_change 时退回最后一条 assistant 消息", () => {
    expect(sessionModelOf([asst("glm-5.3-flash", "crscu"), asst("deepseek-v4-pro", "crscu")])).toEqual({
      provider: "crscu",
      modelId: "deepseek-v4-pro",
    });
  });

  it("assistant 不带 provider 时只给 modelId（不编一个 provider）", () => {
    expect(sessionModelOf([asst("gpt-x")])).toEqual({ modelId: "gpt-x" });
  });

  it("坏条目跳过、继续往前找（半截写入不该让答案变空）", () => {
    expect(
      sessionModelOf([
        mc("crscu", "glm-5.3-flash"),
        { type: "model_change" }, // 缺 modelId
        { type: "message", message: { role: "assistant" } }, // 缺 model
        null,
        "garbage",
      ]),
    ).toEqual({ provider: "crscu", modelId: "glm-5.3-flash" });
  });

  it("什么都没有 → null（芯片保持占位，不猜）", () => {
    expect(sessionModelOf([{ type: "session", id: "s" }])).toBeNull();
    expect(sessionModelOf([])).toBeNull();
  });
});

describe("sessionModelFromTailText（尾部窗口）", () => {
  it("第一行是半行（从中间切开）也照样读到最后一条 model_change", () => {
    const text = ['{"type":"message","id":"trunc', line(mc("crscu", "glm-5.3-flash")), line(mc("crscu", "deepseek-flash")), ""].join("\n");
    expect(sessionModelFromTailText(text)).toEqual({ provider: "crscu", modelId: "deepseek-flash" });
  });

  it("空文本 / 只有半行 → null", () => {
    expect(sessionModelFromTailText("")).toBeNull();
    expect(sessionModelFromTailText('{"type":"message","id":"trunc')).toBeNull();
  });
});
