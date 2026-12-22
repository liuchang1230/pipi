import { useEffect, useState } from "react";
import type { DocumentPreviewPayload } from "../../shared/document-preview";

type Sheet = { name: string; rows: string[][] };
type Preview = { text?: string; sheets?: Sheet[]; error?: string };
const ROW_LIMIT = 1000;
const COL_LIMIT = 60;

export default function DocumentViewer({ document, csv, truncated }: { document?: DocumentPreviewPayload; csv?: string; truncated?: boolean }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sheetIndex, setSheetIndex] = useState(0);
  useEffect(() => {
    let alive = true;
    setPreview(null);
    setSheetIndex(0);
    void (async (): Promise<Preview> => {
      if (!document) {
        const { default: Papa } = await import("papaparse");
        const parsed = Papa.parse<string[]>(csv ?? "", { skipEmptyLines: true, preview: ROW_LIMIT });
        return { sheets: [{ name: "CSV", rows: parsed.data.map(row => row.slice(0, COL_LIMIT)) }] };
      }
      const bytes = Uint8Array.from(atob(document.base64), c => c.charCodeAt(0));
      if (document.format === "docx") {
        const mammoth = await import("mammoth/mammoth.browser");
        const result = await mammoth.extractRawText({ arrayBuffer: bytes.buffer });
        return { text: result.value.slice(0, 500_000) };
      }
      const { default: ExcelJS } = await import("exceljs");
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(bytes.buffer);
      return { sheets: workbook.worksheets.map(sheet => {
        const rows: string[][] = [];
        for (let r = 1; r <= Math.min(sheet.rowCount, ROW_LIMIT); r++) {
          const row: string[] = [];
          for (let c = 1; c <= Math.min(sheet.columnCount, COL_LIMIT); c++) row.push(sheet.getCell(r, c).text);
          rows.push(row);
        }
        return { name: sheet.name, rows };
      }) };
    })().then(result => { if (alive) setPreview(result); }).catch(error => {
      if (alive) setPreview({ error: `无法解析文件：${error instanceof Error ? error.message : String(error)}` });
    });
    return () => { alive = false; };
  }, [document, csv]);
  if (!preview) return <div className="viewer-content">正在解析文件…</div>;
  if (preview.error) return <div className="viewer-content viewer-error">{preview.error}</div>;
  const sheet = preview.sheets?.[sheetIndex];
  return <div className="document-preview">
    <div className="viewer-truncated-note">只读预览 · {document?.format === "docx" ? "显示正文文字，不还原 Word 排版（最多 50 万字符）" : `每张表最多显示 ${ROW_LIMIT} 行、${COL_LIMIT} 列`}{truncated ? " · 源文件过大，仅收到首尾内容，表格可能不完整" : ""}</div>
    {preview.text !== undefined && <pre className="document-text">{preview.text}</pre>}
    {preview.sheets && <>
      <div className="document-sheet-tabs">{preview.sheets.map((item, i) => <button key={i} className={`btn btn-small${i === sheetIndex ? " active" : ""}`} onClick={() => setSheetIndex(i)}>{item.name}</button>)}</div>
      <div className="document-table-wrap"><table className="document-table"><tbody>{sheet?.rows.map((row, r) => <tr key={r}><th>{r + 1}</th>{row.map((cell, c) => <td key={c}>{cell}</td>)}</tr>)}</tbody></table></div>
    </>}
  </div>;
}
