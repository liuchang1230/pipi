import { describe, expect, it } from "vitest";
import { attachmentContext, MAX_ATTACHMENT_BYTES, readComposerAttachment } from "../composer-attachments";

function file(name: string, bytes: Uint8Array, type = ""): File {
  return { name, type, size: bytes.length, arrayBuffer: async () => bytes.buffer } as File;
}
const text = (name: string, content: string) => file(name, new TextEncoder().encode(content), "text/plain");

describe("composer attachments", () => {
  it("reads UTF-8 text, preserving content", async () => {
    const result = await readComposerAttachment(text("说明.md", "你好\nhello"));
    expect(result.content).toBe("你好\nhello");
    expect(attachmentContext([result])).toContain('name="说明.md">\n你好\nhello\n</file>');
  });
  it("encodes images as pi ImageContent", async () => {
    const result = await readComposerAttachment(file("a.png", new Uint8Array([137, 80, 78, 71]), "image/png"));
    expect(result.image).toEqual({ type: "image", data: "iVBORw==", mimeType: "image/png" });
    expect(attachmentContext([result])).toContain("已附加图片：a.png");
  });
  it("rejects oversized attachments before reading", async () => {
    await expect(readComposerAttachment({ name: "large", size: MAX_ATTACHMENT_BYTES + 1 } as File)).rejects.toThrow("10MB");
  });
  it("rejects binary files rather than sending broken text", async () => {
    await expect(readComposerAttachment(file("a.pdf", new Uint8Array([1, 0, 2])))).rejects.toThrow("二进制");
  });
  it("rejects invalid UTF-8", async () => {
    await expect(readComposerAttachment(file("legacy.txt", new Uint8Array([255, 254])))).rejects.toThrow("UTF-8");
  });
  it("rejects unsupported image formats", async () => {
    await expect(readComposerAttachment(file("a.svg", new Uint8Array(), "image/svg+xml"))).rejects.toThrow("图片仅支持");
  });
  it("rejects excessive text", async () => {
    await expect(readComposerAttachment(text("large.txt", "a".repeat(120001)))).rejects.toThrow("文本过长");
  });
});
