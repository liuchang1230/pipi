// search-config-sync — carrying the local web-search.json's managed keys to a
// remote/WSL target on connect (ADR 0018). Pinned here: the scripts are
// quote-free and content-safe, the probe resolves the live target the way
// pi-web-access would, a target that already carries the bytes costs zero round
// trips, and an unparseable remote file is preserved rather than clobbered.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildSshSearchConfigApply,
  buildSshSearchConfigProbe,
  localSearchConfigBytes,
  markSearchConfigCarried,
  parseSshProbe,
  parseXdg,
  xdgResolveCommand,
  searchConfigDue,
  syncSearchConfigViaSftp,
  syncSearchConfigViaSsh,
  syncSearchConfigWsl,
} from "../search-config-sync";
import type { RunResult } from "../runner";

let dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "searchsync-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("the ssh scripts", () => {
  it("probe builds paths inside the script so the REMOTE shell expands $HOME", () => {
    const probe = buildSshSearchConfigProbe();
    // A base64-decoded "$HOME/…" string would NOT expand a second time — the
    // assignment is what makes the remote home real.
    expect(probe).toContain('A="$HOME/.pi/agent/web-search.json"');
    expect(probe).toContain('Q="$HOME/.pi/web-search.json"');
    expect(probe).toContain('elif [ -f "$A" ]');
    expect(probe).toContain("__PIPI_WS__");
  });

  it("apply embeds the payload base64 and only renames after a successful decode", () => {
    const script = buildSshSearchConfigApply("/home/u/.pi/agent/web-search.json", '{"provider":"bocha"}\n');
    const lines = script.split("\n");
    expect(lines[0]).toBe("set -e");
    // The payload line carries the bytes as base64 and nothing else — the bytes
    // never touch the shell as text (only the resolved $P variable is quoted).
    const payloadLine = lines.find((l) => l.includes("base64 -d >"))!;
    expect(payloadLine).toMatch(/^echo [A-Za-z0-9+/=]+ \| base64 -d > /);
    expect(lines.some((l) => l.startsWith("mv -f"))).toBe(true);
  });

  it("parses the probe's marker + payload, and refuses a marker-less answer", () => {
    const payload = Buffer.from('{"provider":"exa"}', "utf8").toString("base64");
    const parsed = parseSshProbe(`__PIPI_WS__/home/u/.pi/agent/web-search.json\n${payload}\n`);
    expect(parsed.file).toBe("/home/u/.pi/agent/web-search.json");
    expect(Buffer.from(parsed.text.replace(/\s+/g, ""), "base64").toString("utf8")).toBe('{"provider":"exa"}');
    // No marker → empty file: the caller must refuse rather than guess a target.
    expect(parseSshProbe("garbage").file).toBe("");
  });
});

describe("the carry digest gate", () => {
  it("is due on the first sight and not due once marked", () => {
    const bytes = '{"provider":"anysearch"}\n';
    expect(searchConfigDue("srv", bytes)).toBe(true);
    markSearchConfigCarried("srv", bytes);
    expect(searchConfigDue("srv", bytes)).toBe(false);
    // Changed bytes → due again; a different target has its own record.
    expect(searchConfigDue("srv", '{"provider":"bocha"}\n')).toBe(true);
    expect(searchConfigDue("other", bytes)).toBe(true);
  });

  it("has nothing to carry when the local file is absent", () => {
    delete process.env.PI_CODING_AGENT_DIR;
    // The developer's real machine may have a config; only assert the absent case
    // through the injected-env path, which cannot be fooled by the real home.
    process.env.PI_CODING_AGENT_DIR = join(tempDir(), "empty-agent");
    expect(localSearchConfigBytes()).toBeNull();
    delete process.env.PI_CODING_AGENT_DIR;
  });
});

describe("syncSearchConfigWsl (\\wsl$ UNC)", () => {
  it("creates the agent-dir file on a fresh distro", () => {
    const home = tempDir();
    const result = syncSearchConfigWsl(home, '{"provider":"bocha","bochaApiKey":"k"}\n');
    expect(result.ok).toBe(true);
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "web-search.json"), "utf8"));
    expect(written).toEqual({ provider: "bocha", bochaApiKey: "k" });
    expect(existsSync(join(home, ".pi", "agent", "web-search.json.pipi-tmp"))).toBe(false);
  });

  it("merges into the existing file, keeping distro-only settings", () => {
    const home = tempDir();
    const file = join(home, ".pi", "agent", "web-search.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(file, JSON.stringify({ provider: "exa", exaApiKey: "remote", fetch: { defaultMode: "raw" } }), "utf8");
    const result = syncSearchConfigWsl(home, '{"provider":"bocha","bochaApiKey":"k"}\n');
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      provider: "bocha",
      exaApiKey: "remote",
      bochaApiKey: "k",
      fetch: { defaultMode: "raw" },
    });
  });

  it("writes the legacy dotfile when that is the live one", () => {
    const home = tempDir();
    mkdirSync(join(home, ".pi"), { recursive: true });
    const legacy = join(home, ".pi", "web-search.json");
    writeFileSync(legacy, JSON.stringify({ provider: "exa" }), "utf8");
    const result = syncSearchConfigWsl(home, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(true);
    expect(result.file).toBe(legacy);
    expect(JSON.parse(readFileSync(legacy, "utf8")).provider).toBe("bocha");
    expect(existsSync(join(home, ".pi", "agent", "web-search.json"))).toBe(false);
  });

  it("preserves a remote file it cannot parse instead of overwriting it", () => {
    const home = tempDir();
    const file = join(home, ".pi", "agent", "web-search.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(file, "{ not json", "utf8");
    const result = syncSearchConfigWsl(home, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/无法解析/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("does nothing when there is nothing to carry", () => {
    const home = tempDir();
    const result = syncSearchConfigWsl(home, null);
    expect(result.ok).toBe(true);
    expect(existsSync(join(home, ".pi"))).toBe(false);
  });
});

describe("syncSearchConfigViaSftp", () => {
  function mockClient(remoteFiles: Map<string, string | Buffer>) {
    const puts: Array<{ path: string; content: Buffer }> = [];
    const renames: Array<{ from: string; to: string }> = [];
    return {
      client: {
        exists: async (path: string) => remoteFiles.has(path) && "-",
        get: async (path: string) => {
          const v = remoteFiles.get(path);
          if (v === undefined) throw new Error("No such file");
          return v;
        },
        put: async (content: Buffer, path: string) => {
          puts.push({ path, content });
          remoteFiles.set(path, content);
        },
        posixRename: async (from: string, to: string) => {
          if (!remoteFiles.has(from)) throw new Error(`No such file: ${from}`);
          renames.push({ from, to });
          remoteFiles.set(to, remoteFiles.get(from)!);
          remoteFiles.delete(from);
        },
      },
      puts,
      renames,
    };
  }

  it("creates the agent-dir config on a fresh server", async () => {
    const files = new Map<string, string | Buffer>();
    const { client, puts, renames } = mockClient(files);
    const result = await syncSearchConfigViaSftp(client as never, "/home/u", undefined, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(true);
    expect([...files.keys()]).toEqual(["/home/u/.pi/agent/web-search.json"]);
    // Atomic: the payload only ever lands on a temp path first.
    expect(puts[0]!.path).toMatch(/\.pipi-tmp$/);
    expect(renames[0]).toEqual({
      from: "/home/u/.pi/agent/web-search.json.pipi-tmp",
      to: "/home/u/.pi/agent/web-search.json",
    });
  });

  it("targets the pinned <agentDir>/web-search.json when the spawn sets the env", async () => {
    const files = new Map<string, string | Buffer>();
    const { client } = mockClient(files);
    const result = await syncSearchConfigViaSftp(client as never, "/home/u", "/srv/pi", '{"provider":"bocha"}\n');
    expect(result.ok).toBe(true);
    expect([...files.keys()]).toEqual(["/srv/pi/web-search.json"]);
  });

  it("merges into the live file and touches only the temp path + target", async () => {
    const live = "/home/u/.pi/agent/web-search.json";
    const files = new Map<string, string | Buffer>([[live, JSON.stringify({ provider: "exa", exaApiKey: "keep" })]]);
    const { client } = mockClient(files);
    const result = await syncSearchConfigViaSftp(client as never, "/home/u", undefined, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(files.get(live)))).toEqual({ provider: "bocha", exaApiKey: "keep" });
  });

  it("writes nothing when the server already carries the managed keys", async () => {
    const live = "/home/u/.pi/agent/web-search.json";
    const files = new Map<string, string | Buffer>([[live, JSON.stringify({ provider: "bocha" })]]);
    const { client, puts } = mockClient(files);
    const result = await syncSearchConfigViaSftp(client as never, "/home/u", undefined, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(true);
    expect(puts).toEqual([]);
  });

  it("fails without writing when the remote file cannot be parsed", async () => {
    const live = "/home/u/.pi/agent/web-search.json";
    const files = new Map<string, string | Buffer>([[live, "{ not json"]]);
    const { client, puts } = mockClient(files);
    const result = await syncSearchConfigViaSftp(client as never, "/home/u", undefined, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/无法解析/);
    expect(puts).toEqual([]);
    expect(String(files.get(live))).toBe("{ not json");
  });

  it("does nothing when there is nothing to carry", async () => {
    const { client, puts } = mockClient(new Map());
    const result = await syncSearchConfigViaSftp(client as never, "/home/u", undefined, null);
    expect(result.ok).toBe(true);
    expect(puts).toEqual([]);
    expect(result.changed).toBe(false);
  });
});

describe("syncSearchConfigViaSsh (probe → merge → apply)", () => {
  /** A fake remote: answers from a queue, records every script it is handed. */
  function fakeRunner(responses: Array<Partial<RunResult>>) {
    const calls: Array<{ command: string; stdin: string }> = [];
    const run = async (options: { command: string; stdin?: string }) => {
      calls.push({ command: options.command, stdin: options.stdin ?? "" });
      return { ok: true, code: 0, stdout: "", stderr: "", ...(responses[calls.length - 1] ?? {}) } as RunResult;
    };
    return { run, calls };
  }

  const probeAnswer = (file: string, config: Record<string, unknown>): Partial<RunResult> => ({
    ok: true,
    stdout: `__PIPI_WS__${file}\n${Buffer.from(JSON.stringify(config), "utf8").toString("base64")}\n`,
  });

  it("merges into the probed file and applies through tmp+mv", async () => {
    const target = "/home/u/.pi/web-search.json";
    const { run, calls } = fakeRunner([
      probeAnswer(target, { provider: "exa", exaApiKey: "keep" }),
      { ok: true },
    ]);
    const result = await syncSearchConfigViaSsh(run, '{"provider":"bocha","bochaApiKey":"k"}\n');
    expect(result.ok).toBe(true);
    expect(result.file).toBe(target);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.command === "sh -s")).toBe(true);
    const payload = /^echo ([A-Za-z0-9+/=]+) \|/m.exec(calls[1]!.stdin)![1]!;
    const applied = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    expect(applied).toEqual({ provider: "bocha", exaApiKey: "keep", bochaApiKey: "k" });
  });

  it("skips the apply when the remote already carries the managed keys", async () => {
    const { run, calls } = fakeRunner([probeAnswer("/home/u/.pi/agent/web-search.json", { provider: "bocha" })]);
    const result = await syncSearchConfigViaSsh(run, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("refuses to guess a target when the probe has no marker", async () => {
    const { run, calls } = fakeRunner([{ ok: true, stdout: "garbage" }]);
    const result = await syncSearchConfigViaSsh(run, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no target path/);
    expect(calls).toHaveLength(1);
  });

  it("preserves a probe payload it cannot parse instead of applying", async () => {
    const { run, calls } = fakeRunner([
      { ok: true, stdout: `__PIPI_WS__/home/u/.pi/agent/web-search.json\n${Buffer.from("{ not json", "utf8").toString("base64")}\n` },
    ]);
    const result = await syncSearchConfigViaSsh(run, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/无法解析/);
    expect(calls).toHaveLength(1);
  });

  it("reports a probe failure instead of throwing", async () => {
    const { run } = fakeRunner([{ ok: false, error: "no route to host" }]);
    const result = await syncSearchConfigViaSsh(run, '{"provider":"bocha"}\n');
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no route to host");
  });
});

describe("XDG resolution (ADR 0018 补记二)", () => {
  it("asks the INTERACTIVE shell, filters to an absolute path", () => {
    const cmd = xdgResolveCommand();
    // A non-interactive ssh shell does not have XDG_CONFIG_HOME; the remote pi
    // inherits it from `bash -ic`, so that is the shell we must ask.
    expect(cmd).toContain("bash -ic");
    expect(cmd).toContain("${XDG_CONFIG_HOME:-}");
    expect(cmd).toContain("grep '^/'");
  });

  it("parses the probe output, ignoring shell noise and empty answers", () => {
    const NL = String.fromCharCode(10);
    expect(parseXdg(`/data/xdg${NL}`)).toBe("/data/xdg");
    expect(parseXdg(["bash: cannot set terminal process group", "/data/xdg", ""].join(NL))).toBe("/data/xdg");
    expect(parseXdg("/data/xdg/")).toBe("/data/xdg");
    expect(parseXdg("")).toBeUndefined();
    expect(parseXdg("/")).toBeUndefined();
    expect(parseXdg("relative/path")).toBeUndefined();
  });

  it("the ssh probe carries the whole chain, including the XDG branch", () => {
    const probe = buildSshSearchConfigProbe();
    expect(probe).toContain("$X/pi/web-search.json");
    expect(probe).toContain('A="$HOME/.pi/agent/web-search.json"');
    expect(probe).toContain('Q="$HOME/.pi/web-search.json"');
    // Never fails the transport just because the file is absent.
    expect(probe).toContain("|| true");
  });
});
