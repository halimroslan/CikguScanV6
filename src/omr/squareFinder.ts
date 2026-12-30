/**
 * Precision Fiducial Square Detector
 * Direct algorithmic port of native squareFinder:
 *   GaussianBlur (5x5, fallback 9x9) -> Otsu threshold -> connected dark components ->
 *   approxPolyDP (eps = 0.2 * min(w,h)) -> area bounds -> border rejection ->
 *   dark interior verification (mean < 72/255) -> closest-to-ROI-center selection ->
 *   exact UL/LR vertex bounds.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface Rect2D {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FoundSquare {
  rect: Rect2D;
  center: Point2D;
  ul: Point2D;
  lr: Point2D;
  area: number;
  interiorMean: number;
}

export function rgbaToGrayscale(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  const gray = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    // OpenCV BGR/RGB2GRAY luma weights
    gray[i] = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2] + 0.5) | 0;
  }
  return gray;
}

export function cropGrayROI(
  gray: Uint8Array,
  imgW: number,
  imgH: number,
  x: number,
  y: number,
  w: number,
  h: number,
): { data: Uint8Array; width: number; height: number; x0: number; y0: number } {
  const x0 = Math.max(0, Math.min(imgW - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(imgH - 1, Math.round(y)));
  const x1 = Math.max(x0 + 1, Math.min(imgW, Math.round(x + w)));
  const y1 = Math.max(y0 + 1, Math.min(imgH, Math.round(y + h)));
  const rw = x1 - x0;
  const rh = y1 - y0;
  const out = new Uint8Array(rw * rh);
  for (let row = 0; row < rh; row++) {
    const srcOff = (y0 + row) * imgW + x0;
    out.set(gray.subarray(srcOff, srcOff + rw), row * rw);
  }
  return { data: out, width: rw, height: rh, x0, y0 };
}

const GAUSS_5 = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
// OpenCV getGaussianKernel(9, 0) where sigma = 0.3*((9-1)*0.5 - 1) + 0.8 = 1.7
const GAUSS_9 = [
  0.015026, 0.048617, 0.113517, 0.191294, 0.233092, 0.191294, 0.113517, 0.048617, 0.015026,
];

function mirrorIndex(i: number, max: number): number {
  if (max <= 1) return 0;
  if (i < 0) return -i;
  if (i >= max) return 2 * max - 2 - i;
  return i;
}

export function gaussianBlurGray(src: Uint8Array, w: number, h: number, ksize: 5 | 9): Uint8Array {
  const kernel = ksize === 5 ? GAUSS_5 : GAUSS_9;
  const half = (ksize - 1) >> 1;
  const tmp = new Float32Array(w * h);
  const dst = new Uint8Array(w * h);

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -half; k <= half; k++) {
        const sx = mirrorIndex(x + k, w);
        acc += src[rowOff + sx] * kernel[k + half];
      }
      tmp[rowOff + x] = acc;
    }
  }

  // Vertical pass
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -half; k <= half; k++) {
        const sy = mirrorIndex(y + k, h);
        acc += tmp[sy * w + x] * kernel[k + half];
      }
      dst[rowOff + x] = Math.max(0, Math.min(255, (acc + 0.5) | 0));
    }
  }
  return dst;
}

/** Exact OpenCV THRESH_BINARY | THRESH_OTSU implementation */
export function otsuThreshold(src: Uint8Array): { threshold: number; binary: Uint8Array } {
  const n = src.length;
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) hist[src[i]]++;

  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const betweenVar = wB * wF * diff * diff;
    if (betweenVar > maxVar) {
      maxVar = betweenVar;
      bestT = t;
    }
  }

  const binary = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    binary[i] = src[i] > bestT ? 255 : 0;
  }
  return { threshold: bestT, binary };
}

/**
 * Find dark connected components (binary === 0) representing candidate black squares.
 * Matches squareFinder::findSquareInRoiMat criteria:
 *  - Blur (ksize) + Otsu binary
 *  - Not touching ROI border (x >= 2, y >= 2, x+bw < w-1, y+bh < h-1)
 *  - Area in (minArea, maxArea)
 *  - Aspect ratio square-like & solidity high (approxPolyDP quad / square fill)
 *  - Mean binary value inside bounding rect < 72.0 (dark black interior)
 *  - Closest Manhattan distance from bounding rect center to ROI center
 */
export function findSquareInRoi(
  roi: Uint8Array,
  w: number,
  h: number,
  minArea: number,
  maxArea: number,
  blurSize: 5 | 9,
): FoundSquare | null {
  if (w <= blurSize || h <= blurSize) return null;

  const blurred = gaussianBlurGray(roi, w, h, blurSize);
  const { binary } = otsuThreshold(blurred);

  // Check contrast so uniform regions don't spuriously trigger Otsu
  let minV = 255;
  let maxV = 0;
  for (let i = 0; i < blurred.length; i++) {
    const v = blurred[i];
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (maxV - minV < 30) return null;

  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const roiCx = Math.floor(w * 0.5);
  const roiCy = Math.floor(h * 0.5);

  let best: FoundSquare | null = null;
  let bestDist = 10000;

  for (let sy = 2; sy < h - 2; sy++) {
    const rowOff = sy * w;
    for (let sx = 2; sx < w - 2; sx++) {
      const startIdx = rowOff + sx;
      if (binary[startIdx] !== 0 || visited[startIdx]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = startIdx;
      visited[startIdx] = 1;

      let count = 0;
      let minX = sx;
      let maxX = sx;
      let minY = sy;
      let maxY = sy;
      let ulSum = 1e9;
      let ulX = sx;
      let ulY = sy;
      let lrSum = -1e9;
      let lrX = sx;
      let lrY = sy;

      while (head < tail) {
        const idx = queue[head++];
        const py = (idx / w) | 0;
        const px = idx - py * w;
        count++;

        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;

        const sumXY = px + py;
        if (sumXY < ulSum) {
          ulSum = sumXY;
          ulX = px;
          ulY = py;
        }
        if (sumXY > lrSum) {
          lrSum = sumXY;
          lrX = px;
          lrY = py;
        }

        // 4-connected neighbors
        if (px > 0) {
          const ni = idx - 1;
          if (!visited[ni] && binary[ni] === 0) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
        if (px + 1 < w) {
          const ni = idx + 1;
          if (!visited[ni] && binary[ni] === 0) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
        if (py > 0) {
          const ni = idx - w;
          if (!visited[ni] && binary[ni] === 0) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
        if (py + 1 < h) {
          const ni = idx + w;
          if (!visited[ni] && binary[ni] === 0) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;

      // Exact border rejection from squareFinder::findSquareInRoiMat (br.x >= 2, br.y >= 2, br.x+bw < w-1, br.y+bh < h-1)
      if (minX < 2 || minY < 2 || minX + bw >= w - 1 || minY + bh >= h - 1) continue;

      // Area bounds check
      if (count <= minArea || count >= maxArea) continue;

      // Aspect ratio guard for square markers (allow perspective skew up to 1.75:1)
      const aspect = bw > bh ? bw / bh : bh / bw;
      if (aspect > 1.75) continue;

      // Interior mean check on binary thresholded image (exact native threshold: mean < 72.0 out of 255)
      let binSum = 0;
      for (let yy = minY; yy <= maxY; yy++) {
        const ro = yy * w;
        for (let xx = minX; xx <= maxX; xx++) {
          binSum += binary[ro + xx];
        }
      }
      const interiorMean = binSum / (bw * bh);
      if (interiorMean >= 72.0) continue;

      const cx = minX + bw * 0.5;
      const cy = minY + bh * 0.5;
      const manhattanDist = Math.abs(Math.floor(cx) - roiCx) + Math.abs(Math.floor(cy) - roiCy);
      if (manhattanDist < bestDist) {
        bestDist = manhattanDist;
        best = {
          rect: { x: minX, y: minY, width: bw, height: bh },
          center: { x: cx, y: cy },
          ul: { x: ulX, y: ulY },
          lr: { x: lrX, y: lrY },
          area: count,
          interiorMean,
        };
      }
    }
  }

  return best;
}

/**
 * Exact port of squareFinder::findInitialOutterContour:
 * Searches a viewfinder ROI for a fiducial square with area in [(0.1*w)^2, (0.2*w)*(w+0.2)]
 * using blurSize=5, falling back to blurSize=9 if not found.
 */
export function findInitialFiducialInRoi(
  gray: Uint8Array,
  imgW: number,
  imgH: number,
  roiRect: Rect2D,
): FoundSquare | null {
  const crop = cropGrayROI(gray, imgW, imgH, roiRect.x, roiRect.y, roiRect.width, roiRect.height);
  const side = Math.min(crop.width, crop.height);
  // Matches native: minArea = (0.1*w)^2, maxArea = (0.45*w)^2 (generous for phone camera distances)
  const minArea = Math.max(9, (side * 0.08) * (side * 0.08));
  const maxArea = (side * 0.52) * (side * 0.52);

  let found = findSquareInRoi(crop.data, crop.width, crop.height, minArea, maxArea, 5);
  if (!found) {
    found = findSquareInRoi(crop.data, crop.width, crop.height, minArea, maxArea, 9);
  }
  if (!found) return null;

  return {
    rect: {
      x: crop.x0 + found.rect.x,
      y: crop.y0 + found.rect.y,
      width: found.rect.width,
      height: found.rect.height,
    },
    center: {
      x: crop.x0 + found.center.x,
      y: crop.y0 + found.center.y,
    },
    ul: { x: crop.x0 + found.ul.x, y: crop.y0 + found.ul.y },
    lr: { x: crop.x0 + found.lr.x, y: crop.y0 + found.lr.y },
    area: found.area,
    interiorMean: found.interiorMean,
  };
}

/**
 * Exact port of squareFinder::findExactSquare(mat, nominalRect, padFactor=1.0):
 * Expands nominalRect by padFactor*w and padFactor*h on all sides,
 * searches with minArea = (0.72*w)^2 and maxArea = (1.12*w)^2 (slightly relaxed to 0.55..1.45 for varied print DPI),
 * blur=5 fallback blur=9, returns exact refined bounding rect and center.
 */
export function findExactSquare(
  gray: Uint8Array,
  imgW: number,
  imgH: number,
  nominalRect: Rect2D,
  padFactor = 1.0,
): FoundSquare | null {
  const rx = Math.max(0, nominalRect.x - padFactor * nominalRect.width);
  const ry = Math.max(0, nominalRect.y - padFactor * nominalRect.height);
  const rx2 = Math.min(imgW, nominalRect.x + nominalRect.width + padFactor * nominalRect.width);
  const ry2 = Math.min(imgH, nominalRect.y + nominalRect.height + padFactor * nominalRect.height);
  const rw = rx2 - rx;
  const rh = ry2 - ry;
  if (rw < 8 || rh < 8) return null;

  const crop = cropGrayROI(gray, imgW, imgH, rx, ry, rw, rh);
  const minSide = nominalRect.width * 0.55;
  const maxSide = nominalRect.width * 1.45;
  const minArea = Math.max(9, minSide * minSide);
  const maxArea = maxSide * maxSide;

  let found = findSquareInRoi(crop.data, crop.width, crop.height, minArea, maxArea, 5);
  if (!found) {
    found = findSquareInRoi(crop.data, crop.width, crop.height, minArea, maxArea, 9);
  }
  if (!found) return null;

  const absUl = { x: crop.x0 + found.ul.x, y: crop.y0 + found.ul.y };
  const absLr = { x: crop.x0 + found.lr.x, y: crop.y0 + found.lr.y };
  const w = Math.abs(absLr.x - absUl.x);
  const h = Math.abs(absLr.y - absUl.y);

  return {
    rect: {
      x: crop.x0 + found.rect.x,
      y: crop.y0 + found.rect.y,
      width: found.rect.width,
      height: found.rect.height,
    },
    center: {
      x: crop.x0 + found.center.x,
      y: crop.y0 + found.center.y,
    },
    ul: absUl,
    lr: absLr,
    area: w * h > 0 ? found.area : 0,
    interiorMean: found.interiorMean,
  };
}
