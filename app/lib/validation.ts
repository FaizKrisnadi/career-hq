export const VALID_STATUSES: ReadonlySet<string> = new Set([
  "discovered",
  "researching",
  "drafting",
  "ready",
  "applied",
  "interview",
  "offer",
  "outcome",
  "rejected",
  "withdrawn",
]);

export const VALID_STATUS_SOURCES: ReadonlySet<string> = new Set([
  "manual",
  "engine",
  "import",
  "sweep",
  "sync",
  "correction",
]);

export const VALID_OPP_KINDS: ReadonlySet<string> = new Set([
  "job",
  "fellowship",
  "publication",
  "phd",
  "program",
  "event",
  "other",
]);

export const VALID_OPP_SOURCES: ReadonlySet<string> = new Set([
  "linkedin-export",
  "muse",
  "chrome-audit",
  "manual",
  "sweep",
  "import",
]);

export const VALID_LIVENESS: ReadonlySet<string> = new Set([
  "live",
  "closed",
  "uncertain",
  "evergreen",
]);

export const VALID_PRIORITIES: ReadonlySet<string> = new Set([
  "priority",
  "credible",
  "stretch",
  "eligibility_check",
  "monitor",
  "skip_closed",
]);

export const VALID_TASK_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "claimed",
  "done",
  "failed",
]);

export const VALID_TASK_KINDS: ReadonlySet<string> = new Set([
  "intake",
  "fit",
  "tailor_cv",
  "cover_letter",
  "interview_prep",
  "sweep",
  "writeback",
  "export",
  "import_parse",
]);

/** Parse a strictly positive safe integer (rejects NaN, 0, negatives, floats, trailing chars). */
export function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    if (!/^\d+$/.test(value)) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function normalizeCompanyKey(company: string): string {
  return company.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
