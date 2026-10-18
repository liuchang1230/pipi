/**
 * Terminal escape protocols the app answers on pi's behalf.
 *
 * pi 1.2.0/1.1.0 各引入一条「不接就不生效」的协议，两条都落在 pty 的另一端：
 *
 *  - **OSC 52**（剪切板）：pi 在远端机器上跑，本地剪贴板它够不着；它会把要复制
 *    的文本用 OSC 52 发给"终端"。我们的终端是 xterm.js，默认忽略这条序列——
 *    不注册处理器，远程会话里的 `/copy`、选中复制就是**静默失效**。
 *  - **OSC 7501**（Program Status Protocol）：pi 用它报告 idle/working/blocked/
 *    done/error。终端必须先应答支持探测（`OSC 7501 ; ?`），否则 pi 不发。
 *    对我们是白捡的信息：终端标签里的 pi 现在对 app 完全不可见。
 *
 * 这个模块只做**解析**（纯函数、无 DOM、无 IPC），因为协议的边界条件
 * （base64、控制字符、长度上限、malformed pair）才是容易写错的地方，
 * 放在这里才能被单测钉住。副作用在 TerminalPane 里。
 *
 * 协议文本：superlogical.com/rex/docs/build/program-status（0.4）。
 */

/** OSC 52 单条上限。xterm.js 自己也会拦超长序列；这里只是不把内存交出去。 */
const OSC52_MAX_ENCODED = 1_000_000;

/** 7501 整条序列上限（协议给的 4096，留出 OSC/ST 的余量）。 */
const OSC7501_MAX = 4096;
const MSG_ENCODED_MAX = 2732;
const MSG_DECODED_MAX = 2048;
const TITLE_ENCODED_MAX = 256;
const TITLE_DECODED_MAX = 192;
const APP_MAX = 32;
const ID_MAX = 128;
const ID_SEGMENT_MAX = 32;
const ID_DEPTH_MAX = 8;

const VALUE_CHARS = /^[A-Za-z0-9_.,+/=-]*$/;
const KEY_CHARS = /^[a-z]+$/;

/** base64（可省 padding）→ UTF-8 文本；不可解码返回 null。
 *
 * 用 `atob` + `TextDecoder` 而不是 `Buffer`：这段代码跑在渲染进程（无 node 集成），
 * 只有浏览器 API。 */
function decodeBase64Utf8(text: string): string | null {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

/** 协议要求 msg/title 解码后不得含控制字符；含则整条丢弃。 */
function hasControlChar(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

/**
 * OSC 52 的内容是 `<selection>;<base64>`。
 *
 * 返回要写进剪贴板的文本；null = 不该写（读请求 `?`、空选择、解不开、超限）。
 * 空选择（`c;`）表示"清空选择"，对剪贴板没有意义，按 null 处理。
 */
export function decodeOsc52(payload: string): string | null {
  if (payload.length > OSC52_MAX_ENCODED) return null;
  const sep = payload.indexOf(";");
  if (sep < 0) return null;
  const data = payload.slice(sep + 1).trim();
  // `?` is a read request (query the clipboard); we never answer it — writing
  // would let a remote program exfiltrate what the user has copied.
  if (!data || data === "?") return null;
  const text = decodeBase64Utf8(data);
  if (text === null) return null;
  return text;
}

export type ProgramStatusState = "idle" | "working" | "done" | "blocked" | "error";

export interface ProgramStatusRecord {
  state: ProgramStatusState;
  /** blocked 时说明在等什么；其它状态忽略。 */
  kind?: "permission" | "question" | "auth";
  /** working/blocked 时的 0–100，缺省表示不确定进度。 */
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
  /** 缺省 = 根记录（pi 只用根记录）。 */
  id?: string;
}

export type ProgramStatusParse =
  /** 支持探测：必须回一条 {@link OSC7501_SUPPORT_REPLY}。 */
  | { kind: "query" }
  /** 一条可用的报告。`state: "clear"` 表示删除该记录（及其子记录）。 */
  | { kind: "report"; record: ProgramStatusRecord | { state: "clear"; id?: string } }
  /** 不认识 / 超限 / malformed：整条丢弃。 */
  | { kind: "ignore" };

/** 应答支持探测。不含任何来自报告的内容（协议明确要求）。 */
export const OSC7501_SUPPORT_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

const STATES = new Set(["idle", "working", "done", "blocked", "error", "clear"]);
const KINDS = new Set(["permission", "question", "auth"]);

function validId(id: string): boolean {
  if (id.length > ID_MAX) return false;
  const segments = id.split("/");
  if (segments.length > ID_DEPTH_MAX) return false;
  return segments.every((s) => s.length > 0 && s.length <= ID_SEGMENT_MAX && /^[A-Za-z0-9_.+-]+$/.test(s));
}

/**
 * 解析一条 OSC 7501 的 body（`OSC 7501 ;` 与 `ST` 之间的部分）。
 *
 * 按协议：`?` = 探测；`key=value` 用 `:` 分隔；malformed pair 跳过但整条仍生效；
 * 未知 key 忽略；重复 key 后者胜；`state` 缺失或未知 → 整条忽略；`msg`/`title`
 * 解不开或含控制字符 → 整条丢弃；超限 → 整条丢弃。
 */
export function parseProgramStatus(payload: string): ProgramStatusParse {
  if (payload.length > OSC7501_MAX) return { kind: "ignore" };
  if (payload.trim() === "?") return { kind: "query" };

  const fields = new Map<string, string>();
  for (const pair of payload.split(":")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!KEY_CHARS.test(key)) continue;
    if (!VALUE_CHARS.test(value)) {
      // 协议在这里有两条规则相撞：malformed pair 只丢这一对，但「id 不合语法
      // 的整条报告必须忽略」。若把坏的 id 当成「没写 id」，它就会落到根记录上
      // ——那正是协议要防的事。所以 id 不做 pair 级跳过。
      if (key === "id") return { kind: "ignore" };
      continue;
    }
    fields.set(key, value);
  }

  const state = fields.get("state");
  if (!state || !STATES.has(state)) return { kind: "ignore" };

  const rawId = fields.get("id");
  if (rawId !== undefined && !validId(rawId)) return { kind: "ignore" };
  if (state === "clear") {
    return { kind: "report", record: rawId === undefined ? { state: "clear" } : { state: "clear", id: rawId } };
  }

  const record: ProgramStatusRecord = { state: state as ProgramStatusState };
  if (rawId !== undefined) record.id = rawId;

  const rawApp = fields.get("app");
  if (rawApp !== undefined && rawApp.length > 0 && rawApp.length <= APP_MAX) record.app = rawApp;

  for (const [key, maxEncoded, maxDecoded] of [
    ["msg", MSG_ENCODED_MAX, MSG_DECODED_MAX],
    ["title", TITLE_ENCODED_MAX, TITLE_DECODED_MAX],
  ] as const) {
    const raw = fields.get(key);
    if (raw === undefined) continue;
    if (raw.length > maxEncoded) return { kind: "ignore" };
    const decoded = decodeBase64Utf8(raw);
    if (decoded === null || decoded.length > maxDecoded || hasControlChar(decoded)) return { kind: "ignore" };
    if (key === "msg") record.msg = decoded;
    else record.title = decoded;
  }

  const rawKind = fields.get("kind");
  if (state === "blocked" && rawKind !== undefined && KINDS.has(rawKind)) {
    record.kind = rawKind as ProgramStatusRecord["kind"];
  }

  const rawProgress = fields.get("progress");
  if ((state === "working" || state === "blocked") && rawProgress !== undefined && /^\d{1,3}$/.test(rawProgress)) {
    const value = Number(rawProgress);
    if (value >= 0 && value <= 100) record.progress = value;
  }

  return { kind: "report", record };
}
