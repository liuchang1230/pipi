import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/pipi-model-sync";

// Offline fixture only: never reads the user's configuration or credentials.
describe("model config save → live registry → header menu snapshot", () => {
  it.each([true, false])("refreshes the menu after saving (provider initially authenticated: %s)", async (authenticated) => {
    const dir = await mkdtemp(join(tmpdir(), "pipi-model-sync-"));
    const modelsPath = join(dir, "models.json");
    const authPath = join(dir, "auth.json");
    const config = (id: string) => ({
      providers: {
        "pipi-sync-fixture": {
          api: "openai-completions", baseUrl: "https://fixture.invalid/v1",
          models: [{ id, name: id, contextWindow: 32000, maxTokens: 4096 }],
        },
      },
    });
    try {
      await writeFile(modelsPath, JSON.stringify(config("old-model")));
      const credentials = { "pipi-sync-fixture": { type: "api_key", key: "fixture-not-a-real-key" } };
      await writeFile(authPath, JSON.stringify(authenticated ? credentials : {}));
      const runtime = await ModelRuntime.create({
        modelsPath, authPath, modelsStorePath: join(dir, "models-store.json"), allowModelNetwork: false,
      });
      const menu = () => runtime.getAvailableSnapshot().filter((m) => m.provider === "pipi-sync-fixture").map((m) => m.id);
      expect(menu()).toEqual(authenticated ? ["old-model"] : []);
      await writeFile(modelsPath, JSON.stringify(config("new-model")));
      await writeFile(authPath, JSON.stringify(credentials));
      expect(menu()).toEqual(authenticated ? ["old-model"] : []);

      let handler!: (args: string, ctx: unknown) => Promise<void>;
      extension({ registerCommand: (_name: string, command: { handler: typeof handler }) => { handler = command.handler; } } as never);
      const notices: string[] = [];
      await handler("", { modelRegistry: runtime, ui: { notify: (text: string) => { notices.push(text); } } });
      expect(notices.some((text) => text.includes("重载失败"))).toBe(false);
      expect(menu()).toEqual(["new-model"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
