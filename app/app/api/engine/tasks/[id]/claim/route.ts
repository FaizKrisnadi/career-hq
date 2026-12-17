import { checkEngineAuth } from "@/lib/auth";
import { claimTask, logEngineEvent } from "@/lib/db";
import { parsePositiveInt } from "@/lib/validation";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await checkEngineAuth(req);
  if (denied) return denied;
  const { id } = await ctx.params;
  const taskId = parsePositiveInt(id);
  if (taskId === null) {
    return Response.json({ error: "invalid id" }, { status: 400 });
  }

  const task = await claimTask(taskId);
  if (!task) return Response.json({ error: "task not pending" }, { status: 409 });
  await logEngineEvent(task.id, "claimed");
  return Response.json({ task });
}
