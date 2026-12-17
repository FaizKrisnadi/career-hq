import { checkEngineAuth } from "@/lib/auth";
import { db } from "@/lib/db";
import { parsePositiveInt } from "@/lib/validation";

const KINDS = new Set(["cv", "cover_letter", "interview_prep", "followup", "report", "other"]);
const LANGS = new Set(["en", "id"]);

/** Push a generated document (text + lint results) atomically with doc_versions v1. */
export async function POST(req: Request) {
  const denied = await checkEngineAuth(req);
  if (denied) return denied;
  let body: {
    application_id?: number;
    kind?: string;
    language?: string;
    title?: string;
    text_content?: string;
    r2_key?: string;
    lint?: unknown;
    meta?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }
  if (!body.kind || !KINDS.has(body.kind)) {
    return Response.json({ error: "invalid kind" }, { status: 400 });
  }
  const language = body.language ?? "en";
  if (!LANGS.has(language)) return Response.json({ error: "invalid language" }, { status: 400 });
  if (!body.text_content) return Response.json({ error: "text_content required" }, { status: 400 });

  let applicationId: number | null = null;
  if (body.application_id !== undefined && body.application_id !== null) {
    applicationId = parsePositiveInt(body.application_id);
    if (applicationId === null) {
      return Response.json({ error: "invalid application_id" }, { status: 400 });
    }
  }

  const database = db();
  const [docRes] = await database.batch([
    database
      .prepare(
        "INSERT INTO documents (application_id, kind, language, title, text_content, r2_key, meta_json) " +
          "VALUES (?1,?2,?3,?4,?5,?6,?7) RETURNING *",
      )
      .bind(
        applicationId,
        body.kind,
        language,
        body.title ?? null,
        body.text_content,
        body.r2_key ?? null,
        body.meta ? JSON.stringify(body.meta) : null,
      ),
    database
      .prepare(
        "INSERT INTO doc_versions (document_id, version, text_content, r2_key, lint_json) " +
          "VALUES (last_insert_rowid(), 1, ?1, ?2, ?3)",
      )
      .bind(body.text_content, body.r2_key ?? null, body.lint ? JSON.stringify(body.lint) : null),
  ]);

  const doc = (docRes.results as Record<string, unknown>[] | undefined)?.[0];
  if (!doc) return Response.json({ error: "insert failed" }, { status: 500 });

  return Response.json({ document: doc }, { status: 201 });
}
