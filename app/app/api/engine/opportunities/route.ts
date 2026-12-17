import { checkEngineAuth } from "@/lib/auth";
import { db } from "@/lib/db";
import {
  normalizeCompanyKey,
  parsePositiveInt,
  VALID_LIVENESS,
  VALID_OPP_KINDS,
  VALID_OPP_SOURCES,
  VALID_PRIORITIES,
} from "@/lib/validation";

/**
 * Upsert an opportunity. Dedup order (sequential fallback):
 * explicit id → simhash match → normalized company_key + role match.
 * On deduped updates, omitted/null fields preserve existing values via COALESCE.
 */
export async function POST(req: Request) {
  const denied = await checkEngineAuth(req);
  if (denied) return denied;
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }

  let explicitId: number | null = null;
  if (body.id !== undefined && body.id !== null) {
    explicitId = parsePositiveInt(body.id);
    if (explicitId === null) {
      return Response.json({ error: "invalid id" }, { status: 400 });
    }
  }

  if (body.kind !== undefined && body.kind !== null && !VALID_OPP_KINDS.has(String(body.kind))) {
    return Response.json({ error: "invalid kind" }, { status: 400 });
  }
  if (
    body.source !== undefined &&
    body.source !== null &&
    !VALID_OPP_SOURCES.has(String(body.source))
  ) {
    return Response.json({ error: "invalid source" }, { status: 400 });
  }
  if (
    body.liveness !== undefined &&
    body.liveness !== null &&
    !VALID_LIVENESS.has(String(body.liveness))
  ) {
    return Response.json({ error: "invalid liveness" }, { status: 400 });
  }
  if (
    body.priority !== undefined &&
    body.priority !== null &&
    !VALID_PRIORITIES.has(String(body.priority))
  ) {
    return Response.json({ error: "invalid priority" }, { status: 400 });
  }

  const company = body.company !== undefined && body.company !== null ? String(body.company) : null;
  const simhash = body.simhash ? String(body.simhash) : null;
  const companyKey = body.company_key
    ? String(body.company_key)
    : company
      ? normalizeCompanyKey(company)
      : null;
  const role = body.role ? String(body.role) : null;

  let existing: { id: number } | null = null;
  if (explicitId !== null) {
    existing = await db()
      .prepare("SELECT id FROM opportunities WHERE id = ?1")
      .bind(explicitId)
      .first<{ id: number }>();
  }
  if (!existing && simhash) {
    existing = await db()
      .prepare("SELECT id FROM opportunities WHERE simhash = ?1")
      .bind(simhash)
      .first<{ id: number }>();
  }
  if (!existing && companyKey && role) {
    existing = await db()
      .prepare("SELECT id FROM opportunities WHERE company_key = ?1 AND role = ?2")
      .bind(companyKey, role)
      .first<{ id: number }>();
  }

  const deadlineVerified =
    body.deadline_verified === undefined || body.deadline_verified === null
      ? null
      : body.deadline_verified
        ? 1
        : 0;

  if (existing) {
    const row = await db()
      .prepare(
        "UPDATE opportunities SET " +
          "kind=COALESCE(?2, kind), company=COALESCE(?3, company), role=COALESCE(?4, role), " +
          "location=COALESCE(?5, location), url=COALESCE(?6, url), source=COALESCE(?7, source), " +
          "description=COALESCE(?8, description), deadline_at=COALESCE(?9, deadline_at), " +
          "deadline_tz=COALESCE(?10, deadline_tz), deadline_verified=COALESCE(?11, deadline_verified), " +
          "liveness=COALESCE(?12, liveness), priority=COALESCE(?13, priority), " +
          "simhash=COALESCE(?14, simhash), company_key=COALESCE(?15, company_key), " +
          "posting_date=COALESCE(?16, posting_date), trust_score=COALESCE(?17, trust_score), " +
          "trust_flags=COALESCE(?18, trust_flags), verification_note=COALESCE(?19, verification_note), " +
          "notes=COALESCE(?20, notes), updated_at=datetime('now') " +
          "WHERE id=?1 RETURNING *",
      )
      .bind(
        existing.id,
        body.kind ?? null,
        company,
        role,
        body.location ?? null,
        body.url ?? null,
        body.source ?? null,
        body.description ?? null,
        body.deadline_at ?? null,
        body.deadline_tz ?? null,
        deadlineVerified,
        body.liveness ?? null,
        body.priority ?? null,
        simhash,
        companyKey,
        body.posting_date ?? null,
        body.trust_score ?? null,
        body.trust_flags ?? null,
        body.verification_note ?? null,
        body.notes ?? null,
      )
      .first();
    return Response.json({ opportunity: row, deduped: true });
  }

  const row = await db()
    .prepare(
      "INSERT INTO opportunities (kind, company, role, location, url, source, description, " +
        "deadline_at, deadline_tz, deadline_verified, liveness, priority, simhash, company_key, " +
        "posting_date, trust_score, trust_flags, verification_note, notes) " +
        "VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19) RETURNING *",
    )
    .bind(
      (body.kind as string) ?? "job",
      company,
      role,
      body.location ?? null,
      body.url ?? null,
      (body.source as string) ?? "manual",
      body.description ?? null,
      body.deadline_at ?? null,
      body.deadline_tz ?? null,
      deadlineVerified ?? 0,
      (body.liveness as string) ?? "uncertain",
      body.priority ?? null,
      simhash,
      companyKey,
      body.posting_date ?? null,
      body.trust_score ?? null,
      body.trust_flags ?? null,
      body.verification_note ?? null,
      body.notes ?? null,
    )
    .first();
  return Response.json({ opportunity: row, deduped: false }, { status: 201 });
}
