import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getEnv } from "./env";
import { db } from "./db";
import { base64UrlDecode, base64UrlEncode, hmacSign, hmacVerify } from "./crypto";

export const SESSION_COOKIE = "hq_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export interface SessionClaims {
  jti: string;
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function randomJti(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function getSessionSecret(): string | null {
  const secret = getEnv().SESSION_SECRET;
  return secret && secret.length > 0 ? secret : null;
}

export async function signSessionToken(
  claims: SessionClaims,
  secret: string,
): Promise<string> {
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
  const sigBytes = await hmacSign(secret, payloadB64);
  const sigB64 = base64UrlEncode(sigBytes);
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verify HMAC signature and structural validity of a session token.
 * When `ignoreExpiration` is true (used by logout revocation), signature is still
 * verified in constant time so unauthenticated callers cannot revoke arbitrary JTIs.
 */
export async function parseSignedToken(
  token: string,
  secret: string,
  opts: { nowSec?: number; ignoreExpiration?: boolean } = {},
): Promise<SessionClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const sigBytes = base64UrlDecode(sigB64);
  if (!sigBytes || sigBytes.byteLength !== 32) return null;

  const validSig = await hmacVerify(secret, payloadB64, sigBytes);
  if (!validSig) return null;

  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  const { jti, exp } = parsed as { jti?: unknown; exp?: unknown };
  if (typeof jti !== "string" || jti.length < 16) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (!opts.ignoreExpiration && exp <= nowSec) return null;

  return { jti, exp };
}

/**
 * Issue a new signed expiring session token and persist its JTI in D1 so
 * expiration and logout revocation are enforced server-side.
 */
export async function createSession(
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ token: string; jti: string; exp: number; maxAge: number } | null> {
  const secret = getSessionSecret();
  if (!secret) return null;

  const jti = randomJti();
  const exp = nowSec + SESSION_TTL_SECONDS;
  const token = await signSessionToken({ jti, exp }, secret);

  await db().batch([
    db().prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind(nowSec),
    db()
      .prepare("INSERT INTO sessions (jti, expires_at) VALUES (?1, ?2)")
      .bind(jti, exp),
  ]);

  return { token, jti, exp, maxAge: SESSION_TTL_SECONDS };
}

export async function verifySessionToken(
  token: string | undefined | null,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!token) return false;
  const secret = getSessionSecret();
  if (!secret) return false;

  const claims = await parseSignedToken(token, secret, { nowSec });
  if (!claims) return false;

  const row = await db()
    .prepare("SELECT jti, expires_at, revoked_at FROM sessions WHERE jti = ?1")
    .bind(claims.jti)
    .first<{ jti: string; expires_at: number; revoked_at: number | null }>();

  if (!row) return false;
  if (row.revoked_at !== null) return false;
  if (row.expires_at <= nowSec) return false;
  return true;
}

export async function revokeSessionToken(
  token: string | undefined | null,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!token) return false;
  const secret = getSessionSecret();
  if (!secret) return false;

  const claims = await parseSignedToken(token, secret, {
    nowSec,
    ignoreExpiration: true,
  });
  if (!claims) return false;

  await db()
    .prepare("UPDATE sessions SET revoked_at = ?2 WHERE jti = ?1 AND revoked_at IS NULL")
    .bind(claims.jti, nowSec)
    .run();
  return true;
}

export function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

export async function isAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  return verifySessionToken(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function requireSession(): Promise<void> {
  if (!(await isAuthenticated())) redirect("/login");
}
