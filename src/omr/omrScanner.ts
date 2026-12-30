/**
 * CikguScan High-Accuracy OMR Scanning Engine (v7.0 - Native-Parity Pipeline)
 *
 * Full pipeline reverse-engineered to exact parity with native OMR architecture:
 *   1. Precision 6-Fiducial Square Detection (GaussianBlur 5/9 + Otsu + Dark Square CC + Center Lock)
 *   2. Adaptive 3x3 Laplacian Sharpness Gate (rejects motion blur before snap)
 *   3. 6-Point Hartley-Normalized DLT Homography -> Canonical Scale Warp (auto-scaled so bubble r ≈ 11.8 px)
 *   4. CurveCheck + 2nd-Pass Exact Fiducial Refinement + 14-Triangle Piecewise-Affine Mesh Warp
 *   5. Per-Bubble Local Ring Background + Circle-Ring Matched-Filter Sub-Pixel Center Re-Alignment
 *   6. Exact 55-Feature DTrans Vector + Pre-Trained LIBSVM RBF Classifier (svmsingle + svmglare)
 */

import { BubbleOffset, BubbleSpec, DTransEngine, SheetSpec } from "./dtransEngine";
import { findInitialFiducialInRoi, FoundSquare, Point2D, Rect2D, rgbaToGrayscale } from "./squareFinder";
import { evaluateSvmRbf, getGlareSvm, getSingleAnswerSvm } from "./svmClassifier";
import {
  checkSheetCurve,
  computeHomographyDLT,
  computeSharpness2023,
  invert3x3,
  refineWithPiecewiseTriangleWarp,
  SharpnessTracker,
  warpPerspectiveGray,
  warpPerspectiveRgba,
} from "./warpEngine";

export type LayoutKey = "10" | "20" | "30" | "40";

export interface CikguScanGeo {
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  rowHeight: number;
  layout: LayoutKey;
  getPilihanGeometri: (soalanIndex: number) => { cy: number; posX: number[] };
}

export interface LiveDetectionResult {
  allDetected: boolean;
  detectedCount: number;
  /** 6 fiducial slots in order: [TL, ML, BL, TR, MR, BR] */
  fiducials: (FoundSquare | null)[];
  sharpness: number;
  sharpnessGood: boolean;
  /** H mapping canonical/guide -> camera frame (for preview overlay) */
  homographyGuideToFrame: number[] | null;
}

export interface BubbleDebugInfo {
  option: string;
  cx: number;
  cy: number;
  alignedCx: number;
  alignedCy: number;
  radius: number;
  svmMargin: number;
  isDark: boolean;
  hasGlare: boolean;
  relDark: number;
  bgThresh: number;
  innerMean: number;
  offset: BubbleOffset;
}

export interface QuestionScanResult {
  soalan: number;
  jawapanPelajar: string; // 'A' | 'B' | 'C' | 'D' | 'KOSONG' | 'BATAL'
  jawapanSebenar: string | null;
  betul: boolean;
  hasGlare: boolean;
  confidence: number;
  bubbles: BubbleDebugInfo[];
}

export interface FullScanResult {
  markah: number;
  butiran: QuestionScanResult[];
  warpedWidth: number;
  warpedHeight: number;
  warpedRgba: Uint8ClampedArray;
  warpedGray: Uint8Array;
  canonicalBox: Rect2D;
  layout: LayoutKey;
  fiducialsFound: number;
  curvePassed: boolean;
  meshRefinedCount: number;
  meshMaxDisplacement: number;
  sharpness: number;
  glareQuestionCount: number;
  scanDurationMs: number;
}

/**
 * Target bubble radius matching svmsingle.model's exact training scale (0.85 * 11.8 ≈ 10 px => 317 circle px).
 */
const TARGET_SVM_BUBBLE_RADIUS = 11.8;

/**
 * Computes exact canonical template geometry for a CikguScan sheet (10/20/30/40 questions)
 * scaled automatically so printed bubbles land right at r ≈ 11.8 px!
 */
export function buildCanonicalTemplate(numQuestions: number, options: string[]): {
  warpW: number;
  warpH: number;
  box: Rect2D;
  layout: LayoutKey;
  fiducials: Rect2D[]; // [TL, ML, BL, TR, MR, BR]
  fiducialCenters: Point2D[];
  sheet: SheetSpec;
  nameCropRect: Rect2D;
} {
  const layout: LayoutKey =
    numQuestions <= 10 ? "10" : numQuestions <= 20 ? "20" : numQuestions <= 30 ? "30" : "40";

  // Compute bubble radius as a fraction of boxW for each exact CikguScan HTML template.
  // Note: CSS percentage padding (`p-[6%]` / `p-[5%]`) resolves against box WIDTH (`boxW`)
  // for all four sides (top/bottom/left/right) in every browser print engine.
  let radiusPerBoxW: number;
  if (layout === "10") {
    const innerW = 0.88;
    const innerHPerBoxW = 1.35 - 0.12; // boxH - 2 * 0.06 * boxW
    const rowW = innerW * 0.85;
    const cellW = (rowW * 0.8) / 4;
    const rowH = (innerHPerBoxW * 0.65) / Math.max(1, numQuestions);
    radiusPerBoxW = 0.45 * Math.min(cellW, rowH * 0.85);
  } else if (layout === "20") {
    const innerHPerBoxW = 1.35 - 0.12;
    const colW = 0.88 * 0.48;
    const cellW = (colW * 0.78) / 4;
    const rowH = (innerHPerBoxW * 0.65) / 10;
    radiusPerBoxW = 0.45 * Math.min(cellW, rowH * 0.85 * 0.85);
  } else if (layout === "30") {
    const innerHPerBoxW = 1.35 - 0.10; // boxH - 2 * 0.05 * boxW
    const colW = 0.9 * 0.48;
    const cellW = (colW * 0.82) / 4;
    const rowH = (innerHPerBoxW * 0.8) / 15;
    radiusPerBoxW = 0.45 * Math.min(cellW, rowH * 0.85 * 0.85);
  } else {
    const innerHPerBoxW = 1.35 - 0.10;
    const colW = 0.9 * 0.32;
    const cellW = (colW * 0.82) / 4;
    const rowH = (innerHPerBoxW * 0.8) / 17;
    radiusPerBoxW = 0.45 * Math.min(cellW, rowH * 0.85 * 0.85);
  }

  // Scale canonical boxW so bubble radius === TARGET_SVM_BUBBLE_RADIUS (clamped to crisp sane range)
  const boxW = Math.round(Math.max(280, Math.min(960, TARGET_SVM_BUBBLE_RADIUS / radiusPerBoxW)));
  const boxH = Math.round(boxW * 1.35);
  const margin = Math.round(boxW * 0.08);
  const warpW = boxW + margin * 2;
  const warpH = boxH + margin * 2;
  const boxX = margin;
  const boxY = margin;

  // Printed black corner marker side is ~3.5% of boxW (14-16px on ~420px printable card)
  const markerSize = Math.max(12, Math.round(boxW * 0.036));
  const halfM = markerSize * 0.5;

  // Order: [TL, ML, BL, TR, MR, BR]
  const fiducialCenters: Point2D[] = [
    { x: boxX, y: boxY },
    { x: boxX, y: boxY + boxH * 0.5 },
    { x: boxX, y: boxY + boxH },
    { x: boxX + boxW, y: boxY },
    { x: boxX + boxW, y: boxY + boxH * 0.5 },
    { x: boxX + boxW, y: boxY + boxH },
  ];

  const fiducials: Rect2D[] = fiducialCenters.map((c) => ({
    x: c.x - halfM,
    y: c.y - halfM,
    width: markerSize,
    height: markerSize,
  }));

  // Compute exact bubble centers & true radius matching getFormHTMLTemplate10/20/30/40
  const bubbleRadius = radiusPerBoxW * boxW;
  const questions: BubbleSpec[][] = [];

  for (let i = 0; i < numQuestions; i++) {
    let cy = 0;
    let posX: number[] = [];

    if (layout === "10") {
      const paddingY = boxW * 0.06;
      const innerH = boxH - paddingY * 2;
      const trueStartY = boxY + paddingY + innerH * 0.35;
      const rowH = (innerH * 0.65) / numQuestions;
      const innerW = boxW * 0.88;
      const rowW = innerW * 0.85;
      const rowX = boxX + boxW * 0.06 + (innerW - rowW) / 2;
      const bubbleAreaW = rowW * 0.8;
      const bubbleAreaX = rowX + rowW * 0.2;
      cy = trueStartY + i * rowH + rowH * 0.5;
      posX = [0.125, 0.375, 0.625, 0.875].map((f) => bubbleAreaX + bubbleAreaW * f);
    } else if (layout === "20") {
      const paddingY = boxW * 0.06;
      const innerH = boxH - paddingY * 2;
      const trueStartY = boxY + paddingY + innerH * 0.35;
      const rowH = (innerH * 0.65) / 10;
      const innerW = boxW * 0.88;
      const innerX = boxX + boxW * 0.06;
      const colW = innerW * 0.48;
      const col = Math.floor(i / 10);
      const row = i % 10;
      const colX = innerX + (col === 0 ? 0 : innerW - colW);
      const bubbleAreaW = colW * 0.78;
      const bubbleAreaX = colX + colW * 0.22;
      cy = trueStartY + row * rowH + rowH * 0.5;
      posX = [0.125, 0.375, 0.625, 0.875].map((f) => bubbleAreaX + bubbleAreaW * f);
    } else if (layout === "30") {
      const paddingX = boxW * 0.05;
      const paddingY = boxW * 0.05;
      const innerW = boxW - paddingX * 2;
      const innerH = boxH - paddingY * 2;
      const innerX = boxX + paddingX;
      const trueStartY = boxY + paddingY + innerH * 0.2;
      const rowH = (innerH * 0.8) / 15;
      const colW = innerW * 0.48;
      const col = Math.floor(i / 15);
      const row = i % 15;
      const colX = innerX + (col === 0 ? 0 : innerW - colW);
      const bubbleAreaW = colW * 0.82;
      const bubbleAreaX = colX + colW * 0.18;
      cy = trueStartY + row * rowH + rowH * 0.5;
      posX = [0.125, 0.375, 0.625, 0.875].map((f) => bubbleAreaX + bubbleAreaW * f);
    } else {
      const paddingX = boxW * 0.05;
      const paddingY = boxW * 0.05;
      const innerW = boxW - paddingX * 2;
      const innerH = boxH - paddingY * 2;
      const innerX = boxX + paddingX;
      const innerY = boxY + paddingY;
      const headerH = innerH * 0.2;
      const gridY = innerY + headerH;
      const gridH = innerH * 0.8;
      const topBlockH = gridH * 0.4117;
      const gapH = gridH * 0.1176;
      const botBlockH = gridH * 0.4707;
      const colW = innerW * 0.32;

      const n = i + 1;
      let col = 0;
      let row = 0;
      let isTopBlock = true;
      if (n <= 7) { col = 0; row = n - 1; isTopBlock = true; }
      else if (n <= 15) { col = 0; row = n - 8; isTopBlock = false; }
      else if (n <= 22) { col = 1; row = n - 16; isTopBlock = true; }
      else if (n <= 30) { col = 1; row = n - 23; isTopBlock = false; }
      else if (n <= 37) { col = 2; row = n - 31; isTopBlock = true; }
      else { col = 2; row = n - 38; isTopBlock = false; }

      const cXOffset = col === 0 ? 0 : col === 1 ? (innerW - colW) / 2 : innerW - colW;
      const colX = innerX + cXOffset;
      const blockStartY = isTopBlock ? gridY : gridY + topBlockH + gapH;
      const blockRowH = isTopBlock ? topBlockH / 7 : botBlockH / 8;
      const bubbleAreaW = colW * 0.82;
      const bubbleAreaX = colX + colW * 0.18;
      cy = blockStartY + row * blockRowH + blockRowH * 0.5;
      posX = [0.125, 0.375, 0.625, 0.875].map((f) => bubbleAreaX + bubbleAreaW * f);
    }

    const qBubbles: BubbleSpec[] = [];
    for (let j = 0; j < options.length; j++) {
      qBubbles.push({
        id: i * 1000 + j,
        questionIdx: i,
        optionIdx: j,
        label: options[j],
        cx: posX[j],
        cy,
        radius: bubbleRadius,
        insideLabel: true,
      });
    }
    questions.push(qBubbles);
  }

  // Name box crop in straightened canonical space — cleanly inside left "By Sir Halim" badge
  // and full width across the printed Nama rectangle so long names never clip on the right!
  const padY = layout === "10" || layout === "20" ? boxW * 0.06 : boxW * 0.05;
  const innerH = boxH - padY * 2;
  const headerH = layout === "10" || layout === "20" ? innerH * 0.30 : innerH * 0.20;
  const nameCropRect: Rect2D =
    layout === "10" || layout === "20"
      ? {
          x: Math.max(0, boxX + boxW * 0.055),
          y: Math.max(0, boxY + padY + headerH * 0.14),
          width: boxW * 0.81,
          height: headerH * 0.36,
        }
      : {
          x: Math.max(0, boxX + boxW * 0.045),
          y: Math.max(0, boxY + padY + headerH * 0.42),
          width: boxW * 0.56,
          height: headerH * 0.56,
        };

  return {
    warpW,
    warpH,
    box: { x: boxX, y: boxY, width: boxW, height: boxH },
    layout,
    fiducials,
    fiducialCenters,
    sheet: {
      // Exact centroid of svmsingle.model training distribution for insideLabel=true
      paperBoxXNorm: 0.095,
      questions,
    },
    nameCropRect,
  };
}

/** Guide box 6 fiducial search windows in order [TL, ML, BL, TR, MR, BR] */
export function getGuideFiducialWindows(geo: CikguScanGeo, frameW: number, frameH: number): {
  centers: Point2D[];
  windows: Rect2D[];
} {
  const centers: Point2D[] = [
    { x: geo.boxX, y: geo.boxY }, // TL
    { x: geo.boxX, y: geo.boxY + geo.boxH * 0.5 }, // ML
    { x: geo.boxX, y: geo.boxY + geo.boxH }, // BL
    { x: geo.boxX + geo.boxW, y: geo.boxY }, // TR
    { x: geo.boxX + geo.boxW, y: geo.boxY + geo.boxH * 0.5 }, // MR
    { x: geo.boxX + geo.boxW, y: geo.boxY + geo.boxH }, // BR
  ];
  // 18% of boxW gives generous tilt/alignment margin while staying well clear of side logo & bubbles
  const searchW = Math.max(40, Math.round(geo.boxW * 0.18));
  const half = searchW * 0.5;
  const windows: Rect2D[] = centers.map((pt) => {
    const x = Math.max(0, Math.min(frameW - searchW, Math.round(pt.x - half)));
    const y = Math.max(0, Math.min(frameH - searchW, Math.round(pt.y - half)));
    return { x, y, width: searchW, height: searchW };
  });
  return { centers, windows };
}

/**
 * Helper: detect all 6 fiducials. If the 4 outer corners [TL=0, BL=2, TR=3, BR=5] are found
 * but a middle edge fiducial [ML=1 or MR=4] fell outside its static guide window due to tilt,
 * project its expected position via the 4-corner homography and re-search tightly around it.
 */
function detectSixFiducialsWithProjection(
  gray: Uint8Array,
  width: number,
  height: number,
  geo: CikguScanGeo,
  preDetected?: (FoundSquare | null)[],
): {
  fiducials: (FoundSquare | null)[];
  detectedCount: number;
  centers: Point2D[];
} {
  const { centers, windows } = getGuideFiducialWindows(geo, width, height);
  const fiducials: (FoundSquare | null)[] = [];

  for (let i = 0; i < 6; i++) {
    let sq = preDetected?.[i] ?? null;
    if (!sq) {
      sq = findInitialFiducialInRoi(gray, width, height, windows[i]);
    }
    fiducials.push(sq);
  }

  // If 4 outer corners locked but ML (1) or MR (4) missed, project via 4-corner H and recover
  if (fiducials[0] && fiducials[2] && fiducials[3] && fiducials[5] && (!fiducials[1] || !fiducials[4])) {
    const cornerIndices = [0, 2, 3, 5];
    const H4 = computeHomographyDLT(
      cornerIndices.map((idx) => centers[idx]),
      cornerIndices.map((idx) => fiducials[idx]!.center),
    );
    if (H4) {
      const searchW = windows[0].width;
      const half = searchW * 0.5;
      for (const midIdx of [1, 4]) {
        if (!fiducials[midIdx]) {
          const p = centers[midIdx];
          const w = H4[6] * p.x + H4[7] * p.y + H4[8];
          if (Math.abs(w) > 1e-8) {
            const px = (H4[0] * p.x + H4[1] * p.y + H4[2]) / w;
            const py = (H4[3] * p.x + H4[4] * p.y + H4[5]) / w;
            const rx = Math.max(0, Math.min(width - searchW, Math.round(px - half)));
            const ry = Math.max(0, Math.min(height - searchW, Math.round(py - half)));
            fiducials[midIdx] = findInitialFiducialInRoi(gray, width, height, {
              x: rx,
              y: ry,
              width: searchW,
              height: searchW,
            });
          }
        }
      }
    }
  }

  let detectedCount = 0;
  for (let i = 0; i < 6; i++) {
    if (fiducials[i]) detectedCount++;
  }

  return { fiducials, detectedCount, centers };
}

const liveSharpnessTracker = new SharpnessTracker();

export function resetLiveScannerState(): void {
  liveSharpnessTracker.reset();
}

/**
 * Live viewfinder detector (replaces old semakAutoSnap):
 * Tracks all 6 fiducial squares via squareFinder (GaussianBlur + Otsu + Dark Square CC)
 * AND enforces sharpness via getSharpness2023 + SharpnessTracker.
 */
export function detectLiveFiducials(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  geo: CikguScanGeo,
): LiveDetectionResult {
  const gray = rgbaToGrayscale(rgba, width, height);
  const { fiducials, detectedCount, centers } = detectSixFiducialsWithProjection(gray, width, height, geo);

  const srcPts: Point2D[] = [];
  const dstPts: Point2D[] = [];
  for (let i = 0; i < 6; i++) {
    if (fiducials[i]) {
      srcPts.push(centers[i]);
      dstPts.push(fiducials[i]!.center);
    }
  }

  // Require all 4 primary corners [TL=0, BL=2, TR=3, BR=5]; ideally all 6 markers!
  const has4Corners = !!(fiducials[0] && fiducials[2] && fiducials[3] && fiducials[5]);
  // Enforce all 6 markers for rock-solid auto-snap (matches native ProcessFram cmp w8, #6!)
  const allDetected = detectedCount === 6;

  let sharpness = 0;
  let sharpnessGood = false;
  let homographyGuideToFrame: number[] | null = null;

  if (has4Corners) {
    homographyGuideToFrame = computeHomographyDLT(srcPts, dstPts);
    // Measure sharpness inside the detected sheet bounding region
    sharpness = computeSharpness2023(gray, width, height);
    sharpnessGood = liveSharpnessTracker.isGood(sharpness);
  }

  return {
    allDetected,
    detectedCount,
    fiducials,
    sharpness,
    sharpnessGood,
    homographyGuideToFrame,
  };
}

/**
 * Core High-Accuracy OMR Grader operating on raw RGBA pixels (works identically in browser & Node tests!).
 */
export function scanSheetFromRgba(
  rgba: Uint8ClampedArray,
  frameW: number,
  frameH: number,
  geo: CikguScanGeo,
  numQuestions: number,
  options: string[],
  skemaJawapan: (string | null)[],
  preDetectedFiducials?: (FoundSquare | null)[],
): FullScanResult {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const gray = rgbaToGrayscale(rgba, frameW, frameH);
  const sharpness = computeSharpness2023(gray, frameW, frameH);

  // Step 1: Locate all 6 fiducials on full-resolution image using squareFinder + projection recovery
  const { fiducials, detectedCount: fiducialsFound, centers: guideCenters } =
    detectSixFiducialsWithProjection(gray, frameW, frameH, geo, preDetectedFiducials);

  // Step 2: Build canonical template scaled to exact SVM bubble radius (r ≈ 11.8 px)
  const tpl = buildCanonicalTemplate(numQuestions, options);

  // Step 3: Compute N-point DLT Homography (mapping canonical -> source frame)
  const canonPts: Point2D[] = [];
  const framePts: Point2D[] = [];
  const has4Corners = !!(fiducials[0] && fiducials[2] && fiducials[3] && fiducials[5]);

  if (has4Corners) {
    for (let i = 0; i < 6; i++) {
      if (fiducials[i]) {
        canonPts.push(tpl.fiducialCenters[i]);
        framePts.push(fiducials[i]!.center);
      }
    }
  } else {
    // Fallback for manual snap without clear markers: map theoretical guide box -> canonical box
    for (let i = 0; i < 6; i++) {
      canonPts.push(tpl.fiducialCenters[i]);
      framePts.push(guideCenters[i]);
    }
  }

  let H_canonToFrame = computeHomographyDLT(canonPts, framePts);
  if (!H_canonToFrame) {
    // Identity fallback scaled to canonical box
    const sx = geo.boxW / tpl.box.width;
    const sy = geo.boxH / tpl.box.height;
    H_canonToFrame = [
      sx, 0, geo.boxX - tpl.box.x * sx,
      0, sy, geo.boxY - tpl.box.y * sy,
      0, 0, 1,
    ];
  }

  // Step 4: Perspective warp full image to canonical high-res space
  let warpedGray = warpPerspectiveGray(gray, frameW, frameH, H_canonToFrame, tpl.warpW, tpl.warpH, 255);
  const warpedRgba = warpPerspectiveRgba(rgba, frameW, frameH, H_canonToFrame, tpl.warpW, tpl.warpH);

  // Step 5: CurveCheck + 2nd-pass exact fiducial refinement + 14-triangle piecewise-affine warp (ImgWarp)
  const curveRes = checkSheetCurve(warpedGray, tpl.warpW, tpl.warpH, tpl.fiducials, 1);
  const meshRes = refineWithPiecewiseTriangleWarp(warpedGray, tpl.warpW, tpl.warpH, tpl.fiducials);
  warpedGray = meshRes.gray;

  // Step 6: Extract exact 55-feature DTrans vectors & evaluate LIBSVM RBF models (svmsingle + svmglare)
  const dtrans = new DTransEngine();
  const singleSvm = getSingleAnswerSvm();
  const glareSvm = getGlareSvm();

  // Warm-up per-bubble relative darkness cache across the whole sheet once
  dtrans.getRelativeDarknessForAllAnswers(warpedGray, tpl.warpW, tpl.warpH, tpl.sheet);

  let markah = 0;
  let glareQuestionCount = 0;
  const butiran: QuestionScanResult[] = [];

  for (let qi = 0; qi < numQuestions; qi++) {
    const qBubbles = tpl.sheet.questions[qi];
    const bubbleInfos: BubbleDebugInfo[] = [];

    for (let oi = 0; oi < qBubbles.length; oi++) {
      const b = qBubbles[oi];
      const ext = dtrans.extractSalientFeatures(warpedGray, tpl.warpW, tpl.warpH, tpl.sheet, qi, oi);
      const darkPred = evaluateSvmRbf(singleSvm, ext.features);
      const glarePred = evaluateSvmRbf(glareSvm, ext.features);

      bubbleInfos.push({
        option: b.label,
        cx: b.cx,
        cy: b.cy,
        alignedCx: b.cx + ext.offset.dx,
        alignedCy: b.cy + ext.offset.dy,
        radius: b.radius,
        svmMargin: darkPred.positiveMargin,
        isDark: darkPred.isPositive,
        hasGlare: glarePred.isPositive,
        relDark: ext.relDark,
        bgThresh: ext.bgThresh,
        innerMean: ext.innerMean,
        offset: ext.offset,
      });
    }

    // Resolve final question choice from SVM predictions:
    //  - 0 positive bubbles => KOSONG
    //  - 1 positive bubble  => that option
    //  - 2+ positive bubbles => check if the 2nd is an erasure smudge (huge margin/darkness gap) vs true double mark (BATAL)
    const positives = bubbleInfos.filter((b) => b.isDark);
    let jawapanPelajar = "KOSONG";
    let hasGlare = false;
    let confidence = 0;

    if (positives.length === 1) {
      jawapanPelajar = positives[0].option;
      hasGlare = positives[0].hasGlare;
      confidence = positives[0].svmMargin;
    } else if (positives.length > 1) {
      // Sort by strongest SVM positive margin descending
      const sortedPos = positives.slice().sort((a, b) => b.svmMargin - a.svmMargin);
      const top1 = sortedPos[0];
      const top2 = sortedPos[1];
      // Erasure guard: only suppress a weak secondary positive when it is genuinely faint
      // paper-bright residue (> 78% of local background) compared to a solid primary mark.
      const top2BrightnessRatio = top2.innerMean / Math.max(1, top2.bgThresh);
      const grayGap = top2.innerMean - top1.innerMean;
      if (top1.svmMargin > 1.0 && top2.svmMargin < 0.22 && top2BrightnessRatio > 0.78 && grayGap > 45) {
        jawapanPelajar = top1.option;
        hasGlare = top1.hasGlare;
        confidence = top1.svmMargin - top2.svmMargin;
      } else {
        jawapanPelajar = "BATAL";
        hasGlare = sortedPos.some((p) => p.hasGlare);
        confidence = top1.svmMargin;
      }
    } else {
      // Blank question confidence = margin below 0 of the closest bubble
      const closest = bubbleInfos.reduce((best, b) => (b.svmMargin > best.svmMargin ? b : best), bubbleInfos[0]);
      confidence = -closest.svmMargin;
    }

    if (hasGlare) glareQuestionCount++;

    const jawapanSebenar = skemaJawapan[qi] ?? null;
    const betul = jawapanSebenar !== null && jawapanPelajar === jawapanSebenar;
    if (betul) markah++;

    butiran.push({
      soalan: qi + 1,
      jawapanPelajar,
      jawapanSebenar,
      betul,
      hasGlare,
      confidence,
      bubbles: bubbleInfos,
    });
  }

  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();

  return {
    markah,
    butiran,
    warpedWidth: tpl.warpW,
    warpedHeight: tpl.warpH,
    warpedRgba,
    warpedGray,
    canonicalBox: tpl.box,
    layout: tpl.layout,
    fiducialsFound,
    curvePassed: curveRes.passed,
    meshRefinedCount: meshRes.refinedCount,
    meshMaxDisplacement: meshRes.maxDisplacement,
    sharpness,
    glareQuestionCount,
    scanDurationMs: t1 - t0,
  };
}

/** Helper to invert homography for debug visualization */
export { invert3x3 };
