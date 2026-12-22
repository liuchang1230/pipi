// 能力体检的纯逻辑：报表折叠（2026-12-06 收窄后只折叠模型/搜索两行事实）。
// 这里钉住的都是「报表不许说谎」的几条："读不到"不是"缺失"、
// 报表说"在/不在"而不说"有新版"（ADR 0009）。
import { describe, expect, it } from "vitest";
import { buildCapabilityReport, capabilityLine, type CapabilityFacts } from "../capabilities";

describe("buildCapabilityReport", () => {
  const healthy = (over: Partial<CapabilityFacts>) => ({
    target: { kind: "local", label: "/home/u/.pi/agent" },
    models: { count: 3 },
    search: { configured: true, provider: "anysearch" },
    now: 1_700_000_000_000,
    ...over,
  });

  it("says OK for a fully capable target", () => {
    const report = buildCapabilityReport(healthy({}));
    expect(report.items.map((i) => i.status)).toEqual(["ok", "ok", "ok"]);
    expect(report.items.map((i) => i.id)).toEqual(["target", "models", "search"]);
    expect(report.items.find((i) => i.id === "models")!.detail).toContain("3 个模型");
  });

  it("gives the model row an actionable fix", () => {
    const report = buildCapabilityReport(healthy({ models: { count: 0, problem: "读取不到模型配置：models.json 还没有生成" } }));
    const models = report.items.find((i) => i.id === "models")!;
    expect(models.status).toBe("fail");
    expect(models.fix).toBe("open-models");
    expect(models.hint).toContain("DeepSeek");
  });

  it("treats an unconfigured search key as a warning with a fix, not a failure", () => {
    const report = buildCapabilityReport(healthy({ search: { configured: false, problem: "web-search.json 还没有生成" } }));
    const search = report.items.find((i) => i.id === "search")!;
    expect(search.status).toBe("warn");
    expect(search.fix).toBe("open-search");
    expect(search.hint).toContain("AnySearch");
  });

  it("summarizes the healthy facts in one line (the dialog shows only this when nothing is wrong)", () => {
    const report = buildCapabilityReport(healthy({}));
    expect(report.summary).toContain("3 个模型");
    expect(report.summary).toContain("联网搜索已配置");
  });

  it("does not warn about a missing web-search.json (keyless AnySearch is the default)", () => {
    const report = buildCapabilityReport(healthy({ search: { configured: false, present: false } }));
    const search = report.items.find((i) => i.id === "search")!;
    expect(search.status).toBe("ok");
    expect(search.detail).toContain("免 Key");
    expect(search.fix).toBeUndefined();
  });

  it("marks unchecked rows as unknown instead of red", () => {
    const report = buildCapabilityReport(healthy({ models: null, search: null }));
    expect(report.items.find((i) => i.id === "models")!.status).toBe("unknown");
    expect(report.items.find((i) => i.id === "search")!.status).toBe("unknown");
  });

  it("falls back to a non-empty summary when nothing is checkable", () => {
    const report = buildCapabilityReport(healthy({ models: null, search: null }));
    expect(report.summary).not.toBe("");
  });

  it("renders a copyable plain-text summary", () => {
    const text = capabilityLine(buildCapabilityReport(healthy({})));
    expect(text).toContain("OK");
    expect(text).toContain("模型配置");
    expect(text).toContain("会话目标");
  });
});
