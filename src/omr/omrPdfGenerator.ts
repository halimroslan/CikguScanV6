/**
 * Zero-Dependency Pure Vector A4 PDF 1.4 Generator for CikguScan OMR Sheets
 *
 * Solves Apple iOS Standalone PWA (Add to Home Screen) WebKit limitation where `window.print()`
 * is a silent no-op. Generates crisp infinite-DPI vector A4 PDFs (Portrait 4-up for <=20 questions,
 * Landscape 2-up for 21-40 questions, or 1-up Skema Jawapan) with exact geometric parity
 * to `buildCanonicalTemplate()` in `omrScanner.ts`.
 */

import { buildCanonicalTemplate } from "./omrScanner";

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Draw a crisp cubic-Bezier approximation of a circle centered at (cx, cy) with radius r */
function pdfCirclePath(cx: number, cy: number, r: number): string {
  const k = r * 0.55228475;
  return [
    `${fmt(cx + r)} ${fmt(cy)} m`,
    `${fmt(cx + r)} ${fmt(cy + k)} ${fmt(cx + k)} ${fmt(cy + r)} ${fmt(cx)} ${fmt(cy + r)} c`,
    `${fmt(cx - k)} ${fmt(cy + r)} ${fmt(cx - r)} ${fmt(cy + k)} ${fmt(cx - r)} ${fmt(cy)} c`,
    `${fmt(cx - r)} ${fmt(cy - k)} ${fmt(cx - k)} ${fmt(cy - r)} ${fmt(cx)} ${fmt(cy - r)} c`,
    `${fmt(cx + k)} ${fmt(cy - r)} ${fmt(cx + r)} ${fmt(cy - k)} ${fmt(cx + r)} ${fmt(cy)} c`,
  ].join("\n");
}

/**
 * Renders a single CikguScan OMR form at PDF coordinates (origin bottom-left):
 *   (leftPt, bottomPt) = bottom-left corner of the outer fiducial box,
 *   width = boxW pt, height = boxH pt (= 1.35 * boxW).
 */
function renderFormVectorOps(
  leftPt: number,
  bottomPt: number,
  boxW: number,
  boxH: number,
  numQuestions: number,
  options: string[],
  skemaJawapan: (string | null)[] | null,
  isSkema: boolean,
): string {
  const tpl = buildCanonicalTemplate(numQuestions, options);
  const scaleX = boxW / tpl.box.width;
  const scaleY = boxH / tpl.box.height;

  // Map canonical top-down coordinate (x, y) -> PDF bottom-up coordinate (px, py)
  const mapX = (cx: number) => leftPt + (cx - tpl.box.x) * scaleX;
  const mapY = (cy: number) => bottomPt + boxH - (cy - tpl.box.y) * scaleY;

  const ops: string[] = [];

  // 1. Six solid black square fiducials [TL, ML, BL, TR, MR, BR]
  const markerSide = Math.max(8.5, boxW * 0.036);
  const halfM = markerSide * 0.5;
  ops.push("0 0 0 rg");
  for (const fc of tpl.fiducialCenters) {
    const px = mapX(fc.x);
    const py = mapY(fc.y);
    ops.push(`${fmt(px - halfM)} ${fmt(py - halfM)} ${fmt(markerSide)} ${fmt(markerSide)} re f`);
  }

  // 2. Side vertical brand text "CikguScan" at left edge, 25% from top (matches LOGO_TEPI_HTML)
  const logoX = leftPt + 2.5;
  const logoY = bottomPt + boxH * 0.75;
  const logoFontSize = Math.max(6.5, boxW * 0.03);
  ops.push("q");
  // Rotate 90 degrees CCW around (logoX, logoY)
  ops.push(`0 1 -1 0 ${fmt(logoX)} ${fmt(logoY - logoFontSize * 2.2)} cm`);
  ops.push("0 0 0 rg");
  ops.push(`BT /F2 ${fmt(logoFontSize)} Tf 0 0 Td (CikguScan) Tj ET`);
  ops.push("Q");

  // 3. Header boxes (Nama / Kelas or Skema Jawapan) matching getFormHTMLTemplate10/20/30/40
  const layout = tpl.layout;
  const padX = layout === "10" || layout === "20" ? boxW * 0.06 : boxW * 0.05;
  const padY = padX; // CSS percentage padding resolves against boxW!
  const innerW = boxW - padX * 2;
  const innerH = boxH - padY * 2;
  const innerLeft = leftPt + padX;
  const innerTop = bottomPt + boxH - padY;

  ops.push("0 0 0 RG 0 0 0 rg 1.2 w");

  if (layout === "10" || layout === "20") {
    const headerH = innerH * 0.30;
    const halfH = headerH * 0.48;
    const labelFs = Math.max(7.5, boxW * 0.036);
    const fieldBoxW = innerW * 0.90;
    const fieldBoxH = Math.max(12, halfH - labelFs - 4);

    // Top field: Nama (or Skema Jawapan)
    const topLabelY = innerTop - labelFs;
    ops.push(`BT /F2 ${fmt(labelFs)} Tf ${fmt(innerLeft)} ${fmt(topLabelY)} Td (${pdfEscape(isSkema ? "Skema Jawapan" : "Nama")}) Tj ET`);
    const topBoxBot = topLabelY - 3 - fieldBoxH;
    ops.push(`${fmt(innerLeft)} ${fmt(topBoxBot)} ${fmt(fieldBoxW)} ${fmt(fieldBoxH)} re S`);

    if (!isSkema) {
      // Bottom field: Kelas
      const botLabelY = innerTop - headerH * 0.52 - labelFs;
      ops.push(`BT /F2 ${fmt(labelFs)} Tf ${fmt(innerLeft)} ${fmt(botLabelY)} Td (Kelas) Tj ET`);
      const botBoxBot = botLabelY - 3 - fieldBoxH;
      ops.push(`${fmt(innerLeft)} ${fmt(botBoxBot)} ${fmt(fieldBoxW)} ${fmt(fieldBoxH)} re S`);
    }
  } else {
    const headerH = innerH * 0.20;
    const labelFs = Math.max(7.5, boxW * 0.028);
    const fieldBoxH = Math.min(22, headerH * 0.45);
    const boxBot = innerTop - headerH + 6;
    const labelY = boxBot + fieldBoxH + 3.5;

    if (isSkema) {
      ops.push(`BT /F2 ${fmt(labelFs)} Tf ${fmt(innerLeft)} ${fmt(labelY)} Td (Skema Jawapan) Tj ET`);
      ops.push(`${fmt(innerLeft)} ${fmt(boxBot)} ${fmt(innerW)} ${fmt(fieldBoxH)} re S`);
    } else {
      const namaW = innerW * 0.60;
      const kelasW = innerW * 0.35;
      const kelasX = innerLeft + innerW - kelasW;
      ops.push(`BT /F2 ${fmt(labelFs)} Tf ${fmt(innerLeft)} ${fmt(labelY)} Td (Nama) Tj ET`);
      ops.push(`${fmt(innerLeft)} ${fmt(boxBot)} ${fmt(namaW)} ${fmt(fieldBoxH)} re S`);
      ops.push(`BT /F2 ${fmt(labelFs)} Tf ${fmt(kelasX)} ${fmt(labelY)} Td (Kelas) Tj ET`);
      ops.push(`${fmt(kelasX)} ${fmt(boxBot)} ${fmt(kelasW)} ${fmt(fieldBoxH)} re S`);
    }
  }

  // 4. Question numbers & bubbles matching exact buildCanonicalTemplate() coordinates
  const numFs = Math.max(6, (tpl.sheet.questions[0]?.[0]?.radius ?? 10) * scaleX * 1.05);

  for (let qi = 0; qi < numQuestions; qi++) {
    const qBubbles = tpl.sheet.questions[qi];
    if (!qBubbles || qBubbles.length === 0) continue;

    const b0 = qBubbles[0];
    const rPt = b0.radius * scaleX;
    const rowCyPt = mapY(b0.cy);

    // Question number right-aligned just left of bubble A
    const qStr = String(qi + 1);
    const approxTextW = qStr.length * numFs * 0.56;
    const numX = mapX(b0.cx) - rPt * 1.65 - approxTextW;
    const numY = rowCyPt - numFs * 0.35;
    ops.push("0 0 0 rg");
    ops.push(`BT /F1 ${fmt(numFs)} Tf ${fmt(numX)} ${fmt(numY)} Td (${qStr}) Tj ET`);

    const bubbleStrokeW = Math.max(0.55, rPt * 0.10);
    const optFs = rPt * 1.02;

    for (const b of qBubbles) {
      const cxPt = mapX(b.cx);
      const cyPt = mapY(b.cy);
      const isFilled = !!(skemaJawapan && skemaJawapan[qi] === b.label);

      if (isFilled) {
        ops.push("0 0 0 rg 0 0 0 RG");
        ops.push(`${fmt(bubbleStrokeW)} w`);
        ops.push(`${pdfCirclePath(cxPt, cyPt, rPt)} B`);
        ops.push("1 1 1 rg");
      } else {
        // #D1D5DB = (0.820, 0.835, 0.859), fill white
        ops.push("1 1 1 rg 0.820 0.835 0.859 RG");
        ops.push(`${fmt(bubbleStrokeW)} w`);
        ops.push(`${pdfCirclePath(cxPt, cyPt, rPt)} B`);
        // #9CA3AF = (0.612, 0.639, 0.686)
        ops.push("0.612 0.639 0.686 rg");
      }

      const charW = optFs * 0.66;
      ops.push(
        `BT /F2 ${fmt(optFs)} Tf ${fmt(cxPt - charW * 0.5)} ${fmt(cyPt - optFs * 0.34)} Td (${pdfEscape(b.label)}) Tj ET`,
      );
    }
  }

  return ops.join("\n");
}

/**
 * Generates a byte-valid A4 Vector PDF 1.4 buffer for CikguScan OMR sheets.
 *   - numQuestions <= 20: A4 Portrait (595.28 x 841.89 pt), 4 forms (2x2) or 1 centered Skema
 *   - numQuestions >= 21: A4 Landscape (841.89 x 595.28 pt), 2 forms (2x1) or 1 centered Skema
 */
export function generateOmrSheetPdfBytes(
  numQuestions: number,
  options: string[],
  skemaJawapan: (string | null)[] | null = null,
  isSkema: boolean = false,
): Uint8Array {
  const isPortrait = numQuestions <= 20;
  const pageW = isPortrait ? 595.28 : 841.89;
  const pageH = isPortrait ? 841.89 : 595.28;
  const margin = 42.52; // 15mm A4 print margin matching @page { margin: 15mm }

  const usableW = pageW - margin * 2;
  const usableH = pageH - margin * 2;

  const streamParts: string[] = [];

  if (isSkema) {
    // 1 centered form on A4 page
    const maxW = isPortrait ? usableW * 0.58 : usableW * 0.45;
    let formW = maxW;
    let formH = formW * 1.35;
    if (formH > usableH * 0.92) {
      formH = usableH * 0.92;
      formW = formH / 1.35;
    }
    const left = (pageW - formW) / 2;
    const bot = (pageH - formH) / 2;
    streamParts.push(
      renderFormVectorOps(left, bot, formW, formH, numQuestions, options, skemaJawapan, true),
    );
  } else if (isPortrait) {
    // 2 x 2 grid on A4 Portrait (4 forms per sheet)
    const gapX = 38;
    const gapY = 44;
    const cellW = (usableW - gapX) / 2;
    const cellH = (usableH - gapY) / 2;
    let formW = cellW;
    let formH = formW * 1.35;
    if (formH > cellH) {
      formH = cellH;
      formW = formH / 1.35;
    }

    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const cellLeft = margin + col * (cellW + gapX);
        const cellBot = margin + (1 - row) * (cellH + gapY);
        const left = cellLeft + (cellW - formW) / 2;
        const bot = cellBot + (cellH - formH) / 2;
        streamParts.push(
          renderFormVectorOps(left, bot, formW, formH, numQuestions, options, null, false),
        );
      }
    }
  } else {
    // 2 x 1 grid on A4 Landscape (2 forms side-by-side)
    const gapX = 64;
    const cellW = (usableW - gapX) / 2;
    const cellH = usableH;
    let formW = cellW;
    let formH = formW * 1.35;
    if (formH > cellH) {
      formH = cellH;
      formW = formH / 1.35;
    }

    for (let col = 0; col < 2; col++) {
      const cellLeft = margin + col * (cellW + gapX);
      const left = cellLeft + (cellW - formW) / 2;
      const bot = margin + (cellH - formH) / 2;
      streamParts.push(
        renderFormVectorOps(left, bot, formW, formH, numQuestions, options, null, false),
      );
    }
  }

  const contentStream = streamParts.join("\n");
  const encoder = new TextEncoder();
  const streamBytes = encoder.encode(contentStream);

  // Assemble minimal valid PDF 1.4 with standard Type1 Helvetica & Helvetica-Bold fonts
  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(pageW)} ${fmt(pageH)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    `6 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ];

  const header = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const chunks: Uint8Array[] = [encoder.encode(header)];
  let offset = chunks[0].length;
  const offsets: number[] = [0]; // Object 0 free entry

  for (const objStr of objects) {
    offsets.push(offset);
    const bytes = encoder.encode(objStr);
    chunks.push(bytes);
    offset += bytes.length;
  }

  const xrefStart = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(encoder.encode(xref));

  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export function generateOmrSheetPdfBlob(
  numQuestions: number,
  options: string[],
  skemaJawapan: (string | null)[] | null = null,
  isSkema: boolean = false,
): Blob {
  const bytes = generateOmrSheetPdfBytes(numQuestions, options, skemaJawapan, isSkema);
  return new Blob([bytes.buffer as ArrayBuffer], { type: "application/pdf" });
}
