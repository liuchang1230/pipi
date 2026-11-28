import { app } from "electron";
import { join } from "node:path";
import { readJsonRecoverable, writeJsonAtomic } from "./json-store";

export interface RemoteHistoryEntry {
  id: string;
  host: string;
  user: string;
  port: number;
  password?: string;
  path?: string;
  agentDir?: string;
  updatedAt: number;
}

function historyPath(): string {
  return join(app.getPath("userData"), "remote-history.json");
}

function readHistory(): RemoteHistoryEntry[] {
  // Losing this file silently means losing saved server passwords, so a damaged
  // one is preserved as .corrupt-<ts> and reported rather than replaced.
  return readJsonRecoverable<RemoteHistoryEntry[]>(historyPath(), [], (raw) => (Array.isArray(raw) ? (raw as RemoteHistoryEntry[]) : null)).value;
}

function writeHistory(list: RemoteHistoryEntry[]): void {
  writeJsonAtomic(historyPath(), list);
}

export function listRemoteHistory(): RemoteHistoryEntry[] {
  return readHistory().sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Remove a saved connection matching the server key (host+user+port+
 *  agentDir). Returns false when nothing matched. Used by the sidebar's
 *  "删除服务器" cascade — deleting just the projects would leave the history
 *  entry (and thus the server node) alive. */
export function deleteRemoteHistory(target: { host: string; user: string; port: number; agentDir?: string }): boolean {
  const list = readHistory();
  const next = list.filter(
    (i) => !(i.host === target.host && i.user === target.user && i.port === target.port && (i.agentDir ?? "") === (target.agentDir ?? "")),
  );
  if (next.length === list.length) return false;
  writeHistory(next);
  return true;
}

export function saveRemoteHistory(entry: { host: string; user: string; port?: number; password?: string; path?: string; agentDir?: string }): RemoteHistoryEntry {
  const list = readHistory();
  const port = entry.port ?? 22;
  const now = Date.now();
  // Same server with a DIFFERENT agentDir is a different data space (several
  // colleagues sharing one account) → keep them as separate history entries.
  const existing = list.find(
    (i) => i.host === entry.host && i.user === entry.user && i.port === port && (i.agentDir ?? "") === (entry.agentDir ?? "")
  );
  if (existing) {
    // Non-destructive: only write a password when one was explicitly provided
    // (the "记住密码" opt-in). A connection without a password must never wipe
    // an already-remembered credential.
    if (entry.password) existing.password = entry.password;
    if (entry.path !== undefined) existing.path = entry.path;
    existing.agentDir = entry.agentDir;
    existing.updatedAt = now;
    writeHistory(list);
    return existing;
  }
  const item: RemoteHistoryEntry = {
    id: `remote-history-${now}-${Math.random().toString(36).slice(2, 8)}`,
    host: entry.host,
    user: entry.user,
    port,
    password: entry.password,
    path: entry.path,
    agentDir: entry.agentDir,
    updatedAt: now,
  };
  list.push(item);
  writeHistory(list);
  return item;
}

/** 按「host+user+port+agentDir」精确匹配的已保存密码（employee-persona 同款判据）。
 *  找不到或不匹配返回 undefined——**绝不猜**：密码只来自用户显式保存的那一条。 */
export function findSavedPassword(target: { host: string; user: string; port?: number; agentDir?: string }): string | undefined {
  const port = target.port ?? 22;
  return listRemoteHistory().find(
    (h) => h.host === target.host && h.user === target.user && (h.port ?? 22) === port && (h.agentDir ?? "") === (target.agentDir ?? ""),
  )?.password;
}
