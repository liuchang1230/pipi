import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerAction, ContextUsageRing, composerIsRunning } from "../components/ComposerControls";

describe("composer controls", () => {
  it("renders a ring rather than a bare zero for zero usage", () => {
    const html = renderToStaticMarkup(<ContextUsageRing stats={{ tokens: { input: 0, output: 0 }, context: { percent: 0 } }} />);
    expect(html).toContain("<svg");
    expect(html).toContain('stroke-dasharray="0 100"');
    expect(html).toContain("0.0%");
    expect(html).not.toContain(">0<");
  });
  it("keeps the ring when usage is temporarily unknown", () => {
    expect(renderToStaticMarkup(<ContextUsageRing stats={{}} />)).toContain("<circle");
  });
  it("renders nothing before stats exist", () => {
    expect(renderToStaticMarkup(<ContextUsageRing stats={null} />)).toBe("");
  });
  it("uses the same single button for send and stop", () => {
    const props = { cancelling: false, sendDisabled: true, exited: false, onSend: () => {}, onStop: () => {} };
    const stopped = renderToStaticMarkup(<ComposerAction {...props} running={false} />);
    const running = renderToStaticMarkup(<ComposerAction {...props} running />);
    expect(stopped.match(/<button/g)).toHaveLength(1);
    expect(running.match(/<button/g)).toHaveLength(1);
    expect(stopped).toContain("发送消息");
    expect(stopped).toContain("disabled");
    expect(running).toContain("停止生成");
    expect(running).toContain("<rect");
    expect(running).not.toContain("disabled");
    expect(running).not.toContain(">停止");
  });
  it("disables the stop icon while cancellation is pending", () => {
    const html = renderToStaticMarkup(<ComposerAction running cancelling sendDisabled={false} exited={false} onSend={() => {}} onStop={() => {}} />);
    expect(html).toContain("disabled");
    expect(html).toContain("<rect");
  });
  it("covers waiting for response as well as streaming", () => {
    for (const phase of ["submitting", "accepted", "thinking", "tool", "retrying", "compacting", "queued", "cancelling"]) expect(composerIsRunning(phase, false)).toBe(true);
    for (const phase of ["ready", "completed", "failed", "cancelled", "exited", "booting"]) expect(composerIsRunning(phase, false)).toBe(false);
    expect(composerIsRunning("ready", true)).toBe(true);
  });
});
