// 能力体检的主进程半边：三份文件 → 一份报表，三条传输共用同一个缝。
// 重点是失败路径：读不到 / 坏了 / 被截断 都必须留下原因，绝不许折成「0 个工具」。
import { describe, expect, it } from "vitest";
import { countModels, describeSearch, inspectCapabilities, readTargetJson, type CapabilityFileReader } from "../capability-report";
import { TargetFsError } from "../target-fs";
import { CAPABILITY_INVENTORY_VERSION } from "../../shared/capabilities";

function fakeFs(files: Record<string, string | { content: string; truncated?: boolean; isBinary?: boolean }>): CapabilityFileReader {
  return {
    async readPreview(relPath) {
      const entry = files[relPath];
      if (entry === undefined) throw new TargetFsError("not-found", `${relPath} not found`);
      if (typeof entry === "string") return { content: entry, isBinary: false };
      return { content: entry.content, isBinary: entry.isBinary ?? false, truncated: entry.truncated };
    },
  };
}

const inventoryJson = JSON.stringify({
  v: CAPABILITY_INVENTORY_VERSION,
  at: 1_700_000_000_000,
  cwd: "/work",
  tools: [{ name: "read", source: "builtin" }, { name: "subagent", source: "pi-subagents" }],
  activeTools: ["read", "subagent"],
  commands: [{ name: "skill:code-review", source: "skill" }],
});

const modelsJson = JSON.stringify({ providers: { a: { models: [{ id: "m1" }, { id: "m2" }] } } });
const searchJson = JSON.stringify({ provider: "bocha", bochaApiKey: "k" });

describe("readTargetJson", () => {
  it("keeps a not-found distinct from a broken file", async () => {
    await expect(readTargetJson(fakeFs({}), "x.json")).resolves.toEqual({ ok: false, problem: "x.json 还没有生成", missing: true });
    await expect(readTargetJson(fakeFs({ "x.json": "" }), "x.json")).resolves.toEqual({ ok: false, problem: "x.json 是空文件" });
    await expect(readTargetJson(fakeFs({ "x.json": "{" }), "x.json")).resolves.toEqual({
      ok: false,
      problem: "x.json 解析失败（文件可能损坏）",
    });
  });

  it("refuses truncated or binary files instead of parsing half of them", async () => {
    await expect(readTargetJson(fakeFs({ "x.json": { content: "{}", truncated: true } }), "x.json")).resolves.toEqual({
      ok: false,
      problem: "x.json 太大，未能完整读取",
    });
    await expect(readTargetJson(fakeFs({ "x.json": { content: "", isBinary: true } }), "x.json")).resolves.toEqual({
      ok: false,
      problem: "x.json 不是文本文件",
    });
  });
});

describe("countModels / describeSearch", () => {
  it("counts models, not providers", () => {
    expect(countModels({ providers: { a: { models: [{}, {}] }, b: { models: [{}] } } })).toBe(3);
    expect(countModels({ providers: { a: { model: "m" } } })).toBe(1);
    expect(countModels({})).toBe(0);
    expect(countModels({ providers: { a: {} } })).toBe(0);
  });

  it("honours searchProvider over provider and accepts any *ApiKey", () => {
    expect(describeSearch({ provider: "bocha", searchProvider: "zai" })).toEqual({ configured: true, provider: "zai" });
    expect(describeSearch({ braveApiKey: "k" })).toEqual({ configured: true, provider: undefined });
    expect(describeSearch({ braveApiKey: "  " })).toEqual({ configured: false, provider: undefined });
    expect(describeSearch({ workflow: "none" })).toEqual({ configured: false, provider: undefined });
  });
});

describe("inspectCapabilities", () => {
  it("folds the three files into one report", async () => {
    const report = await inspectCapabilities({
      target: { kind: "local", label: "/home/u/.pi/agent" },
      fs: fakeFs({ "pipi-capabilities.json": inventoryJson, "models.json": modelsJson, "web-search.json": searchJson }),
      now: 1_700_000_000_000,
    });
    expect(report.target.kind).toBe("local");
    expect(report.inventory?.tools.map((t) => t.name)).toEqual(["read", "subagent"]);
    expect(report.items.find((i) => i.id === "models")!.detail).toContain("2 个模型");
    expect(report.items.find((i) => i.id === "search")!.detail).toContain("博查");
  });

  it("behaves identically across transports (only the target differs)", async () => {
    const fs = fakeFs({ "pipi-capabilities.json": inventoryJson, "models.json": modelsJson, "web-search.json": searchJson });
    const local = await inspectCapabilities({ target: { kind: "local", label: "a" }, fs, now: 1 });
    const remote = await inspectCapabilities({ target: { kind: "remote", label: "b" }, fs, now: 1 });
    const wsl = await inspectCapabilities({ target: { kind: "wsl", label: "c" }, fs, now: 1 });
    const rest = (items: typeof local.items) => items.filter((item) => item.id !== "target");
    expect(rest(remote.items)).toEqual(rest(local.items));
    expect(rest(wsl.items)).toEqual(rest(local.items));
  });

  it("keeps a broken inventory as 'unreadable', not 'zero tools'", async () => {
    const report = await inspectCapabilities({
      target: { kind: "remote", label: "u@h" },
      fs: fakeFs({ "pipi-capabilities.json": "{not json", "models.json": modelsJson, "web-search.json": searchJson }),
    });
    expect(report.inventory).toBeNull();
    const runtime = report.items.find((i) => i.id === "runtime")!;
    expect(runtime.status).toBe("warn");
    expect(runtime.hint).toContain("pipi-capabilities.json");
    // 模型/搜索两行不受影响：一份坏文件不许污染其它事实。
    expect(report.items.find((i) => i.id === "models")!.status).toBe("ok");
  });

  it("surfaces a missing inventory with the file name", async () => {
    const report = await inspectCapabilities({
      target: { kind: "wsl", label: "Ubuntu" },
      fs: fakeFs({ "models.json": modelsJson, "web-search.json": searchJson }),
    });
    expect(report.items.find((i) => i.id === "runtime")!.hint).toContain("还没有生成");
  });
});
