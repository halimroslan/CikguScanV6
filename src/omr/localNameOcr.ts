/**
 * Local Offline Handwriting Name OCR + Class Roster Fuzzy Matcher Bridge
 *
 * Replaces cloud Gemini `verifikasiAI` name transcription with 100% free, zero-API-key,
 * browser-local ONNX TrOCR (`Xenova/trocr-small-handwritten` q8) + Malaysian class roster matching.
 */

import {
  cleanRawOcrName,
  loadClassRoster,
  matchNameToRoster,
  RosterMatchResult,
} from "./rosterMatcher";

export interface OcrProgressEvent {
  status: string;
  file: string;
  progress: number | null;
}

export interface LocalNameOcrResult extends RosterMatchResult {
  hasInk: boolean;
  durationMs: number;
}

interface PendingJob {
  resolve: (val: { text: string; hasInk: boolean; durationMs: number }) => void;
  reject: (err: Error) => void;
}

let workerInstance: Worker | null = null;
let jobSeq = 1;
const pendingJobs = new Map<number, PendingJob>();
const progressListeners = new Set<(ev: OcrProgressEvent) => void>();
let isModelReady = false;

function ensureWorker(): Worker {
  if (!workerInstance) {
    workerInstance = new Worker(new URL("./ocrWorker.ts", import.meta.url), {
      type: "module",
    });

    workerInstance.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg) return;

      if (msg.type === "progress") {
        const pEv: OcrProgressEvent = {
          status: msg.status || "",
          file: msg.file || "",
          progress: msg.progress ?? null,
        };
        if (pEv.status === "ready") isModelReady = true;
        progressListeners.forEach((cb) => cb(pEv));
        return;
      }

      if (msg.type === "ready") {
        isModelReady = true;
        progressListeners.forEach((cb) => cb({ status: "ready", file: "", progress: 100 }));
        return;
      }

      if (msg.type === "result") {
        isModelReady = true;
        const job = pendingJobs.get(msg.id);
        if (job) {
          pendingJobs.delete(msg.id);
          job.resolve({
            text: msg.text || "",
            hasInk: !!msg.hasInk,
            durationMs: msg.durationMs || 0,
          });
        }
        return;
      }

      if (msg.type === "error") {
        const job = pendingJobs.get(msg.id);
        if (job) {
          pendingJobs.delete(msg.id);
          job.reject(new Error(msg.error || "Ralat OCR lokal"));
        }
      }
    };

    workerInstance.onerror = (err) => {
      const error = new Error(err.message || "Web Worker OCR gagal dimuatkan");
      pendingJobs.forEach((job) => job.reject(error));
      pendingJobs.clear();
      workerInstance = null;
    };
  }
  return workerInstance;
}

export function isLocalOcrReady(): boolean {
  return isModelReady;
}

/** Pre-warms and caches the local TrOCR ONNX model in the background (non-blocking) */
export function warmupLocalOcr(onProgress?: (ev: OcrProgressEvent) => void): void {
  if (typeof Worker === "undefined") return;
  if (onProgress) progressListeners.add(onProgress);
  try {
    const w = ensureWorker();
    w.postMessage({ type: "warmup" });
  } catch (e) {
    console.warn("Local OCR warmup skipped:", e);
  }
}

/** Run local ONNX TrOCR on a cropped student-name canvas and fuzzy-match against the class roster */
export async function recognizeStudentNameFromCanvas(
  nameCanvas: HTMLCanvasElement,
  kelas: string,
  userKey: string,
  alreadyScannedNames?: Set<string>,
  onProgress?: (ev: OcrProgressEvent) => void,
): Promise<LocalNameOcrResult | null> {
  if (typeof Worker === "undefined") return null;

  const ctx = nameCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || nameCanvas.width < 8 || nameCanvas.height < 8) return null;

  const imgData = ctx.getImageData(0, 0, nameCanvas.width, nameCanvas.height);
  const rgbaCopy = new Uint8ClampedArray(imgData.data);

  if (onProgress) progressListeners.add(onProgress);

  try {
    const w = ensureWorker();
    const id = jobSeq++;

    const rawRes = await new Promise<{ text: string; hasInk: boolean; durationMs: number }>(
      (resolve, reject) => {
        pendingJobs.set(id, { resolve, reject });
        w.postMessage(
          {
            type: "recognize",
            id,
            rgbaBuffer: rgbaCopy.buffer,
            width: nameCanvas.width,
            height: nameCanvas.height,
          },
          [rgbaCopy.buffer],
        );
      },
    );

    const roster = loadClassRoster(userKey, kelas);
    const cleaned = cleanRawOcrName(rawRes.text);
    const matched = matchNameToRoster(cleaned, roster, alreadyScannedNames);

    return {
      ...matched,
      hasInk: rawRes.hasInk,
      durationMs: rawRes.durationMs,
    };
  } catch (e) {
    console.error("Local OCR gagal:", e);
    return null;
  } finally {
    if (onProgress) progressListeners.delete(onProgress);
  }
}

/** Helper: run local OCR directly from an existing base64/URL image string (e.g. re-scan name button) */
export async function recognizeStudentNameFromDataUrl(
  imageUrl: string,
  kelas: string,
  userKey: string,
  alreadyScannedNames?: Set<string>,
  onProgress?: (ev: OcrProgressEvent) => void,
): Promise<LocalNameOcrResult | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = async () => {
      try {
        const c = document.createElement("canvas");
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        const ctx = c.getContext("2d");
        if (!ctx || c.width < 8 || c.height < 8) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0);
        const res = await recognizeStudentNameFromCanvas(
          c,
          kelas,
          userKey,
          alreadyScannedNames,
          onProgress,
        );
        resolve(res);
      } catch (e) {
        console.warn("Gagal memproses imej untuk OCR lokal:", e);
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = imageUrl;
  });
}
