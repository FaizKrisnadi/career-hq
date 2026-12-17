import { getEnv } from "./env";
import { timingSafeEqualStrings } from "./crypto";

/** Timing-safe bearer check against ENGINE_API_KEY. Returns a 401 Response, or null when authorized. */
export async function checkEngineAuth(req: Request): Promise<Response | null> {
  const expected = getEnv().ENGINE_API_KEY;
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!expected || !token) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!(await timingSafeEqualStrings(token, expected))) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}
