/**
 * session-label-source.ts — "may this tab publish a label right now, and should
 * we ask the index again?" as a pure decision.
 *
 * Context (evidence: `docs/diagnosis/2026-10-20.md`): a tab's label is read from
 * `SessionIndex` — the one module that parses session files — instead of from
 * the tab layer's own bounded window. Two things can go wrong once a CACHE sits
 * between the file and the title, and this decision exists to forbid both:
 *
 *  - **publishing a row older than the file.** That is the exact flip the remote
 *    path showed: pi reported the renamed title from `get_state`, three seconds
 *    later a stale list put the first user message back. A stale row must read
 *    as "no answer yet", never as "the old answer".
 *  - **re-parsing a live session on every append.** `fs.watch` fires every few
 *    hundred ms while pi streams; a full re-parse of a multi-MB JSONL each time
 *    would spend the main-process event loop on titles. A row that already has
 *    a label can wait; a row with NO label is a brand-new session (small file,
 *    once per session) and is worth asking for at once.
 *
 * The caller owns two pieces of state: the cached row (`SessionIndex.cached`),
 * the file's current mtime, and when it last asked for a refresh.
 */
import { sessionLabelOf } from "../shared/session-label";

/** A cached session row — the fields the decision and the label need. */
export interface CachedSessionRow {
  name?: string | null;
  firstMessage?: string | null;
  /** mtime of the file the row was parsed from (ms). */
  mtime: number;
}

export interface SessionLabelDecision {
  /** The label to publish, or null to leave the current title alone. */
  publish: string | null;
  /** True when the caller should ask the index to re-read this scope. */
  refresh: boolean;
}

/** Retry window when the row already carries a label: a rename or a first
 *  message can wait a few seconds; its re-parse must not run per append. */
export const STALE_LABEL_REFRESH_MS = 5_000;
/** Retry window when there is no label at all (new session / not listed yet):
 *  the file is small and the user is watching the title appear. */
export const NO_LABEL_REFRESH_MS = 1_000;

export function decideSessionLabel(input: {
  row: CachedSessionRow | undefined;
  /** Current file mtime, or null when stat failed (locked / gone). */
  fileMtime: number | null;
  /** When a refresh for this scope was last requested (0 = never asked). */
  lastRefreshAt: number;
  now: number;
}): SessionLabelDecision {
  const label = sessionLabelOf(input.row);
  // "Fresh" = the row was parsed from a file no newer than what we can see
  // (or the file cannot be stat'ed right now, in which case the row is the best
  // evidence available — never a reason to blank a title).
  const fresh = input.row !== undefined && (input.fileMtime === null || input.fileMtime <= input.row.mtime);
  if (fresh) {
    // Up-to-date row: publish its label if it has one. With no label there is
    // nothing to publish and nothing to re-read — the next append makes the row
    // stale and asks again.
    return { publish: label, refresh: false };
  }
  // No row, or a row older than the file: re-read, but pace it. The first ask
  // for a scope is never throttled (a cold start must not wait 5 s).
  const window = label ? STALE_LABEL_REFRESH_MS : NO_LABEL_REFRESH_MS;
  const due = input.lastRefreshAt === 0 || input.now - input.lastRefreshAt >= window;
  return { publish: null, refresh: due };
}
