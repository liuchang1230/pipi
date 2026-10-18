// pi-midstream-error-probe.mjs — 「回合中途按钮消失」的第 5 号假设探针：
// provider 在流式中途断流（真实远程链路上 3.3% 的回合这么死），pi 的事件序列里
// agent_settled 是否会出现在**回合还活着**的时候（= app 的停止按钮会消失而消息还在动）。
//
// 事件判定：记录每个事件的相对时刻，重点看 agent_settled 之后是否还有
// message_update / message_end / agent_start（= settle 不是终态，按钮会闪没）。
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PORT = 8792;
let child;
let agentDir;
const t0 = Date.now();
const seen = [];
let deltasSent = 0;
let broken = false;

function log(...args) {
  console.log(`[+${String(Date.now() - t0).padStart(5)}ms]`, ...args);
}

/** provider：流 200 个 delta，然后**直接销毁 socket**（模拟断流）。 */
const server = createServer((req, res) => {
  if (!req.url.includes("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const isSecond = broken; // 第二次请求 = 重试
    log(`provider request #${isSecond ? 2 : 1} (turn running)`);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const send = (delta) =>
      res.write(`data: ${JSON.stringify({ id: "probe", object: "chat.completion.chunk", choices: [{ index: 0, delta }] })}\n\n`);
    send({ role: "assistant", content: "starting" });
    let n = 0;
    const total = isSecond ? 400 : 200; // 重试这次给足输出，观察完整路径
    const timer = setInterval(() => {
      n += 1;
      deltasSent += 1;
      send({ content: `行${n}\n` });
      if (!isSecond && n === 60) {
        // 掐断：不结束 SSE，直接销毁连接（ECONNRESET 形状）
        clearInterval(timer);
        broken = true;
        log("provider BREAKING the stream mid-turn (simulating upstream drop)");
        res.destroy();
        return;
      }
      if (n >= total) {
        clearInterval(timer);
        res.write(`data: [DONE]\n\n`);
        res.end();
      }
    }, 50);
    req.on("close", () => clearInterval(timer));
  });
});

function send(obj) {
  child.stdin.write(`${JSON.stringify(obj)}\n`);
}
function finish(code = 0) {
  clearTimeout(globalTimer);
  try { child?.kill(); } catch {}
  server.close();
  try { rmSync(agentDir, { recursive: true, force: true }); } catch {}
  process.exit(code);
}
const globalTimer = setTimeout(() => { console.error("probe timed out"); finish(1); }, 120_000);

await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
agentDir = mkdtempSync(path.join(tmpdir(), "pi-midstream-"));
const projectDir = mkdtempSync(path.join(tmpdir(), "pi-midstream-cwd-"));
mkdirSync(path.join(agentDir, "sessions"), { recursive: true });
writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
  providers: { probe: { baseUrl: `http://127.0.0.1:${PORT}/v1`, api: "openai-completions", apiKey: "probe", models: [{ id: "probe-model" }] } },
}), "utf8");
writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ probe: { type: "api_key", key: "probe" } }), "utf8");

child = spawn("pi", ["--mode", "rpc"], {
  cwd: projectDir,
  env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_PROVIDER: "probe", PI_MODEL: "probe-model" },
  shell: process.platform === "win32",
  stdio: ["pipe", "pipe", "pipe"],
});
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    handle(event);
  }
});
child.stderr.on("data", (c) => log("stderr:", c.toString().trim().slice(0, 200)));

let updatesAfterSettle = 0;
let settleCount = 0;
let startCount = 0;
let retrySeen = false;
function handle(event) {
  const type = event.type;
  if (type === "message_update") {
    if (settleCount > 0 && updatesAfterSettle < 3) log(`  message_update AFTER settle #${settleCount}`);
    updatesAfterSettle += 1;
    return;
  }
  if (type === "response" && event.command === "get_state") return;
  if (type === "response" && event.command === "get_commands") return;
  if (type === "queue_update") return;
  if (type === "auto_retry_start") { retrySeen = true; log(`event: auto_retry_start attempt=${event.attempt}/${event.maxAttempts} err=${JSON.stringify((event.errorMessage ?? "").slice(0, 60))}`); return; }
  if (type === "auto_retry_end") { log(`event: auto_retry_end success=${event.success}`); return; }
  if (type === "agent_start") { startCount += 1; log(`event: agent_start (#${startCount})`); return; }
  if (type === "agent_settled") { settleCount += 1; log(`event: agent_settled (#${settleCount}) << isStreaming 在 app 里翻 false 的时刻`); return; }
  if (type === "agent_end") { log("event: agent_end"); return; }
  if (type === "message_start") { log(`event: message_start role=${event.message?.role}`); return; }
  if (type === "message_end") {
    const m = event.message ?? {};
    log(`event: message_end role=${m.role} stopReason=${m.stopReason ?? "-"} err=${JSON.stringify((m.errorMessage ?? "").slice(0, 80))}`);
    return;
  }
  if (type === "turn_start" || type === "turn_end") { log(`event: ${type}`); return; }
}

log("starting turn…");
send({ type: "prompt", message: "hello", id: "probe-1" });
setTimeout(() => {
  console.log("\n=== verdict ===");
  console.log(`agent_settled 次数: ${settleCount}（中途 settle = 按钮中途消失）`);
  console.log(`agent_start 次数: ${startCount}（按钮重新出现的次数）`);
  console.log(`auto_retry: ${retrySeen ? "有" : "无"}`);
  console.log(`message_update 总数: ${updatesAfterSettle}`);
  finish(0);
}, 60_000);
