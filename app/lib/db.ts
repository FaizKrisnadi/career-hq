import { getEnv } from "./env";
import { VALID_STATUSES, VALID_STATUS_SOURCES } from "./validation";

export type TaskKind =
  | "intake"
  | "fit"
  | "tailor_cv"
  | "cover_letter"
  | "interview_prep"
  | "sweep"
  | "writeback"
  | "export"
  | "import_parse";

export type AppStatus =
  | "discovered"
  | "researching"
  | "drafting"
  | "ready"
  | "applied"
  | "interview"
  | "offer"
  | "outcome"
  | "rejected"
  | "withdrawn";

export interface Task {
  id: number;
  kind: TaskKind;
  payload_json: string;
  status: "pending" | "claimed" | "done" | "failed";
  claimed_at: string | null;
  finished_at: string | null;
  result_json: string | null;
  error: string | null;
  created_at: string;
}

export function db() {
  return getEnv().DB;
}

export async function listTasks(status?: string): Promise<Task[]> {
  const stmt =
    status !== undefined
      ? db().prepare("SELECT * FROM tasks WHERE status = ? ORDER BY id ASC LIMIT 200").bind(status)
      : db().prepare("SELECT * FROM tasks ORDER BY id ASC LIMIT 200");
  const { results } = await stmt.all<Task>();
  return results;
}

export async function createTask(kind: TaskKind, payload: unknown): Promise<Task> {
  const payloadJson = JSON.stringify(payload ?? {});
  const res = await db()
    .prepare("INSERT INTO tasks (kind, payload_json) VALUES (?1, ?2) RETURNING *")
    .bind(kind, payloadJson)
    .first<Task>();
  if (!res) throw new Error("task insert failed");
  return res;
}

export async function claimTask(id: number): Promise<Task | null> {
  return db()
    .prepare(
      "UPDATE tasks SET status = 'claimed', claimed_at = datetime('now') " +
        "WHERE id = ?1 AND status = 'pending' RETURNING *",
    )
    .bind(id)
    .first<Task>();
}

export async function completeTask(
  id: number,
  opts: { result?: unknown; error?: string },
): Promise<Task | null> {
  const resultJson = opts.result !== undefined ? JSON.stringify(opts.result) : null;
  const status = opts.error ? "failed" : "done";
  return db()
    .prepare(
      "UPDATE tasks SET status = ?2, result_json = ?3, error = ?4, finished_at = datetime('now') " +
        "WHERE id = ?1 AND status = 'claimed' RETURNING *",
    )
    .bind(id, status, resultJson, opts.error ?? null)
    .first<Task>();
}

/**
 * Atomic append-only status transition (career-ops status-log.tsv semantics):
 * executes status_log insert, writeback task enqueue, and application update in a
 * single D1 batch transaction so no partial writes or status races can occur.
 */
export async function transitionStatus(
  applicationId: number,
  toStatus: string,
  source: string,
  note?: string,
): Promise<{ application: Record<string, unknown>; transition: Record<string, unknown> } | null> {
  if (!VALID_STATUSES.has(toStatus)) {
    throw new Error(`invalid status: ${toStatus}`);
  }
  if (!VALID_STATUS_SOURCES.has(source)) {
    throw new Error(`invalid source: ${source}`);
  }

  const noteVal = note ?? null;
  const database = db();

  const [logRes, , updateRes] = await database.batch([
    database
      .prepare(
        "INSERT INTO status_log (application_id, date, from_status, to_status, source, note) " +
          "SELECT id, datetime('now'), COALESCE(status, '-'), ?2, ?3, ?4 FROM applications WHERE id = ?1 " +
          "RETURNING from_status",
      )
      .bind(applicationId, toStatus, source, noteVal),
    database
      .prepare(
        "INSERT INTO tasks (kind, payload_json) " +
          "SELECT 'writeback', json_object('type', 'status_change', 'application_id', id, 'from', COALESCE(status, '-'), 'to', ?2, 'note', ?3) " +
          "FROM applications WHERE id = ?1",
      )
      .bind(applicationId, toStatus, noteVal),
    database
      .prepare(
        "UPDATE applications SET status = ?2, updated_at = datetime('now') WHERE id = ?1 RETURNING *",
      )
      .bind(applicationId, toStatus),
  ]);

  const updated = (updateRes.results as Record<string, unknown>[] | undefined)?.[0];
  if (!updated) return null;

  const from =
    ((logRes.results as { from_status?: string }[] | undefined)?.[0]?.from_status) ?? "-";

  return {
    application: updated,
    transition: { from, to: toStatus, source, note: noteVal },
  };
}

export async function logEngineEvent(
  taskId: number | null,
  event: string,
  detail?: unknown,
): Promise<void> {
  await db()
    .prepare("INSERT INTO engine_log (task_id, event, detail_json) VALUES (?1, ?2, ?3)")
    .bind(taskId, event, detail !== undefined ? JSON.stringify(detail) : null)
    .run();
}
