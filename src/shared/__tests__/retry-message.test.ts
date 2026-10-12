import { describe, expect, it } from "vitest";
import { retryBannerText } from "../retry-message";

describe("retry banner copy", () => {
  it("leads with what is happening, not with 模型错误", () => {
    const text = retryBannerText({ attempt: 2, maxAttempts: 3, errorMessage: "terminated" });
    // The user's report: 「模型错误：terminated — 正在重试 2/3（退避等待）」.
    // A retry is not a model error and blaming the model sent them chasing the
    // wrong thing (they went and deleted conversation history to shrink it).
    expect(text).not.toContain("模型错误");
    expect(text).toContain("正在自动重试 2/3");
    // The raw transport word stays, as a reason — it is what a maintainer greps.
    expect(text).toContain("terminated");
    // …and the user is told they do not have to do anything.
    expect(text).toContain("无需操作");
  });

  it("falls back to a readable reason when the upstream said nothing", () => {
    expect(retryBannerText({ attempt: 1, maxAttempts: 3, errorMessage: "  " })).toContain("网络或上游服务暂时不可用");
  });
});
