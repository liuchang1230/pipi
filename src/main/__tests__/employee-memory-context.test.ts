// 员工记忆机械注入的拼装纪律：预算裁剪、缺失文件静默跳过、没有记忆不注入空块。
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { buildEmployeeMemoryContext } = await import("../chat-backend/sdk-host");

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pipi-memctx-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("buildEmployeeMemoryContext", () => {
  it("undefined when there is no memory dir or it is empty", () => {
    expect(buildEmployeeMemoryContext(join(root, "nope"))).toBeUndefined();
    mkdirSync(join(root, "memory"));
    expect(buildEmployeeMemoryContext(root)).toBeUndefined();
  });

  it("assembles all memory files with headers and the protocol preamble", () => {
    mkdirSync(join(root, "memory"));
    writeFileSync(join(root, "memory", "log.md"), "2026-11-07 巡检完成，磁盘正常");
    writeFileSync(join(root, "memory", "routes.md"), "登录 → src/auth/login.ts");
    const ctx = buildEmployeeMemoryContext(root);
    expect(ctx).toBeTruthy();
    expect(ctx).toContain("记忆的快照");
    expect(ctx).toContain("机械检查");
    expect(ctx).toContain("### memory/log.md");
    expect(ctx).toContain("### memory/routes.md");
    expect(ctx).toContain("2026-11-07 巡检完成");
  });

  it("annotates routes.md lines: ✓ for paths that exist on host, ✗ for dead ones, untagged for non-path lines", () => {
    mkdirSync(join(root, "memory"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "auth.ts"), "export {}\n");
    writeFileSync(
      join(root, "memory", "routes.md"),
      [
        "# 辖区路由",
        "",
        `登录入口 → ${join(root, "src", "auth.ts").replace(/\\/g, "/")}（核对于 2026-11-01）`,
        `旧配置 → ${join(root, "gone").replace(/\\/g, "/")}（核对于 2026-10-01）`,
        "备份路径 → relative/no-ext（核对于 2026-10-01）",
      ].join("\n"),
    );
    const ctx = buildEmployeeMemoryContext(root)!;
    expect(ctx).toContain("✓");
    expect(ctx).toContain("✗（本次开页时不存在）");
    expect(ctx).toContain("⚠ 路由记忆中有 1 条路径已失效");
    expect(ctx).toContain("立即修正或删除");
    // 相对路径不是机械验证对象（形状不匹配 → 不标，人设纪律管）。
    const backupLine = ctx.split("\n").find((l) => l.includes("备份路径"))!;
    expect(backupLine).not.toContain("✓");
    expect(backupLine).not.toContain("✗");
  });

  it("truncates a single file past the 4KB cap", () => {
    mkdirSync(join(root, "memory"));
    writeFileSync(join(root, "memory", "log.md"), "x".repeat(8_192));
    const ctx = buildEmployeeMemoryContext(root)!;
    expect(ctx.length).toBeLessThan(6_000);
    expect(ctx).toContain("超预算，已截断");
  });

  it("stops adding files past the 16KB total cap and says which were dropped", () => {
    mkdirSync(join(root, "memory"));
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(root, "memory", `m${i}.md`), "y".repeat(4_000));
    }
    const ctx = buildEmployeeMemoryContext(root)!;
    expect(ctx).toContain("超出上下文预算，未注入");
    expect(ctx).toContain("### memory/m0.md");
    expect(ctx).not.toContain("### memory/m5.md");
  });
});

// pi-env 的一次性覆盖（take 语义）：员工轮次的 readonly 策略绝不能漏进普通会话。
describe("unattended env override (take-once semantics)", () => {
  it("applies to exactly one piEnv() call and is consumed", async () => {
    const { setUnattendedEnvOverride, piEnv, piShellPrefix } = await import("../pi-env");
    const { APPROVAL_POLICY_ENV } = await import("../../shared/approval");
    setUnattendedEnvOverride({ [APPROVAL_POLICY_ENV]: "readonly" });
    const first = piEnv();
    expect(first[APPROVAL_POLICY_ENV]).toBe("readonly");
    // 第二次调用已消费：回到全局设置（测试环境 settings 默认 destructive），
    // 关键是**不再是** readonly。
    const second = piEnv();
    expect(second[APPROVAL_POLICY_ENV]).not.toBe("readonly");
    // shell prefix 同样消费一次
    setUnattendedEnvOverride({ [APPROVAL_POLICY_ENV]: "readonly" });
    const prefix = piShellPrefix();
    expect(prefix).toContain("readonly");
    const prefix2 = piShellPrefix();
    expect(prefix2).not.toContain("readonly");
  });
});
