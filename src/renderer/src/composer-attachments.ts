export interface ComposerAttachment {
  id: string;
  name: string;
  content?: string;
  image?: { type: "image"; data: string; mimeType: string };
}

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 120_000;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** Browser-selected files are local bytes, even when the conversation is remote. */
export async function readComposerAttachment(file: File): Promise<ComposerAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(`${file.name} 超过 10MB 限制`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const attachment: ComposerAttachment = { id: crypto.randomUUID(), name: file.name };
  if (IMAGE_TYPES.has(file.type)) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    attachment.image = { type: "image", data: btoa(binary), mimeType: file.type };
  } else {
    if (file.type.startsWith("image/")) throw new Error(`${file.name}：图片仅支持 PNG、JPEG、WebP、GIF`);
    if (bytes.includes(0)) throw new Error(`${file.name}：暂不支持二进制文件，请选择文本文件或图片`);
    try {
      attachment.content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`${file.name}：请选择 UTF-8 文本文件或图片`);
    }
    if (attachment.content.length > MAX_TEXT_CHARS) throw new Error(`${file.name} 文本过长（最多 120,000 字符）`);
  }
  return attachment;
}

export function attachmentContext(attachments: ComposerAttachment[]): string {
  return attachments.map((file) => file.image
    ? `\n\n[已附加图片：${file.name}]`
    : `\n\n<file name=${JSON.stringify(file.name)}>\n${file.content ?? ""}\n</file>`).join("");
}
