// pi-dirs tests — the directory layout is the test surface.
//
// The module is pure path math (no I/O, no transport): every test pins the
// exact string a caller will hand to readdirSync / SFTP stat / UNC open.
// The three worlds (local Windows, SSH remote posix, WSL UNC) each get their
// own block, plus the encodeCwd contract that pi's session-manager.js
// establishes on disk (mirrors session-manager.js:245).
import { describe, it, expect } from "vitest";
import {
  encodeCwd,
  sessionsRoot,
  localSessionDir,
  remoteAgentDir,
  remoteSessionDir,
  resolveWslLinuxPath,
  wslToWinPathCompat,
  wslSessionDir,
} from "../pi-dirs";

describe("encodeCwd — pi 的 cwd 编码契约", () => {
  it("strips a leading slash and wraps with --", () => {
    expect(encodeCwd("/home/lc/projects/app")).toBe("--home-lc-projects-app--");
  });

  it("drives on Windows paths: colon and slash each fold to a dash (double dash between drive letter and rest)", () => {
    expect(encodeCwd("D:/其余文件/项目/agent")).toBe("--D--其余文件-项目-agent--");
    expect(encodeCwd("C:\\Users\\chang")).toBe("--C--Users-chang--");
  });

  it("root cwd collapses to bare dashes", () => {
    expect(encodeCwd("/")).toBe("----");
  });
});

describe("sessionsRoot / localSessionDir — 本机世界", () => {
  it("sessionsRoot is <agentDir>/sessions with Windows join", () => {
    expect(sessionsRoot("C:\\pi\\agent")).toBe("C:\\pi\\agent\\sessions");
  });

  it("localSessionDir = <agentDir>/sessions/<encodeCwd(cwd)>", () => {
    expect(localSessionDir("C:\\pi\\agent", "D:/work/app")).toBe(
      "C:\\pi\\agent\\sessions\\--D--work-app--"
    );
  });
});

describe("remoteAgentDir — 远程世界 agent 根（~ 展开）", () => {
  it("default is ~/.pi/agent (posix join)", () => {
    expect(remoteAgentDir({}, "/home/lc")).toBe("/home/lc/.pi/agent");
  });

  it("~ alone resolves to the home itself (agent data dir IS the home)", () => {
    expect(remoteAgentDir({ agentDir: "~" }, "/home/lc")).toBe("/home/lc");
  });

  it("~/sub joins under home; absolute override passes through", () => {
    expect(remoteAgentDir({ agentDir: "~/pi-agent" }, "/home/lc")).toBe("/home/lc/pi-agent");
    expect(remoteAgentDir({ agentDir: "/srv/pi-agent" }, "/home/lc")).toBe("/srv/pi-agent");
  });
});

describe("remoteSessionDir — 远程世界会话目录（posix join，永不碰 Windows 语义）", () => {
  it("= <remoteAgentDir>/sessions/<encodeCwd(resolvedCwd)>", () => {
    expect(remoteSessionDir(undefined, "/home/lc", "/home/lc/projects/app")).toBe(
      "/home/lc/.pi/agent/sessions/--home-lc-projects-app--"
    );
  });

  it("per-user override lands inside the override, not the default", () => {
    expect(remoteSessionDir("~/shared-agent", "/home/lc", "/var/www")).toBe(
      "/home/lc/shared-agent/sessions/--var-www--"
    );
  });

  it("accepts an already-resolved agentDir (what callers compute from remoteAgentDir)", () => {
    expect(remoteSessionDir("/srv/pi-agent", "/home/lc", "/var/www")).toBe(
      "/srv/pi-agent/sessions/--var-www--"
    );
  });
});

describe("resolveWslLinuxPath / wslToWinPathCompat — WSL 世界原语", () => {
  it("~ and empty resolve to home; ~/x joins; absolute passes through", () => {
    const home = "/home/lc";
    expect(resolveWslLinuxPath(home, "~")).toBe(home);
    expect(resolveWslLinuxPath(home, "")).toBe(home);
    expect(resolveWslLinuxPath(home, "~/work")).toBe("/home/lc/work");
    expect(resolveWslLinuxPath(home, "/var/www")).toBe("/var/www");
  });

  it("UNC mapping is a pure Linux→Windows translation of the given path", () => {
    expect(wslToWinPathCompat("Ubuntu-22.04", "/home/lc/.pi/agent")).toBe(
      "\\\\wsl$\\Ubuntu-22.04\\home\\lc\\.pi\\agent"
    );
  });
});

describe("wslSessionDir — WSL 世界会话目录", () => {
  const distro = "Ubuntu-22.04";
  const home = "/home/lc";

  it("default root = <home>/.pi/agent mapped through the UNC mapper", () => {
    expect(wslSessionDir(distro, home, "/home/lc/projects/app")).toBe(
      "\\\\wsl$\\Ubuntu-22.04\\home\\lc\\.pi\\agent\\sessions\\--home-lc-projects-app--"
    );
  });

  it("trailing slashes on the home do not double", () => {
    expect(wslSessionDir(distro, "/home/lc/", "/var/www")).toBe(
      "\\\\wsl$\\Ubuntu-22.04\\home\\lc\\.pi\\agent\\sessions\\--var-www--"
    );
  });

  it("agentDir override: ~ expands inside the distro, absolute passes through", () => {
    expect(wslSessionDir(distro, home, "/var/www", "~/pi-agent")).toBe(
      "\\\\wsl$\\Ubuntu-22.04\\home\\lc\\pi-agent\\sessions\\--var-www--"
    );
    expect(wslSessionDir(distro, home, "/var/www", "/srv/pi-agent")).toBe(
      "\\\\wsl$\\Ubuntu-22.04\\srv\\pi-agent\\sessions\\--var-www--"
    );
  });

  it("the injected mapper decides the Windows world (SessionIndex tests feed a temp root through it)", () => {
    const fakeRoot = "D:\\tmp\\wsl-stand-in";
    const dir = wslSessionDir(distro, home, "/var/www", undefined, () => fakeRoot);
    expect(dir).toBe("D:\\tmp\\wsl-stand-in\\sessions\\--var-www--");
  });
});
