// 「三条通道 × 六种内容」的铺装矩阵（provision.ts）。
// 这一层的价值就是**没有空格**：新增一种内容必须给三条通道各写一格，否则这里红。
import { describe, expect, it } from "vitest";
import {
  PROVISION_CONTENTS,
  PROVISION_TRANSPORTS,
  describePlan,
  provisionPlan,
  type ProvisionContext,
  type ProvisionTransport,
} from "../provision";

const ctx = (transport: ProvisionTransport, over: Partial<ProvisionContext> = {}): ProvisionContext => ({
  transport,
  agentDirOverride: false,
  packageMirror: false,
  ...over,
});

const map = (transport: ProvisionTransport, over: Partial<ProvisionContext> = {}) =>
  Object.fromEntries(provisionPlan(ctx(transport, over)).map((s) => [s.content, s]));

describe("矩阵完整性", () => {
  it("每一种内容在每一条通道上都有答案（没有空格）", () => {
    for (const transport of PROVISION_TRANSPORTS) {
      const plan = provisionPlan(ctx(transport));
      expect(plan.map((s) => s.content)).toEqual([...PROVISION_CONTENTS]);
      for (const step of plan) {
        expect(step.action === "run" || (step.action === "skip" && step.reason.length > 0)).toBe(true);
      }
    }
  });

  it("顺序稳定：主题在最前，用户包在最后（落点依赖）", () => {
    expect(PROVISION_CONTENTS[0]).toBe("themes");
    expect(PROVISION_CONTENTS.at(-1)).toBe("userPackages");
  });
});

describe("每条通道铺什么", () => {
  it("密码 SFTP：全铺（镜像开启时连用户包一起）", () => {
    const p = map("sftp-password", { packageMirror: true });
    for (const content of PROVISION_CONTENTS) expect(p[content]!.action).toBe("run");
  });

  it("免密 ssh：主题不铺（没有 SFTP 写文件的通道），其余照铺", () => {
    const p = map("ssh-key", { packageMirror: true });
    expect(p.themes!.action).toBe("skip");
    expect((p.themes as { reason: string }).reason).toContain("ssh");
    expect(p.extensions!.action).toBe("run");
    expect(p.skills!.action).toBe("run");
    expect(p.webSearch!.action).toBe("run");
    expect(p.officialPackages!.action).toBe("run");
    expect(p.userPackages!.action).toBe("run");
  });

  it("WSL：主题刻意不铺（发行版保留自己的设置），其余照铺", () => {
    const p = map("wsl", { packageMirror: true });
    expect(p.themes!.action).toBe("skip");
    expect((p.themes as { reason: string }).reason).toContain("WSL");
    expect(p.userPackages!.action).toBe("run"); // 2026-10-20 补上的缺口（ADR 0030）
  });

  it("免密 + agentDir 覆盖：文件类内容整条 stand down（落点不成立）", () => {
    const p = map("ssh-key", { agentDirOverride: true, packageMirror: true });
    for (const content of ["extensions", "skills", "webSearch"] as const) {
      expect(p[content]!.action).toBe("skip");
      expect((p[content] as { reason: string }).reason).toContain("agentDir");
    }
    // 官方包与用户包是命令（不是文件落点），照旧
    expect(p.officialPackages!.action).toBe("run");
    expect(p.userPackages!.action).toBe("run");
  });

  it("密码通道带 agentDir 覆盖：照铺（SFTP 路径能带上覆盖目录）", () => {
    const p = map("sftp-password", { agentDirOverride: true });
    expect(p.extensions!.action).toBe("run");
    expect(p.skills!.action).toBe("run");
    expect(p.webSearch!.action).toBe("run");
  });

  it("用户包镜像没开：明确说「没开」，而不是默默不铺", () => {
    const p = map("sftp-password");
    expect(p.userPackages!.action).toBe("skip");
    expect((p.userPackages as { reason: string }).reason).toContain("packageMirror");
  });
});

describe("describePlan", () => {
  it("一行说清每条通道铺了什么、跳了什么原因", () => {
    const line = describePlan(provisionPlan(ctx("wsl")));
    expect(line).toContain("themes=skip(");
    expect(line).toContain("extensions=run");
    expect(line).toContain("userPackages=skip(");
  });
});
