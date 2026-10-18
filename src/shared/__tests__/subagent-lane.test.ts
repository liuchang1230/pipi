// 子代理泳道的投影：哪些字段能进 store、状态怎么归一、不认识的形状怎么办。
// 这里钉住两条：① 只投影显示字段（绝不把子会话完整 messages 搬进渲染层）；
// ② 形状不符返回 null（界面退回通用工具卡，不画一排 "?"）。
import { describe, expect, it } from "vitest";
import { projectSubagentLanes, summarizeLanes } from "../subagent-lane";

const result = (over: Record<string, unknown> = {}) => ({
  index: 0,
  agent: "reviewer",
  task: "审 standards 轴",
  exitCode: 0,
  model: "rightcode/deepseek",
  progress: { agent: "reviewer", task: "审 standards 轴", status: "completed", tokens: 1234, currentTool: "read" },
  // 子会话完整消息：投影时绝不能带出去。
  messages: [{ role: "user", content: "x".repeat(10_000) }],
  usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
  ...over,
});

describe("projectSubagentLanes", () => {
  it("projects the terminal snapshot (results[].progress)", () => {
    const lanes = projectSubagentLanes({ mode: "run", results: [result({ index: 0 }), result({ index: 1, agent: "analyst" })] })!;
    expect(lanes).toHaveLength(2);
    expect(lanes[0]).toEqual({
      index: 0,
      agent: "reviewer",
      task: "审 standards 轴",
      status: "completed",
      model: "rightcode/deepseek",
      currentTool: "read",
      tokens: 1234,
      exitCode: 0,
    });
    // 大字段（messages/usage）不进投影。
    expect(JSON.stringify(lanes)).not.toContain("xxxxxxxxxx");
  });

  it("projects the streaming snapshot (progress[]) and keeps running state", () => {
    const lanes = projectSubagentLanes({
      progress: [
        { index: 0, agent: "reviewer", task: "跑测试", status: "running", tokens: 42, currentTool: "bash" },
        { index: 1, agent: "scout", task: "找入口", status: "pending" },
      ],
    })!;
    expect(lanes.map((lane) => lane.status)).toEqual(["running", "pending"]);
    expect(lanes[0].currentTool).toBe("bash");
    expect(lanes[1].tokens).toBeUndefined();
  });

  it("derives status from exitCode when progress is absent", () => {
    const lanes = projectSubagentLanes({
      results: [
        { index: 0, agent: "a", task: "x", exitCode: 0 },
        { index: 1, agent: "b", task: "y", exitCode: 1 },
        { index: 2, agent: "c", task: "z" },
      ],
    })!;
    expect(lanes.map((lane) => lane.status)).toEqual(["completed", "failed", "pending"]);
  });

  it("returns null for shapes it does not recognise (never empty lanes)", () => {
    expect(projectSubagentLanes(null)).toBeNull();
    expect(projectSubagentLanes({ diff: "..." })).toBeNull();
    expect(projectSubagentLanes({ results: [] })).toBeNull();
    expect(projectSubagentLanes({ results: [{ task: "no agent" }] })).toBeNull();
  });

  it("caps rows and truncates long text", () => {
    const lanes = projectSubagentLanes({
      results: Array.from({ length: 40 }, (_, index) => result({ index })),
    })!;
    expect(lanes).toHaveLength(16);
    const long = projectSubagentLanes({ results: [{ index: 0, agent: "a".repeat(300), task: "t".repeat(900) }] })!;
    expect(long[0].agent.length).toBeLessThanOrEqual(80);
    expect(long[0].task.length).toBeLessThanOrEqual(160);
  });

  it("falls back to a neutral task label instead of dropping the lane", () => {
    const lanes = projectSubagentLanes({ results: [{ index: 0, agent: "reviewer" }] })!;
    expect(lanes[0].task).toBe("（未提供任务描述）");
  });
});

describe("summarizeLanes", () => {
  it("counts done / failed / running", () => {
    const lanes = projectSubagentLanes({
      results: [
        { index: 0, agent: "a", exitCode: 0 },
        { index: 1, agent: "b", exitCode: 1 },
        { index: 2, agent: "c" },
      ],
    })!;
    expect(summarizeLanes(lanes)).toBe("3 个子代理 · 1 完成 · 1 失败 · 1 进行中");
  });

  it("stays quiet when everything is done", () => {
    const lanes = projectSubagentLanes({ results: [{ index: 0, agent: "a", exitCode: 0 }] })!;
    expect(summarizeLanes(lanes)).toBe("1 个子代理 · 1 完成");
  });
});
