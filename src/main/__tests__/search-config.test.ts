// search-config — the app's half of pi-web-access's web-search.json (ADR 0018).
// Pinned here: the path chain (it must resolve to the file the extension will
// read), the create-only keyless default, preset application (BYOK, never a
// stored key we invented), and the merge the remote sync runs — local-managed
// keys win, remote-only keys survive, nothing else moves.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applySearchPreset,
  resolveRemoteSearchConfigFile,
  ensureDefaultSearchConfig,
  getWebSearchStatus,
  mergeWebSearchConfig,
  pickWebSearchConfigDir,
  remoteWebSearchTarget,
  resolveLocalWebSearchConfigPath,
  writeProviderField,
} from "../search-config";
import { MANAGED_SEARCH_CONFIG_KEYS, SEARCH_PRESETS } from "../../shared/search-presets";

let dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "searchcfg-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function fakeHome(files: string[]): { home: string; exists: (file: string) => boolean } {
  const home = tempDir();
  for (const rel of files) {
    const abs = join(home, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, "{}", "utf8");
  }
  return { home, exists: (file) => existsSync(file) };
}

describe("pickWebSearchConfigDir (mirrors the extension's chain)", () => {
  it("prefers the agent dir when it holds the config", () => {
    const home = fakeHome([".pi/agent/web-search.json", ".pi/web-search.json"]);
    expect(pickWebSearchConfigDir(join(home.home, ".pi", "agent"), join(home.home, ".pi"), home.exists)).toBe(
      join(home.home, ".pi", "agent"),
    );
  });

  it("falls back to the legacy ~/.pi dotfile when only that exists", () => {
    const home = fakeHome([".pi/web-search.json"]);
    expect(pickWebSearchConfigDir(join(home.home, ".pi", "agent"), join(home.home, ".pi"), home.exists)).toBe(
      join(home.home, ".pi"),
    );
  });

  it("defaults to the agent dir on a fresh machine", () => {
    const home = fakeHome([]);
    expect(pickWebSearchConfigDir(join(home.home, ".pi", "agent"), join(home.home, ".pi"), home.exists)).toBe(
      join(home.home, ".pi", "agent"),
    );
  });
});

describe("resolveLocalWebSearchConfigPath", () => {
  it("honors PI_CODING_AGENT_DIR above everything", () => {
    const explicit = join(tempDir(), "custom-agent");
    const path = resolveLocalWebSearchConfigPath({ PI_CODING_AGENT_DIR: explicit } as NodeJS.ProcessEnv);
    expect(path).toBe(join(explicit, "web-search.json"));
  });

  it("uses the XDG dir when XDG_CONFIG_HOME is set and nothing exists yet", () => {
    const home = tempDir();
    const path = resolveLocalWebSearchConfigPath({ XDG_CONFIG_HOME: home } as NodeJS.ProcessEnv, home);
    expect(path).toBe(join(home, "pi", "web-search.json"));
  });

  it("prefers an existing XDG config, then the legacy dotfile, under XDG", () => {
    const home = tempDir();
    const xdgFile = join(home, "pi", "web-search.json");
    const legacyFile = join(home, ".pi", "web-search.json");
    mkdirSync(join(home, "pi"), { recursive: true });
    mkdirSync(join(home, ".pi"), { recursive: true });
    writeFileSync(legacyFile, "{}", "utf8");
    const env = { XDG_CONFIG_HOME: home } as NodeJS.ProcessEnv;
    expect(resolveLocalWebSearchConfigPath(env, home)).toBe(legacyFile);
    writeFileSync(xdgFile, "{}", "utf8");
    expect(resolveLocalWebSearchConfigPath(env, home)).toBe(xdgFile);
  });

  it("remoteWebSearchTarget pins the override and chains otherwise", () => {
    expect(remoteWebSearchTarget("/home/u", "/srv/pi")).toEqual({
      file: "/srv/pi/web-search.json",
      agentFile: "/srv/pi/web-search.json",
      legacyFile: "/srv/pi/web-search.json",
    });
    expect(remoteWebSearchTarget("/home/u", undefined)).toEqual({
      file: "/home/u/.pi/agent/web-search.json",
      agentFile: "/home/u/.pi/agent/web-search.json",
      legacyFile: "/home/u/.pi/web-search.json",
    });
  });
});

describe("writeProviderField", () => {
  it("respects the extension's `searchProvider ?? provider` seniority", () => {
    expect(writeProviderField({}, "bocha")).toEqual({ provider: "bocha" });
    // A user's existing searchProvider keeps carrying the value — writing
    // `provider` next to it would be silently ignored by the extension.
    expect(writeProviderField({ searchProvider: "exa", other: 1 }, "bocha")).toEqual({
      searchProvider: "bocha",
      other: 1,
    });
  });
});

describe("mergeWebSearchConfig (what crosses to a remote)", () => {
  const local = { provider: "bocha", bochaApiKey: "local-key", workflow: "none" };

  it("lets a locally-set managed key overwrite the remote one", () => {
    const { merged, changed } = mergeWebSearchConfig(local, { provider: "exa" });
    expect(changed).toBe(true);
    expect(merged.provider).toBe("bocha");
  });

  it("leaves remote-only keys and non-managed settings exactly as they are", () => {
    const remote = { provider: "exa", exaApiKey: "remote-only", fetch: { defaultMode: "raw" } };
    const { merged } = mergeWebSearchConfig(local, remote);
    expect(merged.exaApiKey).toBe("remote-only");
    expect(merged.fetch).toEqual({ defaultMode: "raw" });
    // `workflow` is present locally but NOT managed → remote decides (absent here).
    expect("workflow" in merged).toBe(false);
  });

  it("reports no change when the remote already carries the managed keys", () => {
    const { changed } = mergeWebSearchConfig(local, { provider: "bocha", bochaApiKey: "local-key" });
    expect(changed).toBe(false);
  });

  it("never deletes a managed key that is absent locally", () => {
    const { merged, changed } = mergeWebSearchConfig({ provider: "bocha" }, { bochaApiKey: "remote" });
    expect(changed).toBe(true);
    expect(merged.bochaApiKey).toBe("remote");
  });

  it("every preset key field is a managed key (the two lists cannot drift)", () => {
    for (const preset of SEARCH_PRESETS) {
      if (preset.apiKeyField) expect(MANAGED_SEARCH_CONFIG_KEYS).toContain(preset.apiKeyField);
    }
    expect(MANAGED_SEARCH_CONFIG_KEYS).toContain("provider");
    expect(MANAGED_SEARCH_CONFIG_KEYS).toContain("searchProvider");
  });
});

describe("ensureDefaultSearchConfig (create-only)", () => {
  let home: string;

  beforeEach(() => {
    home = tempDir();
  });

  const env = (): NodeJS.ProcessEnv => ({ PI_CODING_AGENT_DIR: home } as NodeJS.ProcessEnv);

  it("writes the keyless default on a fresh install", () => {
    expect(ensureDefaultSearchConfig(env())).toBe(true);
    const config = JSON.parse(readFileSync(join(home, "web-search.json"), "utf8"));
    expect(config.provider).toBe("anysearch");
  });

  it("is a no-op once the file exists, even with an empty object", () => {
    ensureDefaultSearchConfig(env());
    expect(ensureDefaultSearchConfig(env())).toBe(false);
    // A user who cleared the file stays cleared: we do not re-seed over it.
    writeFileSync(join(home, "web-search.json"), "{}\n", "utf8");
    expect(ensureDefaultSearchConfig(env())).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "web-search.json"), "utf8"))).toEqual({});
  });

  it("never touches a config that already holds a key of its own", () => {
    writeFileSync(join(home, "web-search.json"), JSON.stringify({ bochaApiKey: "k" }), "utf8");
    expect(ensureDefaultSearchConfig(env())).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "web-search.json"), "utf8"))).toEqual({ bochaApiKey: "k" });
  });
});

describe("applySearchPreset", () => {
  let home: string;

  beforeEach(() => {
    home = tempDir();
    process.env.PI_CODING_AGENT_DIR = home;
  });

  afterEach(() => {
    delete process.env.PI_CODING_AGENT_DIR;
  });

  const read = () => JSON.parse(readFileSync(join(home, "web-search.json"), "utf8"));

  it("writes the provider plus the pasted key, preserving everything else", () => {
    writeFileSync(join(home, "web-search.json"), JSON.stringify({ workflow: "none", bochaApiKey: "old" }), "utf8");
    const status = applySearchPreset("bocha", "  new-key  ");
    expect(read()).toEqual({ workflow: "none", bochaApiKey: "new-key", provider: "bocha" });
    expect(status.provider).toBe("bocha");
    expect(status.setKeys).toEqual(["bochaApiKey"]);
  });

  it("switches the provider the extension actually reads when searchProvider exists", () => {
    writeFileSync(join(home, "web-search.json"), JSON.stringify({ searchProvider: "exa" }), "utf8");
    applySearchPreset("bocha", "k");
    expect(read().searchProvider).toBe("bocha");
    expect(read().provider).toBeUndefined();
  });

  it("applies a keyless preset with no key at all", () => {
    applySearchPreset("anysearch");
    expect(read().provider).toBe("anysearch");
  });

  it("refuses an empty key on a keyed preset and writes nothing", () => {
    expect(() => applySearchPreset("bocha")).toThrow(/API Key/);
    expect(existsSync(join(home, "web-search.json"))).toBe(false);
  });

  it("refuses an unknown preset", () => {
    expect(() => applySearchPreset("nope")).toThrow(/未知搜索模板/);
  });

  it("reports status without ever returning key VALUES", () => {
    writeFileSync(join(home, "web-search.json"), JSON.stringify({ provider: "exa", exaApiKey: "super-secret" }), "utf8");
    const status = getWebSearchStatus();
    expect(status.provider).toBe("exa");
    expect(status.setKeys).toEqual(["exaApiKey"]);
    expect(JSON.stringify(status)).not.toContain("super-secret");
  });
});


describe("resolveRemoteSearchConfigFile (the extension's chain, XDG included)", () => {
  const target = (xdg?: string) => remoteWebSearchTarget("/home/u", undefined, xdg);
  const exists = (...files: string[]) => (f: string) => files.includes(f);

  it("without XDG: agent-dir copy wins, then the legacy dotfile, then the agent dir", () => {
    const t = target();
    expect(resolveRemoteSearchConfigFile(t, undefined, exists(t.agentFile, t.legacyFile))).toBe(t.agentFile);
    expect(resolveRemoteSearchConfigFile(t, undefined, exists(t.legacyFile))).toBe(t.legacyFile);
    expect(resolveRemoteSearchConfigFile(t, undefined, exists())).toBe(t.agentFile);
  });

  it("with XDG: the XDG file wins — and the agent-dir copy is NOT consulted", () => {
    // Measured shape on a server that exports XDG_CONFIG_HOME: the extension's
    // own branch only looks at the XDG dir, then the legacy dotfile, then the
    // XDG dir. Writing the agent-dir copy there would never be read.
    const t = target("/data/xdg");
    expect(t.xdgFile).toBe("/data/xdg/pi/web-search.json");
    expect(resolveRemoteSearchConfigFile(t, "/data/xdg", exists(t.xdgFile!, t.agentFile))).toBe(t.xdgFile);
    expect(resolveRemoteSearchConfigFile(t, "/data/xdg", exists(t.agentFile))).toBe(t.xdgFile);
  });

  it("with XDG, an existing legacy dotfile still wins over the fresh XDG path", () => {
    const t = target("/data/xdg");
    expect(resolveRemoteSearchConfigFile(t, "/data/xdg", exists(t.legacyFile))).toBe(t.legacyFile);
  });

  it("an agentDir override collapses the chain to that directory", () => {
    const t = remoteWebSearchTarget("/home/u", "/srv/pi", "/data/xdg");
    expect(t.xdgFile).toBeUndefined();
    expect(resolveRemoteSearchConfigFile(t, "/data/xdg", exists())).toBe("/srv/pi/web-search.json");
    expect(t.file).toBe("/srv/pi/web-search.json");
  });
});
