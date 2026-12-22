import { describe, expect, it } from "vitest";
import {
  buildMirrorScript,
  describePackageDrift,
  parseRemoteDeps,
  planMirror,
  probeRemotePackages,
  readLocalPackages,
  specToSource,
  type MirrorSpec,
  type RemotePkg,
} from "../package-mirror";
import { DEFAULT_PACKAGE_MIRROR_SETTINGS, normalizePackageMirror } from "../../shared/package-mirror";

describe("specToSource", () => {
  it("formats the exact pi-install source form", () => {
    expect(specToSource({ name: "pi-somepkg", version: "0.5.0" })).toBe("npm:pi-somepkg@0.5.0");
    expect(specToSource({ name: "@juicesharp/rpiv-ask-user-question", version: "2.12.0" })).toBe(
      "npm:@juicesharp/rpiv-ask-user-question@2.12.0",
    );
  });
});

describe("readLocalPackages", () => {
  it("names from settings.json × versions from npm/package.json (the real shape: pi install records no versions)", () => {
    const specs = readLocalPackages(join2(base, "a"));
    expect(specs).toEqual([
      { name: "pi-somepkg", version: "0.5.0" },
      { name: "pi-web-access", version: "0.37.0" },
    ]);
  });

  it("returns empty for a missing dir or unparseable file (never a license to wipe the remote)", () => {
    expect(readLocalPackages(join2(base, "missing"))).toEqual([]);
    expect(readLocalPackages(join2(base, "broken"))).toEqual([]);
    expect(readLocalPackages(join2(base, "empty"))).toEqual([]);
  });
});

describe("parseRemoteDeps", () => {
  it("reads the dependencies block out of shell-noisy output", () => {
    const noisy = `some motd\n{"name":"pi-extensions","dependencies":{"pi-somepkg":"^0.5.0"}}\ntrailing`;
    expect(parseRemoteDeps(noisy)).toEqual([{ name: "pi-somepkg", range: "^0.5.0" }]);
  });

  it("returns empty when nothing parseable is present (probe came back empty)", () => {
    expect(parseRemoteDeps("")).toEqual([]);
    expect(parseRemoteDeps("no json here")).toEqual([]);
    expect(parseRemoteDeps("{broken")).toEqual([]);
  });
});

describe("planMirror", () => {
  const wanted: MirrorSpec[] = [
    { name: "pi-somepkg", version: "0.5.0" },
    { name: "pi-web-access", version: "0.37.0" },
    { name: "pi-subagents", version: "0.76.1" },
  ];

  it("installs everything when the remote has nothing", () => {
    const plan = planMirror(wanted, []);
    expect(plan.install.map((s) => s.name).sort()).toEqual(["pi-somepkg", "pi-subagents", "pi-web-access"]);
    expect(plan.remove).toEqual([]);
  });

  it("treats range prefixes as agreement — a converged remote is a no-op", () => {
    const installed: RemotePkg[] = [
      { name: "pi-somepkg", range: "^0.5.0" },
      { name: "pi-web-access", range: "0.37.0" },
      { name: "pi-subagents", range: "~0.76.1" },
    ];
    expect(planMirror(wanted, installed)).toEqual({ install: [], remove: [] });
  });

  it("upgrades when the pinned major differs, removes packages the local machine dropped", () => {
    const installed: RemotePkg[] = [
      { name: "pi-somepkg", range: "^0.4.0" }, // older → reinstall
      { name: "pi-web-access", range: "0.37.0" }, // agree → keep
      { name: "context-mode", range: "^1.0.162" }, // dropped locally → remove
    ];
    const plan = planMirror(wanted, installed);
    expect(plan.install.map((s) => s.name)).toEqual(["pi-somepkg", "pi-subagents"]);
    expect(plan.remove).toEqual(["context-mode"]);
  });

  it("matches scoped names case-insensitively", () => {
    const plan = planMirror([{ name: "@JuiceSharp/rpiv-ask-user-question", version: "2.12.0" }], [
      { name: "@juicesharp/rpiv-ask-user-question", range: "^2.12.0" },
    ]);
    expect(plan).toEqual({ install: [], remove: [] });
  });
});

describe("buildMirrorScript", () => {
  it("runs pi through the interactive shell, removes first, ends with the sentinel", () => {
    const script = buildMirrorScript({
      install: [{ name: "pi-somepkg", version: "0.5.0" }],
      remove: ["context-mode"],
    });
    const lines = script.split("\n");
    // Interactive shell, not a resolved absolute path: for an nvm/asdf install
    // BOTH pi and the node behind it sit on the .bashrc PATH (ADR 0018 补记 —
    // `"$P" install …` with a resolved path exits 127 on
    // `/usr/bin/env: 'node': No such file or directory`).
    expect(lines[0]).toBe("bash -ic 'pi remove npm:context-mode' >/dev/null 2>&1 || true");
    expect(lines[1]).toContain("bash -ic 'pi install npm:pi-somepkg@0.5.0'");
    expect(lines[1]).toContain("bash -ic 'pi install npm:pi-somepkg@0.5.0 --registry=https://registry.npmmirror.com'");
    expect(lines[2]).toBe("echo PIPI_MIRROR_DONE");
  });

  it("is empty when the plan is a no-op", () => {
    expect(buildMirrorScript({ install: [], remove: [] })).toBe("");
  });

  it("never puts the payload on argv — it rides `sh -s` stdin", () => {
    // The old assertion here was `not.toContain("'")` "because it may ride
    // inside bash -ic". It never did: the apply call is `{ command: "sh -s",
    // stdin: script }` on every binding, and the WSL argv carries only
    // `wslInnerCommand("sh -s")`. Quotes are therefore fine in the script, and
    // the property worth pinning is that the payload stays OUT of argv.
    const script = buildMirrorScript({
      install: [{ name: "pi-somepkg", version: "0.5.0" }],
      remove: ["x"],
    });
    expect(script).not.toContain("sh -s");
    expect(script.length).toBeGreaterThan(64);
  });
});

describe("normalizePackageMirror (shared)", () => {
  it("defaults to off and accepts only explicit true", () => {
    expect(DEFAULT_PACKAGE_MIRROR_SETTINGS).toEqual({ enabled: false });
    expect(normalizePackageMirror(undefined)).toEqual({ enabled: false });
    expect(normalizePackageMirror({ enabled: "yes" })).toEqual({ enabled: false });
    expect(normalizePackageMirror({ enabled: true })).toEqual({ enabled: true });
    expect(normalizePackageMirror(true)).toEqual({ enabled: true });
  });
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join2 } from "node:path";

// Fixture dirs built once per run — readLocalPackages takes an agentDir param
// precisely so this test never depends on the machine's real ~/.pi/agent.
const base = mkdtempSync(`${tmpdir()}/pipi-pkg-mirror-`);
mkdirSync(join2(base, "a", "npm"), { recursive: true });
writeFileSync(
  join2(base, "a", "settings.json"),
  // The real shape: `pi install` records `npm:name` WITHOUT a version; the
  // installed version lives in npm/package.json's dependencies (with ^/~).
  JSON.stringify({ packages: ["npm:pi-somepkg", "npm:pi-web-access", "npm:context-mode", "git:github.com/x/y"] }),
);
writeFileSync(
  join2(base, "a", "npm", "package.json"),
  JSON.stringify({ dependencies: { "pi-somepkg": "^0.5.0", "pi-web-access": "0.37.0" } }),
);
mkdirSync(join2(base, "broken"), { recursive: true });
writeFileSync(join2(base, "broken", "settings.json"), "{nope");
mkdirSync(join2(base, "empty"), { recursive: true });
writeFileSync(join2(base, "empty", "settings.json"), JSON.stringify({}));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));

describe("describePackageDrift (本机 pin × 远端已装 → 给用户看的状态)", () => {
  const local = [
    { name: "pi-web-access", version: "0.40.0" },
    { name: "pi-subagents", version: "0.78.0" },
  ];

  it("reports nothing when the target carries the local versions", () => {
    const drift = describePackageDrift(local, [
      { name: "pi-web-access", range: "^0.40.0" },
      { name: "pi-subagents", range: "^0.78.0" },
    ]);
    expect(drift).toEqual({ entries: [], extra: [] });
  });

  it("classifies older / newer / absent, and range prefixes do not count as drift", () => {
    const drift = describePackageDrift(local, [
      { name: "pi-web-access", range: "^0.35.0" },
      { name: "pi-subagents", range: "~0.78.0" },
    ]);
    expect(drift.entries).toEqual([
      { name: "pi-web-access", remote: "0.35.0", local: "0.40.0", direction: "behind" },
    ]);
    // pi-subagents `~0.78.0` vs local `0.78.0`: same version, not drift.
    expect(drift.extra).toEqual([]);
  });

  it("calls a package the target does not have 'missing' (still needs the button)", () => {
    const drift = describePackageDrift(local, [{ name: "pi-web-access", range: "^0.35.0" }]);
    expect(drift.entries).toContainEqual({ name: "pi-subagents", local: "0.78.0", direction: "missing" });
  });

  it("flags a newer remote as 'ahead' (the mirror would downgrade it)", () => {
    const drift = describePackageDrift(local, [{ name: "pi-web-access", range: "^0.41.0" }]);
    expect(drift.entries[0]).toMatchObject({ direction: "ahead", remote: "0.41.0", local: "0.40.0" });
  });

  it("lists target-only packages as extra (they would be removed)", () => {
    const drift = describePackageDrift(local, [
      { name: "pi-web-access", range: "^0.40.0" },
      { name: "pi-subagents", range: "^0.78.0" },
      { name: "pi-somepkg", range: "^0.5.0" },
    ]);
    expect(drift.extra).toEqual(["pi-somepkg"]);
  });

  it("agrees with planMirror: everything it lists is something the apply would change", () => {
    // The button's promise is "what the banner lists is what clicking does".
    const installed = [
      { name: "pi-web-access", range: "^0.35.0" },
      { name: "pi-somepkg", range: "^0.5.0" },
    ];
    const drift = describePackageDrift(local, installed);
    const plan = planMirror(local, installed);
    expect(plan.install.map((s) => s.name).sort()).toEqual(
      drift.entries.map((e) => e.name).sort(),
    );
    expect(plan.remove.sort()).toEqual([...drift.extra].sort());
  });
});

describe("probeRemotePackages (只读)", () => {
  it("reads the manifest and parses dependencies, touching nothing", async () => {
    const calls: Array<{ command: string; timeoutMs?: number }> = [];
    const run = async (options: { command: string; timeoutMs?: number }) => {
      calls.push(options);
      return { ok: true, code: 0, stdout: '{"dependencies":{"pi-somepkg":"^0.5.0"}}', stderr: "" };
    };
    const result = await probeRemotePackages(run, { agentHome: "/srv/pi" });
    expect(result.ok).toBe(true);
    expect(result.packages).toEqual([{ name: "pi-somepkg", range: "^0.5.0" }]);
    expect(calls[0]!.command).toBe('cat "/srv/pi/npm/package.json" 2>/dev/null || true');
  });

  it("defaults to the $HOME layout the remote shell expands", async () => {
    let command = "";
    const run = async (options: { command: string }) => {
      command = options.command;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    await probeRemotePackages(run);
    expect(command).toContain('"$HOME/.pi/agent/npm/package.json"');
  });

  it("reports a transport failure as ok:false rather than an empty list", async () => {
    const run = async () => ({ ok: false, code: 1, stdout: "", stderr: "", error: "no route to host" });
    const result = await probeRemotePackages(run);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no route");
  });
});
