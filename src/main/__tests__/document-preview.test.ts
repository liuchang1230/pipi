import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPreviewFromAbs } from "../file-tree";
import { DOCUMENT_MAX_BYTES } from "../../shared/document-preview";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
describe("Office preview transport", () => {
  for (const format of ["docx", "xlsx"]) {
    it(`transports ${format} as bounded binary, never UTF-8 text`, async () => {
      const root = mkdtempSync(join(tmpdir(), "office-preview-")); roots.push(root);
      const path = join(root, `demo.${format}`);
      const bytes = Buffer.from([80, 75, 3, 4, 0, 255]);
      writeFileSync(path, bytes);
      const result = await readPreviewFromAbs(path, `demo.${format}`);
      expect(result.document).toEqual({ format, base64: bytes.toString("base64") });
      expect(result.isBinary).toBe(true);
      expect(result.content).toBe("");
    });
  }
  it("rejects oversized Office files without head/tail corruption", async () => {
    const root = mkdtempSync(join(tmpdir(), "office-preview-")); roots.push(root);
    const path = join(root, "large.docx");
    writeFileSync(path, Buffer.alloc(DOCUMENT_MAX_BYTES + 1));
    const result = await readPreviewFromAbs(path, "large.docx");
    expect(result.error).toContain("10MB");
    expect(result.document).toBeUndefined();
  });
});
