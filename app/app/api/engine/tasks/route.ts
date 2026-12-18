import { checkEngineAuth } from "@/lib/auth";
import { createTask, listTasks, type TaskKind } from "@/lib/db";
import { VALID_TASK_KINDS, VALID_TASK_STATUSES } from "@/lib/validation";

export async function GET(req: Request) {
  const denied = await checkEngineAuth(req);
  if (denied) return denied;
  const status = new URL(req.url).searchParams.get("status") ?? undefined;
  if (status !== undefined && !VALID_TASK_STATUSES.has(status)) {
    return Response.json({ error: "invalid status" }, { status: 400 });
  }
  return Response.json({ tasks: await listTasks(status) });
}

export async function POST(req: Request) {
  const denied = await checkEngineAuth(req);
  if (denied) return denied;
  let body: { kind?: string; payload?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }
  if (!body.kind || !VALID_TASK_KINDS.has(body.kind)) {
    return Response.json({ error: "unknown task kind" }, { status: 400 });
  }
  const task = await createTask(body.kind as TaskKind, body.payload);
  return Response.json({ task }, { status: 201 });
}
