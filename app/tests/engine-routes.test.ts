import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Env } from "@/lib/env";
import { createMockD1, type MockD1 } from "./helpers/mock-d1";

let currentEnv: Env;

vi.mock("@/lib/env", () => ({
  getEnv: () => currentEnv,
}));

import { POST as upsertOpportunity } from "@/app/api/engine/opportunities/route";
import { POST as createApplication } from "@/app/api/engine/applications/route";
import { GET as getApplication } from "@/app/api/engine/applications/[id]/route";
import { POST as postStatus } from "@/app/api/engine/applications/[id]/status/route";
import { POST as createDocument } from "@/app/api/engine/documents/route";
import { GET as listTasksRoute, POST as createTaskRoute } from "@/app/api/engine/tasks/route";
import { POST as claimTaskRoute } from "@/app/api/engine/tasks/[id]/claim/route";
import { POST as completeTaskRoute } from "@/app/api/engine/tasks/[id]/complete/route";
import { GET as healthGet } from "@/app/api/health/route";

const AUTH_HEADERS = {
  Authorization: "Bearer test-engine-key",
  "Content-Type": "application/json",
};

function authedPost(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  });
}

describe("engine API routes and D1 data integrity", () => {
  let mock: MockD1;

  beforeEach(() => {
    mock = createMockD1();
    currentEnv = {
      DB: mock.d1,
      DOCS: {} as R2Bucket,
      ENGINE_API_KEY: "test-engine-key",
      DASHBOARD_PASSWORD: "ui-password",
      SESSION_SECRET: "session-secret",
      ASSETS: {} as Fetcher,
      IMAGES: {},
    };
  });

  afterEach(() => {
    mock.close();
  });

  it("opportunities upsert falls back from simhash to company_key+role and preserves omitted columns", async () => {
    // 1. Insert rich opportunity without explicit company_key (derived from company)
    const r1 = await upsertOpportunity(
      authedPost("https://hq.test/api/engine/opportunities", {
        kind: "fellowship",
        company: "Acme Climate Lab",
        role: "Policy Fellow",
        source: "sweep",
        description: "Full posting text here",
        deadline_at: "2027-01-15",
        deadline_verified: true,
        liveness: "live",
        priority: "priority",
        simhash: "hash-v1",
        notes: "strong fit",
      }),
    );
    expect(r1.status).toBe(201);
    const j1 = (await r1.json()) as { opportunity: Record<string, unknown>; deduped: boolean };
    expect(j1.deduped).toBe(false);
    expect(j1.opportunity.company_key).toBe("acmeclimatelab");

    // 2. Upsert with a NEW simhash and partial fields — must fall back to company_key+role
    //    and preserve description, deadline_at, priority, notes, kind, source, deadline_verified, liveness!
    const r2 = await upsertOpportunity(
      authedPost("https://hq.test/api/engine/opportunities", {
        company: "Acme Climate Lab",
        role: "Policy Fellow",
        simhash: "hash-v2-different",
        location: "Singapore",
      }),
    );
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as { opportunity: Record<string, unknown>; deduped: boolean };
    expect(j2.deduped).toBe(true);
    expect(j2.opportunity.id).toBe(j1.opportunity.id);
    expect(j2.opportunity.location).toBe("Singapore");
    expect(j2.opportunity.simhash).toBe("hash-v2-different");
    // All omitted columns preserved verbatim
    expect(j2.opportunity.kind).toBe("fellowship");
    expect(j2.opportunity.source).toBe("sweep");
    expect(j2.opportunity.description).toBe("Full posting text here");
    expect(j2.opportunity.deadline_at).toBe("2027-01-15");
    expect(j2.opportunity.deadline_verified).toBe(1);
    expect(j2.opportunity.liveness).toBe("live");
    expect(j2.opportunity.priority).toBe("priority");
    expect(j2.opportunity.notes).toBe("strong fit");

    // Verify only 1 row exists in opportunities table
    const countRow = mock.sqlite.prepare("SELECT COUNT(*) AS n FROM opportunities").get() as { n: number };
    expect(countRow.n).toBe(1);
  });

  it("validates enum values and positive integer IDs with 400 before hitting D1", async () => {
    // Invalid opportunity priority
    const badPriority = await upsertOpportunity(
      authedPost("https://hq.test/api/engine/opportunities", {
        company: "Acme",
        role: "Analyst",
        priority: "super_urgent",
      }),
    );
    expect(badPriority.status).toBe(400);

    // Invalid opportunity explicit id
    const badOppId = await upsertOpportunity(
      authedPost("https://hq.test/api/engine/opportunities", {
        id: "not-a-number",
        company: "Acme",
        role: "Analyst",
      }),
    );
    expect(badOppId.status).toBe(400);

    // Invalid application status
    const badAppStatus = await createApplication(
      authedPost("https://hq.test/api/engine/applications", {
        company: "Acme",
        role: "Analyst",
        status: "made_up_status",
      }),
    );
    expect(badAppStatus.status).toBe(400);

    // Invalid [id] params across all parameterized routes return 400 (never 500)
    for (const badId of ["abc", "0", "-5", "1.5", "12abc"]) {
      const ctx = { params: Promise.resolve({ id: badId }) };
      expect(
        (await getApplication(new Request(`https://hq.test/api/engine/applications/${badId}`, { headers: AUTH_HEADERS }), ctx)).status,
      ).toBe(400);
      expect(
        (await postStatus(authedPost(`https://hq.test/api/engine/applications/${badId}/status`, { status: "applied" }), ctx)).status,
      ).toBe(400);
      expect(
        (await claimTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${badId}/claim`, {}), ctx)).status,
      ).toBe(400);
      expect(
        (await completeTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${badId}/complete`, {}), ctx)).status,
      ).toBe(400);
    }

    // Invalid task filter status
    const badTaskFilter = await listTasksRoute(
      new Request("https://hq.test/api/engine/tasks?status=invalid", { headers: AUTH_HEADERS }),
    );
    expect(badTaskFilter.status).toBe(400);
  });

  it("transitionStatus executes atomically in a D1 batch and updates status_log, tasks, and applications", async () => {
    const created = await createApplication(
      authedPost("https://hq.test/api/engine/applications", {
        company: "ASEAN Energy Centre",
        role: "Research Associate",
        status: "drafting",
      }),
    );
    expect(created.status).toBe(201);
    const { application } = (await created.json()) as { application: { id: number } };

    const beforeBatches = mock.batchCalls;
    const res = await postStatus(
      authedPost(`https://hq.test/api/engine/applications/${application.id}/status`, {
        status: "applied",
        source: "engine",
        note: "submitted cleanly",
      }),
      { params: Promise.resolve({ id: String(application.id) }) },
    );
    expect(res.status).toBe(200);
    expect(mock.batchCalls).toBe(beforeBatches + 1);

    const body = (await res.json()) as {
      application: { status: string };
      transition: { from: string; to: string; source: string; note: string };
    };
    expect(body.application.status).toBe("applied");
    expect(body.transition).toEqual({
      from: "drafting",
      to: "applied",
      source: "engine",
      note: "submitted cleanly",
    });

    // Verify status_log and writeback task were both inserted consistently
    const logRow = mock.sqlite
      .prepare("SELECT from_status, to_status, source, note FROM status_log WHERE application_id = ?")
      .get(application.id) as Record<string, unknown>;
    expect(logRow).toEqual({
      from_status: "drafting",
      to_status: "applied",
      source: "engine",
      note: "submitted cleanly",
    });

    const taskRow = mock.sqlite
      .prepare("SELECT kind, status, payload_json FROM tasks WHERE kind = 'writeback'")
      .get() as { kind: string; status: string; payload_json: string };
    expect(taskRow.status).toBe("pending");
    expect(JSON.parse(taskRow.payload_json)).toEqual({
      type: "status_change",
      application_id: application.id,
      from: "drafting",
      to: "applied",
      note: "submitted cleanly",
    });

    // Nonexistent application returns 404 without writing orphan rows
    const missing = await postStatus(
      authedPost("https://hq.test/api/engine/applications/9999/status", {
        status: "applied",
        source: "engine",
      }),
      { params: Promise.resolve({ id: "9999" }) },
    );
    expect(missing.status).toBe(404);
    const totalLogs = mock.sqlite.prepare("SELECT COUNT(*) AS n FROM status_log").get() as { n: number };
    expect(totalLogs.n).toBe(1);
  });

  it("POST /api/engine/documents inserts documents and doc_versions v1 atomically via batch", async () => {
    const beforeBatches = mock.batchCalls;
    const res = await createDocument(
      authedPost("https://hq.test/api/engine/documents", {
        kind: "cover_letter",
        language: "en",
        title: "Cover letter — Acme",
        text_content: "Analyzed 52 projects across 10 markets in 2025.",
        lint: { pass: true, violations: [] },
      }),
    );
    expect(res.status).toBe(201);
    expect(mock.batchCalls).toBe(beforeBatches + 1);
    const { document } = (await res.json()) as { document: { id: number } };

    const version = mock.sqlite
      .prepare("SELECT document_id, version, text_content, lint_json FROM doc_versions WHERE document_id = ?")
      .get(document.id) as Record<string, unknown>;
    expect(version.document_id).toBe(document.id);
    expect(version.version).toBe(1);
    expect(JSON.parse(String(version.lint_json))).toEqual({ pass: true, violations: [] });
  });

  it("task claim and complete enforce pending -> claimed -> done transitions", async () => {
    const enq = await createTaskRoute(
      authedPost("https://hq.test/api/engine/tasks", {
        kind: "writeback",
        payload: { application_id: 1 },
      }),
    );
    expect(enq.status).toBe(201);
    const { task } = (await enq.json()) as { task: { id: number } };
    const ctx = { params: Promise.resolve({ id: String(task.id) }) };

    // Completing before claiming fails with 409
    expect(
      (await completeTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${task.id}/complete`, {}), ctx)).status,
    ).toBe(409);

    // First claim succeeds, second claim returns 409
    expect(
      (await claimTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${task.id}/claim`, {}), ctx)).status,
    ).toBe(200);
    expect(
      (await claimTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${task.id}/claim`, {}), ctx)).status,
    ).toBe(409);

    // Complete succeeds once, then returns 409
    expect(
      (await completeTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${task.id}/complete`, { result: { ok: true } }), ctx)).status,
    ).toBe(200);
    expect(
      (await completeTaskRoute(authedPost(`https://hq.test/api/engine/tasks/${task.id}/complete`, { result: { ok: true } }), ctx)).status,
    ).toBe(409);
  });

  it("GET /api/health hides internal DB error details on failure", async () => {
    const okRes = await healthGet();
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, db: true });

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      currentEnv.DB = {
        prepare() {
          throw new Error("D1_INTERNAL_SECRET_DIAGNOSTIC");
        },
      } as unknown as D1Database;
      const failRes = await healthGet();
      expect(failRes.status).toBe(500);
      const body = (await failRes.json()) as Record<string, unknown>;
      expect(body).toEqual({ ok: false, db: false });
      expect("error" in body).toBe(false);
      expect(consoleSpy).toHaveBeenCalledTimes(1);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
