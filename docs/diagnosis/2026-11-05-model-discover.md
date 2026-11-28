# 2026-11-05 · 自动检索模型报 403：真身是 Cloudflare 1010，列表在 `/v1/models`

用户报错（本地 Electron 的 `model:discover-remote`）：

```
远程检索失败: Traceback (most recent call last):
  File "<string>", line 3, in <module>
    ...urllib.request.urlopen(req,timeout=10)
urllib.error.HTTPError: HTTP Error 403: Forbidden
```

配置是 `baseUrl=https://api.lt4net.org`、协议 Anthropic Messages、Key 正常（模型本身能用）。
也就是说：**不是配置错，也不是 Key 错**，用户手动填模型 ID 就能跑。

## 一、实测事实（2026-11-05，同一台机直连该地址）

```
GET  /v1/models  无 key                          -> 401 Invalid token（New API 中转站，x-new-api-version）
GET  /models     无 key                          -> 200 + <!doctype html>（站点 SPA 首页）
python urllib 默认 UA（Python-urllib/3.x）       -> 403  b'error code: 1010'
python urllib UA=Mozilla/5.0 (compatible; ...)   -> 401（放行，正常鉴权）
curl 默认 UA / 显式 UA                           -> 401（放行）
node fetch                                       -> 401（放行）
```

`error code: 1010` 是 Cloudflare 的「浏览器签名被拒」，名单里包含 python urllib 的默认 UA。

## 二、三个叠在一起的缺陷（为什么报错指向不了真原因）

1. **只试一个地址**：探测写死 `${base}/models`。pi 的 `baseUrl` 约定随协议不同
   （OpenAI 兼容一般到 `/v1`，Anthropic 官方是裸域名），用户两种填法都没错；
   而 `api.lt4net.org/models` 返回的是站点首页（200 + HTML），解析出 0 个模型。
2. **python 兜底不设 UA**：解析失败后落到 `python3 -c ... urllib`，请求没带 `User-Agent`，
   被 Cloudflare 判成爬虫 → 403 → 用户看到的 traceback。
3. **错误口径反了**：`throw ... (py.stderr || curl 的错误)`。curl 那一步其实拿到了
   「200 但是网页」这个关键信息，却被兜底那一路的 403 traceback 盖住，
   于是日志里最显眼的是与真实原因无关的一行。

## 三、改法（`src/main/model-discover.ts`，两侧共用）

- `modelListCandidates(base)`：先试 `<base>/models`，再试补/摘版本段的另一条
  （裸域名 → `<base>/v1/models`；`/v1`、`/apss/v4` 这类 → 摘掉版本段）。一条命中就返回。
- `MODEL_DISCOVER_USER_AGENT` 恒定下发（curl `-A`、python `User-Agent`、本地 fetch 同一个），
  显式声明 `compatible; pipi-workbench/1.0`。
- curl 不再用 `-f`：`-f` 会把 401/403 的响应体换成一句 `curl: (22)`，诊断要的正是服务器原文。
  改成 `-w '<marker>%{http_code}'`，一次往返同时拿到 body 与状态码。
- python 兜底只在「远端没有 curl（exit 127）/ 全部没连上」时才跑：拿到过 HTTP 状态说明
  UA 与网络都通，换条路只会得到同一个答案。
- 失败文案按三类分开说：`HTTP 200 返回的是网页（Base URL 多半少了 /v1）` /
  `HTTP 401 鉴权失败（Key 无效或无列表权限）+ 服务器原文` / `没连上：<传输错误>`，
  并把试过的每个地址都列出来。
- 本地 `model:discover` 与远端共用同一套候选与解析（`parseModelList` 认 `data`/`models` 两种形状）。
- 表单 Base URL 一栏补了提示：检索会同时试 `/models` 与 `/v1/models`。

## 四、验证

- `src/main/__tests__/model-discover.test.ts`（27 条）：候选顺序、UA、`-f` 缺席、
  `-w` 拆分、python 脚本体不含单引号（shell 单引号串不散架）、HTML/401/传输错误三分类。
- 真实端点直跑生成的两条命令（Git Bash 冒充远端 shell）：
  `curl` → `body + <<pipi-status>>401`；`python` → `stderr: HTTP 401 {"error":...}`，无 traceback。
- 按新逻辑重跑整个远端循环（base 不写 `/v1` 的用户场景），报错变成：

```
远程检索失败: https://api.lt4net.org/models（curl）→ HTTP 200 返回的是网页而不是模型列表（Base URL 多半少了 /v1）；
https://api.lt4net.org/v1/models（curl）→ HTTP 401 鉴权失败（Key 无效或该 Key 无列表权限）：{"error":...}
```

- `npm test`：144 个文件 / 2139 条全绿；`npm run typecheck` 双工程通过。

## 五、没改的

- Base URL 写法仍然兼容两种（不替用户改写 `models.json` 的 `baseUrl`）：协议不同，
  正确写法确实不同，静默改写风险更大。
- 远端 `sshd` 既无 curl 又无 python 的机器仍检索不了（报「没连上/127」而不是 403）。
