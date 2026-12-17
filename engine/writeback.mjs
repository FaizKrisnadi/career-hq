#!/usr/bin/env node
// career-hq → Atlas write-back mirror (P5).
// Processes pending writeback tasks: claims each from the dashboard API before
// touching any local files, idempotently appends status lines to local note
// files, reports via sync-log, and completes the claimed task.
//
// Design: never edits prose in opportunities.md — appends to a dedicated
// "## career-hq Sync" section (append-only, matching status-log.tsv semantics)
// and to changelog.md. Local files stay the mirror; the dashboard DB is canonical.
//
// Usage: node writeback.mjs [--dry-run] [--max N]
// Config: engine/.paths.json (paths), CAREER_HQ_URL / engine/.api-url,
//         CAREER_HQ_API_KEY / engine/.engine-env(.dev).

import { readFileSync, appendFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { loadPaths, isMainModule } from "./paths.mjs";
import { apiCall, getApiConfig, ApiError } from "./api.mjs";

export const MARKER = "## career-hq Sync";

/** Escape one CSV field according to RFC 4180. */
export function escapeCsvField(value) {
  const str = value == null ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Format an array of fields into an RFC 4180 CSV line ending with LF. */
export function formatCsvRow(fields) {
  return `${fields.map(escapeCsvField).join(",")}\n`;
}

/** Parse CSV rows respecting RFC 4180 quoting so URL checks match exact fields. */
export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function csvContainsUrl(csvContent, url) {
  if (!url) return false;
  const rows = parseCsvRows(csvContent);
  return rows.some((row) => row.some((cell) => cell.trim() === url));
}

export function ensureSyncSection(content) {
  if (content.includes(MARKER)) return content;
  const sep = content.length === 0 || content.endsWith("\n") ? "" : "\n";
  return `${content}${sep}\n${MARKER}\n\nStatus lines appended by career-hq (dashboard is canonical; this section is the mirror). Format: YYYY-MM-DD | application <id> | <company> — <role> | <from> → <to> | note.\n`;
}

function writeAtomic(path, content) {
  const tmp = `${path}.career-hq-tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

export function formatStatusLine(taskId, payload, date = new Date().toISOString().slice(0, 10)) {
  const tag = taskId != null ? `career-hq #${taskId}` : "career-hq";
  const note = String(payload.note ?? "no note").replace(/[\r\n]+/g, " ");
  const company = String(payload.company ?? "?").replace(/[\r\n]+/g, " ");
  const role = String(payload.role ?? "?").replace(/[\r\n]+/g, " ");
  return `${date} | application ${payload.application_id ?? "?"} | ${company} — ${role} | ${payload.from ?? "-"} → ${payload.to ?? "-"} | ${note} (${tag})\n`;
}

export function formatChangelogEntry(taskId, payload, date = new Date().toISOString().slice(0, 10)) {
  const tag = taskId != null ? ` [task #${taskId}]` : "";
  const company = String(payload.company ?? "?").replace(/[\r\n]+/g, " ");
  return `- ${date}: career-hq status sync — application ${payload.application_id ?? "?"} (${company}) ${payload.from ?? "-"} → ${payload.to ?? "-"}${tag}.\n`;
}

export function appendStatusLineIdempotent(filePath, taskId, payload, opts = {}) {
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const line = formatStatusLine(taskId, payload, date);
  const taskTag = taskId != null ? `(career-hq #${taskId})` : null;

  if (!existsSync(filePath)) {
    return { line, written: false, reason: "file-missing" };
  }
  const content = readFileSync(filePath, "utf8");
  if ((taskTag && content.includes(taskTag)) || content.includes(line.trim())) {
    return { line, written: false, reason: "already-present" };
  }
  if (opts.dryRun) {
    return { line, written: false, reason: "dry-run" };
  }

  const updated = ensureSyncSection(content);
  if (updated !== content) {
    writeAtomic(filePath, updated);
  }
  const current = updated;
  const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  appendFileSync(filePath, `${prefix}${line}`);
  return { line, written: true };
}

export function appendHistoryIdempotent(filePath, payload, opts = {}) {
  if (payload.to !== "applied" || !existsSync(filePath)) {
    return { written: false };
  }
  const url = payload.url ?? "";
  if (!url) return { written: false };

  const content = readFileSync(filePath, "utf8");
  if (csvContainsUrl(content, url)) {
    return { written: false, reason: "already-present" };
  }
  if (opts.dryRun) {
    return { written: false, reason: "dry-run" };
  }

  const date = payload.date?.slice(0, 10) ?? opts.date ?? new Date().toISOString().slice(0, 10);
  const row = formatCsvRow([date, payload.company ?? "", payload.role ?? "", "applied", url, "career-hq-sync"]);
  const prefix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  appendFileSync(filePath, `${prefix}${row}`);
  return { written: true, row };
}

export function appendChangelogIdempotent(filePath, taskId, payload, opts = {}) {
  if (!existsSync(filePath)) {
    return { written: false, reason: "file-missing" };
  }
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const entry = formatChangelogEntry(taskId, payload, date);
  const taskTag = taskId != null ? `[task #${taskId}]` : null;

  const content = readFileSync(filePath, "utf8");
  if ((taskTag && content.includes(taskTag)) || content.includes(entry.trim())) {
    return { written: false, reason: "already-present" };
  }
  if (opts.dryRun) {
    return { written: false, reason: "dry-run" };
  }

  const prefix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  appendFileSync(filePath, `${prefix}${entry}`);
  return { written: true, entry };
}

export function resolveMirrorFiles(paths = loadPaths()) {
  const files = paths.files ?? {};
  const atlasDir = paths.atlas_memory ?? "";
  return {
    opportunities: files.opportunities_md ?? (atlasDir ? join(atlasDir, "opportunities.md") : ""),
    changelog: files.changelog_md ?? (atlasDir ? join(atlasDir, "changelog.md") : ""),
    history: files.application_history_csv ?? (atlasDir ? join(atlasDir, "application-history.csv") : ""),
  };
}

export async function processWritebacks(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const max = Number.isFinite(opts.max) && opts.max > 0 ? opts.max : 20;
  const api = opts.api;
  const files = opts.files ?? resolveMirrorFiles();
  const logger = opts.logger ?? console;
  const date = opts.date ?? new Date().toISOString().slice(0, 10);

  const { tasks = [] } = await api("/api/engine/tasks?status=pending");
  const writebacks = tasks.filter((t) => t.kind === "writeback").slice(0, max);
  logger.log(`pending writeback tasks: ${writebacks.length}`);

  let done = 0;
  let skipped = 0;
  let failed = 0;

  for (const t of writebacks) {
    let claimed = false;
    try {
      const payload = t.payload_json ? JSON.parse(t.payload_json) : {};

      // Claim BEFORE reading/mutating local files so concurrent runs cannot double-process.
      if (!dryRun) {
        try {
          await api(`/api/engine/tasks/${t.id}/claim`, "POST", {});
          claimed = true;
        } catch (err) {
          if (err?.status === 409) {
            logger.log(`  ↷ task ${t.id}: already claimed (409), skipping`);
            skipped++;
            continue;
          }
          throw err;
        }
      }

      const appRes = await api(`/api/engine/applications/${payload.application_id}`);
      const enriched = {
        ...payload,
        company: appRes.application?.company ?? "?",
        role: appRes.application?.role ?? "?",
        url: appRes.application?.url ?? "",
      };

      const oppResult = appendStatusLineIdempotent(files.opportunities, t.id, enriched, { dryRun, date });
      const histResult = appendHistoryIdempotent(files.history, enriched, { dryRun, date });
      const logResult = appendChangelogIdempotent(files.changelog, t.id, enriched, { dryRun, date });

      if (!dryRun) {
        await api("/api/engine/sync-log", "POST", {
          application_id: payload.application_id,
          target_file: "opportunities.md",
          action: "append_status_line",
          diff_summary: oppResult.line.trim(),
          status: "done",
        });
        await api(`/api/engine/tasks/${t.id}/complete`, "POST", {
          result: {
            mirrored: true,
            opportunities_written: oppResult.written,
            history_written: histResult.written,
            changelog_written: logResult.written,
          },
        });
      }
      logger.log(`  ✓ task ${t.id}: ${oppResult.line.trim()}`);
      done++;
    } catch (err) {
      failed++;
      logger.error(`  ✗ task ${t.id}: ${String(err).slice(0, 200)}`);
      if (!dryRun && claimed) {
        await api(`/api/engine/tasks/${t.id}/complete`, "POST", {
          error: String(err).slice(0, 500),
        }).catch(() => {});
      }
    }
  }

  logger.log(
    dryRun ? `dry-run: would mirror ${done} status change(s)` : `mirrored ${done} status change(s)`,
  );
  return { total: writebacks.length, done, skipped, failed };
}

async function runCli() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const maxIdx = args.indexOf("--max");
  const max = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 20;

  const config = getApiConfig();
  const api = (path, method = "GET", body) =>
    apiCall(path, { method, body, base: config.base, key: config.key });

  await processWritebacks({ api, files: resolveMirrorFiles(), dryRun, max });
}

if (isMainModule(import.meta.url)) {
  runCli().catch((e) => {
    console.error(e instanceof ApiError ? `${e.message} ${JSON.stringify(e.detail)}` : String(e));
    process.exit(1);
  });
}
