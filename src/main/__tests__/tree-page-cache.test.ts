/**
 * tree-page-cache — the branch dialog's tail-page cache (main side).
 *
 * Pins the properties the re-open latency depends on: a fresh page is SERVED with no
 * read, an appended file costs only the appended bytes (delta replay, bounded), a
 * rewritten/shrunk file is never served stale, a raw-shaped page (the transcript's
 * capture) is projected at serve time, and the cache is a bounded LRU.
 */
import { describe, expect, it } from "vitest";
import { coversAppendBoundary, mergeDelta, pageForDialog, planTail, TREE_DELTA_REPLAY_MAX_BYTES, TREE_DELTA_REPLAY_MAX_ENTRIES, TreePageCache, type CachedTail } from "../tree-page-cache";
import { createSessionPages } from "../session-pages";
import { PAGE_BUDGET } from "../../shared/session-page";

interface E {
  id: string;
  [k: string]: unknown;
}
const e = (id: string): E => ({ id });
const projected = (ids: string[], cursor: { byteOffset: number; firstId: string } | null, sizeBytes: number, extra: Partial<CachedTail["page"]> = {}): CachedTail => ({
  page: { entries: ids.map(e), cursor, eof: cursor === null, ...extra },
  shape: "projected",
  sizeBytes,
  at: 0,
});

describe("planTail", () => {
  it("serves when the size is unchanged", () => {
    expect(planTail(projected(["a"], null, 100), 100)).toEqual({ kind: "serve" });
  });

  it("replays the appended bytes when the file grew", () => {
    const plan = planTail(projected(["a"], { byteOffset: 40, firstId: "a" }, 100), 160);
    expect(plan).toEqual({ kind: "replay", fromByte: 100, deltaBytes: 60 });
  });

  it("reads normally when there is no cache, no size, the file shrank, or the delta is huge", () => {
    expect(planTail(null, 100)).toEqual({ kind: "read" });
    expect(planTail(projected(["a"], null, 100), null)).toEqual({ kind: "read" });
    expect(planTail(projected(["a"], null, 100), 50)).toEqual({ kind: "read" });
    expect(planTail(projected(["a"], null, 100), 100 + TREE_DELTA_REPLAY_MAX_BYTES + 1)).toEqual({ kind: "read" });
  });
});

describe("mergeDelta", () => {
  it("appends only entries the page does not already hold (the capture race)", () => {
    const cached = projected(["a", "b"], { byteOffset: 40, firstId: "a" }, 100);
    const merged = mergeDelta(cached, [e("b"), e("c"), e("d")]);
    expect(merged?.page.entries.map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
    expect(merged?.fresh.map((x) => x.id)).toEqual(["c", "d"]);
    // The cursor must not move: nothing older appeared.
    expect(merged?.page.cursor).toEqual({ byteOffset: 40, firstId: "a" });
  });

  it("returns the same page object when the delta is fully known", () => {
    const cached = projected(["a", "b"], null, 100);
    const merged = mergeDelta(cached, [e("b")]);
    expect(merged?.page).toBe(cached.page);
    expect(merged?.fresh).toEqual([]);
  });

  it("refuses a delta that is not delta-shaped", () => {
    const cached = projected(["a"], null, 100);
    expect(mergeDelta(cached, Array.from({ length: TREE_DELTA_REPLAY_MAX_ENTRIES + 1 }, (_, i) => e(`n${i}`)))).toBeNull();
  });

  it("refuses a delta whose oldest fresh entry does not chain onto the page (rewritten file)", () => {
    const cached = projected(["a", "b"], { byteOffset: 40, firstId: "a" }, 100);
    // A same-size rewrite: entry ids are new, parents point at rolled-back entries.
    const rewritten = [e("x1"), e("x2")].map((x) => ({ ...x, parentId: "gone" }));
    expect(mergeDelta(cached, rewritten)).toBeNull();
    // A delta whose first FRESH entry chains onto b (x0 deduped) still merges.
    const chained = [
      { id: "b", parentId: "a" },
      { id: "c", parentId: "b" },
    ];
    expect(mergeDelta(cached, chained)?.fresh.map((x) => x.id)).toEqual(["c"]);
    // A first fresh entry with parentId null (a new root, e.g. /new) chains trivially.
    expect(mergeDelta(cached, [{ id: "r", parentId: null }])?.fresh.map((x) => x.id)).toEqual(["r"]);
  });
});

describe("delta page coverage", () => {
  const line = (id: string) => JSON.stringify({ type: "message", id, parentId: null, message: { role: "user", content: id } }) + "\n";

  async function appendedPage(count: number, lateAppend = 0) {
    const prefix = line("cached");
    const delta = Array.from({ length: count }, (_, i) => line(`new-${i}`)).join("");
    const late = Array.from({ length: lateAppend }, (_, i) => line(`late-${i}`)).join("");
    const bytes = Buffer.from(prefix + delta + late);
    const deltaBytes = Buffer.byteLength(delta);
    const page = await createSessionPages({
      size: async () => bytes.length,
      read: async (_path, start, length) => bytes.subarray(start, start + length),
      readAll: async () => bytes,
    }).tail("session", { ...PAGE_BUDGET, maxBytes: deltaBytes, maxPageBytes: deltaBytes, hardMaxBytes: deltaBytes });
    return { page, fromByte: Buffer.byteLength(prefix) };
  }

  it("rejects an entry-capped suffix even when every omitted entry is a new root", async () => {
    const { page, fromByte } = await appendedPage(401);
    expect(page.entries).toHaveLength(400);
    // Lineage alone accepts this incomplete delta: all fresh entries are roots.
    expect(mergeDelta(projected(["cached"], null, fromByte), page.entries)).not.toBeNull();
    expect(coversAppendBoundary(page.cursor, fromByte)).toBe(false);
  });

  it("rejects a window shifted by an append between the handler and page stat", async () => {
    const { page, fromByte } = await appendedPage(2, 2);
    expect(coversAppendBoundary(page.cursor, fromByte)).toBe(false);
  });

  it("accepts a complete append at the previous EOF", async () => {
    const { page, fromByte } = await appendedPage(2);
    expect(coversAppendBoundary(page.cursor, fromByte)).toBe(true);
    expect(coversAppendBoundary(null, fromByte)).toBe(false);
  });
});

describe("pageForDialog", () => {
  it("passes a projected page through", () => {
    const cached = projected(["a", "b"], { byteOffset: 40, firstId: "a" }, 100, { degraded: "window-too-large" });
    const out = pageForDialog(cached);
    expect(out.entries.map((x) => (x as E).id)).toEqual(["a", "b"]);
    expect(out.eof).toBe(false);
    expect(out.degraded).toBe("window-too-large");
  });

  it("projects a raw page main-side (raw entries never reach the renderer)", () => {
    const rawEntry = { type: "message", id: "r1", parentId: null, message: { role: "toolResult", toolCallId: "tc", toolName: "bash", content: [{ type: "text", text: "o".repeat(100_000) }] } };
    const cached: CachedTail = {
      page: { entries: [rawEntry], cursor: null, eof: true },
      shape: "raw",
      sizeBytes: 5000,
      at: 0,
    };
    const out = pageForDialog(cached);
    expect(out.entries).toHaveLength(1);
    const text = ((out.entries[0] as { message?: { content?: Array<{ text?: string }> } }).message?.content ?? []) as Array<{ text?: string }>;
    expect((text[0]?.text ?? "").length).toBeLessThanOrEqual(200);
  });
});

describe("TreePageCache", () => {
  it("is an LRU bounded to three files", () => {
    const cache = new TreePageCache();
    cache.put("a", { page: { entries: [e("a")], cursor: null, eof: true }, shape: "projected", sizeBytes: 1 });
    cache.put("b", { page: { entries: [e("b")], cursor: null, eof: true }, shape: "projected", sizeBytes: 2 });
    cache.put("c", { page: { entries: [e("c")], cursor: null, eof: true }, shape: "projected", sizeBytes: 3 });
    expect(cache.get("a")?.page.entries[0]?.id).toBe("a"); // touch a → b becomes LRU
    cache.put("d", { page: { entries: [e("d")], cursor: null, eof: true }, shape: "projected", sizeBytes: 4 });
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")).not.toBeNull();
    expect(cache.get("c")).not.toBeNull();
    expect(cache.get("d")).not.toBeNull();
  });

  it("invalidate + clear drop entries", () => {
    const cache = new TreePageCache();
    cache.put("a", { page: { entries: [], cursor: null, eof: true }, shape: "projected", sizeBytes: 1 });
    cache.invalidate("a");
    expect(cache.get("a")).toBeNull();
  });
});
