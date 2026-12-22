export interface DocumentPreviewPayload {
  format: "docx" | "xlsx";
  base64: string;
}
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export function documentFormat(path: string): DocumentPreviewPayload["format"] | undefined {
  const ext = path.split(".").pop()?.toLowerCase();
  return ext === "docx" || ext === "xlsx" ? ext : undefined;
}
