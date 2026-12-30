const FIREBASE_PROJECT_ID = "gen-lang-client-0414668770";
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const FIREBASE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

declare const process: {
  env: Record<string, string | undefined>;
};

interface VercelRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  socket?: { remoteAddress?: string };
}

interface VercelResponse {
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
  end: (body?: string) => void;
}

interface GoogleJwk {
  kid: string;
  kty: string;
  alg?: string;
  n: string;
  e: string;
}

const MAX_PROMPT_CHARS = 24_000;
const MAX_IMAGE_BASE64_CHARS = 2_500_000; // ~1.8 MB binary max
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_MAX_REQUESTS = 25;
const BURST_WINDOW_MS = 60 * 1000; // 1 minute
const BURST_MAX_REQUESTS = 8;
const JWKS_MISS_COOLDOWN_MS = 60 * 1000; // Prevents cache-miss amplification via random kid flooding
const UPSTREAM_TIMEOUT_MS = 25_000;
const JWKS_TIMEOUT_MS = 8_000;

interface ImageAttachment {
  base64: string;
  mimeType: string;
}

// Warm-instance sliding-window rate limiter per verified UID / IP
const rateBuckets = new Map<string, number[]>();

// Cached Google Firebase SecureToken JWKs (refreshed per Cache-Control max-age)
let jwksCache: { keys: Map<string, GoogleJwk>; expiresAt: number; lastFetchedAt: number } = {
  keys: new Map(),
  expiresAt: 0,
  lastFetchedAt: 0,
};

function checkRateLimit(bucketKey: string): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const prev = rateBuckets.get(bucketKey) || [];
  const recent = prev.filter((ts) => now - ts < RATE_WINDOW_MS);
  const recentBurst = recent.filter((ts) => now - ts < BURST_WINDOW_MS);

  if (recentBurst.length >= BURST_MAX_REQUESTS) {
    rateBuckets.set(bucketKey, recent);
    const oldestBurst = recentBurst[0];
    const retryAfterSec = Math.max(1, Math.ceil((BURST_WINDOW_MS - (now - oldestBurst)) / 1000));
    return { limited: true, retryAfterSec };
  }

  if (recent.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(bucketKey, recent);
    const oldestWindow = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldestWindow)) / 1000));
    return { limited: true, retryAfterSec };
  }

  recent.push(now);
  rateBuckets.set(bucketKey, recent);

  if (rateBuckets.size > 2000) {
    for (const [k, list] of rateBuckets.entries()) {
      if (list.length === 0 || now - list[list.length - 1] >= RATE_WINDOW_MS) {
        rateBuckets.delete(k);
      }
    }
  }
  return { limited: false, retryAfterSec: 0 };
}

function getHeader(req: VercelRequest, name: string): string {
  const raw = req.headers[name.toLowerCase()] ?? req.headers[name];
  if (Array.isArray(raw)) return raw[0] || "";
  return typeof raw === "string" ? raw : "";
}

function isAllowedOriginUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "https:") {
      if (u.hostname === "cikguscan.vercel.app") return true;
      if (/^cikguscan-[a-z0-9-]+\.vercel\.app$/i.test(u.hostname)) return true;
      const extraOrigin = process.env.ALLOWED_ORIGIN;
      if (extraOrigin && u.origin === extraOrigin) return true;
    }
    if (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function isAllowedBrowserRequest(req: VercelRequest): boolean {
  const origin = getHeader(req, "origin").trim();
  if (origin) {
    return isAllowedOriginUrl(origin);
  }
  const referer = getHeader(req, "referer").trim();
  if (referer && isAllowedOriginUrl(referer)) {
    return true;
  }
  const secFetchSite = getHeader(req, "sec-fetch-site").trim().toLowerCase();
  if (secFetchSite === "same-origin") {
    return true;
  }
  return false;
}

function base64UrlToBytes(input: string): Uint8Array {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const text = new TextDecoder().decode(base64UrlToBytes(segment));
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function getFirebaseJwk(kid: string): Promise<GoogleJwk | null> {
  const now = Date.now();
  if (jwksCache.expiresAt > now) {
    const cached = jwksCache.keys.get(kid);
    if (cached) return cached;
    // Allow one forced refresh on rotated kid, rate-limited by cooldown to prevent kid-flooding DoS
    if (now - jwksCache.lastFetchedAt < JWKS_MISS_COOLDOWN_MS) {
      return null;
    }
  }

  try {
    const res = await fetch(FIREBASE_JWKS_URL, {
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    });
    if (!res.ok) return null;

    const cc = res.headers.get("cache-control") || "";
    const maxAgeMatch = cc.match(/max-age=(\d+)/i);
    const maxAgeSec = maxAgeMatch ? Math.min(86_400, Math.max(300, Number(maxAgeMatch[1]))) : 3600;

    const data = (await res.json()) as { keys?: GoogleJwk[] };
    const map = new Map<string, GoogleJwk>();
    for (const k of data.keys || []) {
      if (k.kid && k.kty === "RSA" && k.n && k.e) {
        map.set(k.kid, k);
      }
    }
    jwksCache = { keys: map, expiresAt: now + maxAgeSec * 1000, lastFetchedAt: now };
    return map.get(kid) || null;
  } catch {
    return null;
  }
}

// Cryptographically verifies Firebase Auth ID Token (RS256) against Google's official SecureToken JWKS.
// Works independently of Firebase Web API Key HTTP Referrer restrictions.
async function verifyFirebaseIdToken(
  idToken: string,
): Promise<{ uid: string; emailVerified: boolean } | null> {
  if (!idToken || idToken.length > 8192) return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodeBase64UrlJson<{
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    email_verified?: boolean;
  }>(payloadB64);

  if (!header || !payload) return null;
  if (header.alg !== "RS256" || !header.kid) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT_ID) return null;
  if (payload.iss !== FIREBASE_ISSUER) return null;
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 128) return null;
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  if (typeof payload.iat !== "number" || payload.iat > nowSec + 300) return null;
  if (typeof payload.auth_time === "number" && payload.auth_time > nowSec + 300) return null;

  const jwk = await getFirebaseJwk(header.kid);
  if (!jwk) return null;

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const sigBuf = sigBytes.buffer.slice(
      sigBytes.byteOffset,
      sigBytes.byteOffset + sigBytes.byteLength,
    ) as ArrayBuffer;
    const dataBuf = signingInput.buffer.slice(
      signingInput.byteOffset,
      signingInput.byteOffset + signingInput.byteLength,
    ) as ArrayBuffer;

    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBuf, dataBuf);
    if (!valid) return null;

    return {
      uid: payload.sub,
      emailVerified: payload.email_verified === true,
    };
  } catch {
    return null;
  }
}

function collectServerKeys(): { geminiKeys: string[]; openRouterKey: string } {
  const geminiKeys: string[] = [];
  const multi = process.env.GEMINI_API_KEYS || "";
  for (const part of multi.split(",")) {
    const trimmed = part.trim();
    if (trimmed && !geminiKeys.includes(trimmed)) geminiKeys.push(trimmed);
  }
  const single = (process.env.GEMINI_API_KEY || "").trim();
  if (single && !geminiKeys.includes(single)) geminiKeys.push(single);

  const openRouterKey = (process.env.OPENROUTER_API_KEY || "").trim();
  return { geminiKeys, openRouterKey };
}

async function callGemini(
  apiKey: string,
  model: string,
  prompt: string,
  image?: ImageAttachment,
): Promise<string> {
  const parts: Array<Record<string, unknown>> = [{ text: prompt }];
  if (image) {
    parts.push({
      inline_data: {
        mime_type: image.mimeType,
        data: image.base64,
      },
    });
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    },
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({} as Record<string, any>));
    const msg = (errBody as any)?.error?.message || `Gemini HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const outParts = data.candidates?.[0]?.content?.parts || [];
  const text = outParts.map((p) => p.text || "").join("").trim();
  if (!text) throw new Error("Empty Gemini response");
  return text;
}

async function callOpenRouter(
  apiKey: string,
  prompt: string,
  image?: ImageAttachment,
): Promise<string> {
  const userContent = image
    ? [
        { type: "text", text: prompt },
        {
          type: "image_url",
          image_url: { url: `data:${image.mimeType};base64,${image.base64}` },
        },
      ]
    : prompt;

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://cikguscan.vercel.app",
      "X-Title": "CikguScan",
    },
    body: JSON.stringify({
      model: "google/gemini-2.5-flash",
      messages: [{ role: "user", content: userContent }],
      temperature: image ? 0.1 : 0.7,
    }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({} as Record<string, any>));
    const msg = (errBody as any)?.error?.message || `OpenRouter HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content?.trim() || "";
  if (!text) throw new Error("Empty OpenRouter response");
  return text;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Kaedah permintaan tidak dibenarkan." });
    return;
  }

  if (!isAllowedBrowserRequest(req)) {
    res.status(403).json({ error: "Sumber permintaan tidak dibenarkan." });
    return;
  }

  const contentType = getHeader(req, "content-type").toLowerCase();
  if (!contentType.includes("application/json")) {
    res.status(415).json({ error: "Jenis kandungan mestilah application/json." });
    return;
  }

  const authHeader = getHeader(req, "authorization");
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!bearerMatch) {
    res.status(401).json({ error: "Sila log masuk dengan akaun Google terlebih dahulu untuk menggunakan AI." });
    return;
  }

  const verified = await verifyFirebaseIdToken(bearerMatch[1].trim());
  if (!verified || !verified.emailVerified) {
    res.status(401).json({ error: "Sesi log masuk tidak sah atau tamat tempoh. Sila log masuk semula." });
    return;
  }

  const clientIp =
    getHeader(req, "x-forwarded-for").split(",")[0]?.trim() ||
    req.socket?.remoteAddress ||
    "unknown";
  const uidLimit = checkRateLimit(`uid:${verified.uid}`);
  const ipLimit = checkRateLimit(`ip:${clientIp}`);
  if (uidLimit.limited || ipLimit.limited) {
    const retryAfter = Math.max(uidLimit.retryAfterSec, ipLimit.retryAfterSec, 1);
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({
      error: "Had penggunaan sementara dicapai (429). Sila tunggu sebentar atau masukkan API Key Gemini sendiri di Tetapan AI.",
    });
    return;
  }

  let parsedBody: Record<string, unknown> = {};
  if (typeof req.body === "string") {
    try {
      parsedBody = JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      res.status(400).json({ error: "Format permintaan JSON tidak sah." });
      return;
    }
  } else if (req.body && typeof req.body === "object") {
    parsedBody = req.body as Record<string, unknown>;
  }

  const prompt = typeof parsedBody.prompt === "string" ? parsedBody.prompt.trim() : "";
  if (!prompt) {
    res.status(400).json({ error: "Soalan tidak boleh kosong." });
    return;
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    res.status(413).json({ error: "Saiz konteks melebihi had dibenarkan." });
    return;
  }

  let image: ImageAttachment | undefined;
  if (parsedBody.imageBase64 !== undefined && parsedBody.imageBase64 !== null) {
    if (typeof parsedBody.imageBase64 !== "string" || typeof parsedBody.imageMimeType !== "string") {
      res.status(400).json({ error: "Format lampiran imej tidak sah." });
      return;
    }
    const rawMime = parsedBody.imageMimeType.trim().toLowerCase();
    const normMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
    if (!ALLOWED_IMAGE_MIMES.has(normMime)) {
      res.status(400).json({ error: "Jenis imej tidak disokong (guna JPEG, PNG atau WebP)." });
      return;
    }
    const cleanedB64 = parsedBody.imageBase64.replace(/\s+/g, "");
    if (cleanedB64.length === 0 || cleanedB64.length > MAX_IMAGE_BASE64_CHARS) {
      res.status(413).json({ error: "Saiz imej terlalu besar (had maksimum ~1.8 MB)." });
      return;
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(cleanedB64)) {
      res.status(400).json({ error: "Data imej Base64 tidak sah." });
      return;
    }
    image = { base64: cleanedB64, mimeType: normMime };
  }

  const { geminiKeys, openRouterKey } = collectServerKeys();
  if (geminiKeys.length === 0 && !openRouterKey) {
    res.status(503).json({
      error:
        "Kunci AI pelayan belum dikonfigurasi. Sila tetapkan GEMINI_API_KEY dalam Vercel Environment Variables atau masukkan API Key Gemini sendiri di Tetapan AI.",
    });
    return;
  }

  const geminiModels = ["gemini-2.5-flash", "gemini-2.0-flash"];
  let hitQuota = false;

  for (const key of geminiKeys) {
    for (const model of geminiModels) {
      try {
        const text = await callGemini(key, model, prompt, image);
        res.status(200).json({ text });
        return;
      } catch (err: any) {
        if (err?.status === 429 || String(err?.message || "").includes("RESOURCE_EXHAUSTED")) {
          hitQuota = true;
        }
      }
    }
  }

  if (openRouterKey) {
    try {
      const text = await callOpenRouter(openRouterKey, prompt, image);
      res.status(200).json({ text });
      return;
    } catch (err: any) {
      if (err?.status === 429) hitQuota = true;
    }
  }

  if (hitQuota) {
    res.status(429).json({
      error: "Had penggunaan AI percuma pelayan dicapai buat sementara waktu (429). Cuba lagi sebentar lagi atau masukkan API Key anda di Tetapan AI.",
    });
    return;
  }

  res.status(502).json({
    error: "Pelayan AI tidak dapat dihubungi buat masa ini. Sila cuba lagi atau gunakan API Key anda di Tetapan AI.",
  });
}
