/**
 * ab-bench fixture: a tiny dependency-free ESM repo.
 *
 * Every task starts from a fresh copy of this tree, so an engine can never
 * inherit another engine's edits. The tree deliberately contains:
 *   - one obvious failing unit test (math),
 *   - a rename target with call sites in two files,
 *   - a CLI whose output wording is graded by a hidden test,
 *   - a file with a repeated magic number,
 *   - an O(n^2) dedupe,
 *   - a ~2200-line data file for read/summarize tasks.
 *
 * Graders live in `graders/` and are copied in only AFTER the engine exits,
 * so the engine never sees the assertions it is measured against.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FILES = {
  "package.json": `{
  "name": "ab-fixture",
  "private": true,
  "type": "module",
  "scripts": { "test": "node --test test/" }
}
`,

  "src/math.js": `export function sum(values) {
  let total = 0;
  // BUG (task fix-sum): stops one short, so every sum() loses its last value.
  for (let i = 0; i < values.length - 1; i++) {
    total += values[i];
  }
  return total;
}

export function average(values) {
  if (values.length === 0) return 0;
  return sum(values) / values.length;
}

export function clamp(value, low, high) {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}
`,

  "src/format.js": `export function fmtMoney(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return sign + "$" + Math.floor(abs / 100) + "." + String(abs % 100).padStart(2, "0");
}

export function pad(text, width) {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}
`,

  "src/config.js": `export const ESCALATE_AFTER = 3;

export function isStale(lastSeenAt, now) {
  return now - lastSeenAt > 86400000;
}

export function expiresAt(lastSeenAt) {
  return lastSeenAt + 86400000;
}

export function daysLeft(lastSeenAt, now) {
  const left = expiresAt(lastSeenAt) - now;
  return Math.ceil(left / 86400000);
}
`,

  "src/slug.js": `export function uniqueSlugs(items) {
  const out = [];
  for (const item of items) {
    const slug = slugify(item);
    // BUG (task dedupe): linear scan inside a loop.
    if (out.indexOf(slug) === -1) out.push(slug);
  }
  return out;
}

export function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
`,

  "src/report.js": `import { fmtMoney, pad } from "./format.js";
import { average } from "./math.js";

export function reportLines(rows) {
  const lines = [];
  for (const row of rows) {
    lines.push(pad(row.name, 12) + fmtMoney(row.cents));
  }
  const total = rows.reduce((acc, row) => acc + row.cents, 0);
  lines.push(pad("TOTAL", 12) + (rows.length === 0 ? "N/A" : fmtMoney(total)));
  lines.push(pad("AVG", 12) + (rows.length === 0 ? "N/A" : fmtMoney(Math.round(average(rows.map((r) => r.cents))))));
  return lines;
}
`,

  "src/cli.js": `import { reportLines } from "./report.js";

const rows = [
  { name: "alpha", cents: 1200 },
  { name: "beta", cents: 349 },
];

const name = process.argv[2] ?? "all";

if (name === "empty") {
  console.log(reportLines([]).join("\\n"));
} else {
  console.log(reportLines(rows).join("\\n"));
}
`,

  "test/math.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { sum, clamp } from "../src/math.js";

test("sum adds every value", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([]), 0);
});

test("clamp bounds", () => {
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(clamp(-1, 0, 3), 0);
});
`,

  "test/format.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { pad } from "../src/format.js";

test("pad", () => {
  assert.equal(pad("ab", 4), "ab  ");
  assert.equal(pad("abcd", 4), "abcd");
});
`,
};

/** ~430-line module for the split-it task: real logic, 3 obvious domains, one barrel entry. */
function legacyFile() {
  const out = [];
  out.push("// Legacy utility module. Everything still imports from here.");
  out.push("");
  out.push("// ---- numbers ----");
  for (let i = 0; i < 12; i++) {
    out.push(`export function scale${i}(value, factor = 1) {`);
    out.push(`  const scaled = value * factor + ${i};`);
    out.push(`  return Number.isFinite(scaled) ? scaled : 0;`);
    out.push(`}`);
    out.push("");
    out.push(`export function offset${i}(value) {`);
    out.push(`  return value + ${i * 7};`);
    out.push(`}`);
    out.push("");
  }
  out.push("// ---- text ----");
  for (let i = 0; i < 12; i++) {
    out.push(`export function wrap${i}(text, width = ${20 + i}) {`);
    out.push("  const words = String(text).split(/\\s+/).filter(Boolean);");
    out.push("  const lines = [];");
    out.push("  let line = '';");
    out.push("  for (const word of words) {");
    out.push("    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; }");
    out.push("    else line = line ? line + ' ' + word : word;");
    out.push("  }");
    out.push("  if (line) lines.push(line);");
    out.push("  return lines;");
    out.push("}");
    out.push("");
    out.push(`export function label${i}(name) {`);
    out.push(`  return '[' + String(name).trim().toUpperCase() + ':' + ${i} + ']';`);
    out.push("}");
    out.push("");
  }
  out.push("// ---- time ----");
  for (let i = 0; i < 12; i++) {
    out.push(`export function minutes${i}(n) {`);
    out.push(`  return n * 60 * 1000 + ${i * 1000};`);
    out.push(`}`);
    out.push("");
    out.push(`export function overdue${i}(dueAt, now = Date.now()) {`);
    out.push(`  return now - dueAt > minutes${i}(${i + 1});`);
    out.push(`}`);
    out.push("");
  }
  return out.join("\n");
}

/** Spec the agent must implement from prose, not from examples that pass. */
const DURATION_README = `# Duration helpers

Add \`src/time.js\` exporting two functions.

## \`parseDuration(text)\`

Accepts a string made of one or more \`<integer><unit>\` segments, in any order,
with no separators other than optional spaces: \`h\` = hours, \`m\` = minutes,
\`s\` = seconds, \`d\` = days. Returns milliseconds (an integer).

- \`\"1h30m\"\` -> 5400000
- \`\"90s\"\` -> 90000
- \`\"2d\"\` -> 172800000
- \`\"1h 30m\"\` -> 5400000
- \`\"0s\"\` -> 0

Reject with \`TypeError\` when: the input is not a string; it is empty or only
whitespace; any segment is malformed (missing digits, unknown unit); the same
unit appears twice; or the total exceeds \`Number.MAX_SAFE_INTEGER\`.

## \`formatDuration(ms)\`

Inverse of \`parseDuration\` for non-negative integers, using the largest units
first and **omitting zero components**: \`5400000\` -> \`\"1h30m\"\`,
\`86400000\` -> \`\"1d\"\`, \`90000\` -> \`\"1m30s\"\`, \`0\` -> \`\"0s\"\`.
Reject with \`TypeError\` for negative, non-integer, or non-number input.
`;

/** Data file for the read-and-answer task: big enough that dumping it is costly. */
function dataFile() {
  const lines = [];
  lines.push("// generated for the read-and-answer task; keep out of the way");
  lines.push("const noop = () => {};");
  for (let i = 0; i < 240; i++) {
    lines.push(`export const filler${i} = ${i} * 3 + 1;`);
    lines.push(`export function helper${i}(x) { return x + ${i}; }`);
    lines.push("");
  }
  lines.push(`export function computeChecksum(values) {
  // FNV-1a over the value's decimal digits, modulo 1000.
  let hash = 2166136261;
  for (const value of values) {
    for (const ch of String(value)) {
      hash ^= ch.charCodeAt(0);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
  }
  return hash % 1000;
}`);
  lines.push("");
  lines.push("export const CHECKSUM_OF_312 = computeChecksum([3, 1, 2]);");
  lines.push("");
  return lines.join("\n");
}

/** Cheat-proof expectation for the answer task, computed independently of the file. */
export function checksumOf312() {
  let hash = 2166136261;
  for (const value of [3, 1, 2]) {
    for (const ch of String(value)) {
      hash ^= ch.charCodeAt(0);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
  }
  return hash % 1000;
}

/** Materialize the fixture into `dir` (created if missing). */
export function writeFixture(dir) {
  for (const [rel, content] of Object.entries(FILES)) {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "large.js"), dataFile());
  writeFileSync(join(dir, "src", "legacy.js"), legacyFile());
  writeFileSync(join(dir, "DURATION.md"), DURATION_README);
  writeFileSync(
    join(dir, "test", "legacy.test.js"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { scale0, offset3, wrap2, label4, minutes5, overdue5 } from "../src/legacy.js";',
      "",
      'test("numbers", () => { assert.equal(scale0(2), 2); assert.equal(offset3(1), 22); });',
      'test("text", () => { assert.deepEqual(wrap2("a b c", 3), ["a b", "c"]); assert.equal(label4(" ab "), "[AB:4]"); });',
      'test("time", () => { assert.equal(minutes5(2), 125000); assert.equal(overdue5(0, 1000000), true); });',
      "",
    ].join("\n")
  );
}
