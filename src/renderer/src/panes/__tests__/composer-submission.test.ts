import { describe, expect, it, vi } from "vitest";
import { createComposerSubmission } from "../composer-submission";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("composer submission", () => {
  it("commits the unchanged draft exactly once", async () => {
    const submission = createComposerSubmission();
    const clear = vi.fn();
    await submission.run(async (commit) => { commit(); commit(); return true; }, clear);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(submission.busy).toBe(false);
  });

  it.each(["/name", "/new", "/clone"])("preserves edits while %s awaits its reply", async () => {
    const submission = createComposerSubmission();
    const reply = deferred();
    const clear = vi.fn();
    const pending = submission.run(async (commit) => { await reply.promise; commit(); return true; }, clear);
    submission.edited();
    // Includes editing away and back to the same string: revision, not equality.
    submission.edited();
    reply.resolve();
    await pending;
    expect(clear).not.toHaveBeenCalled();
  });

  it("treats a second entry point as handled without executing or falling through", async () => {
    const submission = createComposerSubmission();
    const reply = deferred();
    const pending = submission.run(async () => { await reply.promise; return true; }, vi.fn());
    const execute = vi.fn(async () => false);
    expect(await submission.run(execute, vi.fn())).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    reply.resolve();
    await pending;
    expect(await submission.run(execute, vi.fn())).toBe(false);
  });

  it("retains failed or cancelled drafts and unlocks after a thrown error", async () => {
    const submission = createComposerSubmission();
    const clear = vi.fn();
    await submission.run(async () => true, clear);
    await expect(submission.run(async () => { throw new Error("offline"); }, clear)).rejects.toThrow("offline");
    expect(clear).not.toHaveBeenCalled();
    expect(submission.busy).toBe(false);
  });

  it("does not commit after unmount, including an effect reactivation", async () => {
    const submission = createComposerSubmission();
    const reply = deferred();
    const clear = vi.fn();
    const pending = submission.run(async (commit) => { await reply.promise; commit(); return true; }, clear);
    submission.dispose();
    submission.activate();
    reply.resolve();
    await pending;
    expect(clear).not.toHaveBeenCalled();
  });
});
