// 能力体检的纯逻辑：清单解析与报表折叠。
// 这里钉住的都是「报表不许说谎」的几条：坏清单不是空清单、"读不到"不是"缺失"、
// 报表说"在/不在"而不说"有新版"（ADR 0009）。
import { describe, expect, it } from "vitest";
import {
  buildCapabilityReport,
  CAPABILITY_INVENTORY_VERSION,
  capabilityLine,
  formatAge,
  missingCapabilityFamilies,
  parseInventory,
  summarizeSources,
  type CapabilityInventory,
  type CapabilityFacts,
  type CapabilityTool,
} from "../capabilities";

const tool = (name: string, source = "builtin"): CapabilityTool => ({ name, source });

const inventory = (over: Partial<CapabilityInventory> = {}): CapabilityInventory => ({
  v: CAPABILITY_INVENTORY_VERSION,
  at: 1_700_000_000_000,
  cwd: "/work/app",
  agentDir: "/home/u/.pi/agent",
  model: { id: "deepseek-v4", provider: "rightcode", contextWindow: 1_000_000 },
  tools: [tool("read"), tool("bash"), tool("subagent", "pi-subagents"), tool("web_search", "pi-web-access")],
  activeTools: ["read", "bash", "subagent", "web_search"],
  commands: [
    { name: "skill:code-review", source: "skill" },
    { name: "skill:diagnosing-bugs", source: "skill" },
    { name: "compact", source: "extension" },
  ],
  ...over,
});

describe("parseInventory", () => {
  it("keeps the facts the report reads", () => {
    const parsed = parseInventory(inventory())!;
    expect(parsed.tools.map((t) => t.name)).toEqual(["read", "bash", "subagent", "web_search"]);
    expect(parsed.activeTools).toHaveLength(4);
    expect(parsed.model).toEqual({ id: "deepseek-v4", provider: "rightcode", contextWindow: 1_000_000 });
    expect(parsed.commands.filter((c) => c.source === "skill")).toHaveLength(2);
  });

  it("rejects a different schema version instead of guessing", () => {
    expect(parseInventory({ ...inventory(), v: CAPABILITY_INVENTORY_VERSION + 1 })).toBeNull();
    expect(parseInventory({ ...inventory(), v: undefined })).toBeNull();
  });

  it("rejects shapes that would turn 'unreadable' into 'no tools'", () => {
    expect(parseInventory(null)).toBeNull();
    expect(parseInventory({ at: 1, v: CAPABILITY_INVENTORY_VERSION })).toBeNull();
    expect(parseInventory({ at: Number.NaN, v: CAPABILITY_INVENTORY_VERSION, tools: [] })).toBeNull();
    expect(parseInventory({ at: 1, v: CAPABILITY_INVENTORY_VERSION, tools: "nope" })).toBeNull();
  });

  it("skips malformed entries but keeps the good ones", () => {
    const parsed = parseInventory({
      at: 5,
      v: CAPABILITY_INVENTORY_VERSION,
      tools: [null, { name: "" }, { name: "read" }, { name: "x".repeat(400) }],
      activeTools: [1, "read"],
      commands: [{ nope: true }, { name: "skill:a", source: "skill" }],
    })!;
    expect(parsed.tools).toHaveLength(2);
    expect(parsed.tools[1].name.length).toBeLessThanOrEqual(120);
    expect(parsed.activeTools).toEqual(["read"]);
    expect(parsed.commands).toHaveLength(1);
  });
});

describe("helpers", () => {
  it("formats age in coarse buckets", () => {
    expect(formatAge(5_000)).toBe("刚刚");
    expect(formatAge(12 * 60_000)).toBe("12 分钟前");
    expect(formatAge(3 * 60 * 60_000)).toBe("3 小时前");
    expect(formatAge(50 * 60 * 60_000)).toBe("2 天前");
  });

  it("summarizes tool sources by count", () => {
    const tools = [tool("read"), tool("bash"), tool("subagent", "pi-subagents"), tool("task", "pi-subagents"), tool("web_search", "pi-web-access")];
    expect(summarizeSources(tools)).toContain("builtin 2");
    expect(summarizeSources(tools)).toContain("pi-subagents 2");
  });

  it("names the capability families that are missing", () => {
    expect(missingCapabilityFamilies([tool("read")])).toEqual(["委派（subagent）", "联网搜索/抓取"]);
    expect(missingCapabilityFamilies([tool("subagent"), tool("web_search")])).toEqual([]);
  });
});

describe("buildCapabilityReport", () => {
  const healthy = (over: Partial<CapabilityFacts>) => ({
    target: { kind: "local", label: "/home/u/.pi/agent" },
    inventory: inventory(),
    models: { count: 3 },
    search: { configured: true, provider: "anysearch" },
    now: 1_700_000_000_000 + 60_000,
    ...over,
  });

  it("says OK for a fully capable target", () => {
    const report = buildCapabilityReport(healthy({}));
    expect(report.items.map((i) => i.status)).toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
    expect(report.items.find((i) => i.id === "tools")!.detail).toContain("4 个工具");
    expect(report.items.find((i) => i.id === "skills")!.detail).toContain("2 个");
  });

  it("calls out a missing capability family by name", () => {
    const only = inventory({ tools: [tool("read"), tool("bash")], activeTools: ["read", "bash"] });
    const report = buildCapabilityReport(healthy({ inventory: only }));
    const tools = report.items.find((i) => i.id === "tools")!;
    expect(tools.status).toBe("warn");
    expect(tools.hint).toContain("委派（subagent）");
    expect(tools.hint).toContain("联网搜索/抓取");
  });

  it("distinguishes 'no inventory' from 'no tools'", () => {
    const report = buildCapabilityReport(healthy({ inventory: null, inventoryProblem: "pipi-capabilities.json 还没有生成" }));
    expect(report.items.find((i) => i.id === "runtime")!.status).toBe("warn");
    expect(report.items.find((i) => i.id === "runtime")!.hint).toContain("还没有生成");
    expect(report.items.find((i) => i.id === "tools")!.status).toBe("unknown");
    expect(report.items.find((i) => i.id === "skills")!.status).toBe("unknown");
  });

  it("warns when the inventory is stale but does not invent a failure", () => {
    const report = buildCapabilityReport(healthy({ now: 1_700_000_000_000 + 40 * 60 * 60_000 }));
    expect(report.items.find((i) => i.id === "runtime")!.status).toBe("warn");
    expect(report.items.find((i) => i.id === "runtime")!.hint).toContain("快照");
    expect(report.items.find((i) => i.id === "tools")!.status).toBe("ok");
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
    expect(report.summary).toContain("4 个工具");
    expect(report.summary).toContain("2 个技能");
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
    const report = buildCapabilityReport(healthy({ models: null, search: null, inventory: null }));
    expect(report.items.find((i) => i.id === "models")!.status).toBe("unknown");
    expect(report.items.find((i) => i.id === "search")!.status).toBe("unknown");
  });

  it("renders a copyable plain-text summary", () => {
    const text = capabilityLine(buildCapabilityReport(healthy({ inventory: null })));
    expect(text).toContain("WARN");
    expect(text).toContain("?");
    expect(text).toContain("会话目标");
  });
});
