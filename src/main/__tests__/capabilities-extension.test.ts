// 随包扩展 pipi-capabilities：只做两件事——把 pi 的活对象折成清单、原子地落盘。
// 单测不启动 pi：collectInventory 喂假件，writeInventory 写临时目录（绝不碰家目录）。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import capabilitiesExtension, {
  CAPABILITIES_FILE,
  collectInventory,
  INVENTORY_VERSION,
  writeInventory,
  type InventoryPi,
} from "../extensions/pipi-capabilities";
import { SHIPPED_EXTENSIONS } from "../extension-sync";
import { parseInventory } from "../../shared/capabilities";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pipi-cap-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakePi(over: Partial<InventoryPi> = {}): InventoryPi {
  return {
    getAllTools: () => [
      { name: "read", description: "Read a file", sourceInfo: { source: "builtin" } },
      { name: "subagent", description: "Delegate\nwork", sourceInfo: { source: "pi-subagents" } },
    ],
    getActiveTools: () => ["read", "subagent"],
    getCommands: () => [
      { name: "skill:code-review", description: "Review", source: "skill" },
      { name: "/compact", source: "extension" },
    ],
    ...over,
  };
}

describe("collectInventory", () => {
  it("collects tools / active tools / commands / model", () => {
    const inventory = collectInventory(
      fakePi(),
      { cwd: "/work", model: { id: "m", provider: "p", contextWindow: 1000 } },
      123,
      "/agent",
    ) as Record<string, unknown>;
    expect(inventory.v).toBe(INVENTORY_VERSION);
    expect(inventory.at).toBe(123);
    expect(inventory.agentDir).toBe("/agent");
    expect(inventory.model).toEqual({ id: "m", provider: "p", contextWindow: 1000 });
    const tools = inventory.tools as Array<{ name: string; source: string; description?: string }>;
    expect(tools.map((t) => t.name)).toEqual(["read", "subagent"]);
    expect(tools[1].description).toBe("Delegate work");
    expect(tools[1].source).toBe("pi-subagents");
    expect(inventory.activeTools).toEqual(["read", "subagent"]);
    expect((inventory.commands as unknown[]).length).toBe(2);
  });

  it("survives a pi without getCommands and a session without a model", () => {
    const inventory = collectInventory(fakePi({ getCommands: undefined }), {}, 1, "/agent") as Record<string, unknown>;
    expect(inventory.commands).toEqual([]);
    expect(inventory.model).toBeNull();
  });

  it("skips entries without a usable name instead of writing junk", () => {
    const inventory = collectInventory(
      fakePi({ getAllTools: () => [{ name: "" }, { name: "ok" }] }),
      {},
      1,
      "/agent",
    ) as Record<string, unknown>;
    const tools = inventory.tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual(["ok"]);
  });
});

describe("writeInventory", () => {
  it("writes a file that parseInventory accepts (atomic path leaves no .tmp)", () => {
    const dir = tempDir();
    const inventory = collectInventory(fakePi(), { cwd: "/work" }, 1_700_000_000_000, dir);
    expect(writeInventory(dir, inventory)).toBe(true);
    const text = readFileSync(join(dir, CAPABILITIES_FILE), "utf8");
    const parsed = parseInventory(JSON.parse(text));
    expect(parsed).not.toBeNull();
    expect(parsed!.tools).toHaveLength(2);
    // tmp 文件已被 rename 掉，不会留在 agent 目录里冒充另一份清单。
    expect(() => readFileSync(join(dir, `${CAPABILITIES_FILE}.tmp`))).toThrow();
  });

  it("returns false instead of throwing when the agent dir is a file", () => {
    const dir = tempDir();
    const file = join(dir, "not-a-dir");
    writeFileSync(file, "x");
    expect(writeInventory(file, { v: 1 })).toBe(false);
  });
});

describe("shipping", () => {
  it("ships with the app (ADR 0005 path), so remote/WSL get it too", () => {
    expect(SHIPPED_EXTENSIONS.map((e) => e.fileName)).toContain("pipi-capabilities.ts");
  });

  it("registers exactly one session_start handler (and nothing that blocks a session)", () => {
    const events: string[] = [];
    const handlers: Array<() => void> = [];
    const pi = {
      on: (event: string, cb: () => void) => {
        events.push(event);
        handlers.push(cb);
      },
    };
    capabilitiesExtension(pi as never);
    expect(events).toEqual(["session_start"]);
    // 刻意不调用 handler：它写的是真实家目录。不可写时的行为由 writeInventory 的
    // 返回 false 覆盖（上面那条），handler 自己整段 try/catch。
    expect(handlers).toHaveLength(1);
  });
});
