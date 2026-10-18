/**
 * 目标机 pi 的漂移状态 → 给用户看的一句话（ADR 0008 / 0009）。
 *
 * 这里是漂移状态的**唯一**文案出口：全局横幅（`App.tsx`）与聊天页通知条
 * （`ChatPane.tsx`）原本各自抄了同一段三目表达式，现在都调 `updateBannerText`
 * —— 两处说同一件事，就不该有两份判定。纯函数（无 React、无 store），所以状态
 * 表可以直接单测。
 *
 * 只有「目标机对齐」用得上它：本机的升级提示在 ADR 0009 全部删掉了（app 不再追
 * npm 最新、也不再提示用户升级自己那份 pi）；本机 pi 坏掉走另一条路——`local-pi`
 * 的 `PiPresence` 说清是「没装」还是「装了跑不起来」，并进失败中心。
 *
 * 措辞三件事：它是什么版本、为什么这事要紧（RPC 协议）、按下去会发生什么。
 * 但**可修的状态只给一个面**（ADR 0015）：横幅（或聊天页通知条）的一句话 + 一个
 * 按钮就是那个面 —— `absent` / `unrunnable` 不再同时进 FailureCenter，否则同一件事
 * 在上面一条、下面又一条，用户看到的是两个各自都说不清的提示（实测反馈）。
 * 「按下去会发生什么」放进按钮的 tooltip（`updateActionTitle`），不占那一行字。
 */
import type { PiDrift, PiDriftAction } from "../../shared/pi-drift";
import { piDriftAction } from "../../shared/pi-drift";
import type { PiUpdateResult, UpdateNoticeInfo } from "./stores/uiStore";
import type { PackageDriftEntry } from "../../shared/package-drift";

/** 按下去会发生什么（与 `piDriftAction` 同名）：没装是「安装 pi」，装了跑不起来
 *  是「重装 pi」，只是版本不对才是「对齐版本」。按钮与进度文案共用它，
 *  所以「按钮说什么」与「点了会发生什么」不会分家。 */
const VERB: Record<PiDriftAction, string> = { install: "安装", reinstall: "重装", align: "对齐" };

/** 「对齐」那句老话（嵌在版本漂移的叙述里；`absent` / `unrunnable` 不用它 ——
 *  那两种状态的动作由按钮自己说，横幅那一行只留事实）。 */
function alignSentence(drift: PiDrift): string {
  return `对齐会把它装${drift.state === "drifted-newer" ? "回" : "到"}配套版本 ${drift.bundled ?? "?"}`;
}

/** 目标机 pi 的状态叙述：**一句话**说清它是什么版本、为什么这事要紧。
 *  `pinned`（就是契约版本）返回空串 —— 没事可说。 */
export function driftText(drift: PiDrift, label?: string): string {
  const detail = drift.detail ? `：${drift.detail}` : "";
  const whom = label ? `${label} 的 pi` : "目标机上的 pi";
  const base = `应用配套的 ${drift.bundled ?? "?"}`;
  switch (drift.state) {
    case "pinned":
      return "";
    case "drifted-newer":
      return `${whom} 是 ${drift.found}（比${base} 新，RPC 协议可能不匹配；${alignSentence(drift)}）`;
    case "drifted-older":
      return `${whom} 是 ${drift.found}（比${base} 旧，RPC 协议可能不匹配；${alignSentence(drift)}）`;
    // 没装 / 跑不起来：横幅那一行只说事实，按下去会发生什么由按钮承担。
    case "absent":
      return `没有找到 ${whom}（未安装或不在 PATH）`;
    case "unrunnable":
      return `${whom} 跑不起来${detail}`;
    case "unknown":
      return `${whom} 版本未探明`;
  }
}

/** 按钮上的字。 */
export function updateActionLabel(drift: PiDrift): string {
  switch (piDriftAction(drift)) {
    case "install":
      return "安装 pi";
    case "reinstall":
      return "重装 pi";
    case "align":
      return "对齐版本";
  }
}

/** 按钮的 tooltip：长解释放这里，不占横幅那一行 —— 包括「重装也未必能解决」这种
 *  诚实边界。 */
export function updateActionTitle(drift: PiDrift): string {
  const base = drift.bundled ?? "?";
  switch (piDriftAction(drift)) {
    case "install":
      return `在目标机上安装应用配套版本 ${base}（npm 全局安装）`;
    case "reinstall":
      return `重新安装应用配套版本 ${base}（若原因在服务器运行时，重装解决不了）`;
    case "align":
      return `把目标机上的 pi 换成应用配套版本 ${base}`;
  }
}

/** 动词本身（不带宾语）：toast 与结果文案用同一份，免得「安装/重装/对齐」
 *  在三个地方各写一遍。 */
export function actionVerb(action: PiDriftAction): string {
  return VERB[action];
}

/** 动作进行中的那行字（两个面板共用）。 */
export function updateProgressText(drift: PiDrift): string {
  return `正在${VERB[piDriftAction(drift)]}目标机上的 pi…`;
}

/** 动作结束后的那行字（成功/失败都是同一套动词）。 */
export function updateResultText(result: PiUpdateResult): string {
  const action = result.action ?? "align";
  const verb = VERB[action];
  return result.ok
    ? `已${verb}${action === "align" ? "到" : ""}配套版本 ${result.version ?? "?"}，请重启标签页生效`
    : `${verb}失败：${result.error ?? "未知错误"}`;
}

/** 横幅那一行字：目标机 = 状态即文案（没有「本机建议」这回事了）。
 *
 *  兜底那句只防「状态说不出话却还摆着按钮」：调用方只在 `isPiDriftActionable`
 *  为真时设 `updateInfo`，而那已经把 `pinned` 排除在外，所以今天到不了这里。 */
export function updateBannerText(info: UpdateNoticeInfo): string {
  return driftText(info.drift, info.targetLabel)
    || `${info.targetLabel ?? "目标机"} 上的 pi 与配套版本（${info.drift.bundled ?? "?"}）不一致；对齐会把它装回配套版本`;
}

/** 目标机扩展包落后那行字（ADR 0019）：说清**哪几个包、差多少**，一句话。
 *
 *  参照物是本机已装版本 —— 文案里必须出现「本机」二字，否则用户会以为我们在
 *  追 npm 最新（ADR 0009 明确砍掉的那件事）。超过两项时只列前两项，剩下的用
 *  「等 N 项」收尾：横幅只有一行，细节在按钮按下去之后的日志里。 */
export function packageDriftText(info: { entries: PackageDriftEntry[]; extra: string[]; targetLabel?: string }): string {
  const whom = info.targetLabel ? `${info.targetLabel} 的` : "目标机";
  const parts = info.entries.map((e) =>
    e.direction === "missing" ? `${e.name} 未装` : `${e.name} ${e.remote} → ${e.local}`,
  );
  const head = parts.slice(0, 2).join("；");
  const more = parts.length > 2 ? `；等 ${parts.length} 项` : "";
  const extra = info.extra.length > 0 ? `，另有 ${info.extra.length} 个本机没有的包会被移除` : "";
  return `${whom}扩展包与本机不一致：${head}${more}${extra}`;
}

/** 「同步扩展包」按钮的 tooltip：说清按下去的方向（对齐到本机）与代价。 */
export function packageDriftActionTitle(info: { entries: PackageDriftEntry[]; extra: string[] }): string {
  const up = info.entries.filter((e) => e.direction === "missing" || e.direction === "behind").length;
  const down = info.entries.filter((e) => e.direction === "ahead").length;
  const bits = [`把目标机的扩展包对齐到本机已装的版本`];
  if (up > 0) bits.push(`安装/升级 ${up} 个`);
  if (down > 0) bits.push(`降级 ${down} 个`);
  if (info.extra.length > 0) bits.push(`移除 ${info.extra.length} 个本机没有的`);
  bits.push("需要在服务器上跑 npm install，可能要等十几秒到几分钟");
  return bits.join("；");
}

/** 同步结束后的那行字（与 pi 对齐的结果文案同形）。 */
export function packageSyncResultText(result: { ok: boolean; changed?: string[]; error?: string }): string {
  if (!result.ok) return `扩展包同步失败：${result.error ?? "未知错误"}`;
  const n = result.changed?.length ?? 0;
  return n > 0
    ? `扩展包已同步：${(result.changed ?? []).join("、")} — 新开的会话将使用新版本`
    : "扩展包已是本机版本，无需改动";
}
