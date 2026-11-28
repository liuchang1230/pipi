/**
 * error-banner —— 浮层错误横幅只在「转录里没有同一段错误」时出现。
 *
 * 现场（2026-11-06）：400 invalid_request_error 同时出现在那一轮的消息里与输入框上方的
 * 半透明横幅里，读者看到两遍，且横幅固定遮挡。
 */
import { describe, expect, it } from "vitest";
import { shouldFloatError } from "../error-banner";

const E400 =
  '400: {"message":"The `reasoning_content` in the thinking mode must be passed back to the API.","type":"invalid_request_error"}';

describe("shouldFloatError", () => {
  it("没有错误 → 不挂横幅", () => {
    expect(shouldFloatError(undefined, [{}, {}])).toBe(false);
    expect(shouldFloatError("", [{}])).toBe(false);
  });

  it("同一段错误已在转录里 → 不重复挂（那是用户的投诉）", () => {
    expect(shouldFloatError(E400, [{ error: E400 }])).toBe(false);
    // 即便它不在最后一条、也不在挂载窗口里，只要流里有就不挂（浮层提供不了新信息）。
    expect(shouldFloatError(E400, [{ error: E400 }, {}, {}])).toBe(false);
  });

  it("转录里没有对应那一行 → 挂（发送被拒 / 连接断开 / 重试耗尽 / 压缩失败）", () => {
    expect(shouldFloatError(E400, [{}, {}])).toBe(true);
    expect(shouldFloatError(E400, [{ error: "另一段错误" }])).toBe(true);
    // 用户中断（interrupted）不是 error，不该压掉一条真失败
    expect(shouldFloatError(E400, [{ interrupted: true } as never])).toBe(true);
  });
});
