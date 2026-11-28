/**
 * Read-only session list from ~/.pi/agent/sessions/<encoded-cwd>/.
 *
 * Pure filesystem + JSONL parsing — no SDK dependency, so pi updates that
 * keep the JSONL format stable don't affect us. We parse only what the
 * sidebar needs: first user message (preview), message count, display name,
 * mtime, file path.
 *
 * The cwd is encoded by pi as the path with separators replaced by "--".
 * We mirror that encoding to locate the session directory.
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export interface SessionEntry {
  path: string;
  sessionId: string;
  mtime: number;
  size: number;
  messageCount: number;
  firstMessage: string;
  name: string | null;
  /** fork / clone 出来的会话：pi 在头里记下的来源会话文件（header.parentSession）。 */
  parentSession?: string;
}

/** Encode a cwd the way pi does (mirrors session-manager.js:245).
 *  1. strip a leading "/" or "\"
 *  2. replace every "/", "\", ":" with "-"
 *  3. wrap with leading/trailing "--"
 *  e.g. "D:/其余文件/项目/agent" -> "--D-其余文件-项目-agent--"
 *       "C:\\Users\\chang"      -> "--C-Users-chang--"
 */
export function encodeCwd(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return `--${stripped}--`;
}

/** The session directory for a given cwd. */
export function sessionDirFor(cwd: string, agentDir = join(homedir(), ".pi", "agent")): string {
  return join(agentDir, "sessions", encodeCwd(cwd));
}

export function decodeCwd(encoded: string): string | null {
  if (!encoded.startsWith("--") || !encoded.endsWith("--")) return null;
  const body = encoded.slice(2, -2);
  if (!body) return null;
  const restored = body.replace(/-/g, "/");
  if (/^[A-Za-z]\//.test(restored)) {
    return restored.replace(/^([A-Za-z])\//, "$1:/");
  }
  return `/${restored}`;
}

interface RawEntry {
  type: string;
  name?: string;
  message?: { role: string; content: unknown };
}

/**
 * 一个会话文件的解析状态 —— **整份读与「只读新追加的那一段」共用同一台状态机**。
 *
 * 它是「每个字节按文件顺序解析一次」这条契约的可执行版本。存在的理由是 SessionIndex
 * 的 4s 轮询：正在跑的会话文件每 4s 变一次，而原来每次变化都整份 `readFile` + 整份
 * `JSON.parse`（实测 8.2ms/MB —— 13.8MB 会话 112.8ms/次，63MB 约 500ms/次，落在
 * 一个同时服务终端流与全部 IPC 的主进程上）。而会话 JSONL 是 **append-only**：
 * 新事实只在新追加的那几行里。
 *
 * 契约（改之前先看）：
 *  - `consumedBytes` 是**已经喂进来**的字节数；`pending` 是最后一条还没收到换行的那行
 *    的文本（它的字节已计入 `consumedBytes`，所以下次从 `consumedBytes` 继续读不会重复）。
 *  - 解码必须**流式**：按字节切片读会把一个多字节字符切在两块之间，逐块 `toString()`
 *    会把它变成乱码 —— 而 `name` / `firstMessage` 正是会出现在侧栏上的那两个字段。
 *  - 状态**不是窗口**：它读过这个文件的每一个字节、并且按顺序读过一次。所以「名字/标题
 *    只能经权威读」那条硬规则仍然成立（窗口读者会漏掉离 EOF 几 MB 的 `session_info`，
 *    这个不会）。代价是状态必须跟着文件走：文件变短（截断/替换）或 `broken` 就必须
 *    从头重来，`SessionIndex` 负责这件事。
 */
export interface SessionParse {
  firstMessage: string;
  messageCount: number;
  name: string | null;
  sessionId: string;
  /** header.parentSession（fork / clone 的来源会话文件）。 */
  parentSession?: string;
  /** 已经喂进来的字节数（含 `pending` 那行的字节）。 */
  consumedBytes: number;
  /** 最后一条还不完整的行（尚无换行）。字节已计入 `consumedBytes`。 */
  pending: string;
  /** 流式 UTF-8 解码器（跨块保留半个字符的字节）。 */
  decoder: TextDecoder;
  /** 单行超过 `MAX_PENDING_LINE_BYTES`：这份状态不可信，调用方必须整份重来。 */
  broken: boolean;
}

/** 一条 JSONL 行不该有这么长（实测最长 1.6MB 的单行工具结果）。超过它说明这不是
 *  一个我们认识的会话文件 —— 别把内存押在「等到换行为止」上。 */
export const MAX_PENDING_LINE_BYTES = 8_000_000;

export function createSessionParse(): SessionParse {
  return {
    firstMessage: "",
    messageCount: 0,
    name: null,
    sessionId: "",
    consumedBytes: 0,
    pending: "",
    decoder: new TextDecoder("utf-8"),
    broken: false,
  };
}

/** 把一段**已解码**的文本喂进去：消费所有完整的行，把尾巴留在 `pending`。
 *  `final` = 文件到底了（没有更多字节）：最后那行即使没换行也算一行。 */
export function feedSessionText(state: SessionParse, text: string, opts?: { final?: boolean }): void {
  if (state.broken) return;
  const buffer = state.pending + text;
  let start = 0;
  for (;;) {
    const nl = buffer.indexOf("\n", start);
    if (nl < 0) break;
    const line = buffer.slice(start, nl);
    start = nl + 1;
    if (line.trim()) applyParseLine(state, line);
  }
  state.pending = buffer.slice(start);
  if (opts?.final && state.pending.trim()) {
    applyParseLine(state, state.pending);
    state.pending = "";
  }
  if (state.pending.length > MAX_PENDING_LINE_BYTES) state.broken = true;
}

/** 把一块**原始字节**喂进去（增量读的唯一入口）。 */
export function feedSessionBytes(state: SessionParse, chunk: Uint8Array): void {
  state.consumedBytes += chunk.length;
  if (chunk.length === 0) return;
  feedSessionText(state, state.decoder.decode(chunk, { stream: true }));
}

/** Evaluate one JSONL line against a SessionParse (shared by the whole-file and incremental
 *  readers — the ordering of lines is the contract, so both MUST go through this). */
function applyParseLine(state: SessionParse, line: string): void {
  let e: RawEntry;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  if (e.type === "session") {
    if (e.name) state.name = e.name;
    let raw: { id?: string; parentSession?: unknown };
    try {
      raw = JSON.parse(line);
    } catch {
      raw = {};
    }
    if (raw.id) state.sessionId = raw.id;
    if (typeof raw.parentSession === "string" && raw.parentSession) state.parentSession = raw.parentSession;
  } else if (e.type === "session_info") {
    if (e.name) state.name = e.name;
  } else if (e.type === "message") {
    state.messageCount++;
    if (!state.firstMessage && e.message?.role === "user") {
      const c = e.message.content;
      if (typeof c === "string") state.firstMessage = c;
      else if (Array.isArray(c)) {
        const t = c.find((b: any) => b.type === "text")?.text;
        if (t) state.firstMessage = t;
      }
    }
  }
}

export function sessionParseEntry(state: SessionParse, filePath: string, meta?: { mtime?: number; size?: number }): SessionEntry {
  let sessionId = state.sessionId;
  if (!sessionId) {
    const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
    const m = base.match(/_([0-9a-f-]+)\.jsonl$/i);
    if (m) sessionId = m[1];
  }
  return {
    path: filePath,
    sessionId,
    mtime: meta?.mtime ?? 0,
    size: meta?.size ?? state.consumedBytes,
    messageCount: state.messageCount,
    firstMessage: state.firstMessage.slice(0, 100),
    name: state.name,
    ...(state.parentSession ? { parentSession: state.parentSession } : {}),
  };
}

export function parseSessionText(content: string, filePath: string, meta?: { mtime?: number; size?: number }): SessionEntry | null {
  try {
    const state = createSessionParse();
    feedSessionText(state, content, { final: true });
    state.consumedBytes = Buffer.byteLength(content, "utf8");
    return sessionParseEntry(state, filePath, meta);
  } catch {
    return null;
  }
}

/**
 * Cooperative variant of parseSessionText: yields to the event loop every
 * `yieldEvery` lines so a multi-MB session file never blocks the main process
 * long enough to stall IPC (terminal streaming included).
 */
export async function parseSessionTextAsync(
  content: string,
  filePath: string,
  meta?: { mtime?: number; size?: number },
  yieldEvery = 400,
): Promise<SessionEntry | null> {
  try {
    const state = createSessionParse();
    // 切片按**换行边界**前进（不是按行数）：一条行很长时「每 400 行让出一次」会一次吞掉
    // 几 MB 才让出；按字节切片则每 `slice` 字节就让出一次，量级可控。
    const slice = Math.max(64 * 1024, yieldEvery * 64);
    let i = 0;
    while (i < content.length) {
      let end = Math.min(content.length, i + slice);
      if (end < content.length) {
        const nl = content.indexOf("\n", end);
        end = nl === -1 ? content.length : nl + 1;
      }
      feedSessionText(state, content.slice(i, end), { final: end >= content.length });
      i = end;
      if (i < content.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    state.consumedBytes = Buffer.byteLength(content, "utf8");
    return sessionParseEntry(state, filePath, meta);
  } catch {
    return null;
  }
}

/** Parse one session file's metadata. */
export function parseSessionFile(filePath: string): SessionEntry | null {
  try {
    const st = statSync(filePath);
    const content = readFileSync(filePath, "utf8");
    return parseSessionText(content, filePath, { mtime: st.mtimeMs, size: st.size });
  } catch {
    return null;
  }
}

/** List sessions for a cwd, most recent first. */
export function listSessions(cwd: string, agentDir?: string): SessionEntry[] {
  const dir = sessionDirFor(cwd, agentDir);
  if (!existsSync(dir)) return [];
  const entries: SessionEntry[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const full = join(dir, f);
    const e = parseSessionFile(full);
    if (e) entries.push(e);
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  return entries;
}

/** The most recently modified session file for a cwd (the "active" one). */
export function mostRecentSession(cwd: string, agentDir?: string): SessionEntry | null {
  const list = listSessions(cwd, agentDir);
  return list[0] ?? null;
}

export function listLocalProjects(agentDir = join(homedir(), ".pi", "agent")): string[] {
  const root = join(agentDir, "sessions");
  if (!existsSync(root)) return [];
  const projects = readdirSync(root)
    .map((name) => decodeCwd(name))
    .filter((v): v is string => !!v)
    .sort((a, b) => a.localeCompare(b));
  return projects;
}
