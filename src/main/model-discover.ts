/**
 * 「自动检索模型列表」的共用逻辑：本地 fetch（`model:discover`）与远端 exec
 * （`model:discover-remote`）走同一套候选地址、同一套解析、同一套失败口径。
 *
 * 为什么要有候选地址 —— pi 的 `baseUrl` 约定随协议不同：
 *  - OpenAI 兼容端点一般以 `/v1` 结尾（`https://api.deepseek.com/v1`）
 *  - Anthropic 官方是裸域名（`https://api.anthropic.com`）
 * 两种填法都对，探测不该逼用户去猜。真实案例（2026-11-05）：
 * 中转站 `https://api.lt4net.org` 的 `/models` 是 SPA 首页（HTTP 200 + HTML），
 * 真正的模型列表在 `/v1/models`；旧实现只试前者，parse 出 0 个模型后
 * 静默落到 python 兜底，最终报出一段与真实原因无关的 403 traceback。
 *
 * 为什么要显式 User-Agent —— Cloudflare 按 UA 拦（`Error 1010`），
 * python urllib 默认的 `Python-urllib/3.x` 正好在名单上。实测同一地址：
 * 不设 UA → 403 error code: 1010；设成下面这个 → 正常鉴权（401/200）。
 */

/** 探测用的 UA：`compatible` 段声明了真实身份，同时避开 Cloudflare 的默认拒绝名单。 */
export const MODEL_DISCOVER_USER_AGENT = "Mozilla/5.0 (compatible; pipi-workbench/1.0)";

/** `/v1`、`/v1beta`、`/v4` 这类版本后缀（智谱是 `/api/paas/v4`）。 */
const VERSION_SUFFIX = /\/v\d+[a-z0-9]*$/i;

/**
 * 要试的模型列表地址，按「最可能命中」排序：先按用户填的原样（`<base>/models`），
 * 再补一条版本化写法（没写 `/v1` 就补上，写了就把版本段摘掉）。
 * 只有第一条是常见布局，第二条是给「填了裸域名」的人兜底。
 */
export function modelListCandidates(baseUrl: string): string[] {
  const root = baseUrl.trim().replace(/\/+$/, "");
  if (!root) return [];
  const urls = [`${root}/models`];
  const altRoot = VERSION_SUFFIX.test(root) ? root.replace(VERSION_SUFFIX, "") : `${root}/v1`;
  const alt = `${altRoot}/models`;
  if (!urls.includes(alt)) urls.push(alt);
  return urls;
}

/** 探测请求头：UA / Accept 恒定，Authorization 只在给了 key 时才带。 */
export function modelListHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": MODEL_DISCOVER_USER_AGENT,
  };
  const key = (apiKey ?? "").trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

/** 站点根路径常见的 SPA 兜底页（200 + HTML），解析必然失败但原因很不一样。 */
export function looksLikeHtml(text: string): boolean {
  return /^\s*<(?:!doctype|html|head)/i.test(text);
}

/**
 * 从响应体里取模型 ID：兼容 OpenAI 的 `{data:[{id}]}` 与少数网关的
 * `{models:[{id}] | ["id"]}`；去重后排序，保证 UI 顺序稳定。
 */
export function parseModelList(text: string): string[] {
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    return [];
  }
  const obj = payload as { data?: unknown; models?: unknown } | null;
  const list = Array.isArray(obj?.data) ? obj.data : Array.isArray(obj?.models) ? obj.models : null;
  if (!list) return [];
  const ids = list
    .map((m) => {
      const entry = m as { id?: unknown } | string;
      return typeof entry === "string" ? entry : (entry?.id as string | undefined);
    })
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    .map((id) => id.trim());
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/** POSIX shell 单引号转义 —— 远端探测把 URL / key 当 argv 传，绝不做字符串拼接。 */
export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** curl `-w` 追加的状态标记：一个命令里同时拿回 body 与 HTTP 状态码。 */
const CURL_STATUS_MARKER = "<<pipi-status>>";

/**
 * 远端 curl 探测。不用 `-f`：`-f` 会把 401/403 的响应体丢掉、只留一句
 * `curl: (22) ...`，而诊断恰恰需要那句服务器原文。
 */
export function buildCurlProbe(url: string, apiKey?: string): string {
  const headerArgs = Object.entries(modelListHeaders(apiKey)).map(([name, value]) => `-H ${shellQuote(`${name}: ${value}`)}`);
  return [
    "curl",
    "-sS",
    "--connect-timeout 10",
    "--max-time 20",
    ...headerArgs,
    "-w",
    shellQuote(`\n${CURL_STATUS_MARKER}%{http_code}`),
    shellQuote(url),
  ].join(" ");
}

/** 拆回 `buildCurlProbe` 的 stdout：body 去尾换行，状态码解析不出发回 null。 */
export function splitCurlProbeOutput(stdout: string): { body: string; status: number | null } {
  const idx = stdout.lastIndexOf(CURL_STATUS_MARKER);
  if (idx < 0) return { body: stdout, status: null };
  const body = stdout.slice(0, idx).replace(/\r?\n$/, "");
  const status = Number.parseInt(stdout.slice(idx + CURL_STATUS_MARKER.length).trim(), 10);
  return { body, status: Number.isFinite(status) ? status : null };
}

/**
 * 远端 python 探测（没有 curl 的机器上的兜底）。
 * 脚本里只用双引号：整段要作为 shell 单引号串传进去，混入单引号会散架。
 * 用 `chr(10)`/`chr(13)` 而不是 `\n` 字面量，免得 JS 与 python 两层转义打架。
 */
export function buildPythonProbe(url: string, apiKey?: string, interpreter = "python3"): string {
  const script = [
    "import sys,urllib.request,urllib.error",
    "url,key,ua=sys.argv[1],sys.argv[2],sys.argv[3]",
    'h={"User-Agent":ua,"Accept":"application/json"}',
    'if key: h["Authorization"]="Bearer "+key',
    "try:",
    ' print(urllib.request.urlopen(urllib.request.Request(url,headers=h),timeout=10).read().decode("utf-8","replace"))',
    "except urllib.error.HTTPError as e:",
    ' body=e.read(300).decode("utf-8","replace").replace(chr(10)," ").replace(chr(13)," ")',
    ' sys.stderr.write("HTTP %d %s" % (e.code,body.strip()))',
    " sys.exit(1)",
    "except Exception as e:",
    ' sys.stderr.write((type(e).__name__+": "+str(e)).replace(chr(10)," "))',
    " sys.exit(1)",
  ].join("\n");
  return `${interpreter} -c ${shellQuote(script)} ${shellQuote(url)} ${shellQuote((apiKey ?? "").trim())} ${shellQuote(MODEL_DISCOVER_USER_AGENT)}`;
}

/** 一次探测的结果，只用于拼错误信息。 */
export interface ModelProbeAttempt {
  url: string;
  /** 探测方式：本地 fetch / 远端 curl / 远端 python。 */
  via: "fetch" | "curl" | "python";
  outcome: string;
}

/** 把响应压成一行短摘要，错误信息里不该出现整页 HTML。 */
export function squeezeText(text: string, limit = 160): string {
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

/**
 * 一次 HTTP 探测为什么没给出模型列表 —— 三种原因分开说，因为改法完全不同：
 * 拿到网页（地址不对）、鉴权失败（key/权限）、没连上（网络）。
 */
export function httpProbeOutcome(status: number | null, body: string, transportError = ""): string {
  if (status === null) {
    const detail = squeezeText(transportError);
    return detail ? `没连上：${detail}` : "没连上（无 HTTP 状态）";
  }
  if (status >= 200 && status < 300) {
    if (looksLikeHtml(body)) return `HTTP ${status} 返回的是网页而不是模型列表（Base URL 多半少了 /v1）`;
    return `HTTP ${status} 但没有模型列表${body.trim() ? `：${squeezeText(body)}` : ""}`;
  }
  if (status === 401 || status === 403) {
    return `HTTP ${status} 鉴权失败（Key 无效或该 Key 无列表权限）${body.trim() ? `：${squeezeText(body)}` : ""}`;
  }
  if (status === 404) return `HTTP 404 该地址没有模型列表接口`;
  return `HTTP ${status}${body.trim() ? `：${squeezeText(body)}` : ""}`;
}

/** 拼出「试过哪些地址、各自为什么不行」，别再把兜底那一路的最后一个错误当全部真相。 */
export function describeProbeAttempts(attempts: ModelProbeAttempt[]): string {
  if (attempts.length === 0) return "没有可探测的地址";
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const attempt of attempts) {
    const line = `${attempt.url}（${attempt.via}）→ ${attempt.outcome}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines.join("；");
}
