// 「自动检索模型」的探测契约。这些断言对应两类真实故障：
//  1) base 少了 /v1 时 `/models` 返回 SPA 首页（200 + HTML），真列表在 /v1/models
//     —— 只试一个地址的实现会对着一整页 HTML 说「没检索到」；
//  2) Cloudflare 按 UA 拦（Error 1010），python urllib 默认 UA 必被 403
//     —— 探测必须显式设 UA。
import { describe, expect, it } from "vitest";
import {
  buildCurlProbe,
  buildPythonProbe,
  describeProbeAttempts,
  httpProbeOutcome,
  looksLikeHtml,
  MODEL_DISCOVER_USER_AGENT,
  modelListCandidates,
  modelListHeaders,
  parseModelList,
  shellQuote,
  splitCurlProbeOutput,
} from "../model-discover";

describe("modelListCandidates", () => {
  it("adds /v1 for a bare host (the lt4net case: /models is the SPA shell)", () => {
    expect(modelListCandidates("https://api.lt4net.org")).toEqual([
      "https://api.lt4net.org/models",
      "https://api.lt4net.org/v1/models",
    ]);
  });

  it("keeps /v1 when the base already has it, and still offers the stripped root", () => {
    expect(modelListCandidates("https://api.deepseek.com/v1")).toEqual([
      "https://api.deepseek.com/v1/models",
      "https://api.deepseek.com/models",
    ]);
  });

  it("treats non-v1 version suffixes (zhipu /v4) as version segments", () => {
    expect(modelListCandidates("https://open.bigmodel.cn/api/paas/v4")).toEqual([
      "https://open.bigmodel.cn/api/paas/v4/models",
      "https://open.bigmodel.cn/api/paas/models",
    ]);
  });

  it("trims whitespace and trailing slashes before joining", () => {
    expect(modelListCandidates("  https://example.com/v1///  ")).toEqual([
      "https://example.com/v1/models",
      "https://example.com/models",
    ]);
  });

  it("returns nothing for an empty base so callers can fail fast", () => {
    expect(modelListCandidates("   ")).toEqual([]);
    expect(modelListCandidates("/")).toEqual([]);
  });
});

describe("modelListHeaders", () => {
  it("always sends a UA that is not the Cloudflare-banned python default", () => {
    const headers = modelListHeaders();
    expect(headers["User-Agent"]).toBe(MODEL_DISCOVER_USER_AGENT);
    expect(headers["User-Agent"]).not.toMatch(/python-urllib/i);
    expect(headers.Accept).toBe("application/json");
  });

  it("only attaches Authorization when a key is actually given", () => {
    expect(modelListHeaders("   ").Authorization).toBeUndefined();
    expect(modelListHeaders(" sk-abc ").Authorization).toBe("Bearer sk-abc");
  });
});

describe("parseModelList", () => {
  it("reads OpenAI-shaped data entries", () => {
    expect(parseModelList(JSON.stringify({ data: [{ id: "b" }, { id: "a" }] }))).toEqual(["a", "b"]);
  });

  it("reads gateways that answer with a models key or bare strings", () => {
    expect(parseModelList(JSON.stringify({ models: ["m2", { id: "m1" }] }))).toEqual(["m1", "m2"]);
  });

  it("dedupes and ignores empty ids", () => {
    expect(parseModelList(JSON.stringify({ data: [{ id: "x" }, { id: "x" }, { id: "  " }, {}] }))).toEqual(["x"]);
  });

  it("returns nothing for an HTML shell or malformed JSON", () => {
    expect(parseModelList("<!doctype html><html><body>New API</body></html>")).toEqual([]);
    expect(parseModelList("not json")).toEqual([]);
  });
});

describe("shellQuote", () => {
  it("escapes single quotes instead of breaking out of them", () => {
    expect(shellQuote("sk-a'b")).toBe("'sk-a'\\''b'");
    expect(shellQuote("plain")).toBe("'plain'");
  });
});

describe("buildCurlProbe", () => {
  const cmd = buildCurlProbe("https://api.lt4net.org/v1/models", "sk-secret");

  it("sends the UA and the key as headers", () => {
    expect(cmd).toContain(`-H 'User-Agent: ${MODEL_DISCOVER_USER_AGENT}'`);
    expect(cmd).toContain("-H 'Authorization: Bearer sk-secret'");
  });

  it("does not use -f, so error bodies survive for diagnosis", () => {
    expect(cmd).not.toMatch(/\s-f/);
  });

  it("ends with the quoted URL, never a concatenated one", () => {
    expect(cmd.trim().endsWith("'https://api.lt4net.org/v1/models'")).toBe(true);
  });
});

describe("splitCurlProbeOutput", () => {
  it("separates the body from the status code", () => {
    const stdout = '{"data":[{"id":"m"}]}\n<<pipi-status>>200';
    expect(splitCurlProbeOutput(stdout)).toEqual({ body: '{"data":[{"id":"m"}]}', status: 200 });
  });

  it("reports a missing status instead of guessing 200", () => {
    expect(splitCurlProbeOutput("curl: (6) Could not resolve host")).toEqual({
      body: "curl: (6) Could not resolve host",
      status: null,
    });
  });
});

describe("buildPythonProbe", () => {
  const cmd = buildPythonProbe("https://api.lt4net.org/v1/models", "sk-a'b");

  it("passes url, key and UA as argv rather than interpolating them into the script", () => {
    expect(cmd).toContain("sys.argv[1],sys.argv[2],sys.argv[3]");
    expect(cmd).toContain("'sk-a'\\''b'");
  });

  it("sends a UA header (the whole reason the fallback used to get a 1010)", () => {
    expect(cmd).toContain('"User-Agent":ua');
    expect(cmd).toContain(shellQuote(MODEL_DISCOVER_USER_AGENT));
  });

  it("keeps the inline script free of single quotes so the shell quoting holds", () => {
    const script = cmd.slice(cmd.indexOf("-c '") + 4, cmd.indexOf(`' ${shellQuote("https://api.lt4net.org/v1/models")}`));
    expect(script).not.toContain("'");
  });

  it("prints the HTTP error with the server body instead of a traceback", () => {
    expect(cmd).toContain("urllib.error.HTTPError");
    expect(cmd).toContain("sys.stderr.write");
    expect(cmd).not.toContain("Traceback");
  });
});

describe("httpProbeOutcome", () => {
  it("calls out the wrong-base-url case (200 + HTML) and hints at /v1", () => {
    expect(httpProbeOutcome(200, "<!doctype html><html></html>")).toContain("网页");
    expect(httpProbeOutcome(200, "<!doctype html><html></html>")).toContain("/v1");
  });

  it("separates auth failures from transport failures", () => {
    expect(httpProbeOutcome(401, '{"error":"Invalid token"}')).toContain("鉴权失败");
    expect(httpProbeOutcome(null, "", "fetch failed")).toBe("没连上：fetch failed");
  });

  it("reports a 200 without models without pretending it was an auth problem", () => {
    expect(httpProbeOutcome(200, '{"data":[]}')).toContain("没有模型列表");
    expect(httpProbeOutcome(404, "")).toContain("404");
  });
});

describe("describeProbeAttempts", () => {
  it("names every address tried, deduped", () => {
    const text = describeProbeAttempts([
      { url: "https://a/models", via: "curl", outcome: "HTTP 200 返回的是网页而不是模型列表（Base URL 多半少了 /v1）" },
      { url: "https://a/v1/models", via: "curl", outcome: "HTTP 401 鉴权失败" },
      { url: "https://a/v1/models", via: "python", outcome: "HTTP 401 鉴权失败" },
    ]);
    expect(text).toContain("https://a/models");
    expect(text).toContain("https://a/v1/models（curl）");
    expect(text).toContain("https://a/v1/models（python）");
    expect(text.split("；").length).toBe(3);
  });

  it("says so when nothing could be probed", () => {
    expect(describeProbeAttempts([])).toBe("没有可探测的地址");
  });
});

describe("looksLikeHtml", () => {
  it("recognises the shells relays serve at a bare path", () => {
    expect(looksLikeHtml("<!doctype html>")).toBe(true);
    expect(looksLikeHtml("\n<html lang=en>")).toBe(true);
    expect(looksLikeHtml('{"data":[]}')).toBe(false);
  });
});
