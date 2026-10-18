/**
 * 压缩抖动探针：把「聊天页文字上下抖动，感觉和上文压缩有关」变成数字。
 *
 * 场景：打包版 app + 隔离 profile（复制真实 models/projects/settings）→ 开一个本地
 * 聊天标签 → 发一条最小 prompt 让会话非空 → 等回合结束 → 从输入框发真实路径的
 * `/compact`（斜杠菜单 → rpcSend {type:"compact"} → pi 手动压缩）。
 *
 * 采样（页内 setInterval，devtools 往返不进数字，每 80ms 一次）：
 *   scrollTop / scrollHeight / clientHeight / distBottom（离底 px）
 *   rows          已挂载的 .chat-msg 条数
 *   banners       compacting 横幅 / 压缩完成横幅 / 错误横幅 是否在场
 *   diag          （若注入点存在）store 的消息总数与窗口起点
 *
 * 判据（RED 条件，对应「文字被顶走/拽走」的用户症状）：
 *   A. distBottom 不连续：|ΔdistBottom| > 60px 且 scrollHeight 没有同向变化可以解释
 *      —— 内容在视口上方被移走（窗口收缩/重建），读者被顶走。
 *   B. 压缩结束后静置 5s，scrollTop 漂移 > 10px —— 行高在变（H3 假设）。
 *   C. 压缩期间 firstVisible 行号（视口顶上的第一条）变化 —— 内容在上方被替换。
 *
 * 用法：node scripts/diagnose-compaction-shake.mjs
 * 代价：一次最小模型调用（几百 token）+ 一次压缩调用。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const PORT = 9379;
const PROFILE = ".smoke-profile-compact";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
// 填充文本：pi 的 compact 切点要求「保留的最近部分 ≤ keepRecentTokens」（种子已调到
// 2000），所以每条填充必须 ≤ 2000 估算 token（4 字符/token → ≤8k 字符），且要有足够
// 多轮让切点有意义。用多条短填充，每条只要求回复「收到」。
const FILLER_UNIT = "深模块的价值在于隐藏实现细节，让调用方面对一个简单接口，同时把复杂性留在模块内部。";
const FILLER_TURNS = 6;
const FILLER = FILLER_UNIT.repeat(120) + "\n\n（以上是填充材料，不需要阅读）只需要回复两个字：收到。";

rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}
// 隔离的 pi agentDir：pi 的压缩设置（settings.json 的 compaction.keepRecentTokens）
// 读的是 PI_CODING_AGENT_DIR 指向的目录，不是 app 自己的配置。复制真实 agentDir 的
// 凭据/模型清单（留在本机，不打印），再把 keepRecentTokens 调小 —— 这样小填充也能
// 被 pi 的 compact 接受（默认 20000 token，真实会话才够得着）。
const PI_AGENT_REAL = join(homedir(), ".pi", "agent");
const PI_AGENT = join(PROFILE, "pi-agent");
mkdirSync(PI_AGENT, { recursive: true });
for (const f of ["auth.json", "models.json", "models-store.json", "settings.json"]) {
  const src = join(PI_AGENT_REAL, f);
  if (existsSync(src)) cpSync(src, join(PI_AGENT, f));
}
try {
  const piSettingsPath = join(PI_AGENT, "settings.json");
  const piSettings = existsSync(piSettingsPath) ? JSON.parse(readFileSync(piSettingsPath, "utf8")) : {};
  piSettings.compaction = { ...(piSettings.compaction ?? {}), keepRecentTokens: 2000 };
  writeFileSync(piSettingsPath, JSON.stringify(piSettings, null, 2));
} catch {}

const electron = spawn(
  "node_modules/electron/dist/electron.exe",
  [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`],
  {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: PI_AGENT },
  },
);
electron.stderr.on("data", () => {});
electron.stdout.on("data", () => {});

let msgId = 0;
const pending = new Map();
function send(ws, method, params = {}) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    };
  });
}
async function evaluate(ws, expression, awaitPromise = false) {
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  if (r.result?.exceptionDetails) return `__error: ${r.result.exceptionDetails.exception?.description}`;
  return r.result?.result?.value;
}
async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const page = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(500);
  }
  return null;
}

/** 页内采样器：全部在页面里跑，CDP 只负责读结果。 */
const SAMPLER = `
window.__cmp = { t0: performance.now(), samples: [], timer: null };
window.__cmpStart = () => {
  window.__cmp.t0 = performance.now();
  window.__cmp.timer = setInterval(() => {
    const sc = document.querySelector(".chat-scroll");
    if (!sc) return;
    const rows = document.querySelectorAll(".chat-msg");
    // 视口顶上第一条可见行的序号（上方内容被替换/移走时它会跳）
    let firstVisible = -1;
    const top = sc.getBoundingClientRect().top;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i].getBoundingClientRect();
      if (r.bottom > top + 2) { firstVisible = i; break; }
    }
    const diag = (window.__pipi_diag && window.__pipi_diag.state) ? window.__pipi_diag.state() : null;
    window.__cmp.samples.push([
      Math.round(performance.now() - window.__cmp.t0),
      Math.round(sc.scrollTop),
      Math.round(sc.scrollHeight),
      Math.round(sc.clientHeight),
      Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
      rows.length,
      firstVisible,
      !!document.querySelector(".chat-retry-banner"),
      !!document.querySelector(".chat-compaction-done"),
      !!document.querySelector(".chat-error-banner"),
      diag ? diag.total : null,
      diag ? diag.start : null,
    ]);
  }, 80);
};
window.__cmpRead = () => { clearInterval(window.__cmp.timer); return window.__cmp.samples; };
"ok";
`;

/** 静置漂移采样：压缩完成后读者停在中间时，scrollTop 自己动了多少。 */
const DRIFT = `
window.__drift = { t0: performance.now(), samples: [] };
window.__driftStart = () => {
  window.__drift.t0 = performance.now();
  window.__drift.timer = setInterval(() => {
    const sc = document.querySelector(".chat-scroll");
    if (!sc) return;
    window.__drift.samples.push([Math.round(performance.now() - window.__drift.t0), Math.round(sc.scrollTop), Math.round(sc.scrollHeight)]);
  }, 200);
};
window.__driftRead = () => { clearInterval(window.__drift.timer); return window.__drift.samples; };
"ok";
`;

let verdict = 1;
try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) { console.log("FAIL: no CDP page target"); process.exit(1); }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");

  const tabId = await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())} })`, true);
  console.log("chat tab:", tabId);
  // 隔离 agentDir 首次启动要装官方包/同步凭据：等转录就绪（空会话提示出现、
  // 「正在读取」消失）再发填充，否则 prompt 会在 pi 就绪前被拒。
  let ready = false;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    const st = await evaluate(ws, `({ta: !!document.querySelector(".chat-textarea"), waiting: !!document.querySelector(".chat-wait"), empty: [...document.querySelectorAll(".chat-placeholder")].some((e) => !e.classList.contains("chat-wait"))})`);
    if (i % 10 === 0) console.log(`  [${i}s] textarea=${st.ta} waiting=${st.waiting} empty-hint=${st.empty}`);
    if (st.ta === true && st.waiting === false) { ready = true; break; }
  }
  if (!ready) { console.log("FAIL: 120s 内转录未就绪"); process.exit(1); }
  console.log("转录已就绪");
  await sleep(2000);

  // 选模型：默认模型可能不可用（本轮实测另一家返回 403 预扣费失败），而判据环要的是
  // **几何**，模型只是燃料。`--model=<provider>/<id>`（或只给 id，默认 deepseek）
  // 走产品的 set_model 路径（与模型菜单同一条：rpcSend set_model → 响应回填 state_ready），
  // 先用 get_available_models 校验该 id 真的在 pi 的注册表里（拼错就是静默不生效）。
  const readModel = `(() => { const st = window.useChatStore.getState().states[${JSON.stringify(tabId)}]; return st ? { id: st.modelId ?? null, provider: st.modelProvider ?? null, name: st.modelName ?? null } : null; })()`;
  const modelArg = ((process.argv.find((a) => a.startsWith("--model=")) ?? "").slice("--model=".length) || process.env.PIPI_DIAG_MODEL || "").trim();
  if (modelArg) {
    const [provider, id] = modelArg.includes("/") ? modelArg.split("/") : ["deepseek", modelArg];
    // 模型清单走事件通道（同 UI）：rpcRequest 的 get_available_models 在冷启动时 15s 超时，
    // 而 UI 用的是 rpcSend + response 事件。这里注册一个只属于本探针的监听器。
    await evaluate(ws, `(() => {
      window.__cmpResp = {};
      window.__cmpOff = window.api.tab.onRpcEvent(${JSON.stringify(tabId)}, (e) => {
        if (e && e.type === "response" && (e.command === "get_available_models" || e.command === "set_model")) {
          window.__cmpResp[e.command] = { success: e.success, error: e.error ?? null, data: e.data ?? null };
        }
      });
      return "on";
    })()`);
    await evaluate(ws, `window.api.tab.rpcSend(${JSON.stringify(tabId)}, { type: "get_available_models" })`, true);
    let mine = [];
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      mine = (await evaluate(ws, `(window.__cmpResp.get_available_models?.data?.models ?? []).filter((m) => m.provider === ${JSON.stringify(provider)}).map((m) => m.id)`)) ?? [];
      if (mine.length > 0) break;
    }
    console.log(`  provider ${provider} 可用模型: ${mine.join(", ") || "(none)"}`);
    if (mine.length > 0 && !mine.includes(id)) { console.log(`FAIL: ${provider} 下没有模型 ${id} —— 先看上面那份清单`); process.exit(1); }
    // 冷启动时后端还在装载模型注册表：set_model 可能被排队/暂不生效（实测同一脚本
    // 上一轮成功、下一轮 store 仍为 null）。重发 + 等待，最多 ~60s；这是取模时序，不是放宽判据。
    let applied = null;
    let sent = null;
    for (let attempt = 1; attempt <= 6 && applied?.id !== id; attempt++) {
      sent = await evaluate(ws, `window.api.tab.rpcSend(${JSON.stringify(tabId)}, { type: "set_model", provider: ${JSON.stringify(provider)}, modelId: ${JSON.stringify(id)} })`, true);
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        applied = await evaluate(ws, readModel);
        if (applied?.id === id) break;
      }
      if (applied?.id !== id) { console.log(`  set_model 第 ${attempt} 次未生效（store=${JSON.stringify(applied)}），5s 后重发…`); await sleep(5000); }
    }
    const resp = await evaluate(ws, `window.__cmpResp.set_model ?? null`);
    console.log(`模型: rpcSend=${sent} → ${JSON.stringify(applied)} · 响应=${JSON.stringify(resp)?.slice(0, 300)}`);
    if (applied?.id !== id) { console.log(`FAIL: set_model 未生效（期望 ${provider}/${id}）`); process.exit(1); }
  } else {
    console.log(`模型（默认）: ${JSON.stringify(await evaluate(ws, readModel))}`);
  }

  // 1) 一条最小 prompt，让会话非空（压缩要有东西可压）
  // 发填充 prompt；隔离 agentDir 首次启动时 pi 可能在忙（装官方包），prompt 会被拒
  // （「Pi 没有受理这条消息」）—— 等 10s 重发，最多 5 次。
  const sendFiller = `(() => {
    const ta = document.querySelector(".chat-textarea");
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(FILLER)});
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return "sent";
  })()`;
  let accepted = false;
  for (let attempt = 1; attempt <= 5 && !accepted; attempt++) {
    console.log(`发送填充 prompt（第 ${attempt} 次）…`);
    await evaluate(ws, sendFiller);
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      const st = await evaluate(ws, `({refused: [...document.querySelectorAll(".chat-error-banner")].some((e) => /没有受理/.test(e.textContent)), started: [...document.querySelectorAll(".chat-msg.user")].length >= 2})`);
      if (st.started === true) { accepted = true; break; }
      if (st.refused === true) break;
    }
  }
  if (!accepted) { console.log("FAIL: 填充 prompt 一直被拒"); process.exit(1); }
  console.log("填充 prompt 已受理");
  // 等第一轮结束，再补 FILLER_TURNS-1 轮（多条短轮次才能给压缩切点留出空间）
  const waitTurnDone = async (label) => {
    for (let i = 0; i < 120; i++) {
      await sleep(1000);
      const done = await evaluate(ws, `document.querySelector(".chat-turn-status")?.classList.contains("completed") ?? false`);
      if (done === true) return true;
    }
    console.log(`⚠ ${label} 未等到回合结束`);
    return false;
  };
  await waitTurnDone("第 1 轮");
  for (let t = 2; t <= FILLER_TURNS; t++) {
    await evaluate(ws, sendFiller);
    const ok = await waitTurnDone(`第 ${t} 轮`);
    if (!ok) break;
    console.log(`  填充 ${t}/${FILLER_TURNS} 完成`);
  }
  // 用户的真实位置：看完流式回复的人**贴在底部**。压缩横幅/完成横幅都渲染在滚动
  // 容器内（消息之后），它们的出现/消失会改 scrollHeight —— 贴底读者正该看它怎么动。
  await evaluate(ws, `(() => { const sc = document.querySelector(".chat-scroll"); sc.scrollTop = sc.scrollHeight; return Math.round(sc.scrollTop); })()`);
  await sleep(500);
  // 等回合真正结束（pi 在回合进行中会拒绝 compact："already processing"）
  let settled = false;
  let turnErr = "";
  for (let i = 0; i < 240; i++) {
    await sleep(1000);
    const st = await evaluate(ws, `({done: document.querySelector(".chat-turn-status")?.classList.contains("completed") ?? false, err: (document.querySelector(".chat-error-banner")?.textContent ?? "").slice(0,140)})`);
    if (i % 10 === 0) console.log(`  [${i}s] done=${st.done} err=${st.err || "-"}`);
    if (typeof st.err === "string" && st.err && !/Compaction failed/.test(st.err)) { turnErr = st.err; break; }
    if (st.done === true) { settled = true; break; }
  }
  if (turnErr) { console.log("FAIL: 填充回合出错：", turnErr); process.exit(1); }
  console.log(settled ? "填充回合已结束" : "⚠ 240s 未等到回合结束（继续尝试）");
  const before = await evaluate(ws, `(() => {
    const rows = document.querySelectorAll(".chat-msg");
    const sc = document.querySelector(".chat-scroll");
    return { rows: rows.length, scrollTop: Math.round(sc?.scrollTop ?? -1), scrollHeight: Math.round(sc?.scrollHeight ?? -1), clientHeight: Math.round(sc?.clientHeight ?? -1) };
  })()`);
  console.log("压缩前:", JSON.stringify(before));

  // 2) 真实路径发 /compact（斜杠命令），同时启动采样
  await evaluate(ws, SAMPLER);
  await evaluate(ws, `window.__cmpStart()`);
  console.log("发送 /compact …");
  await evaluate(ws, `(() => {
    const ta = document.querySelector(".chat-textarea");
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "/compact");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return "sent";
  })()`);

  // 3) 等压缩完成横幅出现；pi 拒绝压缩（失败横幅）就早退
  let doneSeen = false;
  let failed = false;
  for (let i = 0; i < 240; i++) {
    await sleep(1000);
    const st = await evaluate(ws, `({done: !!document.querySelector(".chat-compaction-done"), comp: !!document.querySelector(".chat-retry-banner"), err: (document.querySelector(".chat-error-banner")?.textContent ?? "").slice(0,160)})`);
    if (i % 5 === 0) console.log(`  [${i}s] compacting=${st.comp} done=${st.done} err=${st.err || "-"}`);
    if (st.done === true) { doneSeen = true; break; }
    if (typeof st.err === "string" && /Compaction failed|压缩失败/i.test(st.err)) { failed = true; break; }
  }
  await sleep(3000);
  const samples = await evaluate(ws, `window.__cmpRead()`);
  console.log(doneSeen ? "压缩完成横幅已出现" : failed ? `压缩失败早退` : "⚠ 240s 内没等到压缩完成横幅");

  // 4) 静置漂移：把读者放在中间，看 scrollTop 自己动不动（H3）
  await evaluate(ws, DRIFT);
  await evaluate(ws, `(() => { const sc = document.querySelector(".chat-scroll"); sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) / 2); return Math.round(sc.scrollTop); })()`);
  await evaluate(ws, `window.__driftStart()`);
  await sleep(5000);
  const drift = await evaluate(ws, `window.__driftRead()`);

  // ===== 分析 =====
  console.log("\n=== 采样分析 ===");
  console.log(`样本数: ${samples.length}`);
  // distBottom 不连续检测：|Δdist| > 60 且 scrollHeight 变化不能解释（|Δh - Δdist| > 60）
  const events = [];
  for (let i = 1; i < samples.length; i++) {
    const [t0, st0, h0, , d0] = samples[i - 1];
    const [t1, st1, h1, , d1, rows1, fv1, b1c, b1d] = samples[i];
    const dd = d1 - d0;
    const dh = h1 - h0;
    if (Math.abs(dd) > 60 && Math.abs(dh - dd) > 60) {
      events.push({ atMs: t1, from: { scrollTop: st0, h: h0, dist: d0 }, to: { scrollTop: st1, h: h1, dist: d1 }, rows: rows1, firstVisible: fv1, compacting: b1c, done: b1d });
    }
  }
  // firstVisible 跳变（视口顶上的行换人）
  const fvJumps = [];
  for (let i = 1; i < samples.length; i++) {
    const fv0 = samples[i - 1][6], fv1 = samples[i][6];
    if (fv0 >= 0 && fv1 >= 0 && fv1 !== fv0) fvJumps.push({ atMs: samples[i][0], from: fv0, to: fv1, compacting: samples[i][7], done: samples[i][8] });
  }
  console.log(`distBottom 不连续事件（>60px 且不能用内容增长解释）: ${events.length}`);
  for (const e of events.slice(0, 20)) console.log("  ", JSON.stringify(e));
  console.log(`firstVisible 跳变: ${fvJumps.length}`);
  for (const e of fvJumps.slice(0, 20)) console.log("  ", JSON.stringify(e));

  // 首末对比
  const first = samples[0], last = samples[samples.length - 1];
  console.log(`首样本: t=${first[0]}ms scrollTop=${first[1]} h=${first[2]} rows=${first[5]} diagTotal=${first[10]} diagStart=${first[11]}`);
  console.log(`末样本: t=${last[0]}ms scrollTop=${last[1]} h=${last[2]} rows=${last[5]} diagTotal=${last[10]} diagStart=${last[11]}`);
  // 贴底读者的离底曲线：横幅出现/消失直接体现在这里
  const distCurve = samples.filter((_, i) => i % 5 === 0 || i === samples.length - 1).map((s) => s[4]);
  console.log(`distBottom 曲线（每5个）: ${distCurve.join(" → ")}`);

  // 静置漂移
  const drift0 = drift[0]?.[1] ?? 0;
  const maxDrift = Math.max(0, ...drift.map((s) => Math.abs(s[1] - drift0)));
  console.log(`静置 5s: 样本 ${drift.length}，scrollTop 最大漂移 ${maxDrift}px`);
  if (drift.length > 0) console.log(`  曲线(每5个): ${drift.filter((_, i) => i % 5 === 0 || i === drift.length - 1).map((s) => s[1]).join(" → ")}`);

  const compactionDuration = (() => {
    const c0 = samples.find((s) => s[7]);
    const c1 = samples.find((s) => s[8]);
    return c0 && c1 ? `${Math.round((c1[0] - c0[0]) / 100) / 10}s` : "未知";
  })();
  console.log(`压缩横幅可见时长: ${compactionDuration}`);

  const redA = events.length > 0;
  const redB = maxDrift > 10;
  const redC = fvJumps.some((e) => e.compacting || e.done);
  // D：贴底读者的贴底状态被横幅破坏 —— 压缩期间 distBottom 一度 >60（贴底阈值），
  // 或结束时仍离底（被顶走后没回封）。
  const compWindow = samples.filter((s) => s[7] || s[8]);
  const maxDistInWindow = Math.max(0, ...compWindow.map((s) => s[4]));
  const finalDist = last[4];
  const redD = maxDistInWindow > 60 || finalDist > 60;
  console.log("\n" +
    `A. distBottom 不连续（内容在上方被移走）: ${redA ? "RED" : "green"} (${events.length} 次)\n` +
    `B. 压缩后静置漂移 >10px（行高在变）: ${redB ? "RED" : "green"} (${maxDrift}px)\n` +
    `C. 压缩期间视口顶行换人: ${redC ? "RED" : "green"} (${fvJumps.length} 次)\n` +
    `D. 贴底读者被横幅顶走（压缩窗口内最大离底 ${maxDistInWindow}px / 结束时 ${finalDist}px）: ${redD ? "RED" : "green"}`);

  await evaluate(ws, `window.api.tab.close(${JSON.stringify(tabId)})`);
  const green = !(redA || redB || redC || redD);
  verdict = green ? 0 : 1;
  console.log(green ? "\nCOMPACTION-SHAKE GREEN" : "\nCOMPACTION-SHAKE RED");
} catch (e) {
  console.error("ERROR:", e.message);
  verdict = 1;
} finally {
  await sleep(500);
  electron.kill();
  // RED 必须以非零退出码结束：此前无条件 exit(0)，自动验证会把 RED 看成通过。
  setTimeout(() => process.exit(verdict), 500);
}
