#!/usr/bin/env node
// career-hq lint gate — canonical machine-checkable anti-slop pass for generated materials.
// Usage: node lint.mjs <file.md> [--config lint-config.json] [--cv-facts <cv-facts.json>]
// Exit 0 = pass, 1 = hard violations found, 2 = usage/config error.
// Output: JSON report on stdout.

import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPaths, isMainModule } from "./paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const GENERIC_CV_FACTS = {
  forbidden_phrases: [],
  warn_phrases: ["world-class", "industry-leading", "extensive experience", "proven leader"],
};

export function loadLintConfig(configPath = join(here, "lint-config.json")) {
  return JSON.parse(readFileSync(configPath, "utf8"));
}

/**
 * Load per-candidate cv-facts.json.
 * - When `explicitPath` is supplied, missing or unreadable files throw (no silent bypass).
 * - Otherwise searches engine/.cv-facts.json and paths.files.cv_facts, falling back to
 *   GENERIC_CV_FACTS with `available: false` so a warning is emitted.
 */
export function loadCvFacts(explicitPath, opts = {}) {
  if (explicitPath) {
    const facts = JSON.parse(readFileSync(explicitPath, "utf8"));
    return { path: explicitPath, facts, available: true };
  }

  const dir = opts.dir ?? here;
  const paths = opts.paths ?? loadPaths({ dir });
  const defaultPath = paths?.files?.cv_facts ?? null;
  const candidates = [join(dir, ".cv-facts.json"), defaultPath].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) {
      const facts = JSON.parse(readFileSync(p, "utf8"));
      return { path: p, facts, available: true };
    }
  }

  return {
    path: defaultPath,
    facts: GENERIC_CV_FACTS,
    available: false,
  };
}

export function countShortDeclarativeRuns(sentences, maxRun = 4) {
  const limit = Number.isFinite(maxRun) && maxRun > 0 ? maxRun : 4;
  let runs = 0;
  let current = 0;
  for (const s of sentences) {
    const trimmed = s.trim();
    if (/^[A-Z][^.!?]{10,60}\.$/.test(trimmed)) {
      current++;
    } else {
      if (current > limit) runs++;
      current = 0;
    }
  }
  if (current > limit) runs++;
  return runs;
}

export function lintText(text, opts = {}) {
  const config = opts.config ?? loadLintConfig();
  const facts = opts.facts ?? GENERIC_CV_FACTS;
  const violations = [];
  const warnings = [];

  // ---------- banned formulations ----------
  for (const b of config.banned ?? []) {
    const re = b.regex
      ? new RegExp(b.pattern, "i")
      : new RegExp(b.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const m = text.match(re);
    if (m) {
      violations.push({ rule: b.rule, match: m[0], index: m.index });
    }
  }

  // ---------- cv-facts.json: forbidden (hard) + warn phrases ----------
  const lower = text.toLowerCase();
  for (const p of facts.forbidden_phrases ?? []) {
    if (p && lower.includes(p.toLowerCase())) {
      violations.push({ rule: "cv-facts-forbidden", match: p });
    }
  }
  for (const p of facts.warn_phrases ?? []) {
    if (p && lower.includes(p.toLowerCase())) {
      warnings.push({ rule: "cv-facts-warn", match: p });
    }
  }
  if (opts.cvFactsAvailable === false) {
    warnings.push({ rule: "cv-facts-unavailable", match: opts.cvFactsSource ?? "unset" });
  }

  // ---------- stats ----------
  const words = text.split(/\s+/).filter(Boolean);
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 0);
  const lens = sentences.map((s) => s.split(/\s+/).filter(Boolean).length);
  const mean = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
  const variance =
    lens.length > 1
      ? Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length) / (mean || 1)
      : 1;
  const concrete = (text.match(/\b\d[\d.,%$€_rp]*\b|\b(?:19|20)\d{2}\b/g) ?? []).length;
  const per100 = words.length ? (concrete / words.length) * 100 : 0;

  const minVariance = config.cadence?.min_sentence_length_variance ?? 0.35;
  const maxShortRun = config.cadence?.max_short_declarative_run ?? 4;
  const minConcrete = config.specificity?.min_concrete_tokens_per_100_words ?? 1.2;

  if (sentences.length >= 6 && variance < minVariance) {
    warnings.push({
      rule: "uniform-cadence",
      detail: `sentence-length CV ${variance.toFixed(2)} < ${minVariance}`,
    });
  }
  if (words.length > 80 && per100 < minConcrete) {
    warnings.push({
      rule: "low-specificity",
      detail: `${per100.toFixed(2)} concrete tokens/100w < ${minConcrete}`,
    });
  }
  const shortRuns = countShortDeclarativeRuns(sentences, maxShortRun);
  if (shortRuns > 0) {
    warnings.push({
      rule: "short-declarative-run",
      detail: `${shortRuns} run(s) exceeding ${maxShortRun} consecutive short declarative sentences`,
    });
  }

  return {
    pass: violations.length === 0,
    violations,
    warnings,
    stats: {
      words: words.length,
      sentences: sentences.length,
      mean_sentence_length: Number(mean.toFixed(1)),
      length_cv: Number(variance.toFixed(2)),
      concrete_tokens: concrete,
      concrete_per_100w: Number(per100.toFixed(2)),
    },
  };
}

function runCli() {
  const args = process.argv.slice(2);
  const file = args[0];
  if (!file || file.startsWith("--")) {
    console.error("usage: node lint.mjs <file.md> [--config p] [--cv-facts p]");
    process.exit(2);
  }
  const argOf = (name, def) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : def;
  };

  let config;
  let cvFacts;
  let text;
  try {
    config = loadLintConfig(argOf("--config", join(here, "lint-config.json")));
    cvFacts = loadCvFacts(argOf("--cv-facts"));
    text = readFileSync(file, "utf8");
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }));
    process.exit(2);
  }

  const report = {
    file,
    ...lintText(text, {
      config,
      facts: cvFacts.facts,
      cvFactsSource: cvFacts.path,
      cvFactsAvailable: cvFacts.available,
    }),
  };

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.pass ? 0 : 1);
}

if (isMainModule(import.meta.url)) {
  runCli();
}
