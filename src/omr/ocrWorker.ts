/**
 * Dedicated Web Worker for 100% Free, Offline Local Handwriting OCR
 *
 * Runs PaddleOCR `en_PP-OCRv5_mobile_rec` (7.5 MB character-level CTC ONNX model)
 * via `onnxruntime-web/wasm` directly from same-origin `/ocr/` and `/ort/` static assets.
 *
 * Why PP-OCRv5 CTC instead of English seq2seq TrOCR:
 *   - 7.5 MB vs 63+ MB, ~15–40 ms per name vs 1–3s
 *   - Character-by-character CTC decoding (zero English prose hallucination on Malaysian names!)
 *   - 100% offline PWA compatible on iOS Safari & Android Chrome (`numThreads = 1`, no COOP/COEP needed)
 */

import * as ort from "onnxruntime-web/wasm";
import { PreprocessedNameImage, preprocessNameLinesForOcr } from "./namePreprocess";

// Serve WASM & ONNX assets from same-origin /ort/ and /ocr/ (cached offline by Workbox)
ort.env.wasm.wasmPaths = "/ort/";
ort.env.wasm.numThreads = 1;
ort.env.wasm.simd = true;

const MODEL_URL = "/ocr/en_ppocr_v5_rec.onnx";
const DICT_URL = "/ocr/en_ppocr_v5_dict.txt";

interface OcrRuntime {
  session: ort.InferenceSession;
  dict: string[];
}

let runtimePromise: Promise<OcrRuntime> | null = null;

async function fetchWithProgress(url: string, label: string): Promise<ArrayBuffer> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Gagal memuatkan ${label} (${resp.status})`);

  const total = Number(resp.headers.get("content-length") || 0);
  if (!resp.body || !total) {
    self.postMessage({ type: "progress", status: "downloading", file: label, progress: 50 });
    return await resp.arrayBuffer();
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let lastPct = -1;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      const pct = Math.min(99, Math.round((loaded / total) * 100));
      if (pct !== lastPct && (pct % 5 === 0 || pct >= 95)) {
        lastPct = pct;
        self.postMessage({ type: "progress", status: "downloading", file: label, progress: pct });
      }
    }
  }

  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

function getOcrRuntime(): Promise<OcrRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      self.postMessage({ type: "progress", status: "initiate", file: "en_ppocr_v5_rec.onnx", progress: 5 });

      const [modelBuf, dictResp] = await Promise.all([
        fetchWithProgress(MODEL_URL, "en_ppocr_v5_rec.onnx"),
        fetch(DICT_URL),
      ]);

      if (!dictResp.ok) throw new Error(`Gagal memuatkan kamus OCR (${dictResp.status})`);
      const dictText = await dictResp.text();
      const dict = dictText.split(/\r?\n/);
      if (dict.length > 0 && dict[dict.length - 1] === "") dict.pop();

      self.postMessage({ type: "progress", status: "init", file: "onnxruntime", progress: 98 });

      const session = await ort.InferenceSession.create(new Uint8Array(modelBuf), {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });

      self.postMessage({ type: "progress", status: "ready", file: "", progress: 100 });
      return { session, dict };
    })().catch((err) => {
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}

async function decodeSingleLineImage(
  rt: OcrRuntime,
  pre: PreprocessedNameImage,
): Promise<{ text: string; meanConf: number }> {
  const targetH = pre.height;
  const targetW = pre.width;
  const hw = targetH * targetW;
  const chw = new Float32Array(3 * hw);

  // PP-OCRv5 normalization: (pixel/255 - 0.5) / 0.5 in BGR channel order
  for (let i = 0, p = 0; i < hw; i++, p += 4) {
    chw[i] = pre.rgba[p + 2] / 127.5 - 1.0;
    chw[hw + i] = pre.rgba[p + 1] / 127.5 - 1.0;
    chw[2 * hw + i] = pre.rgba[p] / 127.5 - 1.0;
  }

  const inputName = rt.session.inputNames[0];
  const outputName = rt.session.outputNames[0];
  const tensor = new ort.Tensor("float32", chw, [1, 3, targetH, targetW]);
  const outMap = await rt.session.run({ [inputName]: tensor });
  const out = outMap[outputName];

  const seqLen = out.dims[1];
  const numClasses = out.dims[2];
  const probs = out.data as Float32Array;

  // CTC greedy decode (class 0 = blank, 1..dict.length = dict[c-1], >dict.length = space)
  let text = "";
  let prevIdx = 0;
  let confSum = 0;
  let charCount = 0;

  for (let t = 0; t < seqLen; t++) {
    const base = t * numClasses;
    let bestIdx = 0;
    let bestVal = probs[base];
    for (let c = 1; c < numClasses; c++) {
      const v = probs[base + c];
      if (v > bestVal) {
        bestVal = v;
        bestIdx = c;
      }
    }

    if (bestIdx !== 0 && bestIdx !== prevIdx) {
      const ch = bestIdx - 1 < rt.dict.length ? rt.dict[bestIdx - 1] : " ";
      text += ch;
      if (ch !== " ") {
        confSum += bestVal;
        charCount++;
      }
    }
    prevIdx = bestIdx;
  }

  return {
    text: text.trim(),
    meanConf: charCount > 0 ? confSum / charCount : 0,
  };
}

async function runSinglePass(
  rt: OcrRuntime,
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  widthScale: number,
): Promise<{ text: string; meanConf: number; hasInk: boolean }> {
  const lines = preprocessNameLinesForOcr(rgba, width, height, 48, widthScale);
  const validLines = lines.filter((l) => l.hasInk);
  if (validLines.length === 0) {
    return { text: "", meanConf: 0, hasInk: false };
  }

  const decodedParts: string[] = [];
  let confSum = 0;
  let confCount = 0;

  for (const lineImg of validLines) {
    const res = await decodeSingleLineImage(rt, lineImg);
    if (res.text) {
      decodedParts.push(res.text);
      confSum += res.meanConf;
      confCount++;
    }
  }

  return {
    text: decodedParts.join(" ").trim(),
    meanConf: confCount > 0 ? confSum / confCount : 0,
    hasInk: true,
  };
}

self.addEventListener("message", async (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "warmup") {
    try {
      await getOcrRuntime();
      self.postMessage({ type: "ready" });
    } catch (err: any) {
      self.postMessage({ type: "warmup_error", error: err?.message || String(err) });
    }
    return;
  }

  if (msg.type === "recognize") {
    const { id, rgbaBuffer, width, height } = msg;
    const t0 = performance.now();
    try {
      const rt = await getOcrRuntime();
      const rgba = new Uint8ClampedArray(rgbaBuffer);

      // Pass 1: Standard PP-OCRv5 framing (widthScale = 1.10)
      let best = await runSinglePass(rt, rgba, width, height, 1.10);

      // Pass 2: Slightly wider horizontal spacing if Pass 1 was uncertain or short (costs only ~15ms!)
      if (best.hasInk && (best.meanConf < 0.80 || best.text.length < 5)) {
        const alt = await runSinglePass(rt, rgba, width, height, 1.32);
        const bestAlpha = best.text.replace(/[^A-Za-z]/g, "").length;
        const altAlpha = alt.text.replace(/[^A-Za-z]/g, "").length;
        if (altAlpha > bestAlpha || (altAlpha === bestAlpha && alt.meanConf > best.meanConf)) {
          best = alt;
        }
      }

      self.postMessage({
        type: "result",
        id,
        text: best.text,
        hasInk: best.hasInk,
        durationMs: performance.now() - t0,
      });
    } catch (err: any) {
      self.postMessage({
        type: "error",
        id,
        error: err?.message || String(err),
      });
    }
  }
});
