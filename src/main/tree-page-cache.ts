/**
 * tree-page-cache.ts — the session-file TAIL page, cached per (target, file) in the
 * main process so re-opening the branch dialog costs one `stat` instead of one
 * multi-megabyte SFTP read.
 *
 * Why (measured, docs/diagnosis/2026-10-14.md): on a real remote the branch dialog's
 * `tree:from-file` tail read is pure transfer physics — 1.5MB ≈ 1.3s at ~1.1MB/s, the
 * window parse 8ms — and the dialog re-asked for the SAME page on every open (1.4–5s
 * each in the repo's own logs). The session file is append-only, so a captured page
 * stays valid and new entries arrive as a bounded DELTA.
 *
 * Freshness is size-based, on purpose: the page engine already stats the file before
 * every read, so the handler's one `TargetFs.size` call replaces that stat rather than
 * adding a round trip. The known hole is a same-byte-length rewrite (rollback writing
 * exactly the same number of bytes): it is not detected here — the dialog's live RPC
 * refresh corrects the leaf, and the next growth (any append) re-anchors the cache.
 * Documented, not hidden (诚实降级 doctrine, ADR 0005).
 *
 * Two shapes share the cache, because TWO readers produce tail pages of the same file:
 *  - the branch dialog reads PROJECTED entries (shared/session-page projectedCodec);
 *  - the chat transcript's tail window (main/transcript-from-file.ts) keeps RAW entries
 *    and hands them here (`noteRawTail`-shaped put), so the FIRST branch-dialog open on
 *    a freshly-opened session can serve from bytes the transcript already transferred.
 * A raw page is projected at SERVE time (main-side — never ship raw entries to the
 * renderer; projection is what keeps the payload small).
 *
 * What is deliberately NOT cached: `before` pages (加载更早 has its own progress UI and
 * is not the reported pain) and pages captured under a non-default budget.
 */
import { projectEntry } from "../shared/session-page";
import { targetKey, type Target } from "./target-fs";

/** A stored page in whichever shape its producer captured. `entries` are the producer's
 *  entries (projected TreeEntry for "projected", raw pi entries for "raw"). */
export interface CachedTail {
  page: { entries: Array<{ id: string; parentId?: string | null }>; cursor: { byteOffset: number; firstId: string } | null; eof: boolean; degraded?: string; bytesRead?: number };
  shape: "projected" | "raw";
  /** File size in bytes when this page was captured — the freshness anchor. */
  sizeBytes: number;
  /** Capture time (diagnostics only). */
  at: number;
}

/** How many session files stay cached (LRU). Three covers "switch between two or three
 *  sessions and re-open their trees" without letting 60MB-session tails pile up. */
export const TREE_CACHE_MAX_FILES = 3;

/** The delta replay (the bytes appended since capture) is bounded: a session that grew
 *  past this was busy for a long while — a full page read is the honest cost again. */
export const TREE_DELTA_REPLAY_MAX_BYTES = 4_000_000;
/** A delta bigger than one page's entry budget is not a "delta" any more. */
export const TREE_DELTA_REPLAY_MAX_ENTRIES = 400;

/** What the handler should do for a `tail` request, given the cache and the file's
 *  current size. Pure — pinned by tests so the handler wiring cannot drift. */
export type TailPlan =
  | { kind: "serve" }
  | { kind: "replay"; fromByte: number; deltaBytes: number }
  | { kind: "read" };

export function planTail(cached: CachedTail | null, currentSize: number | null): TailPlan {
  if (!cached || currentSize === null) return { kind: "read" };
  if (currentSize < cached.sizeBytes) return { kind: "read" }; // rewritten/truncated: stale
  if (currentSize === cached.sizeBytes) return { kind: "serve" };
  const deltaBytes = currentSize - cached.sizeBytes;
  if (deltaBytes > TREE_DELTA_REPLAY_MAX_BYTES) return { kind: "read" };
  return { kind: "replay", fromByte: cached.sizeBytes, deltaBytes };
}

/** A delta tail is mergeable only when its cursor proves it reaches the old EOF.
 *  Without this check, a capped tail containing a new root (for example `/new`) could
 *  pass lineage validation while silently omitting older entries from the append. */
export function coversAppendBoundary(cursor: { byteOffset: number } | null, fromByte: number): boolean {
  return cursor !== null && cursor.byteOffset <= fromByte;
}

/**
 * Cached page + the entries parsed from the appended region → the page to serve.
 * Pure. `null` = the delta does not merge, and the caller MUST re-read normally:
 *  - more new entries than a page holds (the single-window delta would have dropped
 *    older ones — merging would open a HOLE between the cached page and the delta);
 *  - the delta does not CHAIN onto the cached page (its first fresh entry's parent is
 *    neither null nor an id we hold): that is what a rewritten file looks like from
 *    here (rollback + redo can exceed the cached size with different content), and
 *    merging it would resurrepose rolled-back entries as ghosts.
 *
 * Dedup by id protects against the capture race (pi appended BETWEEN the size stat and
 * the page read, so the cached page already holds entries the delta window re-parses).
 * Order is preserved: cached entries (oldest→newest) then the delta's fresh entries.
 */
export function mergeDelta<T extends { id: string; parentId?: string | null }>(cached: CachedTail, delta: T[]): { page: CachedTail["page"]; fresh: T[] } | null {
  if (delta.length > TREE_DELTA_REPLAY_MAX_ENTRIES) return null;
  const known = new Set(cached.page.entries.map((e) => e.id));
  const fresh = delta.filter((e) => !known.has(e.id));
  if (fresh.length === 0) return { page: cached.page, fresh };
  // Lineage: the oldest FRESH entry must chain onto what we hold. (An entry removed by
  // dedup may sit before it in `delta` — its parent is one of ours by construction.)
  const parent = fresh[0]!.parentId;
  if (parent !== null && parent !== undefined && !known.has(parent)) return null;
  const entries = [...cached.page.entries, ...fresh];
  return { page: { ...cached.page, entries }, fresh };
}

/** The dialog-facing page of a cached tail: a raw-shaped page is projected HERE, main-side,
 *  so the wire payload stays the projection no matter which reader captured the page. */
export function pageForDialog(cached: CachedTail): { entries: unknown[]; cursor: CachedTail["page"]["cursor"]; eof: boolean; degraded?: string } {
  if (cached.shape === "projected") return { entries: cached.page.entries, cursor: cached.page.cursor, eof: cached.page.eof, ...(cached.page.degraded ? { degraded: cached.page.degraded } : {}) };
  const entries: unknown[] = [];
  for (const raw of cached.page.entries) {
    const e = projectEntry(raw);
    if (e) entries.push(e);
  }
  return { entries, cursor: cached.page.cursor, eof: cached.page.eof, ...(cached.page.degraded ? { degraded: cached.page.degraded } : {}) };
}

export class TreePageCache {
  private files = new Map<string, CachedTail>();

  /** Cache identity = target key + channel-native path: two servers (or a server and
   *  WSL) can serve the SAME absolute path with different content — one shared key
   *  would answer one machine's session with another's bytes. */
  static keyFor(target: Target, path: string): string {
    return `${targetKey(target)}\u0000${path}`;
  }

  /** Cached tail for `path` (channel-native absolute path = identity), refreshing its
   *  LRU position. No freshness logic here — `planTail` owns that decision. */
  get(path: string): CachedTail | null {
    const hit = this.files.get(path);
    if (!hit) return null;
    this.files.delete(path);
    this.files.set(path, hit);
    return hit;
  }

  put(path: string, cached: Omit<CachedTail, "at">): void {
    this.files.delete(path);
    this.files.set(path, { ...cached, at: Date.now() });
    while (this.files.size > TREE_CACHE_MAX_FILES) {
      const oldest = this.files.keys().next().value;
      if (oldest === undefined) break;
      this.files.delete(oldest);
    }
  }

  invalidate(path: string): void {
    this.files.delete(path);
  }

  clear(): void {
    this.files.clear();
  }
}

/** The one production instance. Lives in main; the handlers share it. */
export const treePageCache = new TreePageCache();
