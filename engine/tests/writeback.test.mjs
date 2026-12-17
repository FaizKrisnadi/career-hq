import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  escapeCsvField,
  formatCsvRow,
  csvContainsUrl,
  processWritebacks,
} from "../writeback.mjs";
import { ApiError } from "../api.mjs";

const silentLogger = { log() {}, error() {} };

test("RFC 4180 CSV escaping quotes commas, double quotes, and newlines", () => {
  assert.equal(escapeCsvField("Acme"), "Acme");
  assert.equal(escapeCsvField("Acme, Inc."), '"Acme, Inc."');
  assert.equal(escapeCsvField('Lead "Green" Analyst'), '"Lead ""Green"" Analyst"');
  assert.equal(escapeCsvField("Line 1\nLine 2"), '"Line 1\nLine 2"');
  assert.equal(
    formatCsvRow(["2026-12-01", "Acme, LLC", 'Analyst, "Energy"', "applied", "https://ex.com/1", "career-hq-sync"]),
    '2026-12-01,"Acme, LLC","Analyst, ""Energy""",applied,https://ex.com/1,career-hq-sync\n',
  );
});

test("csvContainsUrl checks exact cell match and avoids prefix collisions", () => {
  const csv = [
    "date,company,role,status,url,source",
    '2026-12-01,"Acme, Inc.",Analyst,applied,https://example.com/jobs/10,career-hq-sync',
  ].join("\n");
  assert.equal(csvContainsUrl(csv, "https://example.com/jobs/10"), true);
  assert.equal(csvContainsUrl(csv, "https://example.com/jobs/1"), false);
});

test("processWritebacks claims task before writing files, escapes CSV, and stays idempotent", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-wb-"));
  try {
    const opps = join(tmp, "opportunities.md");
    const changelog = join(tmp, "changelog.md");
    const history = join(tmp, "application-history.csv");
    writeFileSync(opps, "# Opportunities\n");
    writeFileSync(changelog, "# Changelog\n");
    writeFileSync(history, "date,company,role,status,url,source\n");

    const calls = [];
    const task = {
      id: 42,
      kind: "writeback",
      payload_json: JSON.stringify({
        type: "status_change",
        application_id: 7,
        from: "ready",
        to: "applied",
        note: "submitted portal",
      }),
    };

    const api = async (path, method = "GET", body) => {
      calls.push({ path, method, body });
      if (path === "/api/engine/tasks?status=pending") return { tasks: [task] };
      if (path === "/api/engine/tasks/42/claim") return { task: { ...task, status: "claimed" } };
      if (path === "/api/engine/applications/7") {
        return {
          application: {
            id: 7,
            company: 'Energy, Policy & "Trade" Institute',
            role: "Research Analyst, ASEAN",
            url: "https://example.org/jobs/7",
          },
        };
      }
      if (path === "/api/engine/sync-log") return { sync: { id: 1 } };
      if (path === "/api/engine/tasks/42/complete") return { task: { ...task, status: "done" } };
      throw new Error(`unexpected api call: ${method} ${path}`);
    };

    const res1 = await processWritebacks({
      api,
      files: { opportunities: opps, changelog, history },
      date: "2026-12-17",
      logger: silentLogger,
    });

    assert.equal(res1.done, 1);
    assert.equal(res1.skipped, 0);
    assert.equal(res1.failed, 0);

    // Verify exact order: pending -> claim -> get app -> sync-log -> complete
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      [
        "GET /api/engine/tasks?status=pending",
        "POST /api/engine/tasks/42/claim",
        "GET /api/engine/applications/7",
        "POST /api/engine/sync-log",
        "POST /api/engine/tasks/42/complete",
      ],
    );

    const oppsText1 = readFileSync(opps, "utf8");
    const changelogText1 = readFileSync(changelog, "utf8");
    const historyText1 = readFileSync(history, "utf8");

    assert.ok(oppsText1.includes("## career-hq Sync"));
    assert.ok(oppsText1.includes("(career-hq #42)"));
    assert.ok(changelogText1.includes("[task #42]"));
    assert.ok(
      historyText1.includes(
        '2026-12-17,"Energy, Policy & ""Trade"" Institute","Research Analyst, ASEAN",applied,https://example.org/jobs/7,career-hq-sync',
      ),
    );

    // Re-running the exact same task must NOT duplicate lines in any file
    await processWritebacks({
      api,
      files: { opportunities: opps, changelog, history },
      date: "2026-12-17",
      logger: silentLogger,
    });

    assert.equal(readFileSync(opps, "utf8"), oppsText1);
    assert.equal(readFileSync(changelog, "utf8"), changelogText1);
    assert.equal(readFileSync(history, "utf8"), historyText1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("processWritebacks skips tasks returning 409 on claim without mutating local files or calling complete", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-wb409-"));
  try {
    const opps = join(tmp, "opportunities.md");
    const changelog = join(tmp, "changelog.md");
    const history = join(tmp, "application-history.csv");
    writeFileSync(opps, "# Opportunities\n");
    writeFileSync(changelog, "# Changelog\n");
    writeFileSync(history, "date,company,role,status,url,source\n");

    const calls = [];
    const api = async (path, method = "GET") => {
      calls.push(`${method} ${path}`);
      if (path === "/api/engine/tasks?status=pending") {
        return {
          tasks: [
            {
              id: 99,
              kind: "writeback",
              payload_json: JSON.stringify({ application_id: 5, from: "drafting", to: "applied" }),
            },
          ],
        };
      }
      if (path === "/api/engine/tasks/99/claim") {
        throw new ApiError(path, 409, { error: "task not pending" });
      }
      throw new Error(`should not be called: ${method} ${path}`);
    };

    const res = await processWritebacks({
      api,
      files: { opportunities: opps, changelog, history },
      logger: silentLogger,
    });

    assert.equal(res.done, 0);
    assert.equal(res.skipped, 1);
    assert.equal(res.failed, 0);
    assert.deepEqual(calls, [
      "GET /api/engine/tasks?status=pending",
      "POST /api/engine/tasks/99/claim",
    ]);
    assert.equal(readFileSync(opps, "utf8"), "# Opportunities\n");
    assert.equal(readFileSync(changelog, "utf8"), "# Changelog\n");
    assert.equal(readFileSync(history, "utf8"), "date,company,role,status,url,source\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("processWritebacks reports failure to /complete only after successful claim", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-wbfail-"));
  try {
    const calls = [];
    const api = async (path, method = "GET", body) => {
      calls.push({ path, method, body });
      if (path === "/api/engine/tasks?status=pending") {
        return {
          tasks: [
            {
              id: 55,
              kind: "writeback",
              payload_json: JSON.stringify({ application_id: 999, from: "drafting", to: "applied" }),
            },
          ],
        };
      }
      if (path === "/api/engine/tasks/55/claim") return { task: { id: 55, status: "claimed" } };
      if (path === "/api/engine/applications/999") {
        throw new ApiError(path, 404, { error: "not found" });
      }
      if (path === "/api/engine/tasks/55/complete") return { task: { id: 55, status: "failed" } };
      throw new Error(`unexpected: ${path}`);
    };

    const res = await processWritebacks({
      api,
      files: {
        opportunities: join(tmp, "opportunities.md"),
        changelog: join(tmp, "changelog.md"),
        history: join(tmp, "history.csv"),
      },
      logger: silentLogger,
    });

    assert.equal(res.failed, 1);
    const completeCall = calls.find((c) => c.path === "/api/engine/tasks/55/complete");
    assert.ok(completeCall);
    assert.ok(completeCall.body.error.includes("404"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
