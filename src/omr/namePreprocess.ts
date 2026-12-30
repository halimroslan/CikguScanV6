/**
 * Handwritten Student Name Box Pre-Processor (100% Client-Side, Pure RGBA)
 *
 * Cleans CikguScan name crops for PP-OCRv5 (`height = 48` CTC ONNX model):
 *   1. Detects & strips straight AND tilted black printed rectangular borders (`border-[2px] border-black`)
 *      plus any left-edge badge (`By Sir Halim`) via projection + connected-component geometry filtering.
 *   2. Normalizes uneven lighting/shadows via fast O(W*H) integral-image local background estimation.
 *   3. Enhances faint 2B pencil strokes with adaptive percentile stretch & gamma (preserving antialiasing).
 *   4. Tight-crops around ink with minimal vertical margin (`padY = 3px`) so glyphs fill ~42/48 px
 *      for maximum PP-OCRv5 CTC timestep separation!
 */

export interface PreprocessedNameImage {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  hasInk: boolean;
  inkCoverage: number;
}

/**
 * Initial rough interior bounds via row/column dark projections (removes obvious straight box edges).
 */
function findInnerBoxBounds(
  gray: Uint8Array,
  w: number,
  h: number,
): { x0: number; y0: number; x1: number; y1: number } {
  const hist = new Int32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let acc = 0;
  let p10 = 80;
  let p85 = 230;
  let got10 = false;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (!got10 && acc >= total * 0.1) {
      p10 = v;
      got10 = true;
    }
    if (acc >= total * 0.85) {
      p85 = v;
      break;
    }
  }
  const borderThresh = Math.min(165, Math.round(p10 + (p85 - p10) * 0.42));

  // Compute dark fraction AND longest continuous horizontal dark run per row.
  // Printed rectangle borders have a long uninterrupted run (>=30% width), while handwriting is broken into short strokes.
  const rowDarkFrac = new Float32Array(h);
  const rowMaxRunFrac = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let dark = 0;
    let curRun = 0;
    let maxRun = 0;
    const off = y * w;
    for (let x = 0; x < w; x++) {
      if (gray[off + x] < borderThresh) {
        dark++;
        curRun++;
        if (curRun > maxRun) maxRun = curRun;
      } else {
        curRun = 0;
      }
    }
    rowDarkFrac[y] = dark / w;
    rowMaxRunFrac[y] = maxRun / w;
  }

  const isHorizontalBorderRow = (y: number) =>
    rowMaxRunFrac[y] >= 0.28 || (rowDarkFrac[y] > 0.52 && rowMaxRunFrac[y] >= 0.16);

  let y0 = 0;
  let y1 = h - 1;

  // Scan INWARD from top edge: stop as soon as the first printed border band finishes so bold handwriting near y=0 is never cut!
  const topSearchEnd = Math.floor(h * 0.34);
  let sawTopBorder = false;
  let topBorderBottom = -1;
  for (let y = 0; y < topSearchEnd; y++) {
    if (isHorizontalBorderRow(y)) {
      sawTopBorder = true;
      topBorderBottom = y;
    } else if (sawTopBorder) {
      break;
    }
  }
  if (topBorderBottom >= 0) y0 = Math.min(h - 10, topBorderBottom + 2);

  // Scan from bottom UPWARD to 40% height (catches shifted-up boxes whose bottom border sits around y=50..60% above OMR bubbles!)
  const botSearchMinY = Math.max(y0 + 16, Math.floor(h * 0.40));
  let bestBotY = -1;
  let bestBotScore = 0;
  for (let y = h - 1; y >= botSearchMinY; y--) {
    if (isHorizontalBorderRow(y)) {
      const score = rowMaxRunFrac[y] + rowDarkFrac[y] * 0.5;
      if (score > bestBotScore) {
        bestBotScore = score;
        bestBotY = y;
      }
    }
  }
  if (bestBotY > y0 + 10) {
    // Walk upward to top edge of that contiguous printed border line
    let botBorderTop = bestBotY;
    while (botBorderTop > botSearchMinY && isHorizontalBorderRow(botBorderTop - 1)) {
      botBorderTop--;
    }
    y1 = Math.max(y0 + 8, botBorderTop - 2);
  }

  // Vertical projection inside [y0..y1] using LONGEST CONTINUOUS VERTICAL DARK RUN.
  // A printed vertical border spans >=62% of box height continuously, whereas 1- or 2-line handwriting has breaks.
  const innerH = Math.max(1, y1 - y0 + 1);
  const colDarkFrac = new Float32Array(w);
  const colMaxRunFrac = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let dark = 0;
    let curRun = 0;
    let maxRun = 0;
    for (let y = y0; y <= y1; y++) {
      if (gray[y * w + x] < borderThresh) {
        dark++;
        curRun++;
        if (curRun > maxRun) maxRun = curRun;
      } else {
        curRun = 0;
      }
    }
    colDarkFrac[x] = dark / innerH;
    colMaxRunFrac[x] = maxRun / innerH;
  }

  let x0 = 0;
  let x1 = w - 1;

  // Left scan: only inside left 22% (removes "By Sir Halim" badge + left box border, never touches student first name!)
  const leftSearchEnd = Math.floor(w * 0.22);
  let leftBorderRight = -1;
  for (let x = 0; x < leftSearchEnd; x++) {
    if (colMaxRunFrac[x] >= 0.55 || (colDarkFrac[x] >= 0.72 && x < Math.floor(w * 0.16))) {
      leftBorderRight = x;
    }
  }
  if (leftBorderRight >= 0) {
    let cur = leftBorderRight;
    while (cur < leftSearchEnd + 3 && cur < w - 10 && colMaxRunFrac[cur] >= 0.42) cur++;
    x0 = Math.min(w - 10, cur + 2);
  }

  // Right scan: leftmost continuous vertical border bar inside [72%..100%] (strips both right box edge & adjacent Kelas box!)
  const rightSearchStart = Math.max(x0 + 16, Math.floor(w * 0.72));
  let rightBorderLeft = -1;
  for (let x = rightSearchStart; x < w; x++) {
    if (colMaxRunFrac[x] >= 0.58 || colDarkFrac[x] >= 0.75) {
      rightBorderLeft = x;
      break;
    }
  }
  if (rightBorderLeft > x0 + 12) x1 = Math.max(x0 + 12, rightBorderLeft - 2);

  return { x0, y0, x1, y1 };
}

/**
 * Erases residual tilted box borders and solid left-edge badge blobs via 4-connected components.
 * Preserves all handwritten letters (which are compact, non-spanning strokes).
 */
function eraseBorderAndBadgeComponents(img: Uint8Array, w: number, h: number): void {
  const darkThresh = 195;
  const visited = new Uint8Array(w * h);
  const qx = new Int32Array(w * h);
  const qy = new Int32Array(w * h);
  const compPixels = new Int32Array(w * h);

  for (let sy = 0; sy < h; sy++) {
    for (let sx = 0; sx < w; sx++) {
      const sIdx = sy * w + sx;
      if (visited[sIdx] || img[sIdx] >= darkThresh) continue;

      let head = 0;
      let tail = 0;
      qx[tail] = sx;
      qy[tail] = sy;
      tail++;
      visited[sIdx] = 1;

      let minX = sx;
      let maxX = sx;
      let minY = sy;
      let maxY = sy;
      let count = 0;

      while (head < tail) {
        const cx = qx[head];
        const cy = qy[head];
        head++;
        const idx = cy * w + cx;
        compPixels[count++] = idx;

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        // 8-connectivity catches slightly diagonal/tilted 1px border lines cleanly
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          const nRow = ny * w;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const nIdx = nRow + nx;
            if (!visited[nIdx] && img[nIdx] < darkThresh) {
              visited[nIdx] = 1;
              qx[tail] = nx;
              qy[tail] = ny;
              tail++;
            }
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const fillRatio = count / (bw * bh);

      const isLongHorizontalBorder = bw > w * 0.42 && bh <= Math.max(8, h * 0.35) && (minY <= 4 || maxY >= h - 5);
      const isSpanningFrame = bw > w * 0.55 && bh > h * 0.65 && fillRatio < 0.28;
      const isEdgeVerticalBar =
        bh > h * 0.65 &&
        bw <= Math.max(5, w * 0.03) &&
        (minX <= 4 || maxX >= w - 5);
      const isLeftSolidBadge =
        minX <= 4 &&
        maxX <= Math.floor(w * 0.20) &&
        bh > h * 0.45 &&
        bw >= 8 &&
        fillRatio > 0.58;

      if (isLongHorizontalBorder || isSpanningFrame || isEdgeVerticalBar || isLeftSolidBadge) {
        for (let k = 0; k < count; k++) {
          img[compPixels[k]] = 255;
        }
      }
    }
  }
}

/**
 * Fast O(W*H) integral-image local background estimation + faint-pencil adaptive contrast enhancement.
 */
function enhanceHandwritingGray(gray: Uint8Array, w: number, h: number): {
  out: Uint8Array;
  hasInk: boolean;
  inkCoverage: number;
} {
  const stride = w + 1;
  const integ = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const rowOff = y * w;
    const iRow = (y + 1) * stride;
    const iPrev = y * stride;
    for (let x = 0; x < w; x++) {
      rowSum += gray[rowOff + x];
      integ[iRow + x + 1] = integ[iPrev + x + 1] + rowSum;
    }
  }

  const rad = Math.max(10, Math.min(28, Math.round(h * 0.45)));
  const norm = new Uint8Array(w * h);
  const hist = new Int32Array(256);

  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - rad);
    const yb = Math.min(h - 1, y + rad);
    const iA = ya * stride;
    const iB = (yb + 1) * stride;
    for (let x = 0; x < w; x++) {
      const xa = Math.max(0, x - rad);
      const xb = Math.min(w - 1, x + rad);
      const area = (xb - xa + 1) * (yb - ya + 1);
      const sum = integ[iB + xb + 1] - integ[iA + xb + 1] - integ[iB + xa] + integ[iA + xa];
      const localMean = sum / area;
      const localBg = Math.min(255, Math.max(40, localMean * 1.04));
      const v = Math.max(0, Math.min(255, Math.round((gray[y * w + x] / localBg) * 255)));
      norm[y * w + x] = v;
      hist[v]++;
    }
  }

  const total = w * h;
  let acc = 0;
  let p005 = 0;
  let p02 = 0;
  let p75 = 250;
  let got005 = false;
  let got02 = false;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (!got005 && acc >= total * 0.005) {
      p005 = v;
      got005 = true;
    }
    if (!got02 && acc >= total * 0.02) {
      p02 = v;
      got02 = true;
    }
    if (acc >= total * 0.75) {
      p75 = v;
      break;
    }
  }

  if (p75 - p005 < 12) {
    const blank = new Uint8Array(w * h);
    blank.fill(255);
    return { out: blank, hasInk: false, inkCoverage: 0 };
  }

  const whitePoint = Math.max(p005 + 14, Math.min(248, p75 - 6));
  const blackPoint = Math.max(0, Math.min(whitePoint - 12, p02 - 8));
  const invSpan = 1 / (whitePoint - blackPoint);
  const gamma = p02 > 165 ? 1.85 : p02 > 120 ? 1.35 : 1.05;

  const out = new Uint8Array(w * h);
  for (let i = 0; i < total; i++) {
    const t = Math.max(0, Math.min(1, (norm[i] - blackPoint) * invSpan));
    out[i] = Math.round(Math.pow(t, gamma) * 255);
  }

  // Strip residual tilted box lines and left-edge solid badges cleanly
  eraseBorderAndBadgeComponents(out, w, h);

  let inkPixels = 0;
  for (let i = 0; i < total; i++) {
    if (out[i] < 200) inkPixels++;
  }

  const inkCoverage = inkPixels / total;
  return {
    out,
    hasInk: inkCoverage > 0.0025,
    inkCoverage,
  };
}

function cropAndResampleGrayBand(
  enh: Uint8Array,
  cw: number,
  ch: number,
  bandMinY: number,
  bandMaxY: number,
  targetHeight: number,
  widthScale: number,
): PreprocessedNameImage | null {
  const inkThresh = 205;
  let minY = bandMaxY + 1;
  let maxY = bandMinY - 1;
  let minX = cw;
  let maxX = -1;
  let inkPixels = 0;

  for (let y = Math.max(0, bandMinY); y <= Math.min(ch - 1, bandMaxY); y++) {
    let rowHits = 0;
    const off = y * cw;
    for (let x = 0; x < cw; x++) {
      if (enh[off + x] < inkThresh) {
        rowHits++;
        inkPixels++;
      }
    }
    if (rowHits >= 2) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxY < minY || inkPixels < 8) return null;

  for (let x = 0; x < cw; x++) {
    let colHits = 0;
    for (let y = minY; y <= maxY; y++) {
      if (enh[y * cw + x] < inkThresh) colHits++;
    }
    if (colHits >= 1) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }

  if (maxX <= minX) return null;

  const inkW = maxX - minX + 1;
  const inkH = maxY - minY + 1;
  if (inkW < 6 || inkH < 4) return null;

  const padY = Math.max(3, Math.round(inkH * 0.14));
  const padX = Math.max(8, Math.round(inkH * 0.28));
  const outW = inkW + padX * 2;
  const outH = inkH + padY * 2;

  const padded = new Uint8Array(outW * outH);
  padded.fill(255);
  for (let y = 0; y < inkH; y++) {
    const srcOff = (minY + y) * cw + minX;
    padded.set(enh.subarray(srcOff, srcOff + inkW), (padY + y) * outW + padX);
  }

  const finalH = targetHeight;
  const finalW = Math.max(64, Math.min(960, Math.round((outW / outH) * finalH * widthScale)));

  const outRgba = new Uint8ClampedArray(finalW * finalH * 4);
  const scaleX = (outW - 1) / Math.max(1, finalW - 1);
  const scaleY = (outH - 1) / Math.max(1, finalH - 1);

  for (let y = 0; y < finalH; y++) {
    const sy = y * scaleY;
    const yA = Math.floor(sy);
    const yB = Math.min(outH - 1, yA + 1);
    const fy = sy - yA;
    const rowA = yA * outW;
    const rowB = yB * outW;
    for (let x = 0; x < finalW; x++) {
      const sx = x * scaleX;
      const xA = Math.floor(sx);
      const xB = Math.min(outW - 1, xA + 1);
      const fx = sx - xA;
      const top = padded[rowA + xA] * (1 - fx) + padded[rowA + xB] * fx;
      const bot = padded[rowB + xA] * (1 - fx) + padded[rowB + xB] * fx;
      const v = Math.max(0, Math.min(255, Math.round(top * (1 - fy) + bot * fy)));
      const o = (y * finalW + x) * 4;
      outRgba[o] = v;
      outRgba[o + 1] = v;
      outRgba[o + 2] = v;
      outRgba[o + 3] = 255;
    }
  }

  return {
    rgba: outRgba,
    width: finalW,
    height: finalH,
    hasInk: true,
    inkCoverage: inkPixels / Math.max(1, cw * (bandMaxY - bandMinY + 1)),
  };
}

/**
 * Detects whether a student wrote their name across 2 stacked horizontal lines inside the name box,
 * and returns a clean split row index if a genuine ink valley separates Line 1 and Line 2.
 */
function findTwoLineSplitRow(enh: Uint8Array, cw: number, minY: number, maxY: number): number {
  const inkH = maxY - minY + 1;
  if (inkH < 22) return -1;

  const inkThresh = 200;
  const rowCounts = new Float32Array(inkH);
  let totalInk = 0;
  for (let i = 0; i < inkH; i++) {
    const off = (minY + i) * cw;
    let c = 0;
    for (let x = 0; x < cw; x++) {
      if (enh[off + x] < inkThresh) c++;
    }
    rowCounts[i] = c;
    totalInk += c;
  }
  if (totalInk < 40) return -1;

  // Light 3-row smoothing to ignore 1px descender bridges
  const smooth = new Float32Array(inkH);
  for (let i = 0; i < inkH; i++) {
    const a = rowCounts[Math.max(0, i - 1)];
    const b = rowCounts[i];
    const c = rowCounts[Math.min(inkH - 1, i + 1)];
    smooth[i] = (a + 2 * b + c) / 4;
  }

  const startI = Math.floor(inkH * 0.28);
  const endI = Math.ceil(inkH * 0.74);

  let bestI = -1;
  let bestVal = Infinity;
  for (let i = startI; i <= endI; i++) {
    if (smooth[i] < bestVal) {
      bestVal = smooth[i];
      bestI = i;
    }
  }
  if (bestI < 0) return -1;

  let peakTop = 0;
  let topInk = 0;
  for (let i = 0; i < bestI; i++) {
    if (smooth[i] > peakTop) peakTop = smooth[i];
    topInk += rowCounts[i];
  }
  let peakBot = 0;
  let botInk = 0;
  for (let i = bestI + 1; i < inkH; i++) {
    if (smooth[i] > peakBot) peakBot = smooth[i];
    botInk += rowCounts[i];
  }

  const minPeak = Math.min(peakTop, peakBot);
  const topFrac = topInk / totalInk;
  const botFrac = botInk / totalInk;

  // Require both top & bottom bands to contain real writing separated by a deep horizontal valley
  if (
    minPeak >= 8 &&
    topFrac >= 0.22 &&
    botFrac >= 0.10 &&
    bestVal <= minPeak * 0.28
  ) {
    return minY + bestI;
  }
  return -1;
}

/**
 * Multi-line-aware preprocessing pipeline for PP-OCRv5 mobile recognition (`height = 48`).
 * Returns 1 image for single-line names, or 2 independently scaled 48px images when a student
 * wrote their long name across 2 stacked lines inside the box!
 */
export function preprocessNameLinesForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  targetHeight: number = 48,
  widthScale: number = 1.12,
): PreprocessedNameImage[] {
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
  }

  // 1. Clean inner box bounds (strips top/bottom/left/right printed borders + side badge)
  const { x0, y0, x1, y1 } = findInnerBoxBounds(gray, width, height);
  const cw = Math.max(8, x1 - x0 + 1);
  const ch = Math.max(8, y1 - y0 + 1);

  const cropped = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    const srcOff = (y0 + y) * width + x0;
    cropped.set(gray.subarray(srcOff, srcOff + cw), y * cw);
  }

  // 2. Illumination normalization + faint pencil stretch + connected-component border cleanup
  const { out: enh, hasInk } = enhanceHandwritingGray(cropped, cw, ch);
  if (!hasInk) {
    const empty = new Uint8ClampedArray(64 * targetHeight * 4);
    empty.fill(255);
    return [{ rgba: empty, width: 64, height: targetHeight, hasInk: false, inkCoverage: 0 }];
  }

  // 3. Find overall ink vertical extent
  const inkThresh = 205;
  let minY = ch;
  let maxY = -1;
  for (let y = 0; y < ch; y++) {
    let hits = 0;
    const off = y * cw;
    for (let x = 0; x < cw; x++) {
      if (enh[off + x] < inkThresh) hits++;
    }
    if (hits >= 2) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxY <= minY) {
    minY = 0;
    maxY = ch - 1;
  }

  // 4. Check for 2 stacked lines of handwriting inside the box
  const splitY = findTwoLineSplitRow(enh, cw, minY, maxY);
  if (splitY > minY + 5 && splitY < maxY - 5) {
    const line1 = cropAndResampleGrayBand(enh, cw, ch, minY, splitY, targetHeight, widthScale);
    const line2 = cropAndResampleGrayBand(enh, cw, ch, splitY + 1, maxY, targetHeight, widthScale);
    if (line1 && line2) {
      return [line1, line2];
    }
  }

  const single = cropAndResampleGrayBand(enh, cw, ch, minY, maxY, targetHeight, widthScale);
  if (single) return [single];

  const empty = new Uint8ClampedArray(64 * targetHeight * 4);
  empty.fill(255);
  return [{ rgba: empty, width: 64, height: targetHeight, hasInk: false, inkCoverage: 0 }];
}

/**
 * Full preprocessing pipeline targeting PP-OCRv5 mobile recognition (`height = 48`).
 * Kept for single-strip callers; delegates to `preprocessNameLinesForOcr`.
 */
export function preprocessNameCropForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  targetHeight: number = 48,
  widthScale: number = 1.12,
): PreprocessedNameImage {
  const lines = preprocessNameLinesForOcr(rgba, width, height, targetHeight, widthScale);
  return lines[0];
}
