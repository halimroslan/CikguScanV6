import firebaseConfig from "../firebase-applet-config.json";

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

const MAX_PROMPT_CHARS = 24_000;
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_MAX_REQUESTS = 25;

// Warm-instance sliding-window rate limiter per verified UID / IP
const rateBuckets = new Map<string, number[]>();

function isRateLimited(bucketKey: string): boolean {
  const now = Date.now();
  const prev = rateBuckets.get(bucketKey) || [];
  const recent = prev.filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(bucketKey, recent);
    return true;
  }
  recent.push(now);
  rateBuckets.set(bucketKey, recent);

  // Prevent unbounded memory growth across warm invocations
  if (rateBuckets.size > 2000) {
    for (const [k, list] of rateBuckets.entries()) {
      if (list.length === 0 || now - list[list.length - 1] >= RATE_WINDOW_MS) {
        rateBuckets.delete(k);
      }
    }
  }
  return false;
}

function getHeader(req: VercelRequest, name: string): string {
  const raw = req.headers[name.toLowerCase()] ?? req.headers[name];
  if (Array.isArray(raw)) return raw[0] || "";
  return typeof raw === "string" ? raw : "";
}

function isAllowedOrigin(origin: string): boolean {
  if (!origin) return true; // Same-origin requests may omit Origin
  try {
    const u = new URL(origin);
    if (u.protocol === "https:") {
      if (u.hostname === "cikguscan.vercel.app") return true;
      if (/^cikguscan-[a-z0-9-]+\.vercel\.app$/i.test(u.hostname)) return true;
      const extraOrigin = process.env.ALLOWED_ORIGIN;
      if (extraOrigin && origin === extraOrigin) return true;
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

async function verifyFirebaseIdToken(idToken: string): Promise<{ uid: string; emailVerified: boolean } | null> {
  const apiKey = process.env.FIREBASE_WEB_API_KEY || firebaseConfig.apiKey;
  if (!apiKey || !idToken || idToken.length > 8192) return null;

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      users?: Array<{ localId?: string; emailVerified?: boolean }>;
    };
    const user = data.users?.[0];
    if (!user?.localId) return null;
    return { uid: user.localId, emailVerified: Boolean(user.emailVerified) };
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

async function callGemini(apiKey: string, model: string, prompt: string): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      }),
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
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || "").join("").trim();
  if (!text) throw new Error("Empty Gemini response");
  return text;
}

async function callOpenRouter(apiKey: string, prompt: string): Promise<string> {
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
      messages: [{ role: "user", content: prompt }],
      temperature: 0.7,
    }),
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

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Kaedah permintaan tidak dibenarkan." });
    return;
  }

  const origin = getHeader(req, "origin");
  if (!isAllowedOrigin(origin)) {
    res.status(403).json({ error: "Sumber permintaan tidak dibenarkan." });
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

  const clientIp = getHeader(req, "x-forwarded-for").split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown";
  if (isRateLimited(`uid:${verified.uid}`) || isRateLimited(`ip:${clientIp}`)) {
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
        const text = await callGemini(key, model, prompt);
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
      const text = await callOpenRouter(openRouterKey, prompt);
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
