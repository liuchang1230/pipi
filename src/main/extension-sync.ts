/**
 * Ship app-internal pi content into an agent dir's extensions/, agents/ and
 * the agent-dir root (the global instructions file) so every pi spawned by a
 * tab picks it up via auto-discovery (see pi's docs/extensions.md), on the
 * local machine, in WSL, and on remote servers.
 *
 * Three destinations, two ownership postures (both live in content-sync.ts):
 *
 *   - extensions/: the app-owned extension sources are code WE maintain and the
 *     user is not invited to edit, so they are shipped with
 *     `policy: "overwrite"` — an out-of-date copy is a bug, and a diverged copy
 *     is an unsupported state.
 *   - agents/ and the root AGENTS.md: text the user is expected to tune, so they
 *     keep the default `preserve` policy: their edits win, are logged, and
 *     are never overwritten. They need a journal for the same reason the skills
 *     tree does — see content-sync.ts.
 *
 * The hand-written delegation extension (extensions/delegation/*.ts) shipped
 * here with them until ADR 0013, and is now RETIRED: the curated `pi-subagents`
 * package (Nico Bailon's, ensured by index.ts — not pi-official) runs the same
 * three agents and does not lose their results when a
 * call is aborted — so the app ensures that package (index.ts) instead of
 * maintaining its own engine. The five files are in RETIRED_FILES below because
 * pi auto-loads every .ts under extensions/: merely not shipping them would
 * leave the old engine running on every machine that already had it.
 *
 * Only the `analyst` brief still ships. `reviewer` / `scout` are that
 * package's own, richer briefs, and shipping ours on top of them silently
 * shadowed upstream's copy (a user-scope agent wins over a builtin) — so
 * RETIRED_FILES removes them. The shipped `code-review` skill still names those
 * two: they resolve to the package's briefs, and the skill states what to do when
 * no sub-agent tool exists at all (ADR 0004 补记四) — a machine without the
 * package degrades out loud instead of silently reviewing both axes in one context. *
 * RPC-backed remote/WSL chat tabs navigate the session tree through the
 * pipi-tree-nav extension command (upstream pi's rpc-mode has no native
 * `navigate_tree` RPC), so the extension must exist on the machine that runs
 * pi, not just the app's local install — hence the four transports.
 *
 * pipi-context-guard rides the same transports for the same reason, and one more:
 * the fix it carries (recompute the request's max_tokens against a CJK-aware
 * prompt estimate) cannot live in pi's settings.json, because ADR 0009 never
 * carries that file to a remote — so the policy has to travel as code.
 *
 * Source of truth: src/main/extensions/ and src/main/agents/, embedded at build
 * time via Vite `?raw` imports (no packaging/asar concerns).
 *
 * The ssh (key-auth) path sends a content-free command and carries the payload
 * on stdin, because a command line that grows with the shipped content hits
 * Windows' 32,767-char CreateProcess limit and `spawn` then throws
 * ENAMETOOLONG synchronously. See ssh-exec.ts + content-sync.ts.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import type SftpClient from "ssh2-sftp-client";
import { remoteAgentDir } from "./pty";
import {
  buildSshContentCommand,
  ensureContent,
  sftpContentIo,
  syncContent,
  syncContentViaSsh,
  type ShippedFile,
} from "./content-sync";
import type { CommandRunner } from "./runner";
import { buildCuratedPackagesClause } from "./pi-settings";
import staticIndicatorSource from "./extensions/pipi-static-indicator.ts?raw";
import treeNavSource from "./extensions/pipi-tree-nav.ts?raw";
import modelSyncSource from "./extensions/pipi-model-sync.ts?raw";
import approvalGateSource from "./extensions/pipi-approval-gate.ts?raw";
import askUserQuestionSource from "./extensions/pipi-ask-user-question.ts?raw";
import contextGuardSource from "./extensions/pipi-context-guard.ts?raw";
import analystAgentSource from "./agents/analyst.md?raw";
import globalInstructionsSource from "./agents/global-instructions.md?raw";

const AGENT_HOME = join(homedir(), ".pi", "agent");
const EXTENSIONS_DIR = join(AGENT_HOME, "extensions");
const AGENTS_DIR = join(AGENT_HOME, "agents");
/** The remote roots, as POSIX expressions the REMOTE shell expands. Key-auth
 *  provisioning is skipped when the remote uses an agentDir override (index.ts),
 *  so `$HOME` is always the right root there. */
const REMOTE_EXTENSIONS_DIR = "$HOME/.pi/agent/extensions";
const REMOTE_AGENTS_DIR = "$HOME/.pi/agent/agents";

export interface ShippedExtension {
  fileName: string;
  content: string;
}

export const SHIPPED_EXTENSIONS: ShippedExtension[] = [
  { fileName: "pipi-static-indicator.ts", content: staticIndicatorSource },
  { fileName: "pipi-tree-nav.ts", content: treeNavSource },
  { fileName: "pipi-model-sync.ts", content: modelSyncSource },
  { fileName: "pipi-approval-gate.ts", content: approvalGateSource },
  { fileName: "pipi-ask-user-question.ts", content: askUserQuestionSource },
  { fileName: "pipi-context-guard.ts", content: contextGuardSource },
];

/** Everything the app installs into <agentHome>/extensions: our own extension
 *  sources, all `overwrite`. The delegation tree that used to be appended here
 *  is retired (ADR 0013) — see RETIRED_FILES. */
export const SHIPPED_EXTENSION_FILES: ShippedFile[] = [
  ...SHIPPED_EXTENSIONS.map(({ fileName, content }) => ({ relPath: fileName, content, policy: "overwrite" as const })),
];

/** Everything the app installs into <agentHome>/agents. Agent briefs are prompts
 *  people tune → `preserve`. Only `analyst` ships: the curated `pi-subagents`
 *  package (community, not pi-official) brings its own (richer, maintained) `reviewer`/`scout` briefs, and
 *  shipping ours on top of them only meant silently shadowing upstream's — the
 *  duplication ADR 0013 removed. `analyst` has no counterpart there. */
export const SHIPPED_AGENT_FILES: ShippedFile[] = [
  { relPath: "analyst.md", content: analystAgentSource },
];

/** The agent-dir-root context file: pi loads EXACTLY ONE context file per dir
 *  (resource-loader.js: AGENTS.override.md → AGENTS.md → CLAUDE.md → …), and
 *  the agent dir's copy is the GLOBAL instructions for every session on that
 *  machine — ADR 0018's "保守档" collaboration policy lands here. `preserve`
 *  like the briefs: the user's own global instructions (if any) win and are
 *  never overwritten. The CLAUDE shadow guard below keeps us from silently
 *  outranking a user's existing CLAUDE.md — ours would BEAT theirs in the
 *  candidate order, which is a regression we must not ship. */
export const SHIPPED_GLOBAL_FILES: ShippedFile[] = [
  { relPath: "AGENTS.md", content: globalInstructionsSource },
];

/** The context-file names that would be SHADOWED by our AGENTS.md (pi's
 *  candidate order puts AGENTS.md first). When one exists, the root sync
 *  stands down for that machine — the user's own context file stays live. */
export const SHADOWED_CONTEXT_FILES = ["CLAUDE.md", "CLAUDE.MD"] as const;

/** The remote roots, as POSIX expressions the REMOTE shell expands. Key-auth
 *  provisioning is skipped when the remote uses an agentDir override (index.ts),
 *  so `$HOME` is always the right root there. */
const REMOTE_AGENT_ROOT = "$HOME/.pi/agent";

/**
 * Files that EARLIER app versions shipped and that we no longer ship. They must be
 * DELETED on upgrade, not merely ignored: pi auto-loads every .ts under extensions/,
 * so a retired extension left on disk keeps running (the app would just stop
 * rendering its UI — the prompts, briefs and tool guards would still fire). Same for
 * an agent definition or prompt template nobody references any more.
 *
 * This is the PRE-JOURNAL migration path only: content the journal knows about is
 * retired by the plan in content-sync.ts. A file from a version that predates the
 * journal has no entry, so it needs to be recognized by its bytes.
 *
 * A file is removed ONLY when we recognize it as ours: its bytes are the ones we
 * shipped (`sha256`), or it carries EVERY marker (`markers`). Anything else — a file
 * the user wrote or edited — is left alone and logged. Markers are space-free so the
 * remote one-liner can pass them through `base64 -d` unquoted.
 */
export interface RetiredFile {
  dir: "extensions" | "agents" | "prompts";
  fileName: string;
  sha256: string;
  markers: string[];
}

export const RETIRED_FILES: RetiredFile[] = [
  // ADR 0013: the sub-agent briefs the curated `pi-subagents` package ships
  // itself. Ours shadowed them silently (a user-scope agent wins over a builtin),
  // so an install kept running a five-day-old copy of a prompt upstream maintains
  // — and ours granted `bash` to a read-only reviewer, which is how such a run
  // ends up blocked on a command until its deadline. A tuned copy is removed too
  // ("READ-ONLY" + "EXACTLY" are our markers); a file that never was ours is left
  // alone. `analyst` has no upstream counterpart and keeps shipping.
  {
    dir: "agents",
    fileName: "reviewer.md",
    sha256: "4f3027ba9fffdde90b0542c07943530dfac5e1242c5acd35fedf80b4c893b341",
    markers: ["READ-ONLY", "EXACTLY"],
  },
  {
    dir: "agents",
    fileName: "scout.md",
    sha256: "89b409fc783801fbabd1a83ad97d63086763918fca56699bdec86d70392ff484",
    markers: ["READ-ONLY", "EXACTLY"],
  },
  // ADR 0013: the extension that kept PI_MODEL/PI_PROVIDER equal to the live
  // session model. Only the retired hand-written delegation engine ever read
  // those, and the app no longer injects them — the curated package inherits the
  // session model natively and resolves a pinned one from pi's own settings.
  {
    dir: "extensions",
    fileName: "pipi-subagent-model.ts",
    sha256: "be7904bffbe884261e44301e7820a632e8e381e4d744ac734ee9c197413fad06",
    markers: ["PIPI_SUBAGENT_MODEL_PINNED", "syncSubagentModelEnv"],
  },
  // ADR 0013: the hand-written delegation engine, replaced by the curated
  // `pi-subagents` package (Nico Bailon's; not pi-official). Markers match what we shipped, so a user's own edit
  // of one of these files is still recognized as ours and removed; a file that
  // never was ours is left alone (see the interface comment above).
  {
    dir: "extensions",
    fileName: "delegation/index.ts",
    sha256: "9138c8460de068f21c1e4f949110d046021fcec5ff1f9dabdd6728a38240d104",
    markers: ["registerDelegationTool", "DECLARATIONS"],
  },
  {
    dir: "extensions",
    fileName: "delegation/agents.ts",
    sha256: "f2bc9ee6c848b83a5f2815f2e2da1571ad3cda9a97f3eed77c09978692e05478",
    markers: ["discoverAgents", "AgentScope"],
  },
  {
    dir: "extensions",
    fileName: "delegation/declarations.ts",
    sha256: "2a8c700cafebae1ceb1708aaae4424c8b749ef0f704de96d6060ff3a77aadc2a",
    markers: ["paramDescriptions", "MAX_PARALLEL_TASKS"],
  },
  {
    dir: "extensions",
    fileName: "delegation/engine.ts",
    sha256: "875c0f9435f0d2a2c138888d755955eb97326743ff9b708b74f447fa14469d8d",
    markers: ["runSingleAgent", "COLLAPSED_ITEM_COUNT"],
  },
  {
    dir: "extensions",
    fileName: "delegation/render.ts",
    sha256: "23eaeb455aa5e8d3a76c9169fcfb4ee585199a61f9577f885b44cf95f9639a47",
    markers: ["makeRenderer", "DelegationRenderer"],
  },
  {
    dir: "extensions",
    fileName: "pipi-mode-switch.ts",
    sha256: "a3244720443fa75b0dbe88413b94d50876ae4fb42badd60ef24bc366c5177c8e",
    markers: ["pipi-mode-switch", "pipi-mode"],
  },
  {
    dir: "agents",
    fileName: "planner.md",
    sha256: "cf304fd6a3b42fbba08e61b45af37d7d4228d848004895008b43a2b4958ac64c",
    markers: ["READ-ONLY", "specialist"],
  },
  {
    dir: "prompts",
    fileName: "scout-and-plan.md",
    sha256: "eaed55dbd1e23f3b66fd703e01bd6aaf16d8c8cbec2b98105b9ece78aa805353",
    markers: ["先侦察再规划"],
  },
  // 能力清单（2026-12-06 退役）：pipi-capabilities.ts 在 session_start 写
  // pipi-capabilities.json，供能力体检的「工具面 / 技能 / pi 运行时」三行读。
  // 用户裁定该清单是无人读的被动计数（同 2026-11-05 撤掉「27 扩展」徽标的理由），
  // 能力体检保留 models.json / web-search.json 两行（ADR 0023 补记）。
  {
    dir: "extensions",
    fileName: "pipi-capabilities.ts",
    sha256: "3a1b2fc80dda89ddd7a2f18e8f784658f27e9c909178659bb24d610e6287346b",
    markers: ["pipi-capabilities.json", "CAPABILITIES_FILE"],
  },
];

/** Is this file one we shipped and have since retired? */
export function shouldRetire(content: string, spec: RetiredFile): boolean {
  if (createHash("sha256").update(content, "utf8").digest("hex") === spec.sha256) return true;
  return spec.markers.every((m) => content.includes(m));
}

/** True when the agent home root already holds a context file our AGENTS.md
 *  would outrank in pi's candidate order — the root sync stands down then. */
function contextFileShadowed(agentHome: string): boolean {
  return SHADOWED_CONTEXT_FILES.some((name) => existsSync(join(agentHome, name)));
}

/** The ssh (key-auth) form of the same guard, as a `sh -s` script: argv stays
 *  content-free (this codebase's transport convention — content rides stdin),
 *  and the script always exits 0 with the verdict on stdout so that a transport
 *  failure cannot masquerade as "clear". */
function buildSshContextGuard(agentHome = REMOTE_AGENT_ROOT): string {
  const probes = SHADOWED_CONTEXT_FILES.map((name) => `[ -f ${agentHome}/${name} ]`).join(" || ");
  return `if ${probes}; then echo shadowed; else echo clear; fi\n`;
}

/**
 * Delete files we no longer ship. Best-effort like the sync itself: a failure is
 * logged, never fatal (the app must still start). `agentHome` is overridable for
 * tests. Returns the paths actually deleted.
 */
export function retireShippedFiles(agentHome = AGENT_HOME): string[] {
  const removed: string[] = [];
  for (const spec of RETIRED_FILES) {
    const target = join(agentHome, spec.dir, spec.fileName);
    try {
      if (!existsSync(target)) continue;
      const content = readFileSync(target, "utf8");
      if (!shouldRetire(content, spec)) {
        console.log(`[extensions] keeping ${target}: not a file we shipped`);
        continue;
      }
      rmSync(target, { force: true });
      removed.push(target);
      // A retired directory extension (extensions/<name>/*.ts) leaves an empty
      // directory behind: a trap for the next reader, and for pi's discovery
      // walk. rmdir only succeeds when it is empty, so a file of theirs inside
      // keeps it — and a top-level file never has a parent of ours to remove.
      if (spec.fileName.includes("/")) {
        try {
          rmdirSync(dirname(target));
        } catch {
          /* not empty → theirs */
        }
      }
      console.log(`[extensions] retired ${target}`);
    } catch (e) {
      console.error(`[extensions] failed to retire ${spec.fileName}:`, e instanceof Error ? e.message : String(e));
    }
  }
  return removed;
}

/**
 * Best-effort sync of the shipped extensions (see content-sync.ts for the
 * policy: our own sources are overwritten). `dir` is overridable for tests.
 * Returns the rel paths actually written, so the caller can surface a
 * chat-page notice.
 */
export function ensureShippedExtensions(dir = EXTENSIONS_DIR): string[] {
  return ensureContent(dir, SHIPPED_EXTENSION_FILES, "extensions").written;
}

/** Same contract for agents/. Returns the rel paths actually written. */
export function ensureShippedAgents(dir = AGENTS_DIR): string[] {
  return ensureContent(dir, SHIPPED_AGENT_FILES, "agents").written;
}

export interface AgentHomeSyncResult {
  /** Rel paths written, e.g. "pipi-tree-nav.ts", "reviewer.md", "AGENTS.md". */
  extensions: string[];
  agents: string[];
  /** The agent-dir-root context file (global instructions, ADR 0018). */
  instructions: string[];
  /** Kept because the user edited them (never overwritten). */
  diverged: string[];
  /** Removed: no longer shipped, and unedited. */
  retired: string[];
  /** The root sync stood down: a user context file (CLAUDE.md) already
   *  occupies the agent dir, and ours would outrank it. Not an error. */
  instructionsShadowed: boolean;
}

/**
 * The whole local startup provisioning step, in one call: both subdirectories
 * of the agent home plus its root context file, plus the pre-journal
 * retirement. Synchronous on purpose — the content must exist BEFORE any tab
 * can spawn pi, which is why this runs at startup rather than on first use
 * (same contract as ensureShippedSkills). Failures are logged, never fatal:
 * the app must still start.
 */
export function ensureShippedAgentHome(agentHome = AGENT_HOME): AgentHomeSyncResult {
  const extensions = ensureContent(join(agentHome, "extensions"), SHIPPED_EXTENSION_FILES, "extensions");
  const agents = ensureContent(join(agentHome, "agents"), SHIPPED_AGENT_FILES, "agents");
  // The CLAUDE guard: shipping AGENTS.md where a CLAUDE.md lives would
  // silently outrank it (pi tries AGENTS.md first), so the root sync stands down.
  const instructionsShadowed = contextFileShadowed(agentHome);
  if (instructionsShadowed) console.log(`[instructions] standing down: a user context file (CLAUDE.md) lives in ${agentHome}`);
  const instructions = instructionsShadowed
    ? { written: [] as string[], diverged: [] as string[], retired: [] as string[] }
    : ensureContent(agentHome, SHIPPED_GLOBAL_FILES, "instructions");
  const retired = retireShippedFiles(agentHome);
  return {
    extensions: extensions.written,
    agents: agents.written,
    instructions: instructions.written,
    diverged: [...extensions.diverged, ...agents.diverged, ...instructions.diverged],
    retired: [...extensions.retired, ...agents.retired, ...instructions.retired, ...retired],
    instructionsShadowed,
  };
}

/** Build the remote-shell command that cats a file whose path is
 *  base64-embedded — quote-free across Windows spawn → ssh.exe → bash, using
 *  the SAME pattern rpc-session.ts's sessionArg uses for --session paths in
 *  production (`printf %s '<b64>' | base64 -d` + `"$P"`). */
export function buildSshCatCommand(remotePath: string): string {
  const b64 = Buffer.from(remotePath, "utf8").toString("base64");
  return `P="$(printf %s '${b64}' | base64 -d 2>/dev/null || printf %s '${b64}' | base64 -D 2>/dev/null)"; cat "$P"`;
}

/**
 * The ARGV half of every key-auth remote call: a deliberately content-free
 * command that reads the real work from stdin. It must stay this small — see
 * the module header and ssh-exec.ts (a ~35KB argv throws ENAMETOOLONG
 * synchronously on Windows, which is how this provisioning used to die on
 * EVERY key-auth connect once the shipped sources grew past ~24KB).
 */
export function buildSshInstallCommand(): string {
  return buildSshContentCommand();
}

/**
 * The remote half of the PRE-JOURNAL retirement, appended to the apply trip
 * (the apply script is already going there, so the legacy cleanup costs no
 * extra round trip). `rm -f` only when our markers are all present. Quote-free
 * (markers travel base64-encoded, and they contain no spaces) and each clause
 * is wrapped in a subshell that always succeeds, so a retire miss can never
 * fail the install.
 *
 * The curated packages (pi-settings.ts) ride the same trip for the same
 * reason: the remote's settings.json is the one file we never carry (ADR 0009),
 * so `pi install` run over there is the only way it learns about them.
 */
export function buildSshRetireTrailer(agentHome = "$HOME/.pi/agent"): string {
  return `${RETIRED_FILES.map(({ dir, fileName, markers }) => {
    const path = `${agentHome}/${dir}/${fileName}`;
    // Only for a nested file (extensions/<name>/index.ts): the directory we
    // emptied goes too, but only when empty — rmdir refuses otherwise.
    const parent = fileName.includes("/")
      ? `${agentHome}/${dir}/${fileName.split("/").slice(0, -1).join("/")}`
      : "";
    const probes = markers
      .map((m) => `grep -q $(echo ${Buffer.from(m, "utf8").toString("base64")} | base64 -d) ${path}`)
      .join(" && ");
    return `( test -f ${path} && ${probes} && rm -f ${path} && echo retired ${path}${parent ? ` && rmdir ${parent} 2>/dev/null` : ""} || true )`;
  }).join("\n")}\n`;
}

/**
 * The key-auth (passwordless) ssh transport: one probe→apply sequence per root
 * of the agent home (extensions, then agents), with the legacy retire riding
 * along on the extensions apply. The caller has already bound the remote and the
 * ssh binary; `run` never throws (see ssh-exec.ts), so a failure here is a
 * result, not an exception.
 *
 * Only a fully provisioned server may be marked done by the caller: a failed
 * agents half must be retried on the next connect rather than skipped forever.
 */
export async function syncAgentHomeViaSsh(
  run: CommandRunner,
  timeoutMs = 20000,
): Promise<AgentHomeSyncResult & { ok: boolean; error?: string }> {
  const extensions = await syncContentViaSsh(
    run,
    {
      remoteRoot: REMOTE_EXTENSIONS_DIR,
      label: "extensions",
      displayRoot: "~/.pi/agent/extensions",
      trailer: buildSshRetireTrailer() + buildCuratedPackagesClause(),
    },
    SHIPPED_EXTENSION_FILES,
    timeoutMs,
  );
  const agents = extensions.ok
    ? await syncContentViaSsh(
        run,
        { remoteRoot: REMOTE_AGENTS_DIR, label: "agents", displayRoot: "~/.pi/agent/agents" },
        SHIPPED_AGENT_FILES,
        timeoutMs,
      )
    : { ok: false, written: [], diverged: [], retired: [], error: extensions.error };
  // The root context file rides the same key-auth transport, behind the CLAUDE
  // guard: remote users can have their own CLAUDE.md, and our AGENTS.md would
  // silently outrank it in pi's candidate order (see SHADOWED_CONTEXT_FILES).
  let instructions: { ok: boolean; written: string[]; diverged: string[]; retired: string[]; error?: string } = {
    ok: true,
    written: [],
    diverged: [],
    retired: [],
  };
  let instructionsShadowed = false;
  if (agents.ok) {
    const guard = await run({ command: buildSshInstallCommand(), stdin: buildSshContextGuard(), timeoutMs });
    if (!guard.ok) {
      instructions = { ok: false, written: [], diverged: [], retired: [], error: guard.error ?? "context guard failed" };
    } else if (guard.stdout.includes("shadowed")) {
      instructionsShadowed = true;
      console.log(`[instructions] remote key-auth: standing down, a user context file lives in the agent root`);
    } else {
      instructions = await syncContentViaSsh(
        run,
        { remoteRoot: REMOTE_AGENT_ROOT, label: "instructions", displayRoot: "~/.pi/agent" },
        SHIPPED_GLOBAL_FILES,
        timeoutMs,
      );
    }
  } else {
    instructions = { ok: false, written: [], diverged: [], retired: [], error: agents.error };
  }
  return {
    ok: extensions.ok && agents.ok && instructions.ok,
    error: extensions.error ?? agents.error ?? instructions.error,
    extensions: extensions.written,
    agents: agents.written,
    instructions: instructions.written,
    diverged: [...extensions.diverged, ...agents.diverged, ...instructions.diverged],
    retired: [...extensions.retired, ...agents.retired, ...instructions.retired],
    instructionsShadowed,
  };
}

export interface RemoteExtensionsSyncResult {
  ok: boolean;
  error?: string;
  uploaded: string[];
  /** Paths removed because we no longer ship them (see RETIRED_FILES). */
  retired?: string[];
  /** The root context file stood down: a user CLAUDE.md occupies the dir. */
  instructionsShadowed?: boolean;
}

/**
 * Upload the shipped content to a remote server's agent home over an
 * already-connected sftp session (mirrors syncThemesViaSftp in theme-sync.ts).
 * Both roots go through the same journal rules as the local sync, so an agent
 * definition the user tuned ON THE SERVER is kept rather than clobbered. The whole upload is wrapped in one try/catch (any
 * failure returns ok:false with the paths uploaded so far), matching the theme
 * sync's failure contract.
 */
export async function syncExtensionsViaSftp(
  client: SftpClient,
  homeDir: string,
  agentDirRemote?: string,
): Promise<RemoteExtensionsSyncResult> {
  const uploaded: string[] = [];
  const base = remoteAgentDir({ agentDir: agentDirRemote }, homeDir);
  const retired: string[] = [];
  const existsRemote = async (path: string): Promise<boolean> => {
    try {
      // ssh2-sftp-client: false when absent, the type char ('-'/'d'/'l') when
      // present — truthiness is the contract (content-sync relies on it too).
      return Boolean(await client.exists(path));
    } catch {
      return false;
    }
  };
  const instructionsShadowed =
    (await existsRemote(`${base}/CLAUDE.md`)) || (await existsRemote(`${base}/CLAUDE.MD`));
  if (instructionsShadowed) console.log(`[instructions] remote sftp: standing down, a user context file lives in ${base}`);
  try {
    // Retire first: a retired extension must not survive the sync that stops
    // shipping it (pi loads it from disk regardless of what the app renders).
    for (const spec of RETIRED_FILES) {
      const remotePath = `${base}/${spec.dir}/${spec.fileName}`;
      let current: string | Buffer | undefined;
      try {
        current = (await client.get(remotePath)) as string | Buffer | undefined;
      } catch {
        continue; // not present → nothing to retire
      }
      const text = Buffer.isBuffer(current) ? current.toString("utf8") : String(current ?? "");
      if (!shouldRetire(text, spec)) continue;
      try {
        // noErrorOK: a concurrent delete must not fail the whole sync.
        await client.delete(remotePath, true);
        retired.push(remotePath);
        if (spec.fileName.includes("/")) {
          // The directory the retired tree lived in, if we emptied it. rmdir
          // (not rm -r) is the point: a file of theirs inside keeps it alive.
          const parent = `${base}/${spec.dir}/${spec.fileName.split("/").slice(0, -1).join("/")}`;
          try {
            // NOT recursive: the user's own files in that directory outrank
            // tidiness, and a non-empty rmdir simply fails.
            await client.rmdir(parent, false);
          } catch {
            /* not empty → theirs */
          }
        }
      } catch (error) {
        console.error(`[extensions] failed to retire ${remotePath}:`, error instanceof Error ? error.message : String(error));
      }
    }
    for (const [root, files] of [
      [`${base}/extensions`, SHIPPED_EXTENSION_FILES],
      [`${base}/agents`, SHIPPED_AGENT_FILES],
      ...(!instructionsShadowed ? ([[`${base}`, SHIPPED_GLOBAL_FILES]] as const) : []),
    ] as const) {
      const result = await syncContent(sftpContentIo(client, root), files);
      for (const relPath of result.written) uploaded.push(`${root}/${relPath}`);
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      uploaded,
      retired,
    };
  }
  return { ok: true, uploaded, retired, instructionsShadowed };
}
