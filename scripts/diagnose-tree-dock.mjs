/**
 * /diagnose — 会话树窗口的两条用户症状：
 *
 *   1. 「导航到这里」被推下窗口 —— 选中一行后详情/按钮落在 .dialog-body 的文档流里，
 *      列表一长就要滚动才看得到。断言：**不滚动**（body.scrollTop === 0）时按钮是否
 *      整个落在对话框矩形内，以及是否存在一个固定操作栏（.tree-dock）。
 *   2. 导航时 pi-rewind 的「Restore Options」另开一个窗口 —— 断言：提示的选项元素
 *      是否画在会话树窗口**内部**（.tree-dialog contains item），而不是叠加层里。
 *   3. 取回导航（「取消导航」/「↩ 撤销上次回退」）之后能不能马上再选会话 ——
 *      断言：回答后 N 秒内，「导航到这里」重新可用（不再 disabled）。
 *
 * 两条断言都与实现无关（问的是「按钮在不在窗口里」「选项在不在树窗口里」「按钮能不能
 * 点」），所以修前修后是同一个判据。
 *
 * 流程：起 dev 版 electron（out/，先 npm run build）→ 建一个临时 git 仓库 + 注入一份
 * 长会话 → 建 SDK tab → 点「会话分支」开窗 → 布局测量 → 真导航一次（点行 →
 * 导航到这里 → 不摘要）→ pi-rewind 的 Restore Options 到达 → 落点测量 + 取消恢复测量。
 *
 * 用法：
 *   node scripts/diagnose-tree-dock.mjs                  # 全流程
 *   node scripts/diagnose-tree-dock.mjs --layout-only     # 只测布局（不真导航）
 *   node scripts/diagnose-tree-dock.mjs --keep            # 保留 profile / 临时仓库
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9351;
const PROFILE = ".smoke-profile-treedock";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const LAYOUT_ONLY = process.argv.includes("--layout-only");
/** `--shots`：在几个关键时刻截图（审查审美用；路径打印出来，不进仓库）。 */
const SHOTS = process.argv.includes("--shots");
/** `--trace`：把「改主意」那一轮的时间线全打出来（诊断用，平时只看头部几帧）。 */
const TRACE = process.argv.includes("--trace");
const SHOT_DIR = SHOTS ? mkdtempSync(join(tmpdir(), "pipi-shots-")) : null;
/** `--backend=rpc` 把本地 tab 赶到 RPC 后端（PIPI_SDK_BACKEND=0，docs/chat-backend-plan.md 的回退开关）——
 *  那条路正是远程/WSL 用的：导航走 `/pipi-tree-nav` 提示词桥，没有 navigate_tree 响应帧。 */
const BACKEND = argValue("backend") ?? "sdk";

/** 从命令行拿一个 `--key=value` 参数（split 而不是 slice：手指数错就会拿到 "0000"）。 */
function argValue(key) {
  return process.argv.find((a) => a.startsWith(`--${key}=`))?.split("=").slice(1).join("=");
}
const KEEP = process.argv.includes("--keep");
const RECOVER_BUDGET_MS = Number(argValue("recover-budget") ?? 8000);

if (!existsSync("out/renderer/index.html")) {
  console.log("FAIL: out/ 未构建 —— 先 npm run build");
  process.exit(2);
}
if (!KEEP) rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
// 只抄「能起一个会话」所必需的那几个文件；不动标签页状态（免得恢复出一堆无关标签）。
for (const f of ["models.json", "projects.json", "settings.json", "openrouter-models-cache.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

// --- 临时工作目录：一个真 git 仓库（pi-rewind 的 session_before_tree 只在仓库里说话）
const workDir = mkdtempSync(join(tmpdir(), "pipi-dock-"));
const git = (args) => spawnSync("git", args, { cwd: workDir, encoding: "utf8" });
git(["init", "-q"]);
git(["config", "user.email", "diag@example.com"]);
git(["config", "user.name", "diag"]);
writeFileSync(join(workDir, "a.ts"), "export const a = 1;\n");
git(["add", "-A"]);
git(["commit", "-qm", "seed", "--no-gpg-sign"]);

// --- 注入会话：头部一条超长用户消息（把详情块撑到上限）+ 长尾巴（列表必然滚动）
const sessionsDir = join(workDir, "sessions-test");
mkdirSync(sessionsDir, { recursive: true });
const longText = `把这段逻辑改一下：${"要点内容用于把详情块撑满。".repeat(40)}`;
const lines = [JSON.stringify({ type: "session", id: "dock-diag", version: 3, cwd: workDir, timestamp: new Date().toISOString() })];
let parent = null;
let n = 0;
const stamp = () => new Date().toISOString();
const push = (id, parentId, role, content, extra = {}) => {
  lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: stamp(), message: { role, content, ...extra } }));
  return id;
};
const ask = (par, text) => push(`e${n++}`, par, "user", [{ type: "text", text }]);
const reply = (par, text) => push(`e${n++}`, par, "assistant", [{ type: "text", text }], { stopReason: "stop" });
const targetId = ask(parent, longText); // ← 导航目标（非叶子，内容很长）
parent = reply(targetId, "好的，我把这段逻辑拆成两步。");
for (let i = 0; i < 120; i += 1) {
  parent = ask(parent, `尾部问题 ${i}`);
  parent = reply(parent, `尾部回答 ${i}：\n\n- 要点一\n- 要点二`);
}
const sessionFile = join(sessionsDir, "dock-session.jsonl");
writeFileSync(sessionFile, `${lines.join("\n")}\n`);
console.log(`seeded ${lines.length - 1} entries → ${sessionFile}`);
console.log(`target entry (long user message): ${targetId}`);

// --- CDP 客户端（与 diagnose-tree-rows.mjs 同一套最小实现） -------------------
let msgId = 0;
const pending = new Map();
const pageErrors = [];

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = (e) => reject(e);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        pageErrors.push(String(msg.params?.exceptionDetails?.exception?.description ?? "").slice(0, 200));
      }
    };
  });
}
function send(ws, method, params = {}) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(ws, expression, awaitPromise = false) {
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true, userGesture: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval failed");
  return r.result?.result?.value;
}

/** 探针一律在页面里 JSON 化再带回来：跨 CDP 只有原始值才可靠。`await` 包一层，
 *  同步和异步探针（async IIFE）用同一个入口，不必两套。 */
async function probe(ws, expression) {
  const raw = await evaluate(ws, `(async () => JSON.stringify(await (${expression})))()`, true);
  if (typeof raw !== "string") throw new Error(`probe returned ${typeof raw}: ${String(raw).slice(0, 200)}`);
  return JSON.parse(raw);
}

/** 截一张图（只在 --shots 时）。 */
async function shot(ws, name) {
  if (!SHOT_DIR) return;
  const r = await send(ws, "Page.captureScreenshot", { format: "png" });
  const data = r.result?.data;
  if (typeof data !== "string") return;
  const file = join(SHOT_DIR, `${name}.png`);
  writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`shot: ${file}`);
}

async function getWsUrl() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* booting */
    }
    await sleep(500);
  }
  return null;
}

// --- 页面内的探针 -------------------------------------------------------------
/** 布局事实：不滚动时按钮是否完整落在对话框内；有没有固定操作栏。 */
const LAYOUT_PROBE = `(() => {
  const dlg = document.querySelector('.tree-dialog');
  if (!dlg) return { error: 'no .tree-dialog' };
  const body = dlg.querySelector('.dialog-body');
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) }; };
  const button = (re) => [...dlg.querySelectorAll('button')].find((b) => re.test(b.textContent || ''));
  const d = rect(dlg);
  const navBtn = button(/导航到这里/);
  const dockEl = dlg.querySelector('.tree-dock, .tree-detail');
  const dock = rect(dockEl);
  const inside = (r) => !!r && !!d && r.top >= d.top - 1 && r.bottom <= d.bottom + 1;
  return {
    rows: dlg.querySelectorAll('.tree-row').length,
    body: { scrollTop: Math.round(body.scrollTop), scrollHeight: Math.round(body.scrollHeight), clientHeight: Math.round(body.clientHeight), overflows: body.scrollHeight > body.clientHeight + 1 },
    dialog: d,
    dock: { sel: dockEl ? (dockEl.className || '') : null, rect: dock, insideDialog: inside(dock) },
    detailTextHeight: rect(dlg.querySelector('.tree-detail-text'))?.h ?? null,
    navButton: rect(navBtn),
    navDisabled: !!navBtn && navBtn.disabled,
    // 判据（与实现无关）：不滚动时按钮完整可见 = 用户不用为了找按钮而滚动
    navButtonVisibleWithoutScroll: inside(rect(navBtn)) && Math.round(body.scrollTop) === 0,
  };
})()`;

/** 扩展提示（Restore Options）画在哪：选项元素是否在会话树窗口内部。 */
const PROMPT_PROBE = `(() => {
  const dlg = document.querySelector('.tree-dialog');
  const overlay = document.querySelector('.ui-dialog-overlay');
  const items = [...document.querySelectorAll('.ui-select-item')];
  return {
    treeDialogOpen: !!dlg,
    overlayOpen: !!overlay,
    selectItems: items.length,
    itemTexts: items.map((i) => (i.textContent || '').trim().slice(0, 40)),
    insideTreeDialog: items.length > 0 && !!dlg && items.every((i) => dlg.contains(i)),
    overlayOnTop: !!overlay && !!dlg && !dlg.contains(overlay),
  };
})()`;

/** 现在能不能选一行并点到可用的「导航到这里」。选择要在下一帧才读得到（React 状态
 *  更新不是同步的），所以探针是 async 的。 */
const SELECTABLE_PROBE = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const dlg = document.querySelector('.tree-dialog');
  if (!dlg) return { error: 'no dialog' };
  const rows = [...dlg.querySelectorAll('.tree-row')];
  const selBefore = dlg.querySelector('.tree-row.selected')?.getAttribute('data-row-id') ?? null;
  const row = rows.find((r) => r.getAttribute('data-row-id') !== selBefore) ?? null;
  if (row) row.click();
  await frame();
  const nav = [...dlg.querySelectorAll('button')].find((b) => /导航到这里/.test(b.textContent || ''));
  const selAfter = dlg.querySelector('.tree-row.selected')?.getAttribute('data-row-id') ?? null;
  return {
    rows: rows.length,
    selectedBefore: selBefore,
    selectedAfter: selAfter,
    clickLanded: !!row && selAfter !== selBefore,
    navButton: !!nav,
    navDisabled: nav ? !!nav.disabled : null,
    clickable: !!nav && !nav.disabled,
    // 「还在等」是用户看得见的事实（不是 class 名）：等待那行文案还在不在
    waiting: /正在等 pi 确认/.test(dlg.textContent || ''),
  };
})()`;

/** 提示停靠后的版面事实：栏多高、选项要不要滚才能看完（审美上「一眼能答完」）。 */
const DOCK_FIT_PROBE = `(() => {
  const dlg = document.querySelector('.tree-dialog');
  const dock = dlg?.querySelector('.tree-dock');
  const list = dlg?.querySelector('.tree-dock-select');
  if (!dlg || !dock) return { error: 'no dock' };
  const d = dlg.getBoundingClientRect();
  const k = dock.getBoundingClientRect();
  const items = [...dock.querySelectorAll('.ui-select-item')];
  const insideDock = items.every((i) => {
    const r = i.getBoundingClientRect();
    return r.top >= k.top - 1 && r.bottom <= k.bottom + 1;
  });
  return {
    dockHeight: Math.round(k.height),
    dockShareOfDialog: Math.round((k.height / d.height) * 100),
    dockScrolls: dock.scrollHeight > dock.clientHeight + 1,
    selectScrolls: !!list && list.scrollHeight > list.clientHeight + 1,
    allOptionsVisibleWithoutScroll: items.length > 0 && insideDock && !(list && list.scrollHeight > list.clientHeight + 1),
    optionCount: items.length,
  };
})()`;

/** 只读一个事实：栏里还在显示「正在等 pi 确认」吗？（用户看得见的那个状态） */
const WAIT_PROBE = `(() => {
  const dlg = document.querySelector('.tree-dialog');
  if (!dlg) return { error: 'no dialog' };
  return { waiting: /正在等 pi 确认/.test(dlg.textContent || ''), phase: dlg.querySelector('.tree-dock')?.getAttribute('data-phase') ?? null };
})()`;

/** 提示开着的时候，后面的树还能不能点（叠加层是否吞了点击）。 */
const BLOCKED_PROBE = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const dlg = document.querySelector('.tree-dialog');
  if (!dlg) return { error: 'no dialog' };
  const before = dlg.querySelector('.tree-row.selected')?.getAttribute('data-row-id') ?? null;
  const other = [...dlg.querySelectorAll('.tree-row')].find((r) => r.getAttribute('data-row-id') !== before);
  const rect = other?.getBoundingClientRect();
  // 那个像素上现在站着谁：叠加层，还是树自己
  const hit = rect ? document.elementFromPoint(rect.left + 20, rect.top + rect.height / 2) : null;
  other?.click();
  await frame();
  const after = dlg.querySelector('.tree-row.selected')?.getAttribute('data-row-id') ?? null;
  return {
    selectedBefore: before,
    selectedAfter: after,
    clickLanded: !!other && after !== before,
    topElementAtRow: hit ? (hit.className || hit.tagName) : null,
    overlayOpen: !!document.querySelector('.ui-dialog-overlay'),
  };
})()`;

function verdicts(layout, prompt, recover, orphan, repick) {
  const failures = [];
  if (!layout || layout.error) failures.push(`布局探针没拿到数据：${layout?.error ?? "null"}`);
  else {
    if (!/tree-dock/.test(layout.dock.sel ?? "")) {
      failures.push(`没有固定操作栏（底部动作区是 .tree-detail，落在 .dialog-body 的滚动流里）`);
    }
    if (!layout.navButtonVisibleWithoutScroll) {
      failures.push(
        `选中一行后不滚动看不到「导航到这里」（body.scrollTop=${layout.body.scrollTop}，按钮 ${JSON.stringify(layout.navButton)}，对话框 ${JSON.stringify(layout.dialog)}）`
      );
    }
  }
  if (!LAYOUT_ONLY) {
    if (!prompt || prompt.error) failures.push(`提示探针没拿到数据：${prompt?.error ?? "null"}`);
    else if (prompt.selectItems === 0) failures.push("导航时没等到 pi-rewind 的 Restore Options 提示（导航也许没落到 session_before_tree 上）");
    else if (!prompt.insideTreeDialog) failures.push(`Restore Options 画在会话树窗口之外（overlayOpen=${prompt.overlayOpen}，选项=${JSON.stringify(prompt.itemTexts)}）`);
    if (recover && recover.error) failures.push(`恢复探针失败：${recover.error}`);
    else if (recover && (recover.clickable === false || recover.waiting === true)) {
      failures.push(
        `取回导航（取消导航）后 ${RECOVER_BUDGET_MS}ms 内仍未回到可再选（按钮变暗=${recover.navDisabled}，还在等=${recover.waiting}）`
      );
    }
    if (orphan) {
      if (!orphan.dockedFirst) failures.push("第二次导航的提问没停靠到操作栏里（关窗回落这件事无法验证）");
      else if (!orphan.overlayItems) failures.push("树窗口关掉后提问没回到叠加层 —— 问题会丢，pi 会一直卡着");
    }
    if (repick) {
      if (repick.error) failures.push(`改主意那条路走不通：${repick.error}`);
      else {
        if (!repick.promptDocked) failures.push("改主意前没等到停靠的提问（这一轮的场景没成立）");
        else if (!repick.chooserAppeared) failures.push("提问停靠时点「导航到这里」没换成新目标（提问把它挡住了）");
        else if (!repick.dialogClosedAfterRepick) failures.push("换目标后那次导航没有落位（窗口一直没关）");
      }
    }
  }
  return failures;
}

async function main() {
  const app = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1", ...(BACKEND === "rpc" ? { PIPI_SDK_BACKEND: "0" } : {}) },
  });
  app.stdout.on("data", () => {});
  app.stderr.on("data", () => {});
  let ws = null;
  let failures = [];
  try {
    const wsUrl = await getWsUrl();
    if (!wsUrl) throw new Error("no CDP target");
    ws = await connect(wsUrl);
    await send(ws, "Runtime.enable");
    await sleep(2500);

    const tabId = await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(workDir)}, sessionPath: ${JSON.stringify(sessionFile)} })`, true);
    console.log("tab:", tabId, `(backend=${BACKEND})`);
    await sleep(6000);

    const opened = await evaluate(
      ws,
      `(() => {
        const b = [...document.querySelectorAll('.chat-header-btn')].find((x) => /会话分支/.test(x.title || x.textContent || ''));
        if (!b) return 'no button';
        b.click();
        return 'clicked';
      })()`,
      true
    );
    console.log("open dialog:", opened);
    await sleep(4000);

    // 会话树只挂最新一页（ADR 0011），注入的那条长消息在会话头部：先按「加载更早」把
    // 它取回来（用户也是这么滚上去的），否则目标行根本没挂载。
    const loaded = await probe(
      ws,
      `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        let clicks = 0;
        for (let i = 0; i < 25; i += 1) {
          const btn = document.querySelector('.tree-dialog .tree-earlier-btn');
          if (!btn) break;
          if (!btn.disabled) { btn.click(); clicks += 1; }
          await wait(900);
        }
        const el = document.querySelector('.tree-dialog .tree-scroll');
        if (el) { el.scrollTop = 0; el.dispatchEvent(new Event('scroll', { bubbles: true })); }
        await wait(400);
        return { clicks, rows: document.querySelectorAll('.tree-dialog .tree-row').length };
      })()`,
      true
    );
    console.log("loaded older pages:", JSON.stringify(loaded));

    // 选中那条超长用户消息（详情块撑满 → 正是用户看到的把按钮推下去的那种行）
    const picked = await probe(
      ws,
      `(() => {
        const rows = [...document.querySelectorAll('.tree-dialog .tree-row')];
        const row = rows.find((r) => /把这段逻辑改一下/.test(r.textContent || ''));
        if (!row) return { error: 'target row not mounted', rows: rows.length, texts: rows.slice(0, 5).map((r) => (r.textContent || '').trim().slice(0, 20)) };
        row.click();
        return { clicked: true, id: row.getAttribute('data-row-id') };
      })()`,
      true
    );
    console.log("select long row:", JSON.stringify(picked));
    await sleep(600);

    const layout = await probe(ws, LAYOUT_PROBE);
    console.log("LAYOUT:", JSON.stringify(layout, null, 2));
    await shot(ws, "1-idle-long-row");

    let prompt = null;
    let recover = null;
    let orphan = null;
    let repick = null;
    if (!LAYOUT_ONLY) {
      // 真导航：导航到这里 → 不摘要 → pi-rewind 的 session_before_tree 提问到达
      const started = await probe(
        ws,
        `(async () => {
          const dlg = document.querySelector('.tree-dialog');
          const nav = [...dlg.querySelectorAll('button')].find((b) => /导航到这里/.test(b.textContent || ''));
          if (!nav || nav.disabled) return { error: 'nav button missing/disabled' };
          nav.click();
          await new Promise((r) => setTimeout(r, 200));
          const none = [...dlg.querySelectorAll('button')].find((b) => /不摘要/.test(b.textContent || ''));
          if (!none) return { error: 'summary chooser missing' };
          none.click();
          return { sent: true };
        })()`,
        true
      );
      console.log("navigate:", JSON.stringify(started));

      // 等 Restore Options 出现（最多 30s）
      let seen = null;
      for (let i = 0; i < 60; i += 1) {
        seen = await probe(ws, PROMPT_PROBE);
        if (seen.selectItems > 0) break;
        await sleep(500);
      }
      prompt = seen;
      console.log("PROMPT:", JSON.stringify(prompt, null, 2));
      await shot(ws, "2-restore-options-in-dock");
      const fit = await probe(ws, DOCK_FIT_PROBE);
      console.log("DOCK-FIT:", JSON.stringify(fit));
      if (fit.error) failures.push(`版面探针没拿到数据：${fit.error}`);
      else {
        if (fit.dockScrolls) failures.push(`操作栏自己要滚（高度 ${fit.dockHeight}px）—— 按钮又会被推出去`);
        if (!fit.allOptionsVisibleWithoutScroll) failures.push("Restore Options 的选项一眼看不完（要滚动才能答完）");
        if (fit.dockShareOfDialog > 60) failures.push(`操作栏占掉对话框 ${fit.dockShareOfDialog}%，列表被挤得太小`);
      }

      if (prompt.selectItems > 0) {
        // H3：提示开着的时候，后面的树还能不能点？
        const blocked = await probe(ws, BLOCKED_PROBE);
        console.log("BEHIND-PROMPT:", JSON.stringify(blocked));

        // 取消导航（pi-rewind: "Cancel navigation"；没有就点第一项）。修前它在叠加层
        // （.ui-select-item），修后在操作栏里也是同一套 .ui-select-item —— 选择器不用变。
        const answered = await probe(
          ws,
          `(() => {
            const items = [...document.querySelectorAll('.ui-select-item, .tree-dock .tree-choice')];
            const cancel = items.find((i) => /取消导航|Cancel navigation/.test(i.textContent || '')) ?? items[items.length - 1];
            if (!cancel) return { error: 'no option node' };
            const text = (cancel.textContent || '').trim();
            cancel.click();
            return { clicked: text };
          })()`,
          true
        );
        console.log("answer prompt:", JSON.stringify(answered));
        // 回答之后的恢复预算：先看那条「正在等 pi 确认」什么时候消失（这就是取消信号
        // 本身），再看能不能再选一行、按钮能不能点（第一次采样也记下来——「按钮变暗」
        // 这个状态本身就是证据）。
        const t0 = Date.now();
        let first = null;
        let waitMs = null;
        while (Date.now() - t0 < RECOVER_BUDGET_MS) {
          const w = await probe(ws, WAIT_PROBE);
          if (!w.waiting && waitMs === null) waitMs = Date.now() - t0;
          recover = await probe(ws, SELECTABLE_PROBE);
          if (!first) first = recover;
          if (recover?.clickable && !w.waiting) break;
          await sleep(300);
        }
        console.log(`WAIT cleared after ${waitMs === null ? ">budget" : `${waitMs}ms`}（兜底超时是 60s）`);
        console.log(`RECOVER after ${Date.now() - t0}ms:`, JSON.stringify(recover));
        console.log("first sample (0ms):", JSON.stringify(first));

        // 最风险的一条：提问停靠在树窗口里时把窗口关掉 —— 提问是阻塞式的，
        // 它必须回到叠加层接着问，绝不能因为「停靠过」就从此消失（pi 会一直卡着）。
        orphan = await probe(
          ws,
          `(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const dlg = document.querySelector('.tree-dialog');
            const nav = [...dlg.querySelectorAll('button')].find((b) => /导航到这里/.test(b.textContent || ''));
            if (nav && !nav.disabled) {
              nav.click();
              await wait(200);
              const none = [...dlg.querySelectorAll('button')].find((b) => /不摘要/.test(b.textContent || ''));
              if (none) none.click();
            }
            // 等提问停靠进操作栏
            for (let i = 0; i < 40 && !document.querySelector('.tree-dock .ui-select-item'); i += 1) await wait(300);
            const docked = !!document.querySelector('.tree-dock .ui-select-item');
            // 关窗（用户点「关闭」）
            const close = [...dlg.querySelectorAll('button')].find((b) => /关闭/.test(b.textContent || ''));
            if (close) close.click();
            for (let i = 0; i < 20 && !document.querySelector('.ui-dialog-overlay .ui-select-item'); i += 1) await wait(200);
            const items = [...document.querySelectorAll('.ui-dialog-overlay .ui-select-item')];
            const cancel = items.find((i) => /取消导航|Cancel navigation/.test(i.textContent || '')) ?? items[items.length - 1];
            const text = cancel ? (cancel.textContent || '').trim() : null;
            if (cancel) cancel.click(); // 解锁 pi，免得后面还要清理
            return { dockedFirst: docked, treeDialogClosed: !document.querySelector('.tree-dialog'), overlayItems: items.length, sameOptions: !!text, answered: text };
          })()`
        );
        console.log("CLOSE-WHILE-DOCKED:", JSON.stringify(orphan));
      }
    }

    // 第三轮：用户真正的意图 —— 提问还停在栏里的时候改主意，换一个会话导航。
    // 断言：换行的「导航到这里」把那条提问答掉（不再挡着）、摘要问答出现、
    //        然后新目标真的落位（树窗口在导航完成后自己关上）。
    if (!LAYOUT_ONLY) {
      const repickResult = await probe(
        ws,
        `(async () => {
          const TRACE = ${TRACE ? "true" : "false"};
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const btn = (re) => [...document.querySelectorAll('.tree-dialog button')].find((b) => re.test(b.textContent || ''));
          // 重新开窗（上一轮把它关了）
          if (!document.querySelector('.tree-dialog')) {
            const open = [...document.querySelectorAll('.chat-header-btn')].find((x) => /会话分支/.test(x.title || x.textContent || ''));
            open?.click();
            for (let i = 0; i < 40 && !document.querySelector('.tree-dialog .tree-row'); i += 1) await wait(300);
          }
          // 第一次导航：选一非叶子行（长消息那行）
          const dlg = () => document.querySelector('.tree-dialog');
          // 会话树只挂最新一页（ADR 0011），目标行在会话头部：先滚到顶把头部挂上
          const sc = dlg().querySelector('.tree-scroll');
          if (sc) { sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll', { bubbles: true })); }
          await wait(400);
          const rowsOf = () => [...dlg().querySelectorAll('.tree-row')];
          const longRow = rowsOf().find((r) => /把这段逻辑改一下/.test(r.textContent || ''));
          if (!longRow) return { error: 'target row missing' };
          longRow.click();
          await wait(300);
          const nav = btn(/导航到这里/);
          if (!nav || nav.disabled) return { error: 'nav button unusable' };
          nav.click();
          await wait(200);
          btn(/不摘要/)?.click();
          for (let i = 0; i < 60 && !document.querySelector('.tree-dock .ui-select-item'); i += 1) await wait(300);
          const promptDocked = !!document.querySelector('.tree-dock .ui-select-item');
          // 改主意：换一行再点「导航到这里」
          const other = rowsOf().find((r) => !/把这段逻辑改一下/.test(r.textContent || ''));
          other?.click();
          await wait(300);
          btn(/导航到这里/)?.click();
          let chooser = false;
          for (let i = 0; i < 20 && !chooser; i += 1) {
            chooser = !!btn(/不摘要/);
            if (!chooser) await wait(200);
          }
          const promptStillThere = !!document.querySelector('.tree-dock .ui-select-item');
          btn(/不摘要/)?.click();
          // 新目标落位。注意：pi-rewind 对**每一次**导航都会问一次 Restore Options
          // （它挂在 session_before_tree 上），所以改主意之后还会再问一次 —— 回答它
          // （保留当前文件）然后导航才真的完成。
          const trace = [];
          let closed = false;
          let answeredSecondPrompt = false;
          for (let i = 0; i < 100 && !closed; i += 1) {
            const d = document.querySelector('.tree-dialog');
            const items = [...document.querySelectorAll('.tree-dock .ui-select-item')];
            if (items.length > 0 && !answeredSecondPrompt) {
              const keep = items.find((x) => /Keep current files|保留当前文件/.test(x.textContent || '')) ?? items[0];
              keep?.click();
              answeredSecondPrompt = true;
              await wait(200);
              continue;
            }
            if (d) {
              const phase = d.querySelector('.tree-dock')?.getAttribute('data-phase') ?? null;
              const text = (d.querySelector('.tree-dock')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 70);
              const row = JSON.stringify([phase, text]);
              if (trace[trace.length - 1]?.row !== row) trace.push({ t: i * 300, row });
            } else {
              trace.push({ t: i * 300, closed: true });
            }
            closed = !document.querySelector('.tree-dialog');
            if (!closed) await wait(300);
          }
          return { promptDocked, chooserAppeared: chooser, promptAnswered: !promptStillThere, answeredSecondPrompt, dialogClosedAfterRepick: closed, trace: TRACE ? trace : trace.slice(0, 4) };
        })()`
      );
      console.log("REPICK:", JSON.stringify(repickResult));
      repick = repickResult;
    }

    failures = verdicts(layout, prompt, recover, orphan, repick);
  } catch (e) {
    failures = [`harness error: ${e instanceof Error ? e.message : String(e)}`];
  } finally {
    if (pageErrors.length) console.log("page exceptions:", JSON.stringify(pageErrors.slice(0, 5)));
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    app.kill();
    await sleep(500);
    if (!KEEP) {
      rmSync(PROFILE, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
    for (const f of readdirSync(tmpdir()).filter((f) => f.startsWith("pipi-dock-"))) {
      const p = join(tmpdir(), f);
      try {
        statSync(p);
        if (!KEEP) rmSync(p, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  if (failures.length) {
    console.log("\nFAIL:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log("\nPASS: 底部动作区固定、Restore Options 落在树窗口内、取回导航后立即可再选（不再等 60s 兜底）");
}

void main();
