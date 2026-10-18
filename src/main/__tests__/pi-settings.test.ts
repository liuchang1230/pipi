// The keys the app manages in pi's OWN settings.json (ADR 0013): the official
// packages it needs present, and the user's sub-agent model pin. What matters is
// that both are honest and small: one idempotent entry each (pi's package manager
// installs a configured-but-missing package while it resolves settings; the
// official pi-subagents package resolves a child's model from
// `subagents.agentOverrides.<role>.model`), a file we never clobber when it is
// unreadable, and a remote clause that cannot fail the sync that carries it.
//
// The pin is also the replacement for the retired env mechanism: PI_MODEL /
// PI_PROVIDER fed only the hand-written delegation engine, so what the app writes
// here is the whole feature now — including "clearing it puts the roles back to
// following the session model".
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  OFFICIAL_AGENT_PACKAGES,
  OWN_SUBAGENT_DISABLED_FEATURES,
  SUBAGENT_ROLES,
  buildOfficialPackagesClause,
  ensureOfficialPackages,
  ensureSubagentModel,
  ensureSubagentToolSurface,
  mergeSubagentDisabledFeatures,
  installOfficialPackagesViaExec,
  interactiveShellCommand,
  mergePackageSources,
  mergeSubagentOverrides,
} from "../pi-settings";
import { readFileSync as readSettingsFile } from "node:fs";
import { resetJsonStoreForTests } from "../json-store";

const dirs: string[] = [];
const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "pi-settings-"));
  dirs.push(dir);
  return dir;
};
const readSettings = (home: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(home, "settings.json"), "utf8")) as Record<string, unknown>;

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
  resetJsonStoreForTests();
});

describe("mergePackageSources", () => {
  it("adds the official sources to a file that has no packages key", () => {
    const { settings, added } = mergePackageSources({ theme: "dark" }, OFFICIAL_AGENT_PACKAGES);
    expect(added).toEqual([...OFFICIAL_AGENT_PACKAGES]);
    expect(settings).toEqual({ theme: "dark", packages: [...OFFICIAL_AGENT_PACKAGES] });
  });

  it("keeps what the user already had, in their order, and adds only the missing official package", () => {
    // The user already has one of the two official packages: the merge adds the
    // missing one after THEIR entries and never re-adds what is there.
    const mine = ["npm:pi-rewind@0.5.0", "npm:pi-subagents"];
    const { settings, added } = mergePackageSources({ packages: mine }, OFFICIAL_AGENT_PACKAGES);
    expect(added).toEqual(["npm:pi-web-access"]);
    expect(settings.packages).toEqual([...mine, "npm:pi-web-access"]);
  });

  it("adds nothing when every official package is already listed", () => {
    const mine = ["npm:pi-rewind@0.5.0", ...OFFICIAL_AGENT_PACKAGES];
    const { settings, added } = mergePackageSources({ packages: mine }, OFFICIAL_AGENT_PACKAGES);
    expect(added).toEqual([]);
    expect(settings.packages).toEqual(mine);
  });

  it("does not touch a packages value we cannot read as a list", () => {
    // `packages: "npm:something-else"` is nonsense pi cannot load either, but it
    // is THEIR nonsense: spreading that string into `packages` would silently
    // replace their file with one entry per character.
    const { settings, added } = mergePackageSources({ packages: "npm:something-else" }, OFFICIAL_AGENT_PACKAGES);
    expect(added).toEqual([]);
    expect(settings).toEqual({ packages: "npm:something-else" });
  });
});

describe("ensureOfficialPackages", () => {
  it("creates the settings file on a fresh agent home", () => {
    const home = tempHome();
    expect(ensureOfficialPackages(home)).toEqual([...OFFICIAL_AGENT_PACKAGES]);
    expect(readSettings(home)).toEqual({ packages: [...OFFICIAL_AGENT_PACKAGES] });
  });

  it("keeps every other key and is a no-op on the second run", () => {
    const home = tempHome();
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ model: "x/y", packages: ["npm:pi-rewind@0.5.0"], theme: "dark" }, null, 2),
      "utf8",
    );
    expect(ensureOfficialPackages(home)).toEqual([...OFFICIAL_AGENT_PACKAGES]);
    const after = readSettings(home);
    expect(after).toEqual({
      model: "x/y",
      packages: ["npm:pi-rewind@0.5.0", ...OFFICIAL_AGENT_PACKAGES],
      theme: "dark",
    });
    // Idempotent: the second startup must not rewrite the file at all.
    const bytes = readFileSync(join(home, "settings.json"), "utf8");
    expect(ensureOfficialPackages(home)).toEqual([]);
    expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(bytes);
  });

  it("leaves an unparseable settings.json alone instead of overwriting it", () => {
    const home = tempHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), "{ this is not json", "utf8");
    expect(ensureOfficialPackages(home)).toEqual([]);
    // The bytes are kept as a .corrupt-* sibling (json-store's contract), and
    // no fresh settings.json is written in their place.
    expect(existsSync(join(home, "settings.json"))).toBe(false);
    const kept = readdirSync(home).filter((f) => f.startsWith("settings.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(home, kept[0]!), "utf8")).toBe("{ this is not json");
    // Still refused on retry — a corrupt file must not be silently replaced.
    expect(ensureOfficialPackages(home)).toEqual([]);
  });

  it("ignores a packages key of the wrong shape without rewriting the file", () => {
    const home = tempHome();
    const weird = JSON.stringify({ packages: "npm:something-else" }, null, 2);
    writeFileSync(join(home, "settings.json"), weird, "utf8");
    expect(ensureOfficialPackages(home)).toEqual([]);
    expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(weird);
  });
});

describe("buildOfficialPackagesClause (remote install half)", () => {
  it("installs only when the package is missing, and never fails the script carrying it", () => {
    const clause = buildOfficialPackagesClause();
    for (const source of OFFICIAL_AGENT_PACKAGES) {
      const name = source.replace(/^npm:/, "");
      expect(clause).toContain(`test -d $HOME/.pi/agent/npm/node_modules/${name}`);
      // The install runs INSIDE an interactive shell, as one single-quoted
      // command: that is where pi AND its node live for an nvm/asdf install
      // (ADR 0018 补记 — invoking a resolved absolute pi path dies with
      // `/usr/bin/env: 'node': No such file or directory`).
      expect(clause).toContain(`bash -ic 'PI_CODING_AGENT_DIR=$HOME/.pi/agent pi install ${source}'`);
    }
    // The npmmirror retry is the user-package mirror's own fallback (China
    // networks time out on the official registry for hours).
    expect(clause).toContain("--registry=https://registry.npmmirror.com");
    // Every clause ends in `|| true`: a registry failure, or a machine with no
    // pi at all, must not abort the apply script the clause rides on.
    expect(clause.match(/\|\| true \)/g)).toHaveLength(OFFICIAL_AGENT_PACKAGES.length);
    expect(clause.trim().split("\n")).toHaveLength(OFFICIAL_AGENT_PACKAGES.length);
  });

  it("invokes pi ONLY through the interactive shell — never a bare or absolute-path call", () => {
    const clause = buildOfficialPackagesClause();
    // Measured failure this pins: `"$P" install …` with P resolved to
    // ~/.nvm/.../bin/pi still exits 127, because the shim is
    // `#!/usr/bin/env node` and node is on the same interactive-only PATH.
    const prefixes = clause.split("pi install").slice(0, -1);
    expect(prefixes).toHaveLength(OFFICIAL_AGENT_PACKAGES.length * 2); // direct + npmmirror retry
    for (const prefix of prefixes) {
      expect(prefix.endsWith("bash -ic 'PI_CODING_AGENT_DIR=$HOME/.pi/agent ")).toBe(true);
    }
  });

  it("keeps the inner command free of single quotes (it is single-quoted)", () => {
    // interactiveShellCommand wraps the command in `'…'`, so a `'` inside would
    // break the script. Two quotes per package = the pair of open/close pairs.
    const clause = buildOfficialPackagesClause();
    expect(clause.match(/'/g)).toHaveLength(OFFICIAL_AGENT_PACKAGES.length * 4);
  });

  it("interactiveShellCommand wraps one command in a sourcing shell", () => {
    expect(interactiveShellCommand("pi install npm:x")).toBe("bash -ic 'pi install npm:x'");
  });

  it("runs the clause over `sh -s` stdin, never on argv", async () => {
    // Regression class this pins: content on argv hits Windows' 32,767-char
    // CreateProcess limit and spawn throws ENAMETOOLONG *synchronously*.
    const calls: Array<{ command: string; stdin?: string; timeoutMs?: number }> = [];
    const run = async (options: { command: string; stdin?: string; timeoutMs?: number }) => {
      calls.push(options);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    const result = await installOfficialPackagesViaExec(run, { agentHome: "/srv/pi", timeoutMs: 1000 });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("sh -s");
    expect(calls[0]!.command.length).toBeLessThan(64);
    expect(calls[0]!.stdin).toContain("test -d /srv/pi/npm/node_modules/pi-subagents");
    expect(calls[0]!.timeoutMs).toBe(1000);
  });

  it("reports a failed install instead of throwing (the caller is a connect flow)", async () => {
    const run = async () => ({ ok: false, code: 1, stdout: "", stderr: "registry down", error: "exit 1" });
    const result = await installOfficialPackagesViaExec(run);
    expect(result).toEqual({ ok: false, error: "exit 1" });
  });

  it("ensures both collaboration packages by name (ADR 0013 + ADR 0018)", () => {
    // The list is data so the local merge and the remote install halves cannot
    // drift; pin the names, because a deletion here silently removes a capability
    // the shipped text and the 保守档 instructions assume exists.
    expect([...OFFICIAL_AGENT_PACKAGES]).toEqual(["npm:pi-subagents", "npm:pi-web-access"]);
  });

  it("follows an agentDir override", () => {
    expect(buildOfficialPackagesClause("/srv/pi")).toContain("test -d /srv/pi/npm/node_modules/pi-subagents");
  });
});

describe("mergeSubagentOverrides (the 「子代理模型」 pin)", () => {
  const pin = { provider: "sf", model: "m1" };

  it("writes one fully qualified model per role, into an empty file", () => {
    const { settings, changed } = mergeSubagentOverrides({}, pin);
    expect(changed).toBe(true);
    expect(settings).toEqual({
      subagents: {
        agentOverrides: {
          analyst: { model: "sf/m1" },
          reviewer: { model: "sf/m1" },
          scout: { model: "sf/m1" },
        },
      },
    });
  });

  it("writes a bare id when no provider is known (the registry resolves it)", () => {
    const { settings } = mergeSubagentOverrides({}, { model: "m2" });
    expect((settings.subagents as never as { agentOverrides: Record<string, { model: string }> }).agentOverrides.analyst.model).toBe("m2");
  });

  it("keeps everything the user has in that file — our keys and theirs", () => {
    const before = {
      theme: "pipi-light/pipi-dark",
      packages: ["npm:pi-rewind"],
      subagents: {
        defaultModel: "cheap",
        agentOverrides: {
          oracle: { model: "their-own" },
          reviewer: { thinking: "medium" },
        },
      },
    };
    const { settings } = mergeSubagentOverrides(before as Record<string, unknown>, pin);
    const subagents = settings.subagents as Record<string, unknown>;
    expect(settings.theme).toBe("pipi-light/pipi-dark");
    expect(settings.packages).toEqual(["npm:pi-rewind"]);
    expect(subagents.defaultModel).toBe("cheap");
    expect((subagents.agentOverrides as Record<string, unknown>).oracle).toEqual({ model: "their-own" });
    // Their extra field on a role we own survives; only `model` is ours.
    expect((subagents.agentOverrides as Record<string, unknown>).reviewer).toEqual({ thinking: "medium", model: "sf/m1" });
    expect(SUBAGENT_ROLES).toHaveLength(3);
  });

  it("is a no-op (no rewrite) when the pin already matches", () => {
    const once = mergeSubagentOverrides({}, pin).settings;
    const twice = mergeSubagentOverrides(once, pin);
    expect(twice.changed).toBe(false);
    expect(twice.settings).toBe(once);
  });

  it("clearing the pin removes exactly our three model fields and prunes the rest", () => {
    const pinned = mergeSubagentOverrides({ subagents: { defaultModel: "cheap" } }, pin).settings;
    const { settings, changed } = mergeSubagentOverrides(pinned, null);
    expect(changed).toBe(true);
    expect(settings).toEqual({ subagents: { defaultModel: "cheap" } });
    // With nothing else in there, the containers go too — an unpinned install
    // must look untouched.
    const empty = mergeSubagentOverrides(mergeSubagentOverrides({}, pin).settings, null);
    expect(empty.settings).toEqual({});
  });

  it("keeps a role's other fields when the pin is cleared", () => {
    const before = { subagents: { agentOverrides: { scout: { model: "sf/m1", thinking: "low" } } } };
    const { settings } = mergeSubagentOverrides(before, null);
    expect(settings).toEqual({ subagents: { agentOverrides: { scout: { thinking: "low" } } } });
  });

  it("leaves a subagents/agentOverrides value we cannot read as an object alone", () => {
    const weird = { subagents: "nope" };
    expect(mergeSubagentOverrides(weird as Record<string, unknown>, pin)).toEqual({ settings: weird, changed: false });
    const weirdOverrides = { subagents: { agentOverrides: 7 } };
    expect(mergeSubagentOverrides(weirdOverrides as Record<string, unknown>, pin)).toEqual({ settings: weirdOverrides, changed: false });
  });
});

describe("ensureSubagentModel", () => {
  it("writes the pin into a fresh settings file and clears it again", () => {
    const home = tempHome();
    expect(ensureSubagentModel({ provider: "sf", model: "m1" }, home)).toBe(true);
    const pinned = readSettingsFile(join(home, "settings.json"), "utf8");
    expect(JSON.parse(pinned).subagents.agentOverrides.reviewer.model).toBe("sf/m1");
    // Idempotent: the second startup must not rewrite the file.
    expect(ensureSubagentModel({ provider: "sf", model: "m1" }, home)).toBe(false);
    expect(readSettingsFile(join(home, "settings.json"), "utf8")).toBe(pinned);
    // Unpin → back to "follow the session model", containers pruned.
    expect(ensureSubagentModel(null, home)).toBe(true);
    expect(JSON.parse(readSettingsFile(join(home, "settings.json"), "utf8"))).toEqual({});
  });

  it("does not touch a file it cannot parse", () => {
    const home = tempHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), "{ not json", "utf8");
    expect(ensureSubagentModel({ provider: "sf", model: "m1" }, home)).toBe(false);
    expect(existsSync(join(home, "settings.json"))).toBe(false);
  });
});

describe("mergeSubagentDisabledFeatures (子代理工具面开关，ADR 0019 决策 3)", () => {
  it("writes our feature list when the key is absent, and is idempotent", () => {
    const first = mergeSubagentDisabledFeatures({ theme: "dark" }, true);
    expect(first.changed).toBe(true);
    expect(first.settings).toEqual({ theme: "dark", subagents: { disabledFeatures: [...OWN_SUBAGENT_DISABLED_FEATURES] } });
    expect(mergeSubagentDisabledFeatures(first.settings, true).changed).toBe(false);
  });

  it("never touches a disabledFeatures list the user wrote themselves", () => {
    // Even a superset of ours is theirs: adding `watchdog` means they thought
    // about it, and silently rewriting it would be us removing a safety feature.
    const mine = { subagents: { disabledFeatures: ["panes", "watchdog"] } };
    expect(mergeSubagentDisabledFeatures(mine, true)).toEqual({ settings: mine, changed: false });
    expect(mergeSubagentDisabledFeatures(mine, false)).toEqual({ settings: mine, changed: false });
  });

  it("clearing removes only our own key and prunes the empty container", () => {
    const on = mergeSubagentDisabledFeatures({}, true).settings;
    const off = mergeSubagentDisabledFeatures(on, false);
    expect(off.changed).toBe(true);
    expect(off.settings).toEqual({});
    // Clearing when there is nothing of ours to clear is a no-op.
    expect(mergeSubagentDisabledFeatures({ subagents: { defaultModel: "x" } }, false).changed).toBe(false);
  });

  it("preserves every other subagents key — the model pin lives in the same object", () => {
    const settings = {
      subagents: {
        defaultModel: "provider/model",
        agentOverrides: { oracle: { model: "x" } },
        disabledFeatures: ["panes"],
      },
    };
    const next = mergeSubagentDisabledFeatures(settings, true).settings;
    expect((next.subagents as Record<string, unknown>).defaultModel).toBe("provider/model");
    expect((next.subagents as Record<string, unknown>).agentOverrides).toEqual({ oracle: { model: "x" } });
  });

  it("does not fight a non-object subagents value", () => {
    const odd = { subagents: "nope" };
    expect(mergeSubagentDisabledFeatures(odd, true)).toEqual({ settings: odd, changed: false });
  });

  it("is a file-level no-op when it is already in the desired state", () => {
    const home = tempHome();
    expect(ensureSubagentToolSurface(true, home)).toBe(true);
    expect(readSettings(home)).toMatchObject({ subagents: { disabledFeatures: [...OWN_SUBAGENT_DISABLED_FEATURES] } });
    expect(ensureSubagentToolSurface(true, home)).toBe(false);
    expect(ensureSubagentToolSurface(false, home)).toBe(true);
    expect(readSettings(home)).toEqual({});
  });
});
