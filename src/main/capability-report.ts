/**
 * 能力体检的主进程半边：把一个 target 的 agent 目录读成事实。
 *
 * 2026-12-06 收窄：清单文件（pipi-capabilities.json）退役后只读两份文件
 * （models.json / web-search.json），仍走同一条 `readPreview(relPath)` 缝。
 * 本机 / WSL(UNC) / SFTP 三个 adapter 都由 target-fs 提供，所以这里不出现任何
 * 传输分支 —— 三种目标的行为差别只剩「读得到 / 读不到」，而读不到会带着分类
 * （not-found / denied / transport）变成报表上的一句人话（见 docs/invariants.md
 * 「读不到 ≠ 不存在」）。
 *
 * 为什么读文件而不调用既有健康模块：`PiDrift` / `PackageDrift` / `SearchConfig`
 * 各自只回答一个维度，而且远端那份缓存挂在渲染层。能力体检要的是**目标机上
 * 的当场事实**，文件是三种传输都能取到的东西。
 */
import { buildCapabilityReport, type CapabilityReport } from "../shared/capabilities";
import { isTargetFsError } from "./target-fs";

/** 只需要读一个文本文件的能力；TargetFs 自然满足，测试用假件。 */
export interface CapabilityFileReader {
  readPreview(relPath: string): Promise<{ content: string; isBinary: boolean; truncated?: boolean }>;
}

export interface InspectInput {
  target: { kind: string; label: string };
  fs: CapabilityFileReader;
  /** 覆盖读取的文件名（测试用）；默认是真实布局。 */
  files?: { models?: string; search?: string };
  now?: number;
}

type JsonRead = { ok: true; value: unknown } | { ok: false; problem: string; missing?: boolean };

/** 读 + 解析一个文件；**每一类失败都保留原因**，不折成空值。 */
export async function readTargetJson(fs: CapabilityFileReader, file: string): Promise<JsonRead> {
  let preview: { content: string; isBinary: boolean; truncated?: boolean };
  try {
    preview = await fs.readPreview(file);
  } catch (error) {
    if (isTargetFsError(error) && error.kind === "not-found") {
      return { ok: false, problem: `${file} 还没有生成`, missing: true };
    }
    if (isTargetFsError(error) && error.kind === "denied") {
      return { ok: false, problem: `${file} 没有读取权限` };
    }
    return { ok: false, problem: `${file} 读取失败：${error instanceof Error ? error.message : String(error)}` };
  }
  if (preview.isBinary) return { ok: false, problem: `${file} 不是文本文件` };
  if (preview.truncated) return { ok: false, problem: `${file} 太大，未能完整读取` };
  if (!preview.content.trim()) return { ok: false, problem: `${file} 是空文件` };
  try {
    return { ok: true, value: JSON.parse(preview.content) };
  } catch {
    return { ok: false, problem: `${file} 解析失败（文件可能损坏）` };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** pi 的 `models.json`：`{ providers: { name: { models: [...] } } }`。
 *  数模型而不是数 provider：一个提供商零模型等于没有模型。 */
export function countModels(raw: unknown): number {
  if (!isRecord(raw) || !isRecord(raw.providers)) return 0;
  let count = 0;
  for (const provider of Object.values(raw.providers)) {
    if (!isRecord(provider)) continue;
    if (Array.isArray(provider.models)) count += provider.models.length;
    else if (provider.model) count += 1;
  }
  return count;
}

/** pi-web-access 的 `web-search.json`：顶层 provider（`searchProvider ?? provider`）
 *  或任一非空 `*ApiKey` 都算「配了专用渠道」；空文件/缺字段 = 只能走免 Key 兜底。 */
export function describeSearch(raw: unknown): { configured: boolean; provider?: string } {
  if (!isRecord(raw)) return { configured: false };
  const provider = typeof raw.searchProvider === "string" && raw.searchProvider.trim()
    ? raw.searchProvider.trim()
    : typeof raw.provider === "string" && raw.provider.trim()
      ? raw.provider.trim()
      : undefined;
  const hasKey = Object.entries(raw).some(([key, value]) =>
    /ApiKey$/i.test(key) && typeof value === "string" && value.trim().length > 0);
  return { configured: Boolean(provider) || hasKey, provider };
}

/** 一次体检：两份文件 → 一份报表。任何一份读不到都不影响其它行。 */
export async function inspectCapabilities(input: InspectInput): Promise<CapabilityReport> {
  const modelsFile = input.files?.models ?? "models.json";
  const searchFile = input.files?.search ?? "web-search.json";

  const [modelsRead, searchRead] = await Promise.all([
    readTargetJson(input.fs, modelsFile),
    readTargetJson(input.fs, searchFile),
  ]);

  return buildCapabilityReport({
    target: input.target,
    models: modelsRead.ok
      ? { count: countModels(modelsRead.value) }
      : { count: 0, problem: `读取不到模型配置：${modelsRead.problem}` },
    search: searchRead.ok
      ? { ...describeSearch(searchRead.value), present: true }
      : { configured: false, present: false, problem: searchRead.problem },
    now: input.now,
  });
}
