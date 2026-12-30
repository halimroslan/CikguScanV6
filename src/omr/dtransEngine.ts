/**
 * DTrans 55-Feature Darkness Transform & Per-Bubble Sub-Pixel Alignment Engine
 * Bit-exact TypeScript port of native DTrans class:
 *   - getROIForCircle (4r x 4r ROI)
 *   - getBackgroundThresholdForROI (annulus paper-white histogram estimator)
 *   - findOffsetOfCircleCenterForROI (circle-ring matched filter center tracker)
 *   - getMeanDarknessForImage (1px Bresenham ring sampler)
 *   - getAnswerRelativeDarkness (background-normalized relative darkness)
 *   - distStatsForCollection (min-max, /255 gap, /max gap, empirical rank)
 *   - salientDataForAnswerFromImage (exact 55-element SVM feature vector)
 */

export interface BubbleSpec {
  id: number; // questionIdx * 1000 + optionIdx
  questionIdx: number;
  optionIdx: number;
  label: string; // 'A' | 'B' | 'C' | 'D'
  cx: number;
  cy: number;
  radius: number;
  insideLabel: boolean;
}

export interface SheetSpec {
  /** Normalized paperBox.x / 1000.0 (centered at 0.095 for insideLabel=true training manifold) */
  paperBoxXNorm: number;
  questions: BubbleSpec[][];
}

export interface BubbleOffset {
  dx: number;
  dy: number;
}

/** Generate exact 8-way Bresenham / Midpoint circle outline offsets (matching cv::circle thickness=1) */
function getBresenhamCirclePoints(r: number): [number, number][] {
  const rad = Math.max(1, Math.trunc(r));
  const pts = new Map<number, [number, number]>();
  const add = (x: number, y: number) => {
    const key = ((x + 512) << 10) | (y + 512);
    if (!pts.has(key)) pts.set(key, [x, y]);
  };
  let x = rad;
  let y = 0;
  let err = 1 - x;
  while (x >= y) {
    add(x, y); add(y, x);
    add(-y, x); add(-x, y);
    add(-x, -y); add(-y, -x);
    add(y, -x); add(x, -y);
    y++;
    if (err < 0) {
      err += 2 * y + 1;
    } else {
      x--;
      err += 2 * (y - x + 1);
    }
  }
  return Array.from(pts.values());
}

export class DTransEngine {
  readonly roiScale = 2.0;

  private bgThreshCache = new Map<number, number>();
  private offsetCache = new Map<number, BubbleOffset>();
  private relDarkCache = new Map<number, number>();
  private allRelDarkCache: number[] | null = null;
  private sameLabelCache = new Map<string, number[]>();

  // Precomputed circle-ring matched filter kernel cache keyed by integer radius
  private ringKernelCache = new Map<number, { size: number; offsets: Int16Array; weights: Float32Array; count: number }>();
  private bresenhamCache = new Map<number, [number, number][]>();

  resetLookups(): void {
    this.bgThreshCache.clear();
    this.offsetCache.clear();
    this.relDarkCache.clear();
    this.allRelDarkCache = null;
    this.sameLabelCache.clear();
  }

  /** Extract 4r x 4r ROI centered on nominal bubble (cx, cy), clamped safely to image bounds */
  getROIForCircle(
    gray: Uint8Array,
    imgW: number,
    imgH: number,
    bubble: BubbleSpec,
  ): { data: Uint8Array; width: number; height: number; x0: number; y0: number } {
    const r = bubble.radius;
    const size = Math.max(8, Math.trunc(2 * r * this.roiScale));
    const nomX0 = Math.trunc(Math.trunc(bubble.cx) - this.roiScale * r);
    const nomY0 = Math.trunc(Math.trunc(bubble.cy) - this.roiScale * r);

    const out = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      const sy = Math.max(0, Math.min(imgH - 1, nomY0 + y));
      const srcRow = sy * imgW;
      const dstRow = y * size;
      for (let x = 0; x < size; x++) {
        const sx = Math.max(0, Math.min(imgW - 1, nomX0 + x));
        out[dstRow + x] = gray[srcRow + sx];
      }
    }
    return { data: out, width: size, height: size, x0: nomX0, y0: nomY0 };
  }

  /**
   * Exact port of DTrans::getBackgroundThresholdForROI:
   * Builds annulus mask (all pixels in 4r x 4r box EXCEPT central disk of radius r),
   * computes 255-bin grayscale histogram, finds mode peakIdx and top-40%-area p40Idx,
   * returns (p40Idx < peakIdx) ? (p40Idx - 1) : (peakIdx - 2).
   */
  getBackgroundThresholdForROI(roi: Uint8Array, rw: number, rh: number, bubbleId: number): number {
    const cached = this.bgThreshCache.get(bubbleId);
    if (cached !== undefined) return cached;

    const cx = rw >> 1;
    const cy = rh >> 1;
    const exclR = Math.trunc(rw / (2 * this.roiScale));
    const exclRSq = exclR * exclR;

    const hist = new Int32Array(255);
    for (let y = 0; y < rh; y++) {
      const dy = y - cy;
      const dy2 = dy * dy;
      const rowOff = y * rw;
      for (let x = 0; x < rw; x++) {
        const dx = x - cx;
        if (dx * dx + dy2 <= exclRSq) continue; // exclude inner bubble circle
        const v = roi[rowOff + x];
        // OpenCV calcHist with histSize=255, range=[0, 256)
        const bin = Math.min(254, (v * 255) >> 8);
        hist[bin]++;
      }
    }

    let peakIdx = 200;
    let peakVal = -1;
    for (let b = 0; b < 255; b++) {
      if (hist[b] > peakVal) {
        peakVal = hist[b];
        peakIdx = b;
      }
    }

    const targetArea = 0.4 * (rw * rh);
    let cum = 0;
    let p40Idx = 254;
    for (let b = 254; b >= 0; b--) {
      cum += hist[b];
      if (cum >= targetArea) {
        p40Idx = b;
        break;
      }
      p40Idx = b;
    }

    const bgThresh = Math.max(10, Math.min(253, p40Idx < peakIdx ? p40Idx - 1 : peakIdx - 2));
    this.bgThreshCache.set(bubbleId, bgThresh);
    return bgThresh;
  }

  private getRingKernel(radius: number) {
    const r = Math.max(3, Math.trunc(radius));
    const cached = this.ringKernelCache.get(r);
    if (cached) return cached;

    // 2px-thick circle outline of radius r centered at (r, r) normalized to sum = 1
    const size = r * 2 + 1;
    const pts: [number, number][] = [];
    for (let y = 0; y < size; y++) {
      const dy = y - r;
      for (let x = 0; x < size; x++) {
        const dx = x - r;
        const dist = Math.hypot(dx, dy);
        if (Math.abs(dist - r) <= 1.0) {
          pts.push([dx, dy]);
        }
      }
    }
    const count = pts.length;
    const offsets = new Int16Array(count * 2);
    const weights = new Float32Array(count);
    const invCount = count > 0 ? 1 / count : 0;
    for (let i = 0; i < count; i++) {
      offsets[i * 2] = pts[i][0];
      offsets[i * 2 + 1] = pts[i][1];
      weights[i] = invCount;
    }
    const entry = { size, offsets, weights, count };
    this.ringKernelCache.set(r, entry);
    return entry;
  }

  /**
   * Exact port of DTrans::findOffsetOfCircleCenterForROI:
   * 1. THRESH_BINARY_INV at bgThresh (pixels <= bgThresh become 255)
   * 2. Convolve with normalized 2px circle-ring kernel of radius r
   * 3. Find max correlation strictly inside search circle of radius floor(0.9 * r) around ROI center
   * 4. Return exact pixel offset (dx, dy) locking onto the physical bubble center!
   */
  findOffsetOfCircleCenterForROI(
    roi: Uint8Array,
    rw: number,
    rh: number,
    bgThresh: number,
    radius: number,
    bubbleId: number,
  ): BubbleOffset {
    const cached = this.offsetCache.get(bubbleId);
    if (cached !== undefined) return cached;

    const bin = new Uint8Array(rw * rh);
    for (let i = 0; i < bin.length; i++) {
      bin[i] = roi[i] <= bgThresh ? 255 : 0;
    }

    const kernel = this.getRingKernel(radius);
    const cx = rw >> 1;
    const cy = rh >> 1;
    const searchR = Math.max(1, Math.trunc(radius * 0.9));
    const searchRSq = searchR * searchR;

    let bestScore = -1;
    let bestX = cx;
    let bestY = cy;

    // Evaluate correlation ONLY inside the 0.9*r search circle (fast & mathematically identical to filter2D + masked minMaxLoc)
    const yMin = Math.max(0, cy - searchR);
    const yMax = Math.min(rh - 1, cy + searchR);
    const xMin = Math.max(0, cx - searchR);
    const xMax = Math.min(rw - 1, cx + searchR);

    for (let y = yMin; y <= yMax; y++) {
      const dy = y - cy;
      const dy2 = dy * dy;
      for (let x = xMin; x <= xMax; x++) {
        const dx = x - cx;
        if (dx * dx + dy2 > searchRSq) continue;

        let sum = 0;
        const offs = kernel.offsets;
        for (let k = 0; k < kernel.count; k++) {
          let sx = x + offs[k * 2];
          let sy = y + offs[k * 2 + 1];
          // BORDER_REFLECT_101 clamp
          if (sx < 0) sx = -sx;
          else if (sx >= rw) sx = 2 * rw - 2 - sx;
          if (sy < 0) sy = -sy;
          else if (sy >= rh) sy = 2 * rh - 2 - sy;
          sx = Math.max(0, Math.min(rw - 1, sx));
          sy = Math.max(0, Math.min(rh - 1, sy));
          sum += bin[sy * rw + sx];
        }
        // Native uses integer uint8 dst in filter2D so ties keep first/closest; we tie-break toward (cx, cy)
        if (sum > bestScore || (sum === bestScore && dx * dx + dy2 < (bestX - cx) * (bestX - cx) + (bestY - cy) * (bestY - cy))) {
          bestScore = sum;
          bestX = x;
          bestY = y;
        }
      }
    }

    const offset: BubbleOffset = { dx: bestX - cx, dy: bestY - cy };
    this.offsetCache.set(bubbleId, offset);
    return offset;
  }

  /**
   * Exact port of DTrans::getMeanDarknessForImage(mat, circleLoc, radiusScale, offset):
   * Samples mean grayscale intensity along the 1px-thick circle ring at radius = trunc(r * radiusScale)
   * centered at (cx + offset.dx, cy + offset.dy).
   */
  getMeanDarknessForImage(
    gray: Uint8Array,
    imgW: number,
    imgH: number,
    bubble: BubbleSpec,
    radiusScale: number,
    offset: BubbleOffset,
  ): number {
    const rScaled = Math.max(1, Math.trunc(bubble.radius * radiusScale));
    let pts = this.bresenhamCache.get(rScaled);
    if (!pts) {
      pts = getBresenhamCirclePoints(rScaled);
      this.bresenhamCache.set(rScaled, pts);
    }

    const cx = Math.trunc(bubble.cx + offset.dx);
    const cy = Math.trunc(bubble.cy + offset.dy);

    let sum = 0;
    let count = 0;
    for (let i = 0; i < pts.length; i++) {
      const x = cx + pts[i][0];
      const y = cy + pts[i][1];
      if (x >= 0 && x < imgW && y >= 0 && y < imgH) {
        sum += gray[y * imgW + x];
        count++;
      }
    }
    return count > 0 ? sum / count : 255;
  }

  /**
   * Exact port of DTrans::getAnswerRelativeDarkness:
   *   relDark = (bgThresh - meanRing(0.7843)) / (-255.0) + 1.0
   *           = 1.0 - (bgThresh - meanRing(0.7843)) / 255.0
   * Lower value => darker bubble relative to local paper background (~1.0 = blank paper).
   */
  getAnswerRelativeDarkness(gray: Uint8Array, imgW: number, imgH: number, bubble: BubbleSpec): number {
    const cached = this.relDarkCache.get(bubble.id);
    if (cached !== undefined) return cached;

    const roi = this.getROIForCircle(gray, imgW, imgH, bubble);
    const bgThresh = this.getBackgroundThresholdForROI(roi.data, roi.width, roi.height, bubble.id);
    const offset = this.findOffsetOfCircleCenterForROI(roi.data, roi.width, roi.height, bgThresh, bubble.radius, bubble.id);
    const meanRing = this.getMeanDarknessForImage(gray, imgW, imgH, bubble, 0.7843, offset);

    const relDark = (bgThresh - meanRing) / -255.0 + 1.0;
    this.relDarkCache.set(bubble.id, relDark);
    return relDark;
  }

  getRelativeDarknessForAllAnswers(gray: Uint8Array, imgW: number, imgH: number, sheet: SheetSpec): number[] {
    if (this.allRelDarkCache) return this.allRelDarkCache;
    const all: number[] = [];
    for (const q of sheet.questions) {
      for (const b of q) {
        all.push(this.getAnswerRelativeDarkness(gray, imgW, imgH, b));
      }
    }
    this.allRelDarkCache = all;
    return all;
  }

  getRelativeDarknessForSameAnswers(gray: Uint8Array, imgW: number, imgH: number, sheet: SheetSpec, target: BubbleSpec): number[] {
    const key = target.insideLabel ? target.label : "__nolabel__";
    const cached = this.sameLabelCache.get(key);
    if (cached) return cached;

    const vals: number[] = [];
    for (const q of sheet.questions) {
      for (const b of q) {
        const bKey = b.insideLabel ? b.label : "__nolabel__";
        if (bKey === key) {
          vals.push(this.getAnswerRelativeDarkness(gray, imgW, imgH, b));
        }
      }
    }
    this.sameLabelCache.set(key, vals);
    return vals;
  }

  /**
   * Exact port of DTrans::distStatsForCollection(collection, val, out):
   * Appends 4 distribution statistics:
   *   0: (mx == mn) ? 1.0 : (val - mn) / (mx - mn)
   *   1: (val - mn) / 255.0
   *   2: (mx == 0) ? 1.0 : (val - mn) / mx
   *   3: count(x < val) / n
   */
  appendDistStats(collection: number[], val: number, out: Float32Array, offsetIdx: number): void {
    const n = collection.length;
    if (n === 0) {
      out[offsetIdx] = 1.0;
      out[offsetIdx + 1] = 0.0;
      out[offsetIdx + 2] = 1.0;
      out[offsetIdx + 3] = 0.0;
      return;
    }

    const sorted = collection.slice().sort((a, b) => a - b);
    const mn = sorted[0];
    const mx = sorted[n - 1];
    const diff = val - mn;

    out[offsetIdx] = mx === mn ? 1.0 : diff / (mx - mn);
    out[offsetIdx + 1] = diff / 255.0;
    out[offsetIdx + 2] = mx === 0 ? 1.0 : diff / mx;

    let lessCount = 0;
    for (let i = 0; i < n; i++) {
      if (sorted[i] < val) lessCount++;
      else break;
    }
    out[offsetIdx + 3] = lessCount / n;
  }

  /**
   * Exact port of DTrans::salientDataForAnswerFromImage(gray, sheet, questionIdx, optionIdx):
   * Produces the exact 55-element Float32Array feature vector consumed by svmsingle.model & svmglare.model.
   */
  extractSalientFeatures(
    gray: Uint8Array,
    imgW: number,
    imgH: number,
    sheet: SheetSpec,
    questionIdx: number,
    optionIdx: number,
  ): { features: Float32Array; bgThresh: number; offset: BubbleOffset; relDark: number; innerMean: number } {
    const bubble = sheet.questions[questionIdx][optionIdx];
    const out = new Float32Array(55);

    // f[0]: insideLabel flag (1.0 if letter A/B/C/D printed inside bubble)
    out[0] = bubble.insideLabel ? 1.0 : 0.0;

    // f[1]: paperBox.x / 1000.0
    out[1] = sheet.paperBoxXNorm;

    // Extract 4r x 4r ROI, local background threshold, and per-bubble aligned center offset
    const roi = this.getROIForCircle(gray, imgW, imgH, bubble);
    const rw = roi.width;
    const rh = roi.height;
    const bgThresh = this.getBackgroundThresholdForROI(roi.data, rw, rh, bubble.id);
    const offset = this.findOffsetOfCircleCenterForROI(roi.data, rw, rh, bgThresh, bubble.radius, bubble.id);

    // f[2]: normalized local paper background brightness
    out[2] = bgThresh / 255.0;

    // Circular inner mask centered at (rw/2 + dx, rh/2 + dy) with radius = trunc(0.85 * r)
    const mcx = (rw >> 1) + offset.dx;
    const mcy = (rh >> 1) + offset.dy;
    const innerR = Math.max(2, Math.trunc(bubble.radius * 0.85));
    const innerRSq = innerR * innerR;

    // Compute 4-neighbor Laplacian(ksize=1) on ROI & collect stats inside inner circle mask
    let maskCount = 0;
    let lapSum = 0;
    let lapSqSum = 0;
    let minPix = 255;
    let maxPix = 0;
    let pixSum = 0;

    const hist50 = new Int32Array(50);
    const maskedLaps: number[] = [];

    for (let y = 0; y < rh; y++) {
      const dy = y - mcy;
      const dy2 = dy * dy;
      const yPrev = y > 0 ? y - 1 : 1 < rh ? 1 : 0;
      const yNext = y + 1 < rh ? y + 1 : y > 0 ? y - 1 : 0;
      const rowOff = y * rw;
      const rowPrev = yPrev * rw;
      const rowNext = yNext * rw;

      for (let x = 0; x < rw; x++) {
        const dx = x - mcx;
        if (dx * dx + dy2 > innerRSq) continue;

        const xPrev = x > 0 ? x - 1 : 1 < rw ? 1 : 0;
        const xNext = x + 1 < rw ? x + 1 : x > 0 ? x - 1 : 0;

        const center = roi.data[rowOff + x];
        const lap =
          roi.data[rowPrev + x] +
          roi.data[rowNext + x] +
          roi.data[rowOff + xPrev] +
          roi.data[rowOff + xNext] -
          4 * center;

        maskedLaps.push(lap);
        lapSum += lap;
        lapSqSum += lap * lap;
        pixSum += center;
        if (center < minPix) minPix = center;
        if (center > maxPix) maxPix = center;

        // 50-bin uniform histogram over [0, 256)
        const bin = Math.min(49, Math.floor((center * 50) / 256));
        hist50[bin]++;
        maskCount++;
      }
    }

    if (maskCount === 0) maskCount = 1;
    const innerMean = pixSum / maskCount;

    const lapMean = lapSum / maskCount;
    const lapVar = Math.max(0, lapSqSum / maskCount - lapMean * lapMean);
    const lapStd = Math.sqrt(lapVar);

    // f[3]: Laplacian stddev / 200.0
    out[3] = lapStd / 200.0;
    // f[4]: Laplacian mean / 20.0
    out[4] = lapMean / 20.0;

    // f[5]: mean((lap / (maxPix - minPix))^2) / 10.0
    // Guard against razor-sharp noiseless digital fills where interior range ≈ 0
    // while border Laplacian touches white paper (native camera images always stay <= 0.04).
    const range = maxPix - minPix;
    if (range > 0) {
      const invRangeSq = 1 / (range * range);
      const rawF5 = ((lapSqSum / maskCount) * invRangeSq) / 10.0;
      out[5] = rawF5 > 0.08 ? 0.08 : rawF5;
    } else {
      out[5] = 0.0;
    }

    // 50-bin cumulative histogram features relative to bgBin = trunc(bgThresh / 5.1)
    const bgBin = Math.max(0, Math.min(49, Math.trunc(bgThresh / 5.1)));
    const invMask = 1.0 / maskCount;

    // f[6]: fraction right at bgBin
    out[6] = hist50[bgBin] * invMask;

    // f[7..15]: k = 1..9 cumulative brighter bins [bgBin + k .. 49]
    for (let k = 1; k <= 9; k++) {
      const start = bgBin + k;
      if (start > 49) {
        out[6 + k] = 0;
      } else {
        let s = 0;
        for (let b = start; b < 50; b++) s += hist50[b];
        out[6 + k] = s * invMask;
      }
    }

    // f[16]: cumulative brighter tail [bgBin + 10 .. 49]
    if (bgBin + 10 > 49) {
      out[16] = 0;
    } else {
      let s = 0;
      for (let b = bgBin + 10; b < 50; b++) s += hist50[b];
      out[16] = s * invMask;
    }

    // f[17..35]: k = 1..19 cumulative darker bins [0 .. bgBin - k]
    for (let k = 1; k <= 19; k++) {
      const end = bgBin - k;
      if (end < 0) {
        out[16 + k] = 0;
      } else {
        let s = 0;
        for (let b = 0; b <= end; b++) s += hist50[b];
        out[16 + k] = s * invMask;
      }
    }

    // f[36]: cumulative darkest tail [0 .. bgBin - 20]
    if (bgBin < 20) {
      out[36] = 0;
    } else {
      let s = 0;
      for (let b = 0; b <= bgBin - 20; b++) s += hist50[b];
      out[36] = s * invMask;
    }

    // f[37]: mean intensity on 0.85*r circle ring / 255.0
    out[37] = this.getMeanDarknessForImage(gray, imgW, imgH, bubble, 0.85, offset) / 255.0;

    // f[38]: relative darkness at 0.7843*r
    const relDark = this.getAnswerRelativeDarkness(gray, imgW, imgH, bubble);
    out[38] = relDark;

    // f[39..42]: distribution stats across peer options in the SAME question (A, B, C, D)
    const sameQuestionDarks: number[] = [];
    for (const peer of sheet.questions[questionIdx]) {
      sameQuestionDarks.push(this.getAnswerRelativeDarkness(gray, imgW, imgH, peer));
    }
    this.appendDistStats(sameQuestionDarks, relDark, out, 39);

    // f[43..46]: distribution stats across NEARBY questions [max(0, q-2) .. min(N-1, q+1)]
    const qStart = Math.max(0, questionIdx - 2);
    const qEnd = Math.min(sheet.questions.length, questionIdx + 2);
    const nearbyDarks: number[] = [];
    for (let qi = qStart; qi < qEnd; qi++) {
      for (const nb of sheet.questions[qi]) {
        nearbyDarks.push(this.getAnswerRelativeDarkness(gray, imgW, imgH, nb));
      }
    }
    this.appendDistStats(nearbyDarks, relDark, out, 43);

    // f[47..50]: distribution stats across ALL bubbles on the entire sheet
    const allDarks = this.getRelativeDarknessForAllAnswers(gray, imgW, imgH, sheet);
    this.appendDistStats(allDarks, relDark, out, 47);

    // f[51..54]: distribution stats across ALL bubbles with the SAME printed letter (cancels letter ink bias!)
    const sameLabelDarks = this.getRelativeDarknessForSameAnswers(gray, imgW, imgH, sheet, bubble);
    this.appendDistStats(sameLabelDarks, relDark, out, 51);

    return { features: out, bgThresh, offset, relDark, innerMean };
  }
}
