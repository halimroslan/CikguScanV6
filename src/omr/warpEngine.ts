/**
 * Sharpness Gate, N-Point DLT Homography, CurveCheck, and Piecewise-Affine Triangle Mesh Warp
 * Direct port of:
 *   - SheetReader::getSharpness2023 & isSharpnessGood
 *   - SheetReader::homographyTransform (6-point normalized DLT)
 *   - SheetReader::CurveCheck & isCurveRectGood
 *   - SheetReader::matTransformToFiducials & ImgWarp::warpMatToPoints
 */

import { findExactSquare, Point2D, Rect2D } from "./squareFinder";

/**
 * Exact port of SheetReader::getSharpness2023:
 * Computes variance (stddev^2) of OpenCV 3x3 Laplacian on the square min(w,h) crop.
 */
export function computeSharpness2023(gray: Uint8Array, w: number, h: number): number {
  if (w < 10 || h < 10) return 0;
  const side = Math.min(w, h);
  // Center square crop (or top-left square crop matching native Rect(0,0,side,side), stride by 2 for 60fps speed on large frames)
  const stride = side > 400 ? 2 : 1;
  let count = 0;
  let sum = 0;
  let sumSq = 0;

  // OpenCV Laplacian(ksize=3): [[2, 0, 2], [0, -8, 0], [2, 0, 2]]
  for (let y = 1; y < side - 1; y += stride) {
    const rPrev = (y - 1) * w;
    const rCurr = y * w;
    const rNext = (y + 1) * w;
    for (let x = 1; x < side - 1; x += stride) {
      const lap =
        2 * gray[rPrev + x - 1] +
        2 * gray[rPrev + x + 1] -
        8 * gray[rCurr + x] +
        2 * gray[rNext + x - 1] +
        2 * gray[rNext + x + 1];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return variance;
}

/**
 * Adaptive rolling sharpness tracker matching SheetReader::isSharpnessGood:
 * Adapts to camera sensor sharpness characteristics while rejecting motion-blurred frames.
 */
export class SharpnessTracker {
  private targetThreshold = 100.0;
  private floorThreshold = 35.0;
  private startTimeMs = 0;
  private recentScores: number[] = [];

  reset(): void {
    this.startTimeMs = 0;
    this.recentScores = [];
  }

  isGood(sharpness: number, nowMs = Date.now()): boolean {
    if (sharpness < this.floorThreshold) return false;
    if (this.startTimeMs === 0) {
      this.startTimeMs = nowMs;
      this.recentScores = [];
    }
    this.recentScores.push(sharpness);

    if (sharpness > this.targetThreshold) {
      // Smoothly lift baseline toward observed peak (native: += 0.25 * (s - thresh))
      this.targetThreshold += 0.25 * (sharpness - this.targetThreshold);
      this.recentScores = [];
      return true;
    }
    if (sharpness >= this.targetThreshold * 0.9) {
      this.recentScores = [];
      return true;
    }
    // If after 0.5s and >= 10 frames camera cannot reach initial threshold, adapt downward to 95% of observed max
    if (this.recentScores.length >= 10 && (nowMs - this.startTimeMs) / 1000.0 > 0.5) {
      let mx = 0;
      for (const v of this.recentScores) if (v > mx) mx = v;
      this.targetThreshold = Math.max(this.floorThreshold, mx * 0.95);
    }
    return false;
  }
}

/** Solve linear system A * x = b using Gaussian elimination with partial pivoting */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    let maxVal = Math.abs(M[i][i]);
    for (let r = i + 1; r < n; r++) {
      const v = Math.abs(M[r][i]);
      if (v > maxVal) {
        maxVal = v;
        maxRow = r;
      }
    }
    if (maxVal < 1e-12) return null;
    if (maxRow !== i) {
      const tmp = M[i];
      M[i] = M[maxRow];
      M[maxRow] = tmp;
    }
    const pivot = M[i][i];
    for (let c = i; c <= n; c++) M[i][c] /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = M[r][i];
      if (f === 0) continue;
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  return M.map((row) => row[n]);
}

function normalizePoints(pts: Point2D[]): { norm: Point2D[]; T: number[] } {
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p.x;
    my += p.y;
  }
  mx /= pts.length;
  my /= pts.length;

  let meanDist = 0;
  for (const p of pts) {
    meanDist += Math.hypot(p.x - mx, p.y - my);
  }
  meanDist /= pts.length;
  const scale = meanDist > 1e-9 ? Math.SQRT2 / meanDist : 1.0;

  const norm = pts.map((p) => ({
    x: (p.x - mx) * scale,
    y: (p.y - my) * scale,
  }));
  // T = [scale, 0, -scale*mx; 0, scale, -scale*my; 0, 0, 1]
  const T = [scale, 0, -scale * mx, 0, scale, -scale * my, 0, 0, 1];
  return { norm, T };
}

function matMul3x3(A: number[], B: number[]): number[] {
  const C = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      C[r * 3 + c] =
        A[r * 3 + 0] * B[0 * 3 + c] +
        A[r * 3 + 1] * B[1 * 3 + c] +
        A[r * 3 + 2] * B[2 * 3 + c];
    }
  }
  return C;
}

export function invert3x3(m: number[]): number[] | null {
  const a = m[0], b = m[1], c = m[2];
  const d = m[3], e = m[4], f = m[5];
  const g = m[6], h = m[7], i = m[8];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  return [
    (e * i - f * h) * invDet,
    (c * h - b * i) * invDet,
    (b * f - c * e) * invDet,
    (f * g - d * i) * invDet,
    (a * i - c * g) * invDet,
    (c * d - a * f) * invDet,
    (d * h - e * g) * invDet,
    (b * g - a * h) * invDet,
    (a * e - b * d) * invDet,
  ];
}

/**
 * Computes 3x3 Homography H mapping src -> dst for N >= 4 point correspondences
 * using Hartley-normalized Least-Squares DLT (supports all 6 fiducials!).
 */
export function computeHomographyDLT(src: Point2D[], dst: Point2D[]): number[] | null {
  const n = Math.min(src.length, dst.length);
  if (n < 4) return null;

  const { norm: sNorm, T: Ts } = normalizePoints(src.slice(0, n));
  const { norm: dNorm, T: Td } = normalizePoints(dst.slice(0, n));

  // Build normal equations (A^T A) h = A^T b with h[8] = 1
  const ATA: number[][] = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
  const ATb: number[] = new Array<number>(8).fill(0);

  for (let i = 0; i < n; i++) {
    const sx = sNorm[i].x;
    const sy = sNorm[i].y;
    const dx = dNorm[i].x;
    const dy = dNorm[i].y;

    const r1 = [sx, sy, 1, 0, 0, 0, -sx * dx, -sy * dx];
    const r2 = [0, 0, 0, sx, sy, 1, -sx * dy, -sy * dy];

    for (let r = 0; r < 8; r++) {
      ATb[r] += r1[r] * dx + r2[r] * dy;
      for (let c = 0; c < 8; c++) {
        ATA[r][c] += r1[r] * r1[c] + r2[r] * r2[c];
      }
    }
  }

  const h8 = solveLinearSystem(ATA, ATb);
  if (!h8) return null;
  const Hnorm = [h8[0], h8[1], h8[2], h8[3], h8[4], h8[5], h8[6], h8[7], 1];

  const TdInv = invert3x3(Td);
  if (!TdInv) return null;
  const H = matMul3x3(TdInv, matMul3x3(Hnorm, Ts));
  const norm = H[8];
  if (Math.abs(norm) < 1e-12) return null;
  return H.map((v) => v / norm);
}

export function applyHomography(H: number[], x: number, y: number): Point2D {
  const w = H[6] * x + H[7] * y + H[8];
  return {
    x: (H[0] * x + H[1] * y + H[2]) / w,
    y: (H[3] * x + H[4] * y + H[5]) / w,
  };
}

/**
 * Bilinear perspective warp of a grayscale image.
 * H_dstToSrc maps each output pixel (dx, dy) -> source pixel (sx, sy).
 */
export function warpPerspectiveGray(
  src: Uint8Array,
  sw: number,
  sh: number,
  H_dstToSrc: number[],
  dw: number,
  dh: number,
  borderValue = 255,
): Uint8Array {
  const dst = new Uint8Array(dw * dh);
  const h0 = H_dstToSrc[0], h1 = H_dstToSrc[1], h2 = H_dstToSrc[2];
  const h3 = H_dstToSrc[3], h4 = H_dstToSrc[4], h5 = H_dstToSrc[5];
  const h6 = H_dstToSrc[6], h7 = H_dstToSrc[7], h8 = H_dstToSrc[8];

  const maxX = sw - 1;
  const maxY = sh - 1;

  for (let y = 0; y < dh; y++) {
    const rowOff = y * dw;
    let numX = h1 * y + h2;
    let numY = h4 * y + h5;
    let den = h7 * y + h8;

    for (let x = 0; x < dw; x++) {
      const invW = 1 / den;
      const sx = numX * invW;
      const sy = numY * invW;

      numX += h0;
      numY += h3;
      den += h6;

      if (sx < 0 || sy < 0 || sx >= maxX || sy >= maxY) {
        dst[rowOff + x] = borderValue;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;

      const idx00 = y0 * sw + x0;
      const idx10 = idx00 + sw;
      const v00 = src[idx00];
      const v01 = src[idx00 + 1];
      const v10 = src[idx10];
      const v11 = src[idx10 + 1];

      const top = v00 + fx * (v01 - v00);
      const bot = v10 + fx * (v11 - v10);
      dst[rowOff + x] = (top + fy * (bot - top) + 0.5) | 0;
    }
  }
  return dst;
}

/**
 * Bilinear perspective warp of an RGBA buffer (for crisp debug visualization & name crop).
 */
export function warpPerspectiveRgba(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  H_dstToSrc: number[],
  dw: number,
  dh: number,
): Uint8ClampedArray {
  const dst = new Uint8ClampedArray(dw * dh * 4);
  const h0 = H_dstToSrc[0], h1 = H_dstToSrc[1], h2 = H_dstToSrc[2];
  const h3 = H_dstToSrc[3], h4 = H_dstToSrc[4], h5 = H_dstToSrc[5];
  const h6 = H_dstToSrc[6], h7 = H_dstToSrc[7], h8 = H_dstToSrc[8];
  const maxX = sw - 1;
  const maxY = sh - 1;

  for (let y = 0; y < dh; y++) {
    let numX = h1 * y + h2;
    let numY = h4 * y + h5;
    let den = h7 * y + h8;
    const dstRow = y * dw * 4;

    for (let x = 0; x < dw; x++) {
      const invW = 1 / den;
      const sx = numX * invW;
      const sy = numY * invW;
      numX += h0;
      numY += h3;
      den += h6;

      const di = dstRow + x * 4;
      if (sx < 0 || sy < 0 || sx >= maxX || sy >= maxY) {
        dst[di] = 255;
        dst[di + 1] = 255;
        dst[di + 2] = 255;
        dst[di + 3] = 255;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const o00 = (y0 * sw + x0) * 4;
      const o01 = o00 + 4;
      const o10 = o00 + sw * 4;
      const o11 = o10 + 4;

      for (let c = 0; c < 3; c++) {
        const top = src[o00 + c] + fx * (src[o01 + c] - src[o00 + c]);
        const bot = src[o10 + c] + fx * (src[o11 + c] - src[o10 + c]);
        dst[di + c] = (top + fy * (bot - top) + 0.5) | 0;
      }
      dst[di + 3] = 255;
    }
  }
  return dst;
}

/** Exact port of SheetReader::GetAreaAvg (circular disk average around pt with radius r) */
export function getCircularAreaAvg(gray: Uint8Array, w: number, h: number, cx: number, cy: number, radius: number): number {
  const rInt = Math.max(1, Math.round(radius));
  const rSq = rInt * rInt;
  const x0 = Math.max(0, Math.round(cx) - rInt);
  const y0 = Math.max(0, Math.round(cy) - rInt);
  const x1 = Math.min(w - 1, Math.round(cx) + rInt);
  const y1 = Math.min(h - 1, Math.round(cy) + rInt);
  const rcx = Math.round(cx);
  const rcy = Math.round(cy);

  let sum = 0;
  let cnt = 0;
  for (let y = y0; y <= y1; y++) {
    const dy = y - rcy;
    const dy2 = dy * dy;
    const rowOff = y * w;
    for (let x = x0; x <= x1; x++) {
      const dx = x - rcx;
      if (dx * dx + dy2 <= rSq) {
        sum += gray[rowOff + x];
        cnt++;
      }
    }
  }
  return cnt > 0 ? sum / cnt : 255;
}

/**
 * Exact port of SheetReader::CurveCheck:
 * Verifies each fiducial has a high surround-to-center contrast ratio (> 1.15).
 */
export function checkSheetCurve(
  warpedGray: Uint8Array,
  w: number,
  h: number,
  nominalFiducials: Rect2D[],
  allowedFailures = 1,
): { passed: boolean; failures: number; refinedCenters: (Point2D | null)[] } {
  let failures = 0;
  const refinedCenters: (Point2D | null)[] = [];

  for (const rect of nominalFiducials) {
    const found = findExactSquare(warpedGray, w, h, rect, 1.0);
    if (found) {
      refinedCenters.push(found.center);
    } else {
      refinedCenters.push(null);
    }

    const cx = rect.x + rect.width * 0.5;
    const cy = rect.y + rect.height * 0.5;
    const innerAvg = getCircularAreaAvg(warpedGray, w, h, cx, cy, rect.width * 0.5);
    const outerAvg = getCircularAreaAvg(warpedGray, w, h, cx, cy, rect.width * 1.5);
    const ratio = innerAvg > 1e-6 ? outerAvg / innerAvg : 10.0;
    if (ratio <= 1.15) {
      failures++;
    }
  }

  return { passed: failures <= allowedFailures, failures, refinedCenters };
}

interface Affine2D {
  a: number; b: number; tx: number;
  c: number; d: number; ty: number;
}

/** Compute 2D affine transform mapping destination triangle (d0,d1,d2) -> source triangle (s0,s1,s2) */
function computeTriangleAffine(d0: Point2D, d1: Point2D, d2: Point2D, s0: Point2D, s1: Point2D, s2: Point2D): Affine2D | null {
  const det = (d0.x - d2.x) * (d1.y - d2.y) - (d1.x - d2.x) * (d0.y - d2.y);
  if (Math.abs(det) < 1e-9) return null;
  const invDet = 1 / det;

  const a = ((s0.x - s2.x) * (d1.y - d2.y) - (s1.x - s2.x) * (d0.y - d2.y)) * invDet;
  const b = ((d0.x - d2.x) * (s1.x - s2.x) - (d1.x - d2.x) * (s0.x - s2.x)) * invDet;
  const tx = s2.x - a * d2.x - b * d2.y;

  const c = ((s0.y - s2.y) * (d1.y - d2.y) - (s1.y - s2.y) * (d0.y - d2.y)) * invDet;
  const d = ((d0.x - d2.x) * (s1.y - s2.y) - (d1.x - d2.x) * (s0.y - s2.y)) * invDet;
  const ty = s2.y - c * d2.x - d * d2.y;

  return { a, b, tx, c, d, ty };
}

/**
 * Exact port of SheetReader::matTransformToFiducials + ImgWarp::warpMatToPoints:
 * Given 6 fiducial squares [TL, ML, BL, TR, MR, BR] in canonical space, re-detects
 * their exact actual positions on the post-homography image and applies a piecewise-affine
 * triangle mesh warp across the 6 fiducials (plus outer margin triangles) to remove
 * paper curvature / bending / local distortion down to sub-pixel precision.
 */
export function refineWithPiecewiseTriangleWarp(
  warpedGray: Uint8Array,
  w: number,
  h: number,
  nominalFiducials: Rect2D[], // Order: [TL, ML, BL, TR, MR, BR]
): { gray: Uint8Array; refinedCount: number; maxDisplacement: number } {
  if (nominalFiducials.length !== 6) {
    return { gray: warpedGray, refinedCount: 0, maxDisplacement: 0 };
  }

  const dstPts: Point2D[] = [];
  const srcPts: Point2D[] = [];
  let refinedCount = 0;
  let maxDisplacement = 0;

  for (let i = 0; i < 6; i++) {
    const nom = nominalFiducials[i];
    const nomCenter = { x: nom.x + nom.width * 0.5, y: nom.y + nom.height * 0.5 };
    dstPts.push(nomCenter);
    const found = findExactSquare(warpedGray, w, h, nom, 1.0);
    if (found) {
      const disp = Math.hypot(found.center.x - nomCenter.x, found.center.y - nomCenter.y);
      // Guard against outlier false jumps (> 2x marker width)
      if (disp < nom.width * 2.0) {
        srcPts.push(found.center);
        refinedCount++;
        if (disp > maxDisplacement) maxDisplacement = disp;
      } else {
        srcPts.push(nomCenter);
      }
    } else {
      srcPts.push(nomCenter);
    }
  }

  // If displacement is negligible (< 0.4 px) or fewer than 4 markers refined, keep current warp
  if (refinedCount < 4 || maxDisplacement < 0.4) {
    return { gray: warpedGray, refinedCount, maxDisplacement };
  }

  // Build 10-point mesh: 6 fiducials + 4 image corners (extrapolated by nearest fiducial delta)
  // Indices:
  // 0: TL, 1: ML, 2: BL, 3: TR, 4: MR, 5: BR
  // 6: ImgTL(0,0), 7: ImgTR(w-1,0), 8: ImgBL(0,h-1), 9: ImgBR(w-1,h-1)
  const deltas = dstPts.map((d, i) => ({ x: srcPts[i].x - d.x, y: srcPts[i].y - d.y }));
  const fullDst: Point2D[] = [
    ...dstPts,
    { x: 0, y: 0 },
    { x: w - 1, y: 0 },
    { x: 0, y: h - 1 },
    { x: w - 1, y: h - 1 },
  ];
  const fullSrc: Point2D[] = [
    ...srcPts,
    { x: deltas[0].x, y: deltas[0].y },
    { x: w - 1 + deltas[3].x, y: deltas[3].y },
    { x: deltas[2].x, y: h - 1 + deltas[2].y },
    { x: w - 1 + deltas[5].x, y: h - 1 + deltas[5].y },
  ];

  // Exact triangulation covering the entire image with zero gaps
  const triangles: [number, number, number][] = [
    // Interior sheet (4 Delaunay triangles across the 6 fiducials)
    [0, 3, 1], // TL, TR, ML
    [3, 4, 1], // TR, MR, ML
    [1, 4, 2], // ML, MR, BL
    [4, 5, 2], // MR, BR, BL
    // Top border
    [6, 7, 0],
    [7, 3, 0],
    // Bottom border
    [2, 5, 8],
    [5, 9, 8],
    // Left border
    [6, 0, 1],
    [6, 1, 8],
    [1, 2, 8],
    // Right border
    [7, 4, 3],
    [7, 9, 4],
    [4, 9, 5],
  ];

  const out = new Uint8Array(warpedGray);
  const maxX = w - 1;
  const maxY = h - 1;

  for (const [i0, i1, i2] of triangles) {
    const d0 = fullDst[i0], d1 = fullDst[i1], d2 = fullDst[i2];
    const s0 = fullSrc[i0], s1 = fullSrc[i1], s2 = fullSrc[i2];
    const aff = computeTriangleAffine(d0, d1, d2, s0, s1, s2);
    if (!aff) continue;

    const minX = Math.max(0, Math.floor(Math.min(d0.x, d1.x, d2.x)));
    const maxBx = Math.min(w - 1, Math.ceil(Math.max(d0.x, d1.x, d2.x)));
    const minY = Math.max(0, Math.floor(Math.min(d0.y, d1.y, d2.y)));
    const maxBy = Math.min(h - 1, Math.ceil(Math.max(d0.y, d1.y, d2.y)));

    const denom = (d1.y - d2.y) * (d0.x - d2.x) + (d2.x - d1.x) * (d0.y - d2.y);
    if (Math.abs(denom) < 1e-9) continue;
    const invDenom = 1 / denom;

    for (let y = minY; y <= maxBy; y++) {
      const rowOff = y * w;
      for (let x = minX; x <= maxBx; x++) {
        const w0 = ((d1.y - d2.y) * (x - d2.x) + (d2.x - d1.x) * (y - d2.y)) * invDenom;
        const w1 = ((d2.y - d0.y) * (x - d2.x) + (d0.x - d2.x) * (y - d2.y)) * invDenom;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;

        const sx = aff.a * x + aff.b * y + aff.tx;
        const sy = aff.c * x + aff.d * y + aff.ty;
        if (sx < 0 || sy < 0 || sx >= maxX || sy >= maxY) continue;

        const x0 = sx | 0;
        const y0 = sy | 0;
        const fx = sx - x0;
        const fy = sy - y0;
        const idx00 = y0 * w + x0;
        const idx10 = idx00 + w;
        const v00 = warpedGray[idx00];
        const v01 = warpedGray[idx00 + 1];
        const v10 = warpedGray[idx10];
        const v11 = warpedGray[idx10 + 1];
        const top = v00 + fx * (v01 - v00);
        const bot = v10 + fx * (v11 - v10);
        out[rowOff + x] = (top + fy * (bot - top) + 0.5) | 0;
      }
    }
  }

  return { gray: out, refinedCount, maxDisplacement };
}
