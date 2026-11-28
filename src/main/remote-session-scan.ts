/**
 * remote-session-scan.ts — 让持有文件的机器自己算侧栏要的那 ~100 字节。
 *
 * 第一性原理（2026-11-05）：侧栏一行要的是「名字 / 首条用户消息 / 条数」。改前的做法是
 * 每批 8 个文件：先 exec 一次 `grep session_info`（服务器把整个文件读一遍），再用 SFTP
 * 把每个文件的头 128 KiB **下载**回来在本机解析首条消息与条数。服务器明明已经把文件读过
 * 一遍了，客户端又把它的头部搬了一次 —— 69 个会话 = 9 次 exec + 69 次 128 KiB 下载，
 * 实测 3.0–3.7s。
 *
 * 这里把三件事合成**一次单遍扫描**（服务器本地磁盘，`LC_ALL=C awk`），每个文件只回四样：
 *
 *   F <basename> <message 条目数>   —— 整文件真实条数（改前是 128 KiB 窗口内的饱和计数）
 *   H <session 头那一行>            —— sessionId 与头里的 name
 *   U <第一条带文字的 user 消息行>   —— 首条消息（≤ 64 KiB；更长的标 B，交给 SFTP 兜底）
 *   I <最后一条 session_info 行>     —— 当前名字（最后一条赢）
 *
 * 回传的是 JSON 行原文，由本机**同一台状态机**（`SessionParse`）解析 —— 不在 shell 里做
 * 第二个、更弱的 JSON 解析器（与 session-name-lookup 同一条理由）。实测整个目录 46 KB 回传。
 *
 * 失败语义（与 `docs/invariants.md`「读不到 ≠ 不存在」一致）：
 *  - exec 被拒 / 非零退出 / 目录读不了 → 整体 `null`，调用方退回 SFTP 头尾窗口；
 *  - 某个文件没出现在输出里（awk 打不开它）或标了 B → 那个文件**单独**退回 SFTP，
 *    绝不当成「空会话」。
 */
import {
  createSessionParse,
  feedSessionText,
  sessionParseEntry,
  type SessionEntry,
} from "./session-list";
import { shellQuote } from "./session-name-lookup";

/** awk 单行上限：超过它的首条消息行不回传（标 B），由 SFTP 头窗口兜底。 */
export const SCAN_MAX_LINE_BYTES = 64 * 1024;

/** 一个文件的扫描结论。 */
export interface ScanRecord {
  count: number;
  header?: string;
  user?: string;
  info?: string;
  /** 首条用户消息行太长，没有回传：这个文件要走 SFTP 兜底。 */
  big?: boolean;
}

/**
 * 单遍扫描的 awk 程序。几个刻意的细节：
 *  - `/^\{"type":"message"/` —— pi 写的是紧凑 JSON 且 `type` 在首位（实测），与
 *    `applyParseLine` 的 `type === "message"` 同一个判据；
 *  - 首条 user 消息要「**带文字**」：纯图片的 user 消息不产生 `firstMessage`
 *    （`applyParseLine` 只认字符串 content 或 text 块），所以 awk 也跳过它，否则会与
 *    整份解析给出不同的首条消息；
 *  - 每个文件的输出以 `E` 结束，所以一个打不开的文件（awk 报错并跳过）在输出里**整个缺席**，
 *    而不是半截记录。
 */
const SCAN_AWK = [
  'FNR==1 { if (F!="") out(); F=FILENAME; n=0; first=""; info=""; head=""; big=0 }',
  'FNR==1 && /^\\{"type":"session"/ { head=$0 }',
  '/^\\{"type":"message"/ {',
  '  n++',
  '  if (first=="" && !big && index($0, "\\"message\\":{\\"role\\":\\"user\\"") && (index($0, "\\"content\\":\\"") || index($0, "\\"type\\":\\"text\\""))) {',
  `    if (length($0) <= ${SCAN_MAX_LINE_BYTES}) first=$0; else big=1`,
  '  }',
  '}',
  '/^\\{"type":"session_info"/ { info=$0 }',
  'function out() { printf "F\\t%s\\t%d\\n", F, n; if (head!="") print "H\\t" head; if (big) print "B"; else if (first!="") print "U\\t" first; if (info!="") print "I\\t" info; print "E" }',
  'END { if (F!="") out() }',
].join("\n");

export function sessionScanCommand(dir: string, fileNames: readonly string[]): string {
  if (fileNames.length === 0) return "exit 0";
  const files = fileNames.map(shellQuote).join(" ");
  return [
    `cd -- ${shellQuote(dir)} || exit 3`,
    // 先筛掉读不了的文件：gawk 对打不开的输入是**致命**错误（实测 `fatal: cannot open
    // file`，整批输出就此中断）—— 列表与扫描之间被删掉的一个会话不该拖垮整个目录。
    // 被筛掉的文件在输出里整个缺席，调用方让它单独走 SFTP 兜底。
    "set --",
    `for f in ${files}; do [ -r "$f" ] && set -- "$@" "$f"; done`,
    `[ "$#" -gt 0 ] && LC_ALL=C awk ${shellQuote(SCAN_AWK)} "$@" 2>/dev/null`,
    "exit 0",
  ].join("\n");
}

/** 解析扫描输出：basename → 记录。半截记录（没有 `E` 收尾）一律丢弃。 */
export function parseSessionScan(stdout: string): Map<string, ScanRecord> {
  const out = new Map<string, ScanRecord>();
  let name: string | null = null;
  let rec: ScanRecord | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("F\t")) {
      const parts = line.split("\t");
      const count = Number(parts[2]);
      name = parts[1] ?? null;
      rec = name && Number.isFinite(count) && count >= 0 ? { count } : null;
      continue;
    }
    if (!rec || !name) continue;
    if (line === "E") {
      out.set(name, rec);
      name = null;
      rec = null;
    } else if (line === "B") {
      rec.big = true;
    } else if (line.startsWith("H\t")) {
      rec.header = line.slice(2);
    } else if (line.startsWith("U\t")) {
      rec.user = line.slice(2);
    } else if (line.startsWith("I\t")) {
      rec.info = line.slice(2);
    }
  }
  return out;
}

/**
 * 记录 → 侧栏条目。名字 / 首条消息 / sessionId 走**同一台**解析状态机（顺序与文件一致：
 * 头 → 首条 user → 最后 session_info），条数用扫描的整文件真实计数。
 * `big` 的记录返回 `null`（首条消息没回传，调用方走 SFTP 头窗口）。
 */
export function entryFromScan(
  path: string,
  rec: ScanRecord,
  meta: { mtime: number; size: number },
): SessionEntry | null {
  if (rec.big) return null;
  const state = createSessionParse();
  const lines = [rec.header, rec.user, rec.info].filter((l): l is string => typeof l === "string" && l.length > 0);
  feedSessionText(state, lines.join("\n"), { final: true });
  const entry = sessionParseEntry(state, path, meta);
  return { ...entry, messageCount: rec.count };
}
