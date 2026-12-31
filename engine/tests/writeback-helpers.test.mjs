import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MARKER,
  parseCsvRows,
  ensureSyncSection,
  formatStatusLine,
  formatChangelogEntry,
  appendStatusLineIdempotent,
  appendHistoryIdempotent,
  appendChangelogIdempotent,
  resolveMirrorFiles,
} from "../writeback.mjs";

function withTmp(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const statusPayload = {
  application_id: 7,
  company: "Acme, Inc.",
  role: "Policy Analyst",
  from: "ready",
  to: "applied",
  note: "submitted portal",
  url: "https://example.org/jobs/7",
};

test("parseCsvRows reads quoted commas, doubled quotes, embedded newlines, and CRLF", () => {
  const text =
    'date,company,role,status,url,source\r\n' +
    '2026-12-01,"Acme, Inc.","Lead ""Green"" Analyst",applied,https://example.org/1,career-hq-sync\r\n' +
    '2026-12-02,"Line one\nLine two",Analyst,applied,https://example.org/2,career-hq-sync';
  assert.deepEqual(parseCsvRows(text), [
    ["date", "company", "role", "status", "url", "source"],
    ["2026-12-01", "Acme, Inc.", 'Lead "Green" Analyst', "applied", "https://example.org/1", "career-hq-sync"],
    ["2026-12-02", "Line one\nLine two", "Analyst", "applied", "https://example.org/2", "career-hq-sync"],
  ]);
  assert.deepEqual(parseCsvRows(""), []);
  assert.deepEqual(parseCsvRows("a,b\n"), [["a", "b"]]);
});

test("ensureSyncSection adds the marker once and respects an existing final newline", () => {
  const withNewline = ensureSyncSection("# Opportunities\n");
  assert.ok(withNewline.startsWith("# Opportunities\n\n" + MARKER + "\n"));
  assert.equal(ensureSyncSection(withNewline), withNewline);

  const withoutNewline = ensureSyncSection("# Opportunities");
  assert.ok(withoutNewline.startsWith("# Opportunities\n\n" + MARKER + "\n"));

  const empty = ensureSyncSection("");
  assert.ok(empty.startsWith("\n" + MARKER + "\n"));
});

test("formatStatusLine and formatChangelogEntry flatten newlines and fill missing fields", () => {
  const line = formatStatusLine(42, { ...statusPayload, company: "Acme\nHoldings", note: "line one\r\nline two" }, "2026-12-17");
  assert.equal(
    line,
    "2026-12-17 | application 7 | Acme Holdings — Policy Analyst | ready → applied | line one line two (career-hq #42)\n",
  );

  const bare = formatStatusLine(null, {}, "2026-12-17");
  assert.equal(bare, "2026-12-17 | application ? | ? — ? | - → - | no note (career-hq)\n");

  const entry = formatChangelogEntry(42, { ...statusPayload, role: "ignored" }, "2026-12-17");
  assert.equal(
    entry,
    "- 2026-12-17: career-hq status sync — application 7 (Acme, Inc.) ready → applied [task #42].\n",
  );
  assert.equal(formatChangelogEntry(null, { application_id: 9, from: "draft", to: "ready" }, "2026-12-17"), "- 2026-12-17: career-hq status sync — application 9 (?) draft → ready.\n");
});

test("appendStatusLineIdempotent reports missing files and dry runs, then writes once", () => {
  withTmp("career-hq-wb-helpers-", (dir) => {
    const opps = join(dir, "opportunities.md");
    assert.equal(appendStatusLineIdempotent(opps, 42, statusPayload, { date: "2026-12-17" }).reason, "file-missing");
    assert.equal(existsSync(opps), false);

    writeFileSync(opps, "# Opportunities\n");
    const dry = appendStatusLineIdempotent(opps, 42, statusPayload, { date: "2026-12-17", dryRun: true });
    assert.equal(dry.written, false);
    assert.equal(dry.reason, "dry-run");
    assert.equal(readFileSync(opps, "utf8"), "# Opportunities\n");

    const first = appendStatusLineIdempotent(opps, 42, statusPayload, { date: "2026-12-17" });
    assert.equal(first.written, true);
    const afterFirst = readFileSync(opps, "utf8");
    assert.ok(afterFirst.startsWith("# Opportunities\n\n" + MARKER + "\n"));
    assert.ok(afterFirst.endsWith(first.line));

    const second = appendStatusLineIdempotent(opps, 42, statusPayload, { date: "2026-12-17" });
    assert.equal(second.written, false);
    assert.equal(second.reason, "already-present");
    assert.equal(readFileSync(opps, "utf8"), afterFirst);

    // A different task for the same application still lands in the ledger.
    const next = appendStatusLineIdempotent(
      opps,
      43,
      { ...statusPayload, from: "applied", to: "interview", note: "screen booked" },
      { date: "2026-12-18" },
    );
    assert.equal(next.written, true);
    assert.ok(readFileSync(opps, "utf8").endsWith(next.line));
  });
});

test("appendHistoryIdempotent records only applied rows with a URL, once", () => {
  withTmp("career-hq-hist-", (dir) => {
    const history = join(dir, "application-history.csv");
    const header = "date,company,role,status,url,source\n";

    assert.equal(appendHistoryIdempotent(history, statusPayload).written, false);
    writeFileSync(history, header);

    assert.equal(appendHistoryIdempotent(history, { ...statusPayload, to: "interview" }).written, false);
    assert.equal(appendHistoryIdempotent(history, { ...statusPayload, url: "" }).written, false);
    assert.equal(appendHistoryIdempotent(history, statusPayload, { dryRun: true }).reason, "dry-run");
    assert.equal(readFileSync(history, "utf8"), header);

    const first = appendHistoryIdempotent(history, statusPayload, { date: "2026-12-17" });
    assert.equal(first.written, true);
    assert.equal(
      readFileSync(history, "utf8"),
      header + '2026-12-17,"Acme, Inc.",Policy Analyst,applied,https://example.org/jobs/7,career-hq-sync\n',
    );

    const second = appendHistoryIdempotent(history, statusPayload, { date: "2026-12-17" });
    assert.equal(second.written, false);
    assert.equal(second.reason, "already-present");
  });
});

test("appendChangelogIdempotent reports a missing file and writes each task once", () => {
  withTmp("career-hq-changelog-", (dir) => {
    const changelog = join(dir, "changelog.md");
    assert.equal(appendChangelogIdempotent(changelog, 42, statusPayload).reason, "file-missing");

    writeFileSync(changelog, "# Changelog");
    const dry = appendChangelogIdempotent(changelog, 42, statusPayload, { date: "2026-12-17", dryRun: true });
    assert.equal(dry.reason, "dry-run");

    const first = appendChangelogIdempotent(changelog, 42, statusPayload, { date: "2026-12-17" });
    assert.equal(first.written, true);
    const expected = "# Changelog\n" + first.entry;
    assert.equal(readFileSync(changelog, "utf8"), expected);

    const second = appendChangelogIdempotent(changelog, 42, statusPayload, { date: "2026-12-17" });
    assert.equal(second.written, false);
    assert.equal(second.reason, "already-present");
    assert.equal(readFileSync(changelog, "utf8"), expected);
  });
});

test("resolveMirrorFiles prefers explicit files and falls back to the atlas folder", () => {
  assert.deepEqual(
    resolveMirrorFiles({
      files: { opportunities_md: "/notes/opps.md" },
      atlas_memory: "/atlas",
    }),
    {
      opportunities: "/notes/opps.md",
      changelog: join("/atlas", "changelog.md"),
      history: join("/atlas", "application-history.csv"),
    },
  );
  assert.deepEqual(resolveMirrorFiles({ atlas_memory: "/atlas" }), {
    opportunities: join("/atlas", "opportunities.md"),
    changelog: join("/atlas", "changelog.md"),
    history: join("/atlas", "application-history.csv"),
  });
  assert.deepEqual(resolveMirrorFiles({}), { opportunities: "", changelog: "", history: "" });
});
