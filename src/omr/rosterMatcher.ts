/**
 * Malaysian Class Roster Manager & Fuzzy Name Matcher (100% Client-Side, Offline)
 *
 * Matches raw local handwriting OCR output (e.g. "Nur Auni lnsyrah bt Azri", "Muhd Vanish Naimulla",
 * "Z1DAN", "Ahmaden Niyad Bin AHA") against the teacher's official class roster (from APDM/idMe/Excel)
 * to recover 100% exact official verbatim spelling!
 */

export interface RosterMatchCandidate {
  name: string;
  score: number;
}

export interface RosterMatchResult {
  /** Final chosen display name (exact official roster name when matched, otherwise cleaned raw OCR) */
  finalName: string;
  /** Raw cleaned OCR string before roster matching */
  rawOcr: string;
  /** True when matched verbatim from the class roster */
  matchedFromRoster: boolean;
  /** Best similarity score [0..1] */
  score: number;
  confidence: "high" | "medium" | "low";
  /** Top 3 roster candidates for optional 1-tap correction */
  candidates: RosterMatchCandidate[];
}

const COMMON_STOP_TOKENS = new Set([
  "BIN",
  "BINTI",
  "BT",
  "BTE",
  "B",
  "AL",
  "AP",
  "ANAK",
  "AK",
  "MUHAMMAD",
  "MOHAMAD",
  "MOHAMMAD",
  "MUHAMAD",
  "MOHD",
  "MUHD",
  "MD",
  "NUR",
  "NOR",
  "NOOR",
  "NURUL",
  "SITI",
  "WAN",
  "NIK",
  "SYED",
  "TENGKU",
  "CHE",
  "AHMAD",
  "ABDUL",
  "ABD",
]);

/** Clean raw OCR output for display (strip stray punctuation, normalize spacing) */
export function cleanRawOcrName(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^A-Za-z0-9@'.\/\-\s]/g, " ")
    .replace(/^[\s.\-']+/, "")
    .replace(/[\s.\-']+$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Parse teacher's pasted/imported roster text (APDM / Excel / numbered list / one name per line) */
export function parseRosterText(rawText: string): string[] {
  const lines = rawText.split(/\r?\n/);
  const seen = new Set<string>();
  const out: string[] = [];

  for (const line of lines) {
    // Handle tab-separated Excel rows (pick the longest alphabetic column if multiple columns pasted)
    let candidate = line.trim();
    if (!candidate) continue;

    if (candidate.includes("\t")) {
      const cols = candidate
        .split("\t")
        .map((c) => c.trim())
        .filter((c) => /[A-Za-z]{2,}/.test(c));
      if (cols.length === 0) continue;
      // Pick longest alphabetic cell (ignores Bil / KP / Kelas / Jantina columns)
      candidate = cols.reduce((best, cur) => (cur.length > best.length ? cur : best), cols[0]);
    }

    // Strip leading bullets or list numbers like "- ", "* ", "1.", "01)", "12 - ", "12 "
    candidate = candidate
      .replace(/^\s*[-*•]+\s*/, "")
      .replace(/^\s*\d+\s*[\.\)\-:]\s*/, "")
      .replace(/^\s*\d+\s+(?=[A-Za-z])/, "")
      .trim();
    candidate = candidate.replace(/\s{2,}/g, " ");

    const upper = candidate.toUpperCase();
    // Skip common spreadsheet headers
    if (
      candidate.length < 2 ||
      upper === "NAMA" ||
      upper === "NAMA MURID" ||
      upper === "NAMA PELAJAR" ||
      upper === "NAME" ||
      upper === "BIL" ||
      upper === "KELAS"
    ) {
      continue;
    }

    if (!seen.has(upper)) {
      seen.add(upper);
      out.push(candidate);
    }
  }

  return out;
}

/** Normalize Malaysian student name for OCR-tolerant fuzzy comparison */
function normalizeForMatch(text: string): string {
  let s = text
    .toUpperCase()
    // Fix common handwriting OCR digit/letter confusions (e.g. "2IDAN" -> "ZIDAN", "HA1IQ" -> "HAIIQ")
    .replace(/0/g, "O")
    .replace(/1/g, "I")
    .replace(/2/g, "Z")
    .replace(/3/g, "E")
    .replace(/4/g, "A")
    .replace(/5/g, "S")
    .replace(/6/g, "G")
    .replace(/7/g, "T")
    .replace(/8/g, "B")
    // Strip punctuation
    .replace(/[^A-Z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Canonicalize common Malaysian name prefixes/abbreviations
  const tokens = s.split(" ").filter(Boolean).map((tok) => {
    if (tok === "MUHD" || tok === "MOHD" || tok === "MD" || tok === "MUHAMAD" || tok === "MOHAMAD" || tok === "MOHAMMAD" || tok === "MHD") {
      return "MUHAMMAD";
    }
    if (tok === "BT" || tok === "BTE" || tok === "BNT") return "BINTI";
    if (tok === "B" || tok === "BN") return "BIN";
    if (tok === "ABD") return "ABDUL";
    return tok;
  });

  return tokens.join(" ");
}

/** Secondary phonetic/visual skeleton collapsing handwriting lookalikes (V/D/U, I/L, M/N, A/E) */
function ocrVisualSkeleton(s: string): string {
  return s
    .replace(/RN/g, "M")
    .replace(/VV/g, "W")
    .replace(/CL/g, "D")
    .replace(/II/g, "U")
    .replace(/Y/g, "I")
    .replace(/Z/g, "S")
    .replace(/PH/g, "F")
    .replace(/Q/g, "K")
    .replace(/(.)\1+/g, "$1");
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function levSim(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

/** Character bigram Dice similarity — resilient to handwriting letter insertions/swaps */
function bigramDiceSim(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return levSim(a, b);
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = counts.get(bg) || 0;
    if (c > 0) {
      matches++;
      counts.set(bg, c - 1);
    }
  }
  return (2 * matches) / (a.length - 1 + (b.length - 1));
}

/**
 * Semi-global prefix/substring similarity: how well does `shortStr` match any aligned prefix
 * of `longStr`? Crucial when long student names get slightly clipped at the right edge of the box!
 */
function prefixAwareSim(ocrStr: string, rosterStr: string): number {
  if (!ocrStr || !rosterStr) return 0;
  const full = levSim(ocrStr, rosterStr);
  if (ocrStr.length >= rosterStr.length) return full;

  // Compare ocrStr against prefix of rosterStr of similar length (+15% slack)
  const prefLen = Math.min(rosterStr.length, Math.round(ocrStr.length * 1.12));
  const pref = rosterStr.slice(0, prefLen);
  const prefScore = levSim(ocrStr, pref);

  // Also check if ocrStr matches a single distinctive word / nickname (e.g. "ZIDAN" inside "MUHAMMAD ZIDAN BIN ...")
  const rosterTokens = rosterStr.split(" ").filter(Boolean);
  let bestSingleToken = 0;
  if (ocrStr.split(" ").length <= 2) {
    for (const rt of rosterTokens) {
      if (rt.length >= 3 && !COMMON_STOP_TOKENS.has(rt)) {
        const s = levSim(ocrStr, rt);
        if (s > bestSingleToken) bestSingleToken = s;
      }
    }
  }

  return Math.max(full, prefScore * 0.96, bestSingleToken * 0.93);
}

/**
 * Distinctive-token weighted alignment score:
 * Gives 3x weight to distinctive names (e.g. "AKHTAR", "INSYIRAH", "NAIMULLAH", "ZIDAN")
 * and 0.35x weight to ultra-common Malay prefixes ("MUHAMMAD", "NUR", "BIN", "BINTI")
 * so "Muhammad Akhtar" never falsely collides with "Muhammad Haziq"!
 */
function distinctiveTokenScore(ocrNorm: string, rosterNorm: string): number {
  const oToks = ocrNorm.split(" ").filter((t) => t.length >= 2);
  const rToks = rosterNorm.split(" ").filter((t) => t.length >= 2);
  if (oToks.length === 0 || rToks.length === 0) return 0;

  let weightedSum = 0;
  let totalWeight = 0;

  for (const ot of oToks) {
    const isStop = COMMON_STOP_TOKENS.has(ot);
    const weight = isStop ? 0.35 : Math.min(3.2, 1.4 + ot.length * 0.22);
    const oSkel = ocrVisualSkeleton(ot);

    let bestTok = 0;
    for (const rt of rToks) {
      let s = levSim(ot, rt);
      // Also allow prefix match on clipped last token (e.g. "NAIMULLA" -> "NAIMULLAH")
      if (ot.length >= 3 && rt.length > ot.length) {
        const ps = levSim(ot, rt.slice(0, ot.length)) * 0.95;
        if (ps > s) s = ps;
      }
      // Visual lookalike skeleton bonus (e.g. "VANISH" vs "DANISH", "lNSYRAH" vs "INSYIRAH")
      const skelSim = levSim(oSkel, ocrVisualSkeleton(rt)) * 0.92;
      if (skelSim > s) s = skelSim;
      if (s > bestTok) bestTok = s;
    }

    weightedSum += bestTok * weight;
    totalWeight += weight;
  }

  return totalWeight > 0 ? weightedSum / totalWeight : 0;
}

/**
 * Matches raw handwriting OCR text against a class roster and returns the exact official verbatim name.
 */
export function matchNameToRoster(
  rawOcrInput: string,
  roster: string[],
  alreadyScannedNames?: Set<string>,
): RosterMatchResult {
  const rawOcr = cleanRawOcrName(rawOcrInput);
  if (!rawOcr) {
    return {
      finalName: "",
      rawOcr: "",
      matchedFromRoster: false,
      score: 0,
      confidence: "low",
      candidates: [],
    };
  }

  if (!roster || roster.length === 0) {
    return {
      finalName: rawOcr,
      rawOcr,
      matchedFromRoster: false,
      score: 0,
      confidence: "low",
      candidates: [],
    };
  }

  const ocrNorm = normalizeForMatch(rawOcr);
  const ocrCompact = ocrNorm.replace(/\s+/g, "");
  const ocrSkel = ocrVisualSkeleton(ocrCompact);

  const scored: Array<RosterMatchCandidate & { rawScore: number; claimed: boolean }> = [];

  for (const officialName of roster) {
    const rNorm = normalizeForMatch(officialName);
    const rCompact = rNorm.replace(/\s+/g, "");
    const rSkel = ocrVisualSkeleton(rCompact);

    const tokScore = distinctiveTokenScore(ocrNorm, rNorm);
    const prefScore = prefixAwareSim(ocrNorm, rNorm);
    const compactScore = prefixAwareSim(ocrCompact, rCompact);
    const skelScore = prefixAwareSim(ocrSkel, rSkel);
    const diceScore = bigramDiceSim(ocrCompact, rCompact);

    const rawScore = Math.min(
      1,
      tokScore * 0.45 +
        prefScore * 0.20 +
        compactScore * 0.14 +
        skelScore * 0.11 +
        diceScore * 0.10,
    );

    const claimed = Boolean(
      alreadyScannedNames && alreadyScannedNames.has(officialName.toUpperCase()),
    );
    const combined = Math.min(1, rawScore + (!claimed && alreadyScannedNames ? 0.02 : 0));

    scored.push({
      name: officialName,
      score: combined,
      rawScore,
      claimed,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const top1 = scored[0];
  const top2 = scored[1];
  const margin = top2 ? top1.score - top2.score : top1.score;

  // Require at least 4 alphabetic chars to trust a roster auto-lock
  const alphaLen = ocrCompact.length;
  let chosen = top1;
  let matched =
    alphaLen >= 4 &&
    (top1.rawScore >= 0.58 ||
      (top1.rawScore >= 0.46 && margin >= 0.06) ||
      (top1.rawScore >= 0.42 && margin >= 0.10));

  // Elimination boost: when other papers in the same class/exam already claimed most roster names,
  // check the remaining UNCLAIMED roster students (crucial for cursive handwriting among last few papers!).
  if (!matched && alreadyScannedNames && alreadyScannedNames.size > 0 && alphaLen >= 5) {
    const unclaimed = scored.filter((s) => !s.claimed);
    if (unclaimed.length > 0) {
      const u1 = unclaimed[0];
      const u2 = unclaimed[1];
      const uMargin = u2 ? u1.rawScore - u2.rawScore : u1.rawScore;
      if (
        u1.rawScore >= 0.40 ||
        (u1.rawScore >= 0.33 && uMargin >= 0.07) ||
        (unclaimed.length === 1 && u1.rawScore >= 0.28)
      ) {
        chosen = u1;
        matched = true;
      }
    }
  }

  // Present unclaimed candidates first when tie-breaking suggestions
  const topCandidates: RosterMatchCandidate[] = [
    chosen,
    ...scored.filter((s) => s.name !== chosen.name),
  ]
    .slice(0, 3)
    .map((s) => ({ name: s.name, score: s.score }));

  const confidence: "high" | "medium" | "low" =
    matched && chosen.rawScore >= 0.70 ? "high" : matched ? "medium" : "low";

  return {
    finalName: matched ? chosen.name : rawOcr,
    rawOcr,
    matchedFromRoster: matched,
    score: chosen.rawScore,
    confidence,
    candidates: topCandidates,
  };
}

// ==========================================
// LOCAL ROSTER STORAGE HELPERS
// ==========================================

export function rosterDocId(kelas: string): string {
  const norm = (kelas || "kelas_umum").trim().toLowerCase();
  const slug = norm.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  // Deterministic 32-bit FNV-1a suffix avoids slug collisions (e.g. "5-A" vs "5 A")
  let hash = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  return `${slug || "kelas"}_${hex}`;
}

function rosterStorageKey(userKey: string, kelas: string): string {
  const safeUser = (userKey || "local").trim();
  const safeKelas = (kelas || "Kelas Umum").trim().toLowerCase();
  return `cikguscan_roster_${safeUser}_${safeKelas}`;
}

export function loadClassRoster(userKey: string, kelas: string): string[] {
  try {
    const raw = localStorage.getItem(rosterStorageKey(userKey, kelas));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string" && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export function saveClassRoster(userKey: string, kelas: string, names: string[]): string[] {
  const cleaned = parseRosterText(names.join("\n"));
  try {
    localStorage.setItem(rosterStorageKey(userKey, kelas), JSON.stringify(cleaned));
  } catch (e) {
    console.error("Gagal simpan roster kelas:", e);
  }
  return cleaned;
}
