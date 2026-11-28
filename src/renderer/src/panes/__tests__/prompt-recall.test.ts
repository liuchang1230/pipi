import { describe, expect, it } from "vitest";
import { RECALL_IDLE, recallEntries, recallStep } from "../prompt-recall";

const entries = recallEntries(["first", "  ", "second", "second", "third\nline2"]);

describe("recallEntries", () => {
  it("drops blanks and consecutive duplicates, keeps order", () => {
    expect(entries).toEqual(["first", "second", "third\nline2"]);
  });
});

describe("recallStep", () => {
  it("does nothing without history", () => {
    expect(recallStep([], RECALL_IDLE, "up", "", 0)).toBeNull();
  });

  it("ArrowUp on an empty box recalls the newest prompt, then older ones", () => {
    const a = recallStep(entries, RECALL_IDLE, "up", "", 0)!;
    expect(a.text).toBe("third\nline2");
    // caret at 0 (first line) of the multi-line recall → still steps
    const b = recallStep(entries, a.state, "up", a.text, 0)!;
    expect(b.text).toBe("second");
    const c = recallStep(entries, b.state, "up", b.text, 0)!;
    expect(c.text).toBe("first");
    expect(recallStep(entries, c.state, "up", c.text, 0)).toBeNull(); // oldest
  });

  it("ArrowDown walks forward and past the newest clears the box", () => {
    const a = recallStep(entries, RECALL_IDLE, "up", "", 0)!;
    const b = recallStep(entries, a.state, "up", a.text, 0)!;
    const c = recallStep(entries, b.state, "down", b.text, b.text.length)!;
    expect(c.text).toBe("third\nline2");
    const d = recallStep(entries, c.state, "down", c.text, c.text.length)!;
    expect(d).toEqual({ state: RECALL_IDLE, text: "" });
  });

  it("never takes over a draft the user typed or edited", () => {
    expect(recallStep(entries, RECALL_IDLE, "up", "draft", 0)).toBeNull();
    const a = recallStep(entries, RECALL_IDLE, "up", "", 0)!;
    expect(recallStep(entries, a.state, "up", a.text + "x", 0)).toBeNull();
  });

  it("ArrowDown on an empty box (not recalling) is left alone", () => {
    expect(recallStep(entries, RECALL_IDLE, "down", "", 0)).toBeNull();
  });

  it("inside a multi-line recall, arrows move the caret until the edge line", () => {
    const a = recallStep(entries, RECALL_IDLE, "up", "", 0)!; // "third\nline2"
    expect(recallStep(entries, a.state, "up", a.text, a.text.length)).toBeNull(); // caret on line 2
    expect(recallStep(entries, a.state, "down", a.text, 0)).toBeNull(); // caret on line 1
  });
});
