import { describe, expect, it, vi } from "vitest";
import { waitForModelSyncCommand } from "../model-sync";

const ready = { success: true, data: { commands: [{ name: "pipi-model-sync" }] } };
const binding = { success: true, data: { commands: [] } };
describe("live model-sync command discovery", () => {
  it("does not abandon a save while extensions are still binding", async () => {
    const request = vi.fn().mockResolvedValueOnce(binding).mockResolvedValue(ready);
    const result = await waitForModelSyncCommand(request, () => false, async () => {});
    expect(result?.known).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("retries a transient command-list timeout", async () => {
    const request = vi.fn().mockResolvedValueOnce({ success: false, error: "timeout" }).mockResolvedValue(ready);
    expect((await waitForModelSyncCommand(request, () => false, async () => {}))?.known).toBe(true);
  });
  it("never dispatches an unknown slash command and stops after three probes", async () => {
    const request = vi.fn().mockResolvedValue(binding);
    expect((await waitForModelSyncCommand(request, () => false, async () => {}))?.known).toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("stops when a newer save cancels the handshake during the retry delay", async () => {
    let cancelled = false;
    const request = vi.fn().mockResolvedValue(binding);
    const result = await waitForModelSyncCommand(request, () => cancelled, async () => { cancelled = true; });
    expect(result).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
