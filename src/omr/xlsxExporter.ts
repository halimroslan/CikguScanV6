/**
 * Zero-Dependency Pure TypeScript OOXML (.xlsx) Workbook Writer
 *
 * Replaces unmaintained `xlsx@0.18.5` (Prototype Pollution / ReDoS CVEs, ~320 KB)
 * with a ~220-line standards-compliant ECMA-376 OpenXML writer featuring built-in:
 *   - Spreadsheet Formula Injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`)
 *   - Strict XML 1.0 control-character stripping & entity escaping
 *   - Exact numeric cell typing (`t="n"`), bold header row styling, and column widths (`!cols`)
 *   - Valid ZIP archive (STORE + IEEE CRC-32 + UTF-8 flag) compatible with Excel, Numbers, Sheets & LibreOffice
 */

export interface WorksheetColSpec {
  wch?: number;
}

export interface WorksheetData {
  rows: unknown[][];
  "!cols"?: WorksheetColSpec[];
}

export interface WorkbookData {
  sheets: Array<{ name: string; data: WorksheetData }>;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(str: string): string {
  // Strip XML 1.0 disallowed control chars before entity escaping
  const cleaned = str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  return cleaned
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeFormulaCell(val: string): string {
  if (val !== "-" && /^[=+\-@\t\r]/.test(val)) {
    return "'" + val;
  }
  return val;
}

function colIndexToLetters(zeroBasedIdx: number): string {
  let n = zeroBasedIdx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeSheetName(name: string, usedNames: Set<string>, fallbackIdx: number): string {
  let clean = String(name || `Sheet${fallbackIdx}`)
    .replace(/[:\\/?*\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31);
  if (!clean) clean = `Sheet${fallbackIdx}`;
  let candidate = clean;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const tag = ` (${suffix++})`;
    candidate = clean.slice(0, 31 - tag.length) + tag;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function buildWorksheetXml(ws: WorksheetData): string {
  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`,
  ];

  const cols = ws["!cols"];
  if (Array.isArray(cols) && cols.length > 0) {
    parts.push("<cols>");
    cols.forEach((col, i) => {
      const width = Math.max(4, Math.min(120, Number(col?.wch) || 12)) + 2;
      parts.push(`<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`);
    });
    parts.push("</cols>");
  }

  parts.push("<sheetData>");
  const rows = ws.rows || [];
  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    if (!Array.isArray(row) || row.length === 0) continue;
    const excelRow = rIdx + 1;
    parts.push(`<row r="${excelRow}">`);
    for (let cIdx = 0; cIdx < row.length; cIdx++) {
      const cellVal = row[cIdx];
      if (cellVal === null || cellVal === undefined || cellVal === "") continue;
      const ref = `${colIndexToLetters(cIdx)}${excelRow}`;
      const styleAttr = rIdx === 0 ? ` s="1"` : "";

      if (typeof cellVal === "number" && Number.isFinite(cellVal)) {
        parts.push(`<c r="${ref}"${styleAttr} t="n"><v>${cellVal}</v></c>`);
      } else if (typeof cellVal === "boolean") {
        parts.push(`<c r="${ref}"${styleAttr} t="b"><v>${cellVal ? 1 : 0}</v></c>`);
      } else {
        const safeText = escapeXml(sanitizeFormulaCell(String(cellVal)));
        parts.push(`<c r="${ref}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">${safeText}</t></is></c>`);
      }
    }
    parts.push("</row>");
  }
  parts.push("</sheetData></worksheet>");
  return parts.join("");
}

function buildZipStore(entries: Array<{ name: string; content: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const prepared = entries.map((e) => {
    const nameBytes = encoder.encode(e.name);
    const dataBytes = encoder.encode(e.content);
    return {
      nameBytes,
      dataBytes,
      crc: crc32(dataBytes),
      offset: 0,
    };
  });

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  let totalSize = 0;
  for (const p of prepared) {
    p.offset = totalSize;
    totalSize += 30 + p.nameBytes.length + p.dataBytes.length;
  }
  const cdOffset = totalSize;
  let cdSize = 0;
  for (const p of prepared) {
    cdSize += 46 + p.nameBytes.length;
  }
  totalSize += cdSize + 22;

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let pos = 0;

  // Local file headers + payloads
  for (const p of prepared) {
    view.setUint32(pos, 0x04034b50, true); pos += 4; // Local file header signature
    view.setUint16(pos, 20, true); pos += 2;         // Version needed (2.0)
    view.setUint16(pos, 0x0800, true); pos += 2;     // UTF-8 filename flag
    view.setUint16(pos, 0, true); pos += 2;          // Compression method: STORE (0)
    view.setUint16(pos, dosTime, true); pos += 2;
    view.setUint16(pos, dosDate, true); pos += 2;
    view.setUint32(pos, p.crc, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint16(pos, p.nameBytes.length, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;          // Extra field length
    out.set(p.nameBytes, pos); pos += p.nameBytes.length;
    out.set(p.dataBytes, pos); pos += p.dataBytes.length;
  }

  // Central directory headers
  for (const p of prepared) {
    view.setUint32(pos, 0x02014b50, true); pos += 4; // Central dir signature
    view.setUint16(pos, 20, true); pos += 2;         // Version made by
    view.setUint16(pos, 20, true); pos += 2;         // Version needed
    view.setUint16(pos, 0x0800, true); pos += 2;     // UTF-8 flag
    view.setUint16(pos, 0, true); pos += 2;          // STORE
    view.setUint16(pos, dosTime, true); pos += 2;
    view.setUint16(pos, dosDate, true); pos += 2;
    view.setUint32(pos, p.crc, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint16(pos, p.nameBytes.length, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;          // Extra length
    view.setUint16(pos, 0, true); pos += 2;          // Comment length
    view.setUint16(pos, 0, true); pos += 2;          // Disk number start
    view.setUint16(pos, 0, true); pos += 2;          // Internal attrs
    view.setUint32(pos, 0, true); pos += 4;          // External attrs
    view.setUint32(pos, p.offset, true); pos += 4;   // Relative offset
    out.set(p.nameBytes, pos); pos += p.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(pos, 0x06054b50, true); pos += 4;
  view.setUint16(pos, 0, true); pos += 2;
  view.setUint16(pos, 0, true); pos += 2;
  view.setUint16(pos, prepared.length, true); pos += 2;
  view.setUint16(pos, prepared.length, true); pos += 2;
  view.setUint32(pos, cdSize, true); pos += 4;
  view.setUint32(pos, cdOffset, true); pos += 4;
  view.setUint16(pos, 0, true);

  return out;
}

export function createWorkbook(): WorkbookData {
  return { sheets: [] };
}

export function aoaToSheet(rows: unknown[][]): WorksheetData {
  return { rows };
}

export function appendSheet(wb: WorkbookData, ws: WorksheetData, name: string): void {
  wb.sheets.push({ name, data: ws });
}

export function buildWorkbookBytes(wb: WorkbookData): Uint8Array {
  const usedNames = new Set<string>();
  const normalizedSheets = wb.sheets.map((s, idx) => ({
    name: sanitizeSheetName(s.name, usedNames, idx + 1),
    data: s.data,
    sheetId: idx + 1,
    rId: `rId${idx + 1}`,
    target: `worksheets/sheet${idx + 1}.xml`,
  }));

  const contentTypeOverrides = normalizedSheets
    .map(
      (s) =>
        `<Override PartName="/xl/${s.target}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join("");

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${contentTypeOverrides}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookSheetsXml = normalizedSheets
    .map(
      (s) =>
        `<sheet name="${escapeXml(s.name)}" sheetId="${s.sheetId}" r:id="${s.rId}"/>`,
    )
    .join("");

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${workbookSheetsXml}</sheets>
</workbook>`;

  const sheetRelsXml = normalizedSheets
    .map(
      (s) =>
        `<Relationship Id="${s.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${s.target}"/>`,
    )
    .join("");

  const stylesRId = `rId${normalizedSheets.length + 1}`;
  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetRelsXml}
  <Relationship Id="${stylesRId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  // Style 0 = regular font, Style 1 = bold header row font
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;

  const zipEntries: Array<{ name: string; content: string }> = [
    { name: "[Content_Types].xml", content: contentTypesXml },
    { name: "_rels/.rels", content: rootRelsXml },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: workbookRelsXml },
    { name: "xl/styles.xml", content: stylesXml },
  ];

  for (const s of normalizedSheets) {
    zipEntries.push({
      name: `xl/${s.target}`,
      content: buildWorksheetXml(s.data),
    });
  }

  return buildZipStore(zipEntries);
}

export function downloadWorkbookFile(wb: WorkbookData, fileName: string): void {
  const bytes = buildWorkbookBytes(wb);
  const copyBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const blob = new Blob([copyBuf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName.endsWith(".xlsx") ? fileName : `${fileName}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
