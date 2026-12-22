import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { wslDotFor } from "../../stores/wslStore";

// Exercise the actual sidebar projection, not a second copy of its rules.
const source = readFileSync(new URL("../SidebarPane.tsx", import.meta.url), "utf8");
const start = source.indexOf("    const distros = new Set<string>();", source.indexOf("const wslConnections:"));
const end = source.indexOf("\n  }, [tabs, projects,", start);
const body = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const projectConnections = new Function(
  "tabs", "projects", "projectSessions", "remoteSessions", "projectErrors", "projectDiagnostics",
  "wslDistroRunning", "wslLastErrors", "wslDotFor", "remoteSessionCacheKey", body,
);

function connections(hasTab: boolean, running = true) {
  return projectConnections(
    hasTab ? [{ id: "w1", isWsl: true, wslDistro: "Ubuntu-22.04" }] : [],
    [{ id: "p1", name: "project", type: "wsl", distro: "Ubuntu-22.04", path: "/home/me/project" }],
    { p1: [{ path: "/sessions/history.jsonl" }] }, {}, {}, {},
    { "Ubuntu-22.04": running }, {}, wslDotFor, () => "cache-key",
  );
}

describe("WSL sidebar project availability (ADR 0035)", () => {
  it("running distro with no tab: green dot and usable project agree", () => {
    const [group] = connections(false);
    expect(group.dot.cls).toBe("connected");
    expect(group.projects[0].disabled).not.toBe(true);
    expect(group.projects[0].sessions).toHaveLength(1);
  });
  it("opening a session does not change project availability", () => {
    expect(connections(false)[0].projects[0].disabled)
      .toBe(connections(true)[0].projects[0].disabled);
  });
  it("stopped distro still permits an explicit profile-addressed browse/open attempt", () => {
    expect(connections(false, false)[0].projects[0].disabled).not.toBe(true);
  });
});
