import { PackedSvmModel, SVM_ANSWER_MODEL, SVM_GLARE_MODEL } from "./svmModelData";

export interface DecodedSvmModel {
  gamma: number;
  rho: number;
  labels: readonly [number, number];
  numSv: number;
  numFeatures: number;
  coefs: Float32Array;
  svs: Float32Array;
}

export interface SvmPrediction {
  label: number;
  decisionValue: number;
  /** True when the predicted label > 0.5 (class 1 = positive) */
  isPositive: boolean;
  /** Signed margin oriented so positive ALWAYS means class 1 (dark/glare) */
  positiveMargin: number;
}

function base64ToUint8Array(b64: string): Uint8Array {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  // Node.js fallback for offline verification tests
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/** Exact IEEE-754 binary16 (Float16) to JS float64 decoder */
function float16ToFloat32(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 0x1f) {
    return f ? NaN : (s ? -Infinity : Infinity);
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

export function decodePackedModel(packed: PackedSvmModel): DecodedSvmModel {
  const coefBytes = base64ToUint8Array(packed.coefsB64);
  const coefView = new DataView(coefBytes.buffer, coefBytes.byteOffset, coefBytes.byteLength);
  const coefs = new Float32Array(packed.numSv);
  for (let i = 0; i < packed.numSv; i++) {
    coefs[i] = coefView.getFloat32(i * 4, true);
  }

  const svBytes = base64ToUint8Array(packed.svsF16B64);
  const svView = new DataView(svBytes.buffer, svBytes.byteOffset, svBytes.byteLength);
  const totalFloats = packed.numSv * packed.numFeatures;
  const svs = new Float32Array(totalFloats);
  for (let i = 0; i < totalFloats; i++) {
    svs[i] = float16ToFloat32(svView.getUint16(i * 2, true));
  }

  return {
    gamma: packed.gamma,
    rho: packed.rho,
    labels: packed.labels,
    numSv: packed.numSv,
    numFeatures: packed.numFeatures,
    coefs,
    svs,
  };
}

/**
 * Exact LIBSVM C-SVC RBF kernel evaluator:
 *   dec = sum_i coef[i] * exp(-gamma * ||x - sv[i]||^2) - rho
 *   predicted label = dec > 0 ? labels[0] : labels[1]
 */
export function evaluateSvmRbf(model: DecodedSvmModel, features: Float32Array | number[]): SvmPrediction {
  const { gamma, rho, labels, numSv, numFeatures, coefs, svs } = model;
  const negGamma = -gamma;
  let sum = -rho;

  for (let i = 0; i < numSv; i++) {
    const base = i * numFeatures;
    let distSq = 0;
    for (let k = 0; k < numFeatures; k++) {
      const d = features[k] - svs[base + k];
      distSq += d * d;
    }
    sum += coefs[i] * Math.exp(negGamma * distSq);
  }

  const label = sum > 0 ? labels[0] : labels[1];
  const isPositive = label > 0.5;
  // Orient margin so positive values always indicate class 1
  const positiveMargin = labels[0] === 1 ? sum : -sum;
  return { label, decisionValue: sum, isPositive, positiveMargin };
}

let cachedSingleModel: DecodedSvmModel | null = null;
let cachedGlareModel: DecodedSvmModel | null = null;

export function getSingleAnswerSvm(): DecodedSvmModel {
  if (!cachedSingleModel) {
    cachedSingleModel = decodePackedModel(SVM_ANSWER_MODEL);
  }
  return cachedSingleModel;
}

export function getGlareSvm(): DecodedSvmModel {
  if (!cachedGlareModel) {
    cachedGlareModel = decodePackedModel(SVM_GLARE_MODEL);
  }
  return cachedGlareModel;
}
