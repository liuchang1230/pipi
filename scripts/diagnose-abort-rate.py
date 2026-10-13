#!/usr/bin/env python3
"""
上游中断率分析（只读）：把成百上千次「回合被掐断」变成一张按**请求体大小**分档的表。

为什么是 python 而不是本仓惯用的 node：它要**在持有会话文件的一侧就地跑**（本地，或在远端
服务器上跑 `python3 - <<'PY' ... PY`，从而**不传输**几十 MB 的会话文件）。远端实测：8 个会话
约 10k 回合，跑完只要几秒。

为什么需要它：2026-10-13 我提出「单回合载荷过大 → pi 的 15s 超时 → abort」这个假设，并准备据此
缩小工作集；这张表把它**否掉了**（本地与远端的分档失败率都是平的）—— 结论是链路问题，不是
载荷/窗口问题。先量再改，别再靠感觉。见 docs/diagnosis/2026-10-12.md §十四。

为什么用 `input + cacheRead + cacheWrite` 当请求体：这些会话开了 prompt 缓存，只看 `input`
会得到「p50 2k」的假象（我第一版就是这么错的）。

用法：
  python3 scripts/diagnose-abort-rate.py "<glob>" [最多文件数]
  python3 scripts/diagnose-abort-rate.py "/home/crscu/.pi/agent/sessions/*/*.jsonl" 8
"""
import glob
import json
import os
import sys

BANDS = [(0, 32_000), (32_000, 128_000), (128_000, 512_000), (512_000, float("inf"))]


def band_of(n):
    for lo, hi in BANDS:
        if lo <= n < hi:
            return f"{lo // 1000}k-{'inf' if hi == float('inf') else hi // 1000}k"
    return "?"


def error_kind(text):
    t = (text or "").strip()
    if not t:
        return "empty"
    low = t.lower()
    if "was aborted" in low or "abort" in low:
        return "abort/timeout"
    if any(w in low for w in ("connection", "econnreset", "socket hang up", "terminated", "broken pipe", "upstream")):
        return "connection"
    if any(w in low for w in ("context", "too long", "maximum", "token")):
        return "context-limit"
    if any(w in low for w in ("429", "rate", "quota", "insufficient", "balance")):
        return "quota/rate"
    return "other"


def analyze(path):
    """→ (正常回合数, [(失败时的上下文, 失败种类, 时间)], [成功回合的上下文])"""
    turns = 0
    fails = []
    ok_ctx = []
    prev_ctx = None
    for line in open(path, encoding="utf-8", errors="replace"):
        if '"role"' not in line:
            continue
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") != "message":
            continue
        m = e.get("message") or {}
        if m.get("role") != "assistant":
            continue
        usage = m.get("usage") or {}

        def num(k):
            v = usage.get(k)
            return int(v) if isinstance(v, (int, float)) else 0

        # 请求体 = input + cacheRead + cacheWrite；ctx = 这一回合之后上下文多大（≈ 下一请求的 prompt）
        prompt = num("input") + num("cacheRead") + num("cacheWrite")
        ctx = (prompt + num("output")) if (prompt or num("output")) else None
        if m.get("stopReason") == "error":
            fails.append((prev_ctx if prev_ctx is not None else -1, error_kind(m.get("errorMessage")), e.get("timestamp", "")[11:19]))
        elif ctx is not None:
            turns += 1
            ok_ctx.append(ctx)
            prev_ctx = ctx
    return turns, fails, ok_ctx


def pct(xs, p):
    if not xs:
        return 0
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(len(xs) * p))]


def main():
    pattern = sys.argv[1]
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else 10
    files = sorted(glob.glob(pattern, recursive=True), key=os.path.getsize, reverse=True)[:limit]
    print(f"看 {len(files)} 个最大的会话文件\n")
    print(f"{'文件':<30}{'回合':>6}{'失败':>6}{'失败率':>8}   失败时上下文 p50/p90   成功时 p50/p90")
    band_hits = {band_of(lo): [0, 0] for lo, _ in BANDS}   # band → [成功回合, 失败]
    kinds = {}
    all_fail_ctx = []
    for f in files:
        try:
            turns, fails, ok_ctx = analyze(f)
        except OSError:
            continue
        rate = f"{100 * len(fails) / max(1, turns + len(fails)):.1f}%"
        fc = [c for c, _, _ in fails if c >= 0]
        all_fail_ctx += fc
        for _, kind, _ in fails:
            kinds[kind] = kinds.get(kind, 0) + 1
        print(
            f"{os.path.basename(f)[:28]:<30}{turns:>6}{len(fails):>6}{rate:>8}   "
            f"{pct(fc, .5) // 1000:>5}k/{pct(fc, .9) // 1000:<5}k      {pct(ok_ctx, .5) // 1000:>5}k/{pct(ok_ctx, .9) // 1000:<5}k"
        )
        for c in ok_ctx:
            band_hits[band_of(c)][0] += 1
        for c in fc:
            band_hits[band_of(c)][1] += 1
    print("\n失败原因分布:", kinds)
    print("\n按「失败时上下文」分档（分母=该档的成功回合数，≈每回合失败率）:")
    for band, (ok, bad) in band_hits.items():
        if ok + bad == 0:
            continue
        print(f"  {band:<14} 成功 {ok:>5}  失败 {bad:>4}   ≈{100 * bad / max(1, ok + bad):.1f}%")
    if all_fail_ctx:
        print(f"\n失败时上下文: p50 {pct(all_fail_ctx, .5) // 1000}k  p90 {pct(all_fail_ctx, .9) // 1000}k  max {max(all_fail_ctx) // 1000}k")


main()
