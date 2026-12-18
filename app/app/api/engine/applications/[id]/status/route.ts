import { checkEngineAuth } from "@/lib/auth";
import { transitionStatus } from "@/lib/db";
import { parsePositiveInt, VALID_STATUSES, VALID_STATUS_SOURCES } from "@/lib/validation";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await checkEngineAuth(req);
  if (denied) return denied;
  const { id } = await ctx.params;
  const appId = parsePositiveInt(id);
  if (appId === null) {
    return Response.json({ error: "invalid id" }, { status: 400 });
  }

  let body: { status?: string; source?: string; note?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }
  if (!body.status) return Response.json({ error: "status required" }, { status: 400 });
  if (!VALID_STATUSES.has(body.status)) {
    return Response.json({ error: "invalid status" }, { status: 400 });
  }
  const source = body.source ?? "engine";
  if (!VALID_STATUS_SOURCES.has(source)) {
    return Response.json({ error: "invalid source" }, { status: 400 });
  }

  try {
    const result = await transitionStatus(appId, body.status, source, body.note);
    if (!result) return Response.json({ error: "application not found" }, { status: 404 });
    return Response.json(result);
  } catch (e) {
    console.error("status transition failed:", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
