/**
 * Session rename, file side — the one module that knows how a display name is
 * written into a pi session JSONL, and which entry it has to hang off.
 *
 * pi's own rename (`/name`, `--name`, `session.setSessionName`) APPENDS a
 * `session_info` entry (`SessionManager.appendSessionInfo`) and advances the
 * session leaf to it. Mirroring that instead of rewriting the file header
 * matters for three reasons:
 *
 *  - appending cannot lose entries. The previous implementation read the whole
 *    file and wrote it back, so every entry pi appended between the read and
 *    the write was silently dropped — the rename of an ACTIVE session was a
 *    data-loss window.
 *  - one write satisfies both readers: the sidebar's parser takes the latest
 *    `session_info` (`session-list.ts`), and so does pi's `getSessionName()`.
 *  - `parentId` must be the REAL last tree entry id. pi rebuilds the
 *    conversation by walking `parentId` links back from the leaf
 *    (`buildSessionPath`), so a dangling parent makes a resumed session look
 *    almost empty (only the rename entry survives). The header entry is NOT
 *    part of that tree — using its id as the parent is exactly that bug.
 *
 * A session that is open in a tab is not renamed here at all: the renderer
 * routes it through pi (`set_session_name`, the `/name` path), so pipi never
 * races the process that owns the file.
 */
import { randomUUID } from "node:crypto";
import { appendFile, open, stat } from "node:fs/promises";

/** Upper bounds for the backwards tail read that locates the last entry, in
 *  growing steps: the last entry is usually a short message line, but a tool
 *  result (or an image) can be megabytes long. The last step is the honest
 *  limit — beyond it we refuse rather than guess a parent. */
export const RENAME_TAIL_STEPS = [64 * 1024, 1024 * 1024, 8 * 1024 * 1024] as const;

export interface TailRead {
  /** The read bytes, decoded as UTF-8 (the first line may be partial). */
  text: string;
  /** True when the read started at byte 0, i.e. `text` is the whole file. */
  whole: boolean;
}

/** pi's own sanitizer: a name is one line. */
export function sanitizeSessionName(name: string): string {
  return name.replace(/[\r\n]+/g, " ").trim();
}

/**
 * The id of the last entry that participates in pi's session tree, or null
 * when the file holds no tree entries yet (header only / empty).
 *
 * Scans the tail backwards and returns the first parseable line carrying an
 * id. Header entries (`type: "session"`) are skipped: they own the session id,
 * not a tree position, and pi's index leaves them out of `byId`.
 */
export function lastEntryIdFromTail(tail: string): string | null {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: { type?: unknown; id?: unknown };
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // partial first line of a tail window, or a torn last write
    }
    if (entry?.type === "session") continue;
    if (typeof entry?.id === "string" && entry.id) return entry.id;
  }
  return null;
}

/** The `session_info` line pi would have appended for `appendSessionInfo()`. */
export function buildSessionNameEntry(name: string, parentId: string | null, now: Date = new Date()): string {
  return JSON.stringify({
    type: "session_info",
    id: randomId(),
    parentId,
    timestamp: now.toISOString(),
    name: sanitizeSessionName(name),
  });
}

/** Bytes to append: the entry, preceded by a newline when the file does not
 *  end with one (a torn last line would otherwise be glued to our entry). */
export function renameAppendPayload(tail: string, name: string, parentId: string | null, now?: Date): string {
  const line = buildSessionNameEntry(name, parentId, now) + "\n";
  return tail.length > 0 && !tail.endsWith("\n") ? `\n${line}` : line;
}

/** True when every non-empty line is a session header / `session_info` entry,
 *  i.e. the file has no tree entries yet (a brand-new session). */
function hasNoTreeEntries(text: string): boolean {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: { type?: unknown };
    try {
      entry = JSON.parse(line);
    } catch {
      return false; // unparseable content: not “no entries”, just unreadable
    }
    if (entry?.type !== "session" && entry?.type !== "session_info") return false;
  }
  return true;
}

/**
 * Decide what to append for a rename, or refuse.
 *
 * `readTail` is injected so local disk, `\\wsl$` UNC and SFTP share this logic
 * (and so the decision stays testable without any transport). It is called
 * with growing windows until the last entry id is visible or the whole file
 * has been seen.
 */
export async function resolveRenameAnchor(input: {
  name: string;
  readTail: (maxBytes: number) => Promise<TailRead>;
  now?: Date;
}): Promise<{ payload: string } | { error: string }> {
  const name = sanitizeSessionName(input.name);
  if (!name) return { error: "名称不能为空" };
  for (const step of RENAME_TAIL_STEPS) {
    const { text, whole } = await input.readTail(step);
    const parentId = lastEntryIdFromTail(text);
    if (parentId) return { payload: renameAppendPayload(text, name, parentId, input.now) };
    if (!whole) continue;
    if (!text.trim()) return { error: "会话文件为空" };
    // No tree entries at all: pi's own append uses parentId null here too
    // (a brand-new session whose first message has not been written yet).
    if (hasNoTreeEntries(text)) return { payload: renameAppendPayload(text, name, null, input.now) };
    // Content we cannot parse: appending would guess a branch position.
    return { error: "无法识别会话文件末尾条目，未改名" };
  }
  return { error: "会话文件末尾条目过大，无法定位改名位置" };
}

/** 8 hex chars like pi's `generateId` (collision odds inside one session are
 *  nil, and a longer id would only make the line bigger). */
function randomId(): string {
  return randomUUID().slice(0, 8);
}

/**
 * Local disk / `\wsl$` UNC: append the rename entry to `fullPath`.
 *
 * Only a bounded tail is read (the file is never loaded whole), and nothing is
 * ever written over existing bytes. The file handle is closed before the
 * append so the tail read and the write cannot interleave on one descriptor.
 */
export async function appendSessionNameOnDisk(fullPath: string, name: string, now?: Date): Promise<void> {
  const { size } = await stat(fullPath);
  const resolved = await resolveRenameAnchor({
    name,
    now,
    readTail: async (maxBytes) => {
      const start = Math.max(0, size - maxBytes);
      const length = size - start;
      if (length <= 0) return { text: "", whole: true };
      const fh = await open(fullPath, "r");
      try {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, start);
        return { text: buf.subarray(0, bytesRead).toString("utf8"), whole: start === 0 };
      } finally {
        await fh.close();
      }
    },
  });
  if ("error" in resolved) throw new Error(resolved.error);
  await appendFile(fullPath, resolved.payload, "utf8");
}
