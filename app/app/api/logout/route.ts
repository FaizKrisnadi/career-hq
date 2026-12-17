import { extractCookieValue, revokeSessionToken, SESSION_COOKIE } from "@/lib/session";

export async function POST(req: Request) {
  const token = extractCookieValue(req.headers.get("cookie"), SESSION_COOKIE);
  if (token) {
    await revokeSessionToken(token);
  }
  const res = Response.json({ ok: true });
  res.headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  );
  return res;
}
