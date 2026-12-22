// pi-subagents 在聊天页的两条显示链：
//   ① RPC widget（subagent-async 的 PI_SUBAGENT_ASYNC_JSON 快照）→ shared/subagent-async.ts
//      解析 → ExtensionUiZone 渲染成后台运行树（组件测试在 components/__tests__）；
//   ② custom 消息（完成回执/supervisor 请求/watchdog 告警）→ shared/subagent-notice.ts
//      投影成一行回执 → chatStore 两条路径（历史 initMessages + 实时 message_start）。
// 这里钉住投影与 store 的契约：display 门槛、不认识的 customType 不显示、
// 实时/历史两条路径都进。
import { describe, it, expect, beforeEach } from "vitest";
import { useChatStore } from "../chatStore";
import {
  projectSubagentNotice,
} from "../../../../shared/subagent-notice";
import {
  parseAsyncStatusSnapshot,
  summarizeSnapshot,
  stateLabel,
} from "../../../../shared/subagent-async";

const T = "tab-notice";

beforeEach(() => {
  useChatStore.getState().clear(T);
  useChatStore.getState().ensure(T);
});

describe("projectSubagentNotice", () => {
  it("projects a completion receipt from details.runs (single)", () => {
    const notice = projectSubagentNotice(
      "subagent-notify",
      [{ type: "text", text: "Background task completed: **scout** (details)\noutput preview…" }],
      { runs: [{ agent: "scout", status: "completed" }] },
    )!;
    expect(notice).toMatchObject({ headline: "scout completed", tone: "ok" });
    expect(notice.body).toContain("output preview");
  });

  it("projects a multi-run receipt with a failure count", () => {
    const notice = projectSubagentNotice(
      "subagent-notify",
      [{ type: "text", text: "Background tasks completed (2): …" }],
      { runs: [{ agent: "a", status: "completed" }, { agent: "b", status: "failed" }] },
    )!;
    expect(notice.headline).toContain("2 个后台运行");
    expect(notice.headline).toContain("1 失败");
    expect(notice.tone).toBe("fail");
  });

  it("falls back to the legacy first-line shape when details are absent", () => {
    const notice = projectSubagentNotice(
      "subagent-notify",
      [{ type: "text", text: "Background task failed: **scout** (timeout)\nmore" }],
      {},
    )!;
    expect(notice).toMatchObject({ headline: "scout failed", tone: "fail" });
  });

  it("projects a supervisor request as a warning", () => {
    const notice = projectSubagentNotice(
      "subagent_supervisor_request",
      [{ type: "text", text: "需要确认" }],
      { agent: "analyst", reason: "need_decision" },
    )!;
    expect(notice).toMatchObject({ headline: "analyst 等待决定", tone: "warn" });
  });

  it("projects a workflow child notice from details", () => {
    const notice = projectSubagentNotice(
      "subagent-incremental-child-notify",
      [{ type: "text", text: "Workflow child completed: **step-1: scout**\n…" }],
      { childKey: "step-1: scout", outcome: "completed" },
    )!;
    expect(notice.headline).toContain("step-1: scout");
    expect(notice.headline).toContain("completed");
    expect(notice.tone).toBe("ok");
  });

  it("returns null for unknown customTypes and display:false shapes", () => {
    // 其它扩展的 custom 消息（员工记忆注入等）不显示。
    expect(projectSubagentNotice("employee-memory", [{ type: "text", text: "x" }], {})).toBeNull();
    // 认识的类型但内容读不出 headline：completion 类保持 null（无凭不造一行字）。
    expect(projectSubagentNotice("subagent-notify", [{ type: "text", text: "普通文本" }], {})).toBeNull();
  });
});

describe("chatStore custom-message paths", () => {
  it("live message_start appends a notice row (display:true)", () => {
    useChatStore.getState().applyEvent(T, {
      type: "message_start",
      message: {
        role: "custom",
        customType: "subagent-notify",
        display: true,
        content: [{ type: "text", text: "Background task completed: **scout**" }],
        details: { runs: [{ agent: "scout", status: "completed" }] },
      },
    });
    const st = useChatStore.getState().states[T]!;
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0]!.role).toBe("notice");
    expect(st.messages[0]!.notice).toMatchObject({ headline: "scout completed", tone: "ok" });
  });

  it("drops display:false custom messages (memory injection stays hidden)", () => {
    useChatStore.getState().applyEvent(T, {
      type: "message_start",
      message: { role: "custom", customType: "employee-memory", display: false, content: [{ type: "text", text: "routes.md" }] },
    });
    expect(useChatStore.getState().states[T]!.messages).toHaveLength(0);
  });

  it("history initMessages carries notices in order between other messages", () => {
    useChatStore.getState().initMessages(T, [
      { id: "u1", role: "user", content: [{ type: "text", text: "跑个走查" }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "好" }] },
      {
        id: "n1",
        role: "custom",
        customType: "subagent-notify",
        display: true,
        content: [{ type: "text", text: "Background task failed: **scout**" }],
        details: { runs: [{ agent: "scout", status: "failed" }] },
      },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.messages.map((m) => m.role)).toEqual(["user", "assistant", "notice"]);
    expect(st.messages[2]!.notice!.tone).toBe("fail");
  });
});

describe("parseAsyncStatusSnapshot", () => {
  const WIDGET = "PI_SUBAGENT_ASYNC_JSON:";

  it("parses the RPC widget payload into a bounded tree", () => {
    const payload = {
      kind: "pi-subagents.async-status-snapshot",
      version: 1,
      generatedAt: 1796531500044,
      caps: {},
      omitted: { runs: 0, children: 1, byteLimitExceeded: false },
      runs: [
        {
          id: "69bcaf3d",
          kind: "subagent",
          label: "parallel",
          state: "running",
          startedAt: 1796530764043,
          children: [
            { id: "task-1", kind: "step", label: "task-1", state: "running", agent: "scout", model: "crscu/glm-5.3-flash", activity: { currentTool: "inspect attention", toolCount: 113 } },
            { id: "task-2", kind: "step", label: "task-2", state: "complete", agent: "scout", endedAt: 1 },
          ],
        },
      ],
    };
    const snapshot = parseAsyncStatusSnapshot([`${WIDGET}${JSON.stringify(payload)}`])!;
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.runs[0]!.id).toBe("69bcaf3d");
    expect(snapshot.runs[0]!.children).toHaveLength(2);
    expect(snapshot.runs[0]!.children![0]).toMatchObject({ agent: "scout", model: "crscu/glm-5.3-flash" });
    expect(snapshot.omitted.children).toBe(1);
    expect(summarizeSnapshot(snapshot)).toContain("1 个后台运行");
    expect(summarizeSnapshot(snapshot)).toContain("1 进行中");
  });

  it("returns null for foreign widgets, wrong kind/version, and malformed JSON", () => {
    expect(parseAsyncStatusSnapshot(["◆ 3 checkpoints"])).toBeNull();
    expect(parseAsyncStatusSnapshot(undefined)).toBeNull();
    expect(parseAsyncStatusSnapshot([`${WIDGET}{"kind":"other","version":1,"runs":[1]}`])).toBeNull();
    expect(parseAsyncStatusSnapshot([`${WIDGET}{"kind":"pi-subagents.async-status-snapshot","version":9,"runs":[1]}`])).toBeNull();
    expect(parseAsyncStatusSnapshot([`${WIDGET}not-json`])).toBeNull();
  });

  it("keeps same-state runs in stable launch order (no row jumping)", () => {
    // 上游快照在同级内按 updatedAt 降序：三个并行 researcher 每次工具调用都会
    // bump 自己的 updatedAt，行序每次推送都换 → 界面闪烁。我们重排成
    // startedAt 升序（run 创建时定死），同推送序列下行序不变。
    const mk = (id: string, startedAt: number, updatedAt: number) => ({
      kind: "pi-subagents.async-status-snapshot",
      version: 1,
      generatedAt: 0,
      omitted: { runs: 0, children: 0, byteLimitExceeded: false },
      runs: [
        { id, kind: "subagent", label: id, state: "running", startedAt, updatedAt },
      ],
    });
    // 三条 run：A 先启动、C 最后启动；C 的 updatedAt 最新（上游会把它排最前）。
    const a = mk("a", 1000, 5000);
    const b = mk("b", 2000, 4000);
    const c = mk("c", 3000, 9000);
    const parse = (runs: unknown[]) =>
      parseAsyncStatusSnapshot([`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({ ...mk("x", 0, 0), runs })}`])!;
    // 两种推送顺序（C 最前 / A 最前，模拟 updatedAt 变化）解析出的行序一致：
    expect(parse([c.runs[0], a.runs[0], b.runs[0]]).runs.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(parse([a.runs[0], c.runs[0], b.runs[0]]).runs.map((r) => r.id)).toEqual(["a", "b", "c"]);
    // running 仍在终态之前（状态秩优先）：C 完成后照样沉到下面。
    const done = { ...c.runs[0], state: "complete", endedAt: 9500 };
    expect(parse([done, b.runs[0]]).runs.map((r) => r.id)).toEqual(["b", "c"]);
  });

  it("drops malformed nodes instead of rendering '?' rows", () => {
    const payload = {
      kind: "pi-subagents.async-status-snapshot",
      version: 1,
      generatedAt: 1,
      omitted: { runs: 0, children: 0, byteLimitExceeded: false },
      runs: [{ id: "r", kind: "subagent", label: "run", state: "running", children: [{ id: "bad" }, { id: "ok", kind: "step", label: "ok", state: "complete" }] }],
    };
    const snapshot = parseAsyncStatusSnapshot([`${WIDGET}${JSON.stringify(payload)}`])!;
    // 没有 state 的子节点被丢弃，好的保留。
    expect(snapshot.runs[0]!.children).toHaveLength(1);
    expect(snapshot.runs[0]!.children![0]!.id).toBe("ok");
    expect(stateLabel("partial")).toBe("部分完成");
  });
});
