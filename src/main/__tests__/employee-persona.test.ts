// 员工家目录供给的纪律（ADR 0033）：人设三段式、agentDir 推导与派发同源、
// exec 脚本 argv content-free + set -e + 引号 heredoc、本机播种 models/auth。
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetJsonStoreForTests } from "../json-store";

let userData = "";
let homeDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => (name === "home" ? userData : userData),
    getAppPath: () => "C:\\fake\\app",
  },
}));

const wslRuns: Array<{ distro: string; command: string; stdin: string }> = [];
const ssh2Runs: Array<{ command: string; stdin: string; password?: string | null }> = [];
const sshRuns: Array<{ command: string; stdin: string }> = [];

vi.mock("../wsl-exec", () => ({
  runWslCommand: (opts: { distro: string; command: string; stdin: string }) => {
    wslRuns.push(opts);
    return Promise.resolve({ ok: true, stdout: `ok $HOME/agents\n`, stderr: "", error: undefined });
  },
}));

vi.mock("../ssh2-exec", () => ({
  runSsh2Command: (opts: { remote: { password?: string | null }; command: string; stdin: string }) => {
    ssh2Runs.push({ command: opts.command, stdin: opts.stdin, password: opts.remote.password });
    return Promise.resolve({ ok: true, stdout: "ok\n", stderr: "", error: undefined });
  },
}));

vi.mock("../ssh-exec", () => ({
  runSshCommand: (opts: { remote: unknown; command: string; stdin: string }) => {
    sshRuns.push(opts);
    return Promise.resolve({ ok: true, stdout: "ok\n", stderr: "", error: undefined });
  },
}));

const { addEmployee } = await import("../employees");
const {
  buildEmployeePersonaMarkdown,
  buildEmployeeHomeScript,
  employeeAgentDirOverride,
  ensureLocalEmployeeHome,
  syncEmployeeHomeWsl,
  syncEmployeeHomeRemote,
  prepareEmployeeHomeForTab,
} = await import("../employee-persona");

const localTerritory = { kind: "local" as const, cwd: "D:\\work\\repo" };
const remoteTerritory = { kind: "remote" as const, host: "192.168.10.49", user: "crscu", port: 22, path: "/home/crscu/repo" };
const wslTerritory = { kind: "wsl" as const, distro: "Ubuntu-22.04", cwd: "/home/me/proj" };

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), "pipi-persona-"));
  homeDir = mkdtempSync(join(tmpdir(), "pipi-persona-home-"));
  resetJsonStoreForTests();
  wslRuns.length = 0;
  ssh2Runs.length = 0;
  sshRuns.length = 0;
});
afterEach(() => {
  resetJsonStoreForTests();
  rmSync(userData, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
  delete process.env.PI_CODING_AGENT_DIR;
});

describe("employee persona", () => {
  it("persona markdown has the three sections (岗位/记忆协议/权限边界) and memory protocol", () => {
    const record = addEmployee({ name: "巡检员", role: "定时巡检磁盘与服务", territory: localTerritory, schedule: { kind: "daily", at: "09:00" }, taskPrompt: "巡检磁盘与日志" });
    const md = buildEmployeePersonaMarkdown(record);
    expect(md).toContain("# 巡检员");
    expect(md).toContain("## 岗位");
    expect(md).toContain("## 记忆协议");
    expect(md).toContain("## 权限边界");
    expect(md).toContain("memory/");
    expect(md).toContain("每天 09:00");
    expect(md).toContain("巡检磁盘与日志");
    expect(md).toContain("只读");
  });

  it("override derives <base>/employees/<id> from the connection agentDir, default ~/.pi/agent", () => {
    const withOverride = addEmployee({ name: "A", role: "r", territory: { kind: "remote", host: "h", user: "u", port: 22, path: "/w", agentDir: "~/work/pi-agent/" } });
    expect(employeeAgentDirOverride(withOverride)).toBe("~/work/pi-agent/employees/" + withOverride.id);
    const plain = addEmployee({ name: "B", role: "r", territory: remoteTerritory });
    expect(employeeAgentDirOverride(plain)).toBe("~/.pi/agent/employees/" + plain.id);
  });

  it("local employee home gets persona + seeded models/auth from the host agentDir", () => {
    // Seed fake host agentDir content (PI_CODING_AGENT_DIR injects the base dir).
    process.env.PI_CODING_AGENT_DIR = homeDir;
    writeFileSync(join(homeDir, "models.json"), '{"providers":{}}');
    writeFileSync(join(homeDir, "auth.json"), '{"keys":{}}');
    const record = addEmployee({ name: "A", role: "r", territory: localTerritory });
    const dir = join(userData, "employees", record.id);
    ensureLocalEmployeeHome(record);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(dir, "models.json"), "utf8")).toBe('{"providers":{}}');
    expect(readFileSync(join(dir, "auth.json"), "utf8")).toBe('{"keys":{}}');
    // Idempotent: second run does not rewrite (mtime discipline).
    const before = readFileSync(join(dir, "AGENTS.md"), "utf8");
    ensureLocalEmployeeHome(record);
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe(before);
    delete process.env.PI_CODING_AGENT_DIR;
  });

  it("seeding never writes empty seeds when the host has no models/auth", () => {
    process.env.PI_CODING_AGENT_DIR = homeDir;
    const record = addEmployee({ name: "B", role: "r", territory: localTerritory });
    const dir = join(userData, "employees", record.id);
    ensureLocalEmployeeHome(record);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(dir, "models.json"))).toBe(false);
    expect(existsSync(join(dir, "auth.json"))).toBe(false);
    delete process.env.PI_CODING_AGENT_DIR;
  });

  it("target script: set -e, quoted heredoc, copy+mv on separate lines, no payload in argv", () => {
    const record = addEmployee({ name: "A", role: "r", territory: remoteTerritory });
    const script = buildEmployeeHomeScript("~/.pi/agent", record);
    expect(script.startsWith("set -e\n")).toBe(true);
    expect(script).toContain('BASE="$HOME/.pi/agent"');
    expect(script).toContain(`DIR="$BASE/employees/${record.id}"`);
    expect(script).toMatch(/<<'PIPI_EMPLOYEE_PERSONA_EOF/);
    // cp 与 mv 分行（set -e 在 A && B 左侧不生效的教训）——循环内对 models/auth 两份
    expect(script).toContain('cp "$BASE/$f" "$DIR/$f.copying"');
    expect(script).toContain('mv "$DIR/$f.copying" "$DIR/$f"');
    // heredoc 引号不展开：人设原文原样落盘
    expect(script).toContain("## 记忆协议");
  });

  it("WSL sync sends the script via stdin (bash -s), one call", async () => {
    const record = addEmployee({ name: "A", role: "r", territory: wslTerritory });
    const result = await syncEmployeeHomeWsl(record);
    expect(result.ok).toBe(true);
    expect(wslRuns).toHaveLength(1);
    expect(wslRuns[0].distro).toBe("Ubuntu-22.04");
    expect(wslRuns[0].command).toBe("bash -s");
    expect(wslRuns[0].stdin).toContain("set -e");
  });

  it("remote sync prefers the saved password (ssh2), falls back to BatchMode ssh", async () => {
    const record = addEmployee({ name: "A", role: "r", territory: remoteTerritory });
    // No saved password → key-auth ssh.
    await syncEmployeeHomeRemote(record);
    expect(ssh2Runs).toHaveLength(0);
    expect(sshRuns).toHaveLength(1);
    expect(sshRuns[0].command).toBe("sh -s");
    expect(sshRuns[0].stdin).toContain("set -e");
    // With a saved password for THIS exact target (host+user+port+agentDir) → ssh2.
    const { saveRemoteHistory } = await import("../remote-history");
    saveRemoteHistory({ host: "192.168.10.49", user: "crscu", port: 22, password: "secret", path: "/home/crscu/repo" });
    await syncEmployeeHomeRemote(record);
    expect(ssh2Runs).toHaveLength(1);
    expect(ssh2Runs[0].password).toBe("secret");
    expect(sshRuns).toHaveLength(1);
  });

  it("prepareEmployeeHomeForTab: local supply completes synchronously before the tab opens", () => {
    // pi reads the agentDir the moment the session opens — the local branch
    // must be sync (policy moved here from createTabInternal, 候选 B′).
    process.env.PI_CODING_AGENT_DIR = homeDir;
    writeFileSync(join(homeDir, "models.json"), "{}");
    const record = addEmployee({ name: "A", role: "r", territory: localTerritory });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    prepareEmployeeHomeForTab(record);
    expect(existsSync(join(userData, "employees", record.id, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(userData, "employees", record.id, "models.json"))).toBe(true);
    expect(wslRuns).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    delete process.env.PI_CODING_AGENT_DIR;
  });

  it("prepareEmployeeHomeForTab: wsl supply is fire-and-forget, success stays quiet", async () => {
    const record = addEmployee({ name: "A", role: "r", territory: wslTerritory });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    prepareEmployeeHomeForTab(record);
    // Exec is already in flight (same tick), persona file not yet placed.
    expect(wslRuns).toHaveLength(1);
    expect(existsSync(join(userData, "employees", record.id, "AGENTS.md"))).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
