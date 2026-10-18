import { describe, expect, it } from "vitest";
import { modelLabel, modelTooltip } from "../model-label";

describe("model display identity", () => {
  it("distinguishes the two rightcode models sharing the gpt-5.5 alias", () => {
    expect(modelLabel({ id: "gpt-6-sol", name: "gpt-5.5" })).toBe("gpt-6-sol");
    expect(modelLabel({ id: "gpt-6.1-sol", name: "gpt-5.5" })).toBe("gpt-6.1-sol");
  });
  it("does not repeat a name identical to the id", () => {
    expect(modelLabel({ id: "gpt-6-astra", name: "gpt-6-astra" })).toBe("gpt-6-astra");
  });
  it("handles absent, empty and whitespace-only names", () => {
    expect(modelLabel({ id: "gpt-6-sol" })).toBe("gpt-6-sol");
    expect(modelLabel({ id: "gpt-6-sol", name: "  " })).toBe("gpt-6-sol");
    expect(modelLabel({ name: "legacy" })).toBe("legacy");
    expect(modelLabel({})).toBe("模型");
  });
  it("identifies the actual provider and id in the tooltip", () => {
    expect(modelTooltip({ provider: "rightcode", id: "gpt-6.1-sol", name: "gpt-5.5" }))
      .toBe("gpt-6.1-sol\n实际模型：rightcode/gpt-6.1-sol");
  });
});
