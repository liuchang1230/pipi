#!/usr/bin/env node
/**
 * Codex app-server spike — protocol + transport probe.
 *
 * The one question this answers: can `codex app-server` be driven the way
 * `src/main/chat-backend` drives pi, and how far apart are the two event
 * streams? Nothing here touches `src/`; the output is a timeline, a raw frame
 * log (JSONL) and a summary of the shapes we would have to translate.
 *
 * Usage:
 *   node scripts/codex-app-server-spike.mjs --no-turn       # handshake only, no auth, no tokens
 *   node scripts/codex-app-server-spike.mjs                 # real turn (uses the local codex login)
 *   node scripts/codex-app-server-spike.mjs --ssh user@host # same, over our ssh transport
 *   node scripts/codex-app-server-spike.mjs --wsl Ubuntu-22.04
 *
 * Options:
 *   --codex <path>   codex executable (default: the scratch install in .codex-spike/)
 *   --cwd <dir>      working dir for the thread (default: a fresh temp dir)
 *   --prompt <text>  the turn input (default asks for one tool call + one line of text)
 *   --out <file>     raw frame log (default .codex-spike/frames-<ts>.jsonl)
 *   --timeout <ms>   per-request timeout (default 180000)
 *   --no-turn        stop after thread/start + thread/list
 *   --approval <p>   approval policy (default "never"; anything else may block on a prompt)
 *
 * The codex binary is spawned as `node <pkg>/bin/codex.js app-server`, i.e. the
 * same shape as `localPiSpawnPlan` (node + cli.js) rather than a shell shim.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const o = {
    codex: join(ROOT, ".codex-spike", "node_modules", "@openai", "codex", "bin", "codex.js"),
    cwd: null,
    prompt: "Run the shell command `echo pong` and then reply with exactly: done",
    out: null,
    timeout: 180_000,
    turn: true,
    approval: "never",
    ssh: null,
    wsl: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--codex") o.codex = next();
    else if (a === "--cwd") o.cwd = next();
    else if (a === "--prompt") o.prompt = next();
    else if (a === "--out") o.out = next();
    else if (a === "--timeout") o.timeout = Number(next());
    else if (a === "--approval") o.approval = next();
    else if (a === "--no-turn") o.turn = false;
    else if (a === "--ssh") o.ssh = next();
    else if (a === "--wsl") o.wsl = next();
    else if (a === "--help" || a === "-h") {
      console.log(readmeOf(import.meta.url));
      process.exit(0);
    } else throw new Error(`unknown arg: ${a}`);
  }
  return o;
}

function readmeOf() {
  return "see the header of scripts/codex-app-server-spike.mjs for usage";
}

/** Which transport to run the app-server over. Mirrors the three bindings in
 * `src/main` (local / ssh-exec / wsl-exec) so the spike measures the same thing
 * the app would do. The remote side just needs `codex` on PATH. */
function spawnPlan(opts) {
  const args = ["app-server", "--listen", "stdio://"];
  if (opts.ssh) {
    return {
      label: `ssh ${opts.ssh}`,
      cmd: "ssh",
      argv: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", opts.ssh, ["codex", ...args].join(" ")],
    };
  }
  if (opts.wsl) {
    return {
      label: `wsl ${opts.wsl}`,
      cmd: "wsl",
      argv: ["-d", opts.wsl, "--", "bash", "-lc", ["codex", ...args].join(" ")],
    };
  }
  return { label: "local", cmd: process.execPath, argv: [opts.codex, ...args] };
}

/** Minimal JSON-RPC-over-stdio client. Deliberately dumb: one line in, one line
 * out, ids correlated, notifications collected, server→client requests handed
 * to a callback (that is where approvals live). */
function createRpc(child, timeline, onServerRequest, onRaw) {
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  let buf = "";
  let exited = null;

  const idToMethod = new Map();
  const send = (obj) => {
    if (obj.id !== undefined && obj.method) idToMethod.set(obj.id, obj.method);
    timeline.push({ dir: "out", at: performance.now(), method: obj.method, id: obj.id });
    onRaw?.(obj, "out");
    child.stdin.write(JSON.stringify(obj) + "\n");
  };

  const request = (method, params) =>
    new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej, method, at: performance.now() });
      send({ jsonrpc: "2.0", id, method, params: params ?? {} });
    });

  const notify = (method, params) => send({ jsonrpc: "2.0", method, params: params ?? {} });

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        timeline.push({ dir: "in", at: performance.now(), method: "(unparsed)", raw: line.slice(0, 200) });
        continue;
      }
      // Responses carry no method: label them by the request they answer, so the
      // gap table reads "resp:thread/start" instead of "undefined".
      const label = msg.method ?? (msg.id !== undefined ? `resp:${idToMethod.get(msg.id) ?? "?"}` : "?");
      timeline.push({ dir: "in", at: performance.now(), method: label, id: msg.id, error: msg.error ? true : undefined });
      onRaw?.(msg, "in");
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (p) (msg.error ? p.rej(new Error(`${p.method}: ${JSON.stringify(msg.error)}`)) : p.res(msg.result));
        continue;
      }
      if (msg.id !== undefined && msg.method) {
        onServerRequest(msg);
        continue;
      }
      if (msg.method) notifications.push(msg);
    }
  });

  child.on("exit", (code, signal) => {
    exited = { code, signal };
    for (const [, p] of pending) p.rej(new Error(`process exited (${code ?? signal}) during ${p.method}`));
    pending.clear();
  });

  return { request, notify, notifications, get exited() { return exited; } };
}

const now = () => performance.now();

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), "codex-spike-"));
  const outFile = opts.out ?? join(ROOT, ".codex-spike", `frames-${Date.now()}.jsonl`);
  mkdirSync(dirname(outFile), { recursive: true });
  const frames = createWriteStream(outFile);

  if (!opts.ssh && !opts.wsl && !existsSync(opts.codex)) {
    console.error(`codex entry not found: ${opts.codex}\n` +
      `install the scratch copy first:\n  cd .codex-spike && npm i @openai/codex@0.162.1`);
    process.exit(2);
  }

  const plan = spawnPlan(opts);
  const t0 = now();
  const timeline = [];
  const stages = [];
  const mark = (name) => stages.push({ name, at: now() - t0 });

  console.log(`transport   ${plan.label}`);
  console.log(`command     ${plan.cmd} ${plan.argv.join(" ")}`);
  console.log(`cwd         ${cwd}`);
  console.log(`frame log   ${outFile}\n`);

  const child = spawn(plan.cmd, plan.argv, { cwd, env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });

  const approvals = [];
  // Full frames (payloads included) go to the frame log: the timeline only keeps
  // method names, which is useless when you need to read an `error` frame.
  const trunc = (v, max = 4000) => (typeof v === "string" && v.length > max ? v.slice(0, max) + `…[${v.length} chars]` : v);
  const rpc = createRpc(child, timeline, (msg) => {
    // Server→client requests are the approval surface. The spike never approves
    // anything: it records the shape and refuses, so a "never" policy that
    // unexpectedly asks still terminates instead of hanging.
    const params = msg.params ?? {};
    approvals.push({ method: msg.method, keys: Object.keys(params), sample: JSON.stringify(params).slice(0, 800) });
    const decision =
      msg.method === "item/fileChange/requestApproval" ? { decision: "decline" }
      : msg.method === "item/commandExecution/requestApproval" ? { decision: "decline" }
      : msg.method === "item/tool/requestUserInput" ? { answers: {} }
      : {};
    console.log(`  [server→client] ${msg.method} (refused by the spike)`);
    frames.write(JSON.stringify({ dir: "in-request", at: now() - t0, ...msg }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: decision }) + "\n");
  }, (msg, dir) => {
    frames.write(JSON.stringify({ at: Math.round(now() - t0), dir, msg: trunc(JSON.stringify(msg)) }) + "\n");
  });

  const withTimeout = (p, label) =>
    Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${opts.timeout}ms`)), opts.timeout).unref()),
    ]);

  const results = {};
  try {
    // ── 1. handshake ────────────────────────────────────────────────────────
    const init = await withTimeout(
      rpc.request("initialize", {
        clientInfo: { name: "pipi-codex-spike", version: "0.0.1" },
        capabilities: { experimentalApi: true },
      }),
      "initialize",
    );
    mark("initialize");
    rpc.notify("initialized", {});
    results.initialize = init;

    // ── 2. who is logged in / can we even sell "no API key"? ────────────────
    results.account = await withTimeout(rpc.request("account/read", {}), "account/read").catch((e) => ({ error: String(e) }));
    mark("account/read");
    results.models = await withTimeout(rpc.request("model/list", {}), "model/list").catch((e) => ({ error: String(e) }));
    mark("model/list");
    results.rateLimits = await withTimeout(rpc.request("account/rateLimits/read", {}), "account/rateLimits/read").catch((e) => ({ error: String(e) }));
    mark("account/rateLimits/read");

    // ── 3. thread lifecycle: what the sidebar would be fed by ───────────────
    const started = await withTimeout(
      rpc.request("thread/start", { cwd, approvalPolicy: opts.approval, sandbox: "read-only" }),
      "thread/start",
    );
    mark("thread/start");
    results.threadStart = started;
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error(`thread/start returned no thread.id: ${JSON.stringify(started).slice(0, 400)}`);

    results.threadList = await withTimeout(rpc.request("thread/list", { limit: 5 }), "thread/list").catch((e) => ({ error: String(e) }));
    mark("thread/list");

    if (opts.turn) {
      // ── 4. the actual event stream ─────────────────────────────────────────
      const before = rpc.notifications.length;
      await withTimeout(
        rpc.request("turn/start", { threadId, input: [{ type: "text", text: opts.prompt }] }),
        "turn/start",
      );
      mark("turn/start ack");
      await waitForNotification(rpc, (n) => n.method === "turn/completed", opts.timeout);
      mark("turn/completed");
      results.turnNotifications = rpc.notifications.slice(before);

      // ── 5. history read-back: does the protocol replace JSONL parsing? ────
      results.items = await withTimeout(
        rpc.request("thread/items/list", { threadId, limit: 20 }),
        "thread/items/list",
      ).catch((e) => ({ error: String(e) }));
      mark("thread/items/list");
      results.threadRead = await withTimeout(rpc.request("thread/read", { threadId, includeTurns: true }), "thread/read")
        .catch((e) => ({ error: String(e) }));
      mark("thread/read");
    }
  } catch (e) {
    results.fatal = String(e?.message ?? e);
  }

  frames.end();
  child.kill();
  await new Promise((r) => setTimeout(r, 200));

  report({ opts, plan, cwd, outFile, stages, timeline, rpc, results, approvals, stderr });
}

function waitForNotification(rpc, pred, timeoutMs) {
  return new Promise((res, rej) => {
    const t = setInterval(() => {
      const hit = rpc.notifications.find(pred);
      if (hit) { clearInterval(t); clearTimeout(to); res(hit); }
      else if (rpc.exited) { clearInterval(t); clearTimeout(to); rej(new Error(`exited ${JSON.stringify(rpc.exited)}`)); }
    }, 50);
    const to = setTimeout(() => { clearInterval(t); rej(new Error(`no matching notification within ${timeoutMs}ms`)); }, timeoutMs);
  });
}

function report({ plan, cwd, outFile, stages, timeline, rpc, results, approvals, stderr }) {
  const line = "─".repeat(72);
  console.log(`\n${line}\nTRANSPORT / TIMINGS\n${line}`);
  console.log(`transport            ${plan.label}`);
  for (const s of stages) console.log(`${s.name.padEnd(20)} ${Math.round(s.at)}ms since spawn`);
  const inbound = timeline.filter((t) => t.dir === "in");
  console.log(`frames               ${timeline.length} (${inbound.length} in, ${timeline.length - inbound.length} out)`);

  const byMethod = new Map();
  for (const n of rpc.notifications) byMethod.set(n.method, (byMethod.get(n.method) ?? 0) + 1);
  console.log(`\n${line}\nNOTIFICATIONS (${rpc.notifications.length} frames, ${byMethod.size} distinct methods)\n${line}`);
  for (const [m, c] of byMethod) console.log(`${String(c).padStart(4)}  ${m}`);

  const itemTypes = new Map();
  for (const n of rpc.notifications) {
    const it = n.params?.item ?? n.params?.delta;
    const type = it?.type ?? n.params?.type;
    if (type && /^item\//.test(n.method)) itemTypes.set(type, (itemTypes.get(type) ?? 0) + 1);
  }
  if (itemTypes.size) {
    console.log(`\n${line}\nITEM TYPES (what a translator must map)\n${line}`);
    for (const [t, c] of itemTypes) console.log(`${String(c).padStart(4)}  ${t}`);
  }

  const gaps = [];
  for (let i = 1; i < inbound.length; i++) gaps.push({ ms: inbound[i].at - inbound[i - 1].at, method: inbound[i].method });
  gaps.sort((a, b) => b.ms - a.ms);
  console.log(`\n${line}\nSTREAM GAPS (top 5, ms between inbound frames)\n${line}`);
  for (const g of gaps.slice(0, 5)) console.log(`${Math.round(g.ms).toString().padStart(6)}ms  before ${g.method}`);

  const errs = rpc.notifications.filter((n) => ["error", "warning", "deprecationNotice", "configWarning"].includes(n.method));
  if (errs.length) {
    console.log(`\n${line}\nERROR / WARNING FRAMES (${errs.length}, deduped)\n${line}`);
    const seen = new Set();
    for (const e of errs) {
      const key = e.method + JSON.stringify(e.params);
      if (seen.has(key)) continue;
      seen.add(key);
      console.log(`${e.method}: ${JSON.stringify(e.params).slice(0, 700)}`);
    }
  }

  const show = (title, v) => console.log(`\n${line}\n${title}\n${line}\n${JSON.stringify(v, null, 2).slice(0, 3000)}`);
  show("ACCOUNT (the 'no API key' claim)", results.account);
  show("RATE LIMITS (subscription quota visibility)", results.rateLimits);
  if (results.models && !results.models.error) {
    const models = (results.models.data ?? results.models.models ?? []).map((m) => m.id ?? m.model ?? m).slice(0, 12);
    show("MODELS (first 12)", models);
  }
  if (results.threadStart) {
    const th = results.threadStart.thread ?? {};
    show("THREAD (sidebar fields the protocol already gives us)", {
      id: th.id, path: th.path, preview: th.preview, name: th.name, cwd: th.cwd, status: th.status,
      createdAt: th.createdAt, gitInfo: th.gitInfo, env: { ...results.threadStart, thread: undefined },
    });
  }
  if (results.threadList) {
    const rows = (results.threadList.data ?? results.threadList.threads ?? []).slice(0, 5).map((t) => ({
      id: t.id, preview: t.preview, name: t.name, cwd: t.cwd, updatedAt: t.updatedAt,
    }));
    show("THREAD/LIST (would this replace session-index?)", { count: rows.length, rows });
  }
  if (results.turnNotifications) {
    console.log(`\n${line}\nTURN NOTIFICATION SEQUENCE\n${line}`);
    let prev = results.turnNotifications[0]?.params ? 0 : 0;
    const t0 = timeline.find((t) => t.method === "turn/start")?.at ?? 0;
    for (const n of results.turnNotifications) {
      const at = timeline.find((t) => t.method === n.method && t.at >= t0);
      console.log(`  ${n.method}${n.params?.delta ? `  delta=${JSON.stringify(n.params.delta).slice(0, 60)}` : ""}` +
        `${n.params?.item?.type ? `  item.type=${n.params.item.type}` : ""}`);
      prev++;
    }
  }
  if (results.items && !results.items.error) {
    show("THREAD/ITEMS/LIST (history read-back)", {
      keys: Object.keys(results.items),
      count: (results.items.data ?? results.items.items ?? []).length,
      first: (results.items.data ?? results.items.items ?? [])[0],
    });
  }
  if (results.threadRead && !results.threadRead.error) {
    show("THREAD/READ (authoritative snapshot: what get_messages maps to)", {
      keys: Object.keys(results.threadRead),
      turns: (results.threadRead.thread?.turns ?? []).length,
      firstTurnKeys: Object.keys((results.threadRead.thread?.turns ?? [])[0] ?? {}),
    });
  }
  if (approvals.length) {
    console.log(`\n${line}\nAPPROVALS SEEN (${approvals.length})\n${line}`);
    for (const a of approvals) console.log(`${a.method}  keys=${a.keys.join(",")}\n  ${a.sample}`);
  } else {
    console.log(`\n(no approval requests arrived — policy was "never"; a real gate needs an ` +
      `"on-request" run to capture the prompt shape)`);
  }
  if (results.fatal) console.log(`\nFATAL: ${results.fatal}`);
  if (stderr.trim()) console.log(`\nstderr (last 1200 chars):\n${stderr.trim().slice(-1200)}`);
  console.log(`\nframe log: ${outFile}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
