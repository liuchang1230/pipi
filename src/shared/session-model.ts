/**
 * session-model.ts —— 「这个会话现在用哪个模型」从**会话文件**里读。
 *
 * 为什么需要（2026-11-05，用户「打开一个会话，上方的模型显示比较慢」）：模型芯片改前只认
 * `get_state` 的 `state_ready`，而远端那一次要等 pi 启动完（真机实测：占位「模型 ▾」
 * 本地 2.16s、远端 4.58s）。可会话文件里本来就写着答案 —— `model_change` 条目
 * （`{type:"model_change", provider, modelId}`，每次切模型追加一条），以及每条 assistant
 * 消息上的 `provider` / `model`。这和「名字/标题只能经权威读」是同一条纪律：文件是
 * append-only 的日志，**最后一条赢**。
 *
 * 与 `get_state` 的分工：文件给「上次运行时它是什么」，`state_ready` 给「现在它是什么」。
 * 所以我们只做**早期填充**，`state_ready` 一到就覆盖（见 chatStore.setSessionModel 的
 * 「已经有值就不覆盖」），任何"文件落后 pi"的情形都不会让芯片停在错的答案上。
 *
 * 纯函数（无 IO）：main 用尾巴文本解析，渲染层用已解析的条目，测试直接喂数据。
 */

export interface SessionModelInfo {
  /** 会话记录的 provider（可能缺失：老文件里 assistant 消息不一定带它）。 */
  provider?: string;
  modelId: string;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/**
 * 从已解析的条目里找「现在的模型」：**从后往前走**，最后一条 `model_change` 胜出；
 * 文件里没有 `model_change` 时退回最后一条 assistant 消息上的 `model`/`provider`。
 *
 * 坏条目（缺 provider/modelId、不是对象）跳过并继续往前 —— 半截写入的条目不该让答案变空。
 */
export function sessionModelOf(entries: readonly unknown[]): SessionModelInfo | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (!e || typeof e !== "object") continue;
    const rec = e as Record<string, unknown>;
    if (rec.type === "model_change") {
      const provider = str(rec.provider);
      const modelId = str(rec.modelId);
      if (modelId) return provider ? { provider, modelId } : { modelId };
      continue;
    }
    if (rec.type === "message") {
      const msg = rec.message as Record<string, unknown> | undefined | null;
      if (msg && typeof msg === "object" && msg.role === "assistant") {
        const modelId = str(msg.model);
        if (modelId) {
          const provider = str(msg.provider);
          return provider ? { provider, modelId } : { modelId };
        }
      }
    }
  }
  return null;
}

/**
 * 文件**尾部**文本 → 模型（与 `sessionModelFromTailText` 同一个判据）。
 *
 * 尾部窗口的第一行通常是半行（从中间切开的），`JSON.parse` 会失败 —— 跳过就好：
 * 我们要的是最后那条 `model_change`，它总在最后的完整行里。
 */
export function sessionModelFromTailText(text: string): SessionModelInfo | null {
  const entries: unknown[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue; // 半行 / 空行
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      /* 截断的行：跳过（见上） */
    }
  }
  return sessionModelOf(entries);
}
