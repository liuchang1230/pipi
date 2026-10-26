// The label expression shared by main (tab titles, remote list sync) and the
// renderer (sidebar rows). One definition is the point: the same session must
// read the same on both sides (docs/diagnosis/2026-10-20.md).
import { describe, it, expect } from "vitest";
import { sessionLabelOf } from "../session-label";

describe("sessionLabelOf", () => {
  it("prefers the renamed name over the first message", () => {
    expect(sessionLabelOf({ name: "大型机械检测", firstMessage: "使用rfdetr…" })).toBe("大型机械检测");
  });

  it("falls back to the first user message", () => {
    expect(sessionLabelOf({ name: null, firstMessage: "  使用rfdetr  " })).toBe("使用rfdetr");
  });

  it("has no label when both are empty", () => {
    expect(sessionLabelOf({ name: "  ", firstMessage: "" })).toBeNull();
    expect(sessionLabelOf(undefined)).toBeNull();
  });

  it("keeps a label to 40 characters", () => {
    expect(sessionLabelOf({ name: "x".repeat(60) })).toHaveLength(40);
  });
});
