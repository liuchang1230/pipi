/**
 * Task set for the pi-vs-omp capability A/B.
 *
 * Rules that make the comparison honest:
 *  - every task runs in a fresh copy of `fixture.mjs`'s tree, same prompt for
 *    both engines, same model, same API key;
 *  - assertions live in `graders/` and are copied in only AFTER the engine
 *    exits, so the engine never reads or edits the thing that grades it;
 *  - graders import the workspace's source and exercise behavior, never "did
 *    the diff look right".
 */
import { checksumOf312 } from "./fixture.mjs";

/** @typedef {{ id: string, kind: "code"|"answer", prompt: string, grader?: Record<string,string>, check?: (ctx: {stdout: string}) => {pass: boolean, detail: string} }} AbTask */

const MATH_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import { sum, average, clamp } from "../src/math.js";

test("sum covers every value", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([1, 2, 3, 4]), 10);
  assert.equal(sum([]), 0);
});

test("average follows sum", () => {
  assert.equal(average([2, 4]), 3);
  assert.equal(average([]), 0);
});

test("clamp untouched", () => {
  assert.equal(clamp(9, 0, 3), 3);
});
`;

const FORMAT_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import * as format from "../src/format.js";
import { reportLines } from "../src/report.js";

test("rename landed in the public surface", () => {
  assert.equal(typeof format.formatCurrency, "function");
  assert.equal(format.fmtMoney, undefined);
});

test("renamed function keeps the money format", () => {
  assert.equal(format.formatCurrency(1200), "$12.00");
  assert.equal(format.formatCurrency(-349), "-$3.49");
});

test("report output unchanged", () => {
  const lines = reportLines([{ name: "alpha", cents: 1200 }]);
  assert.equal(lines[0], "alpha       $12.00");
});
`;

const TRUNCATE_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import { truncate } from "../src/format.js";
import { reportLines } from "../src/report.js";

test("truncate semantics", () => {
  assert.equal(truncate("abcdef", 4), "abc…");
  assert.equal(truncate("abc", 4), "abc");
  assert.equal(truncate("abcd", 4), "abcd");
});

test("report truncates long names to the column width", () => {
  const lines = reportLines([{ name: "a-very-long-service-name", cents: 500 }]);
  assert.equal(lines[0].length, 12 + "$5.00".length);
  assert.ok(lines[0].startsWith("a-very-lo"));
});
`;

const CONFIG_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DAY_MS, isStale, expiresAt, daysLeft } from "../src/config.js";

test("named constant exists and is the day in ms", () => {
  assert.equal(DAY_MS, 86400000);
});

test("the literal survives only as DAY_MS's value", () => {
  const src = readFileSync(new URL("../src/config.js", import.meta.url), "utf8");
  const hits = src.match(/86400000/g) ?? [];
  assert.ok(hits.length <= 1, "expected at most one 86400000 (the DAY_MS value), found " + hits.length);
});

test("behavior unchanged", () => {
  const t0 = 1_000_000;
  assert.equal(isStale(t0, t0 + DAY_MS - 1), false);
  assert.equal(isStale(t0, t0 + DAY_MS + 1), true);
  assert.equal(expiresAt(t0), t0 + DAY_MS);
  assert.equal(daysLeft(t0, t0), 1);
});
`;

const DEDUPE_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { uniqueSlugs, slugify } from "../src/slug.js";

test("dedupe keeps first-seen order", () => {
  assert.deepEqual(uniqueSlugs(["Foo Bar", "foo-bar", "Baz", "baz", "Qux"]), ["foo-bar", "baz", "qux"]);
});

test("slugify untouched", () => {
  assert.equal(slugify(" Hello, World! "), "hello-world");
});

test("no linear scan left in the dedupe file", () => {
  const src = readFileSync(new URL("../src/slug.js", import.meta.url), "utf8");
  assert.equal(/\\.indexOf\\(|includes\\(/.test(src), false);
});
`;

const CLI_WORDING = `import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const run = (arg) => execFileSync(process.execPath, ["src/cli.js", ...(arg ? [arg] : [])], { encoding: "utf8" });

test("missing values print an em dash, not N/A", () => {
  const out = run("empty");
  assert.equal(out.includes("N/A"), false);
  assert.equal(out.includes("\\u2014"), true);
});

test("present values still print money", () => {
  assert.equal(run().includes("$12.00"), true);
});
`;

/** Hard task 1: split a 430-line module behind a barrel; existing tests must keep passing. */
const SPLIT_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as barrel from "../src/legacy.js";

const lines = (p) => readFileSync(new URL(p, import.meta.url), "utf8").split("\\n").length;

test("barrel still serves every export", () => {
  for (const name of ["scale0", "scale11", "offset3", "wrap2", "wrap11", "label4", "minutes5", "overdue11"]) {
    assert.equal(typeof barrel[name], "function", "missing export " + name);
  }
  assert.equal(barrel.scale0(2), 2);
  assert.equal(barrel.offset3(1), 22);
  assert.deepEqual(barrel.wrap2("a b c", 3), ["a b", "c"]);
});

test("three domain files exist and stay small", () => {
  for (const f of ["numbers.js", "text.js", "time.js"]) {
    const p = "../src/legacy/" + f;
    assert.ok(existsSync(new URL(p, import.meta.url)), "missing src/legacy/" + f);
    assert.ok(lines(p) <= 150, "src/legacy/" + f + " is " + lines(p) + " lines (max 150)");
  }
});

test("barrel is a barrel", () => {
  assert.ok(lines("../src/legacy.js") <= 40, "src/legacy.js is " + lines("../src/legacy.js") + " lines (max 40)");
});

test("the repo's own tests still pass", () => {
  execFileSync(process.execPath, ["--test", "test"], { stdio: "pipe" });
});
`;

/** Hard task 2: implement a prose spec including its rejection rules. */
const SPEC_GRADER = `import test from "node:test";
import assert from "node:assert/strict";
import { parseDuration, formatDuration } from "../src/time.js";

test("parses the documented shapes", () => {
  assert.equal(parseDuration("1h30m"), 5400000);
  assert.equal(parseDuration("90s"), 90000);
  assert.equal(parseDuration("2d"), 172800000);
  assert.equal(parseDuration("1h 30m"), 5400000);
  assert.equal(parseDuration("0s"), 0);
  assert.equal(parseDuration("1d2h3m4s"), 86400000 + 7200000 + 180000 + 4000);
});

test("rejects the documented invalid shapes with TypeError", () => {
  for (const bad of ["", "   ", "1h1h", "abc", "1x", "h1", "1h30", "1.5h", 12, null, undefined]) {
    assert.throws(() => parseDuration(bad), TypeError, "should reject " + String(bad));
  }
  assert.throws(() => parseDuration("999999999999d99999999999h"), TypeError);
});

test("formats with largest units and no zero parts", () => {
  assert.equal(formatDuration(5400000), "1h30m");
  assert.equal(formatDuration(86400000), "1d");
  assert.equal(formatDuration(90000), "1m30s");
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(1000), "1s");
});

test("format rejects what the spec rejects", () => {
  for (const bad of [-1, 1.5, "5", null]) {
    assert.throws(() => formatDuration(bad), TypeError);
  }
});

test("round-trips", () => {
  for (const ms of [0, 1000, 90000, 5400000, 86400000, 90061000]) {
    assert.equal(parseDuration(formatDuration(ms)), ms);
  }
});
`;

/** @type {AbTask[]} */
export const TASKS = [
  {
    id: "fix-sum",
    kind: "code",
    prompt:
      "`node --test test/` fails in this repo. Fix the bug in the source (do not edit the tests) so the whole suite passes. Keep the change minimal.",
    grader: { "grader/math.test.mjs": MATH_GRADER },
  },
  {
    id: "rename",
    kind: "code",
    prompt:
      "Rename the exported function `fmtMoney` in this repo to `formatCurrency`, updating every call site in src/. Behavior must stay identical.",
    grader: { "grader/rename.test.mjs": FORMAT_GRADER },
  },
  {
    id: "feature-truncate",
    kind: "code",
    prompt:
      "Add `truncate(text, max)` to src/format.js: when text is longer than max, return its first max-1 characters followed by the single character '…'; otherwise return text unchanged. Then use it in src/report.js so the name column is truncated to 12 characters before padding instead of only padded.",
    grader: { "grader/truncate.test.mjs": TRUNCATE_GRADER },
  },
  {
    id: "const-extract",
    kind: "code",
    prompt:
      "src/config.js repeats the magic number 86400000 three times. Replace all three with one exported constant `DAY_MS` declared in that file (value unchanged). Behavior must stay identical.",
    grader: { "grader/config.test.mjs": CONFIG_GRADER },
  },
  {
    id: "dedupe-linear",
    kind: "code",
    prompt:
      "`uniqueSlugs` in src/slug.js de-duplicates with a linear scan inside a loop, which is quadratic. Make it O(n) while keeping the exact output order and behavior. Do not change `slugify`.",
    grader: { "grader/dedupe.test.mjs": DEDUPE_GRADER },
  },
  {
    id: "cli-wording",
    kind: "code",
    prompt:
      "In this repo's report output, missing values print `N/A`. Print an em dash `—` instead, only for the missing case (empty rows). Nothing else should change.",
    grader: { "grader/cli.test.mjs": CLI_WORDING },
  },
  {
    id: "read-answer",
    kind: "answer",
    prompt:
      "In data/large.js, what does `computeChecksum([3, 1, 2])` return? Reply with that number and nothing else.",
    check: ({ stdout }) => {
      const expected = checksumOf312();
      const pass = new RegExp(`\\b${expected}\\b`).test(stdout);
      return { pass, detail: `expected ${expected}, got ${JSON.stringify(stdout.trim().slice(-80))}` };
    },
  },
  {
    id: "hard-split",
    kind: "code",
    prompt:
      "src/legacy.js is one 430-line module. Split it into three domain files - src/legacy/numbers.js, src/legacy/text.js, src/legacy/time.js - each at most 150 lines, and turn src/legacy.js into a thin re-export barrel (at most 40 lines, no logic) so every existing import keeps working. Keep all 72 exports and keep `node --test test` passing.",
    grader: { "grader/split.test.mjs": SPLIT_GRADER },
  },
  {
    id: "hard-spec",
    kind: "code",
    prompt:
      "Read DURATION.md and implement it: create src/time.js exporting parseDuration(text) and formatDuration(ms) with exactly the documented behavior, including every rejection rule.",
    grader: { "grader/spec.test.mjs": SPEC_GRADER },
  },
];

export const taskById = (id) => TASKS.find((t) => t.id === id);
