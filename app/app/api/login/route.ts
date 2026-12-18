import { getEnv } from "@/lib/env";
import { db } from "@/lib/db";
import { sha256Hex, timingSafeEqualStrings } from "@/lib/crypto";
import { createSession, SESSION_COOKIE } from "@/lib/session";

const RATE_WINDOW_SECONDS = 15 * 60; // 15 minutes
const MAX_FAILED_ATTEMPTS = 5;

function clientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const xff = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "unknown";
}

export async function POST(req: Request) {
  let body: { key?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }

  const env = getEnv();
  const expectedPassword = env.DASHBOARD_PASSWORD;
  const sessionSecret = env.SESSION_SECRET;
  if (!expectedPassword || !sessionSecret) {
    return Response.json({ error: "dashboard auth not configured" }, { status: 503 });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ipHash = await sha256Hex(clientIp(req));

  const attemptRow = await db()
    .prepare("SELECT attempts, window_start, locked_until FROM login_attempts WHERE ip_hash = ?1")
    .bind(ipHash)
    .first<{ attempts: number; window_start: number; locked_until: number | null }>();

  if (attemptRow?.locked_until && attemptRow.locked_until > nowSec) {
    const retryAfter = attemptRow.locked_until - nowSec;
    return Response.json(
      { error: "too many attempts" },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  const providedKey = typeof body.key === "string" ? body.key : "";
  const valid =
    providedKey.length > 0 && (await timingSafeEqualStrings(providedKey, expectedPassword));

  if (!valid) {
    const withinWindow =
      attemptRow !== null && nowSec - attemptRow.window_start < RATE_WINDOW_SECONDS;
    const nextAttempts = withinWindow ? attemptRow.attempts + 1 : 1;
    const windowStart = withinWindow ? attemptRow.window_start : nowSec;
    const lockedUntil = nextAttempts >= MAX_FAILED_ATTEMPTS ? nowSec + RATE_WINDOW_SECONDS : null;

    await db()
      .prepare(
        "INSERT INTO login_attempts (ip_hash, attempts, window_start, locked_until) " +
          "VALUES (?1, ?2, ?3, ?4) " +
          "ON CONFLICT(ip_hash) DO UPDATE SET attempts = ?2, window_start = ?3, locked_until = ?4",
      )
      .bind(ipHash, nextAttempts, windowStart, lockedUntil)
      .run();

    if (lockedUntil) {
      return Response.json(
        { error: "too many attempts" },
        { status: 429, headers: { "Retry-After": String(RATE_WINDOW_SECONDS) } },
      );
    }
    return Response.json({ error: "invalid key" }, { status: 401 });
  }

  await db().prepare("DELETE FROM login_attempts WHERE ip_hash = ?1").bind(ipHash).run();

  const session = await createSession(nowSec);
  if (!session) {
    return Response.json({ error: "dashboard auth not configured" }, { status: 503 });
  }

  const res = Response.json({ ok: true });
  res.headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE}=${session.token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${session.maxAge}`,
  );
  return res;
}
