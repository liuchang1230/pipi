// Real-remote e2e for the collaboration-layer sync (ADR 0018), opt-in:
//   PIPI_REMOTE_E2E=1 npx vitest run src/main/__tests__/remote-collab-e2e.test.ts
//
// Why opt-in: `npm test` stays hermetic and offline. This file talks to a REAL
// server taken from the app's own remote-history.json (the same source
// scripts/probe-sftp-channel.mjs uses), so it must never run by accident.
// Credentials are read, never printed.
//
// What only a real server can prove, and is therefore the point of this file:
//   - the SFTP transport (the one a password profile actually uses) against a
//     real ssh2 server, including the live-file resolution chain;
//   - the ssh `sh -s` probe/apply scripts executed by a REAL remote shell over
//     real ssh — the WSL e2e runs them through wsl.exe, which does not exercise
//     ssh's own transport layer;
//   - idempotency against a server that already carries app content (real
//     journals, not fixtures).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import SftpClient from "ssh2-sftp-client";
import {
  localSearchConfigBytes,
  searchConfigDue,
  syncSearchConfigViaSftp,
  syncSearchConfigViaSsh,
} from "../search-config-sync";
import { syncAgentHomeViaSsh, syncExtensionsViaSftp, SHIPPED_EXTENSION_FILES, SHIPPED_GLOBAL_FILES } from "../extension-sync";
import { installOfficialPackagesViaExec } from "../pi-settings";
import { runSsh2Command } from "../ssh2-exec";
import { describePackageDrift, planMirror, probeRemotePackages, readLocalPackages, reconcilePackages } from "../package-mirror";
import type { CommandRunner } from "../runner";
import type { Client, ClientChannel } from "ssh2";

const ENABLED = process.env.PIPI_REMOTE_E2E === "1";

interface Profile {
  host: string;
  user: string;
  port?: number;
  password?: string;
}

/** The first password profile in the app's own history — the shape the app uses
 *  for its SFTP path. Env vars address a different machine. */
function readProfile(): Profile | null {
  const fromEnv = process.env.PIPI_REMOTE_E2E_HOST;
  if (fromEnv) {
    return {
      host: fromEnv,
      user: process.env.PIPI_REMOTE_E2E_USER ?? "root",
      port: Number(process.env.PIPI_REMOTE_E2E_PORT ?? 22),
      password: process.env.PIPI_REMOTE_E2E_PASSWORD,
    };
  }
  try {
    const file = join(process.env.APPDATA ?? "", "pipi", "remote-history.json");
    const entries = JSON.parse(readFileSync(file, "utf8")) as Profile[];
    return entries.find((e) => e.host && e.user && e.password) ?? null;
  } catch {
    return null;
  }
}

const PROFILE = readProfile();
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

describe.skipIf(!ENABLED || !PROFILE)("collaboration layer on a real remote server (opt-in)", () => {
  let home = ""; // remote home, e.g. /home/crscu
  let agentDir = ""; // <home>/.pi/agent
  let scratch = ""; // remote scratch dir for a scratch HOME
  let legacyConfigPath = "";
  let legacyConfigBefore: string | null = null;
  let localHome = ""; // LOCAL temp agent dir: keeps the dev's own config out of this
  let conn: Client;
  let sftp: SftpClient;
  let putCount = 0;

  /** One ssh2 connection, reused: `exec` for the ssh transport, `sftp` for the
   *  SFTP transport — the same auth material a password profile gives the app. */
  const exec = async (command: string, stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
      conn.exec(command, (err, stream: ClientChannel) => {
        if (err) return reject(err);
        let stdout = "";
        let stderr = "";
        let code = 0;
        stream
          .on("data", (d: Buffer) => (stdout += d.toString("utf8")))
          .on("exit", (c: number | null) => (code = c ?? 0))
          .stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
        stream.on("close", () => resolve({ code, stdout, stderr }));
        stream.end(stdin ?? "");
      });
    });

  /** A CommandRunner bound to the real remote shell over ssh2 exec. The app's
   *  key-auth path is ssh.exe with the same `sh -s` + stdin contract. */
  const sshRunner: CommandRunner = ({ command, stdin }) =>
    exec(command, stdin).then(
      (r) => ({ ok: r.code === 0, code: r.code, stdout: r.stdout, stderr: r.stderr }),
      (e) => ({ ok: false, code: 1, stdout: "", stderr: String(e), error: String(e) }),
    );

  const remoteRead = async (path: string): Promise<string | null> => {
    try {
      const data = (await sftp.get(path)) as string | Buffer;
      return Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    } catch {
      return null;
    }
  };
  const remoteWrite = async (path: string, content: string): Promise<void> => {
    await sftp.put(Buffer.from(content, "utf8"), path);
  };
  const remoteSha = async (path: string): Promise<string | null> => {
    const text = await remoteRead(path);
    return text === null ? null : sha256(text);
  };
  const writeLocalConfig = (config: Record<string, unknown>): void => {
    mkdirSync(localHome, { recursive: true });
    writeFileSync(join(localHome, "web-search.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  };

  beforeAll(async () => {
    const { Client: SshClient } = createRequire(import.meta.url)("ssh2") as typeof import("ssh2");
    conn = new SshClient();
    await new Promise<void>((resolve, reject) => {
      conn
        .on("ready", () => resolve())
        .on("error", (e) => reject(e))
        .connect({
          host: PROFILE!.host,
          port: PROFILE!.port ?? 22,
          username: PROFILE!.user,
          password: PROFILE!.password,
          readyTimeout: 20_000,
        });
    });
    sftp = new SftpClient();
    await sftp.connect({
      host: PROFILE!.host,
      port: PROFILE!.port ?? 22,
      username: PROFILE!.user,
      password: PROFILE!.password,
      readyTimeout: 20_000,
    });
    // Count every upload: "idempotent" must mean zero writes, not "same bytes".
    const realPut = sftp.put.bind(sftp);
    sftp.put = ((...args: Parameters<typeof realPut>) => {
      putCount += 1;
      return realPut(...args);
    }) as typeof sftp.put;

    home = (await sftp.realPath(".")) as unknown as string;
    agentDir = `${home}/.pi/agent`;
    scratch = `${home}/.pipi-e2e-${process.pid}-${Date.now()}`;
    await exec(`mkdir -p ${scratch}`);

    // The live config on this box is the LEGACY ~/.pi/web-search.json (no
    // PI_CODING_AGENT_DIR, no XDG, no agent-dir copy) — exactly the chain
    // search-config.ts mirrors. Snapshot it for restore.
    legacyConfigPath = `${home}/.pi/web-search.json`;
    legacyConfigBefore = await remoteRead(legacyConfigPath);
    localHome = mkdtempSync(join(tmpdir(), "pipi-remote-e2e-local-"));
    process.env.PI_CODING_AGENT_DIR = localHome;
  }, 60_000);

  afterAll(async () => {
    delete process.env.PI_CODING_AGENT_DIR;
    if (localHome) rmSync(localHome, { recursive: true, force: true });
    try {
      // Restore the real config byte-for-byte; remove the scratch HOME.
      if (legacyConfigBefore !== null) await remoteWrite(legacyConfigPath, legacyConfigBefore);
      if (scratch) await exec(`rm -rf ${scratch}`);
    } finally {
      await sftp?.end().catch(() => {});
      conn?.end();
    }
  }, 60_000);

  it("the local resolution chain matches this box's real state", async () => {
    // No agent-dir copy and no XDG on this machine → the chain must land on the
    // legacy dotfile, and that file must be the one we read/merge.
    expect(await remoteRead(`${agentDir}/web-search.json`)).toBeNull();
    expect(legacyConfigBefore).not.toBeNull();
    // A REAL user config: the merge has something worth preserving.
    expect((JSON.parse(legacyConfigBefore!) as Record<string, unknown>).summaryModel).toBeTruthy();
  }, 60_000);

  it("carries nothing when the local config has no managed keys", async () => {
    writeLocalConfig({ workflow: "none" });
    const before = await remoteSha(legacyConfigPath);
    const puts = putCount;
    const result = await syncSearchConfigViaSftp(sftp, home, undefined, localSearchConfigBytes());
    expect(result.ok).toBe(true);
    expect(await remoteSha(legacyConfigPath)).toBe(before);
    expect(putCount).toBe(puts);
  }, 120_000);

  it("SFTP: merges the managed keys into the LIVE legacy file, keeping the user's own", async () => {
    writeLocalConfig({ provider: "bocha", bochaApiKey: "e2e-key-not-real" });
    const result = await syncSearchConfigViaSftp(sftp, home, undefined, localSearchConfigBytes());
    expect(result.ok).toBe(true);
    // It resolved the legacy path, not the agent-dir default.
    expect(result.file).toBe(legacyConfigPath);

    const after = JSON.parse((await remoteRead(legacyConfigPath))!) as Record<string, unknown>;
    expect(after.provider).toBe("bocha");
    expect(after.bochaApiKey).toBe("e2e-key-not-real");
    const before = JSON.parse(legacyConfigBefore!) as Record<string, unknown>;
    expect(after.summaryModel).toBe(before.summaryModel);
    expect(after.workflow).toBe(before.workflow);
    // No temp file left behind on the real disk.
    expect(await remoteSha(`${legacyConfigPath}.pipi-tmp`)).toBeNull();
  }, 120_000);

  it("SFTP: a second sync with the same bytes uploads nothing", async () => {
    const puts = putCount;
    const result = await syncSearchConfigViaSftp(sftp, home, undefined, localSearchConfigBytes());
    expect(result.ok).toBe(true);
    expect(putCount).toBe(puts);
  }, 120_000);

  it("ssh: the real remote shell runs the probe/apply scripts and lands the same result", async () => {
    if (legacyConfigBefore !== null) await remoteWrite(legacyConfigPath, legacyConfigBefore);
    writeLocalConfig({ provider: "exa", exaApiKey: "e2e-exa-key" });
    const result = await syncSearchConfigViaSsh(sshRunner, localSearchConfigBytes());
    expect(result.ok).toBe(true);
    expect(result.file).toBe(legacyConfigPath);
    const after = JSON.parse((await remoteRead(legacyConfigPath))!) as Record<string, unknown>;
    expect(after.provider).toBe("exa");
    expect(after.exaApiKey).toBe("e2e-exa-key");
    expect(after.summaryModel).toBe((JSON.parse(legacyConfigBefore!) as Record<string, unknown>).summaryModel);
  }, 120_000);

  it("delivers the root AGENTS.md while the already-synced roots cost nothing", async () => {
    const rootAgents = `${agentDir}/AGENTS.md`;
    const existedBefore = (await remoteRead(rootAgents)) !== null;

    const result = await syncExtensionsViaSftp(sftp, home, undefined);
    expect(result.ok).toBe(true);
    expect(result.instructionsShadowed ?? false).toBe(false);

    // The shipped bytes are what a real SFTP round-trip produced.
    for (const { relPath, content } of SHIPPED_GLOBAL_FILES) {
      expect(await remoteSha(`${agentDir}/${relPath}`), relPath).toBe(sha256(content));
    }
    if (!existedBefore) expect(result.uploaded).toContain(rootAgents);
    // This box already carries extensions/ + agents/ from an earlier app
    // connect (its journals say so) → those halves must not be rewritten.
    expect(result.uploaded.filter((p) => p.includes("/extensions/") && !p.endsWith(".pipi.json"))).toEqual([]);
    expect(result.uploaded.filter((p) => p.includes("/agents/") && !p.endsWith(".pipi.json"))).toEqual([]);
  }, 180_000);

  it("ssh: the same root file over the real shell, and a second run is a no-op", async () => {
    const first = await syncAgentHomeViaSsh(sshRunner, 40_000);
    expect(first.ok).toBe(true);
    expect(first.extensions).toEqual([]); // already in sync on this box
    expect(first.agents).toEqual([]);
    expect(first.instructions).toEqual([]); // written by the SFTP test above

    const second = await syncAgentHomeViaSsh(sshRunner, 40_000);
    expect(second.ok).toBe(true);
    expect([...second.extensions, ...second.agents, ...second.instructions, ...second.retired]).toEqual([]);
  }, 180_000);

  it("stands the root down for a scratch HOME that already has a CLAUDE.md", async () => {
    // A scratch HOME keeps the guard proof off the real agent dir. `env HOME=…`
    // is the only deviation from production, and it is what makes this safe.
    const scratchHome = `${scratch}/home`;
    await exec(`mkdir -p ${scratchHome}/.pi/agent && echo '# theirs' > ${scratchHome}/.pi/agent/CLAUDE.md`);
    const scratchRunner: CommandRunner = ({ command, stdin }) =>
      exec(`env HOME=${scratchHome} ${command}`, stdin).then(
        (r) => ({ ok: r.code === 0, code: r.code, stdout: r.stdout, stderr: r.stderr }),
        (e) => ({ ok: false, code: 1, stdout: "", stderr: String(e), error: String(e) }),
      );
    const result = await syncAgentHomeViaSsh(scratchRunner, 40_000);
    expect(result.ok).toBe(true);
    expect(result.instructionsShadowed).toBe(true);
    expect(result.instructions).toEqual([]);
    expect((await exec(`test -f ${scratchHome}/.pi/agent/AGENTS.md && echo yes || echo no`)).stdout.trim()).toBe("no");
    // The subdirectory roots still land in that scratch home.
    expect(result.extensions).toHaveLength(SHIPPED_EXTENSION_FILES.length);
  }, 180_000);

  /**
   * The ADR 0019 probe on a real server: read the target's package manifest with
   * the PRODUCTION password binding and let the same pure comparison the button
   * uses say what is out of sync. This box is the interesting case — earlier in
   * this session its pi-subagents was installed by exactly this code path, and
   * its pi-web-access is the 0.35.0 the user had installed by hand, so the drift
   * must name that one package and nothing else.
   */
  it("detects the target's extension drift against this machine's versions", async () => {
    const remote = { host: PROFILE!.host, user: PROFILE!.user, port: PROFILE!.port ?? 22, password: PROFILE!.password };
    const run: CommandRunner = (options) => runSsh2Command({ remote, ...options });
    const local = readLocalPackages();
    expect(local.length).toBeGreaterThan(0);

    const probe = await probeRemotePackages(run);
    expect(probe.ok).toBe(true);
    const drift = describePackageDrift(local, probe.packages);

    // The comparison is the same one `planMirror` uses, so anything listed here
    // is something the 「同步扩展包」 button would change.
    const plan = planMirror(local, probe.packages);
    expect(plan.install.map((x) => x.name).sort()).toEqual(drift.entries.map((e) => e.name).sort());
    expect(plan.remove.sort()).toEqual([...drift.extra].sort());

    console.log(
      `[e2e] drift on ${PROFILE!.host}: ${drift.entries.map((e) => `${e.name} ${e.remote ?? "(absent)"} -> ${e.local}`).join(", ") || "(in sync)"}${drift.extra.length ? ` extra=${drift.extra.join(",")}` : ""}`,
    );
    // Whatever it finds must be *real*: every listed package is installed there
    // (missing) or at a different version, and nothing listed is equal.
    for (const entry of drift.entries) {
      expect(`${entry.remote ?? ""}|${entry.local}`).not.toBe("|");
      if (entry.remote) expect(entry.remote).not.toBe(entry.local);
    }
  }, 120_000);

  /**
   * The 「同步扩展包」button, actually pressed on a real server.
   *
   * `update-check.syncRemotePackages` is a thin wrapper (portForTarget →
   * readLocalPackages → reconcilePackages), and this exercises exactly those
   * three pieces through the production password binding — so what is verified
   * here is the button's substance, not a mock of it.
   *
   * It MUTATES the target (that is the point: the user asked for the real
   * thing): the package versions there are aligned to this machine's pin.
   */
  it("syncs the target's extensions to this machine's versions (the button's action)", async () => {
    const remote = { host: PROFILE!.host, user: PROFILE!.user, port: PROFILE!.port ?? 22, password: PROFILE!.password };
    const run: CommandRunner = (options) => runSsh2Command({ remote, ...options });
    const local = readLocalPackages();

    const before = await probeRemotePackages(run);
    expect(before.ok).toBe(true);
    const planBefore = planMirror(local, before.packages);
    expect(planBefore.install.length + planBefore.remove.length).toBeGreaterThan(0);

    const result = await reconcilePackages(run, local, { timeoutMs: 900_000 });
    expect(result.ok).toBe(true);
    console.log(
      `[e2e] sync on ${PROFILE!.host}: installed ${result.installed.join(", ") || "(none)"}; removed ${result.removed.join(", ") || "(none)"}`,
    );

    // The probe is the authority on what happened — not the plan.
    const after = await probeRemotePackages(run);
    expect(after.ok).toBe(true);
    expect(describePackageDrift(local, after.packages)).toEqual({ entries: [], extra: [] });

    // Idempotent on a real box: pressing it again would change nothing.
    const second = await reconcilePackages(run, local, { timeoutMs: 300_000 });
    expect(second.ok).toBe(true);
    expect([...second.installed, ...second.removed]).toEqual([]);
  }, 900_000);

  it("the carry digest is per-server and starts due", () => {
    expect(searchConfigDue(`real:${PROFILE!.host}`, localSearchConfigBytes())).toBe(true);
  });

  /**
   * The gap this slice closes (ADR 0018 补记): a password/SFTP server has no
   * key-auth install trailer, so before this the official packages were never
   * ensured there — measured on this very box: `pi-subagents` absent while the
   * app claimed the capability, `pi-web-access` present only because the user
   * had installed it by hand.
   *
   * Driven through the PRODUCTION password binding (`runSsh2Command`, the same
   * one update-check uses), not a test-local runner: the point is that the real
   * transport can install the real package.
   */
  it("installs the missing official package over the password channel's own exec", async () => {
    const remote = { host: PROFILE!.host, user: PROFILE!.user, port: PROFILE!.port ?? 22, password: PROFILE!.password };
    const run: CommandRunner = (options) => runSsh2Command({ remote, ...options });

    const hasPackage = async (): Promise<boolean> =>
      (await exec("test -d $HOME/.pi/agent/npm/node_modules/pi-subagents && echo yes || echo no")).stdout.includes("yes");

    // Start from "missing", so the test proves the INSTALL path rather than the
    // `test -d` short-circuit. This also keeps it repeatable.
    if (await hasPackage()) {
      const removed = await run({
        command: "sh -s",
        stdin: "bash -ic 'pi remove npm:pi-subagents' >/dev/null 2>&1 || true\n",
        timeoutMs: 180_000,
      });
      expect(removed.ok).toBe(true);
    }
    expect(await hasPackage()).toBe(false);

    const result = await installOfficialPackagesViaExec(run, { timeoutMs: 300_000 });
    expect(result.ok).toBe(true);
    expect(await hasPackage()).toBe(true);

    // It landed in the RIGHT home (the clause's PI_CODING_AGENT_DIR), with a
    // real version — a fake success would leave nothing behind.
    const manifest = (await exec("grep -m1 version $HOME/.pi/agent/npm/node_modules/pi-subagents/package.json")).stdout.trim();
    expect(manifest).toMatch(/\.\d+\.\d+/);
    console.log(`[e2e] pi-subagents on ${PROFILE!.host}: installed ${manifest.trim()}`);

    // The second pass is the cheap one: `test -d` short-circuits, still ok.
    const again = await installOfficialPackagesViaExec(run, { timeoutMs: 120_000 });
    expect(again.ok).toBe(true);
  }, 900_000);
});
