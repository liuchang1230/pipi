/**
 * pi-vs-omp capability A/B runner.
 *
 *   node scripts/ab-bench/run.mjs --engine pi  --model deepseek:deepseek-v4-pro --tasks all
 *   node scripts/ab-bench/run.mjs --engine omp --model deepseek:deepseek-v4-pro --tasks all
 *
 * Each (engine, model, task) pair runs in a fresh fixture copy. Secrets are
 * passed through the child's environment only — never argv, never logged.
 *
 * The numbers this emits are the input to the pre-registered decision rule in
 * README.md: switch only if pass-rate gains >=10pp or tokens/task drops >=25%
 * without a worse tool-error rate.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeFixture } from "./fixture.mjs";
import { TASKS, taskById } from "./tasks.mjs";

const PI_CLI = process.env.AB_PI_CLI ?? "C:/Users/chang/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
const OMP_CLI = process.env.AB_OMP_CLI ?? join(homedir(), ".bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js");
const BUN = process.env.AB_BUN ?? "C:/Users/chang/AppData/Roaming/npm/node_modules/bun/bin/bun.exe";
const PI_HOME = process.env.AB_PI_HOME ?? join(homedir(), ".pi", "agent");

function parseArgs(argv) {
  const out = { tasks: "all", repeat: 1, timeout: 900, out: join(tmpdir(), "ab-bench"), dry: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--engine") out.engine = next();
    else if (a === "--model") out.model = next();
    else if (a === "--tasks") out.tasks = next();
    else if (a === "--repeat") out.repeat = Number(next());
    else if (a === "--timeout") out.timeout = Number(next());
    else if (a === "--out") out.out = next();
    else if (a === "--dry") out.dry = true;
    else if (a === "--list") out.list = true;
    else if (a === "--label") out.label = next();
  }
  return out;
}

function die(msg) {
  console.error(msg);
  process.exit(2);
}

/** "provider:model" -> per-engine argv + model ids. */
function modelSpec(engine, spec) {
  const [provider, model] = spec.split(":");
  if (!provider || !model) die(`--model must be provider:model (got ${spec})`);
  if (engine === "pi") return { provider, model, args: ["--provider", provider, "--model", model] };
  return { provider, model, args: ["--model", `${provider}/${model}`] };
}

/** Provider keys for the child env, read from pi's auth/models files. Never printed. */
function secretsFor(provider) {
  const env = {};
  try {
    const auth = JSON.parse(readFileSync(join(PI_HOME, "auth.json"), "utf8"));
    const key = auth?.[provider]?.key;
    if (key) env[`${provider.replace(/[^a-z0-9]/gi, "_").toUpperCase()}_API_KEY`] = key;
  } catch {
    /* no auth file */
  }
  return env;
}

/**
 * OMP keeps provider definitions in models.yml. For a provider this machine
 * only knows through pi's models.json (e.g. the LAN `crscu` gateway), mirror
 * the block so both engines hit the same endpoint with the same model table.
 */
function ensureOmpModels(engine, agentDir, provider) {
  if (engine !== "omp") return;
  const modelsFile = join(agentDir, "models.yml");
  if (existsSync(modelsFile)) return;
  let piModels = {};
  try {
    piModels = JSON.parse(readFileSync(join(PI_HOME, "models.json"), "utf8")).providers ?? {};
  } catch {
    return;
  }
  const p = piModels[provider];
  if (!p) return; // built-in provider for both engines
  const yaml = [];
  yaml.push("providers:");
  yaml.push(`  ${provider}:`);
  if (p.baseUrl) yaml.push(`    baseUrl: ${JSON.stringify(p.baseUrl)}`);
  if (p.api) yaml.push(`    api: ${p.api}`);
  if (p.apiKey) yaml.push(`    apiKey: ${JSON.stringify(p.apiKey)}`);
  if (p.authHeader !== undefined) yaml.push(`    authHeader: ${p.authHeader}`);
  if (p.compat) {
    yaml.push("    compat:");
    for (const [k, v] of Object.entries(p.compat)) yaml.push(`      ${k}: ${JSON.stringify(v)}`);
  }
  yaml.push("    models:");
  for (const m of p.models ?? []) {
    yaml.push(`      - id: ${JSON.stringify(m.id)}`);
    if (m.name) yaml.push(`        name: ${JSON.stringify(m.name)}`);
    if (m.api) yaml.push(`        api: ${m.api}`);
    if (m.reasoning !== undefined) yaml.push(`        reasoning: ${m.reasoning}`);
    yaml.push(`        input: ${JSON.stringify(m.input ?? ["text"])}`);
    if (m.contextWindow) yaml.push(`        contextWindow: ${m.contextWindow}`);
    if (m.maxTokens) yaml.push(`        maxTokens: ${m.maxTokens}`);
  }
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(modelsFile, yaml.join("\n") + "\n");
}

function runOnce(file, args, { cwd, env, timeoutMs, outFile, errFile }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(file, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timedOut = false;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } catch {
        p.kill("SIGKILL");
      }
    }, timeoutMs);
    const finish = (code, spawnError) => {
      clearTimeout(timer);
      writeFileSync(outFile, out);
      writeFileSync(errFile, err);
      resolve({ code, ms: Date.now() - t0, timedOut, spawnError });
    };
    p.on("error", (e) => finish("spawn-error", e.message));
    p.on("close", (code) => finish(code));
  });
}

function metrics(stdout) {
  const m = {
    events: 0, turns: 0, toolCalls: 0, toolErrors: 0, aborted: false,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    m.events++;
    if (e.type === "turn_end") m.turns++;
    if (e.type === "tool_execution_start") m.toolCalls++;
    if (e.type === "tool_execution_end" && e.isError) m.toolErrors++;
    if (e.type === "agent_settled" && e.aborted) m.aborted = true;
    const u = e.usage ?? e.message?.usage;
    if (u && typeof u === "object") {
      m.tokens.input += u.input ?? 0;
      m.tokens.output += u.output ?? 0;
      m.tokens.cacheRead += u.cacheRead ?? 0;
      m.tokens.cacheWrite += u.cacheWrite ?? 0;
    }
  }
  return m;
}

async function gradeTask(task, dir, stdout) {
  if (task.kind === "answer") return task.check({ stdout });
  for (const [rel, content] of Object.entries(task.grader ?? {})) {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const outFile = join(dir, ".ab-grade.out");
  const errFile = join(dir, ".ab-grade.err");
  const files = Object.keys(task.grader ?? {});
  const run = await runOnce(process.execPath, ["--test", ...files], {
    cwd: dir,
    env: { ...process.env, NODE_OPTIONS: "" },
    timeoutMs: 120_000,
    outFile,
    errFile,
  });
  const err = readFileSync(errFile, "utf8") + readFileSync(outFile, "utf8");
  const why = err
    .split("\n")
    .filter((l) => /^\s*(not ok|error:|expected|actual|AssertionError|Error:)/i.test(l) || /# (fail|Error)/.test(l))
    .slice(0, 4)
    .join(" / ")
    .slice(0, 400);
  return { pass: run.code === 0, detail: run.code === 0 ? "grader green" : why || `grader exit ${run.code}` };
}

const args = parseArgs(process.argv.slice(2));
if (args.list) {
  console.log("tasks:", TASKS.map((t) => t.id).join(", "));
  process.exit(0);
}
if (!args.engine || !args.model) die("usage: --engine pi|omp --model provider:model [--tasks all|id,id] [--repeat n] [--out dir]");
if (!["pi", "omp"].includes(args.engine)) die(`unknown engine ${args.engine}`);

const spec = modelSpec(args.engine, args.model);
const slug = `${args.engine}-${args.label ?? args.model.replace(/[^a-z0-9]+/gi, "-")}`;
const root = join(args.out, slug);
mkdirSync(join(root, "results"), { recursive: true });
mkdirSync(join(root, "work"), { recursive: true });
mkdirSync(join(root, "logs"), { recursive: true });

const agentDir = join(root, "agent");
mkdirSync(agentDir, { recursive: true });
// Clean home = no user extensions, packages, skills or sessions can bias the run.
if (args.engine === "pi") {
  for (const f of ["auth.json", "models.json"]) {
    const src = join(PI_HOME, f);
    if (existsSync(src)) cpSync(src, join(agentDir, f));
  }
} else {
  ensureOmpModels("omp", agentDir, spec.provider);
}

const env = {
  ...process.env,
  ...secretsFor(spec.provider),
  PI_CODING_AGENT_DIR: agentDir,
  PI_SKIP_VERSION_CHECK: "1",
  PI_TELEMETRY: "0",
  OMP_TELEMETRY: "0",
};

const taskIds = args.tasks === "all" ? TASKS.map((t) => t.id) : args.tasks.split(",").map((s) => s.trim()).filter(Boolean);
const results = [];
for (const id of taskIds) {
  const task = taskById(id);
  if (!task) die(`unknown task ${id} (see --list)`);
  for (let n = 0; n < args.repeat; n++) {
    const dir = join(root, "work", `${id}-${n || "a"}`);
    writeFixture(dir);
    const label = `${slug}/${id}${args.repeat > 1 ? `#${n + 1}` : ""}`;
    const t0 = Date.now();
    const argv = args.engine === "pi"
      ? [PI_CLI, "--mode", "json", "--no-session", ...spec.args, task.prompt]
      : [OMP_CLI, "-p", "--mode", "json", "--no-session", "--approval-mode", "yolo", ...spec.args, task.prompt];
    const file = args.engine === "pi" ? process.execPath : BUN;
    if (args.dry) {
      console.log(`[dry] ${label}: ${file} ${argv.slice(0, 6).join(" ")} …`);
      continue;
    }
    const run = await runOnce(file, argv, {
      cwd: dir,
      env,
      timeoutMs: args.timeout * 1000,
      outFile: join(root, "logs", `${id}${args.repeat > 1 ? `-${n + 1}` : ""}.jsonl`),
      errFile: join(root, "logs", `${id}${args.repeat > 1 ? `-${n + 1}` : ""}.err`),
    });
    const stdout = readFileSync(join(root, "logs", `${id}${args.repeat > 1 ? `-${n + 1}` : ""}.jsonl`), "utf8");
    const m = metrics(stdout);
    const graded = await gradeTask(task, dir, stdout);
    const row = {
      engine: args.engine, model: args.model, task: id, repeat: n,
      pass: graded.pass, detail: graded.detail, ms: Date.now() - t0,
      exit: run.code, timedOut: run.timedOut, spawnError: run.spawnError, ...m,
    };
    results.push(row);
    writeFileSync(join(root, "results", `${id}${args.repeat > 1 ? `-${n + 1}` : ""}.json`), JSON.stringify(row, null, 2));
    console.log(
      `${graded.pass ? "PASS" : "FAIL"}  ${label.padEnd(44)} ${String(Math.round(row.ms / 1000)).padStart(4)}s  ` +
        `turns=${m.turns} tools=${m.toolCalls}/${m.toolErrors}err tok=${m.tokens.input + m.tokens.output}` +
        (graded.pass ? "" : `  — ${graded.detail}`)
    );
  }
}

if (results.length > 0) {
  const pass = results.filter((r) => r.pass).length;
  const avgMs = Math.round(results.reduce((a, r) => a + r.ms, 0) / results.length);
  const tok = results.reduce((a, r) => a + r.tokens.input + r.tokens.output, 0);
  const errs = results.reduce((a, r) => a + r.toolErrors, 0);
  const calls = results.reduce((a, r) => a + r.toolCalls, 0);
  const summary = { slug, engine: args.engine, model: args.model, tasks: results.length, pass, avgMs, tokens: tok, toolCalls: calls, toolErrors: errs };
  writeFileSync(join(root, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(`\n${slug}: ${pass}/${results.length} passed · avg ${Math.round(avgMs / 1000)}s · ${tok} tokens · tool errors ${errs}/${calls}`);
}
