import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  lintText,
  loadLintConfig,
  loadCvFacts,
  countShortDeclarativeRuns,
} from "../lint.mjs";
import { factdiff, factTokens } from "../cover-letter-engine.mjs";

const engineDir = fileURLToPath(new URL("..", import.meta.url));

test("lintText flags banned formulations including rich tapestry", () => {
  const config = loadLintConfig();
  const res = lintText(
    "This role sits in a rich tapestry of energy work. It is important to note our 2025 results.",
    { config },
  );
  assert.equal(res.pass, false);
  const rules = res.violations.map((v) => v.match.toLowerCase());
  assert.ok(rules.includes("rich tapestry"), `expected rich tapestry in ${JSON.stringify(rules)}`);
  assert.ok(rules.includes("it is important to note"));
});

test("lintText does not count capitalized *ism/*ation words as concrete tokens", () => {
  const config = loadLintConfig();
  const abstractText =
    "Transformation and Nationalism shaped Modernization across Localization initiatives without any dates or figures.";
  const res = lintText(abstractText, { config });
  assert.equal(res.stats.concrete_tokens, 0);

  const concreteText = "Tracked 52 projects across 10 markets in 2025 with 15% savings.";
  const res2 = lintText(concreteText, { config });
  assert.equal(res2.stats.concrete_tokens, 4);
});

test("lintText honors max_short_declarative_run from config", () => {
  const fourShort =
    "I built the pipeline. I audited the data. I checked the files. I wrote the brief.";
  const fiveShort = `${fourShort} I shipped the code.`;

  const configMax4 = {
    banned: [],
    cadence: { min_sentence_length_variance: 0.0, max_short_declarative_run: 4 },
    specificity: { min_concrete_tokens_per_100_words: 0 },
  };
  assert.equal(countShortDeclarativeRuns(fourShort.split(/(?<=[.!?])\s+/), 4), 0);
  assert.equal(
    lintText(fourShort, { config: configMax4 }).warnings.some((w) => w.rule === "short-declarative-run"),
    false,
  );
  assert.equal(
    lintText(fiveShort, { config: configMax4 }).warnings.some((w) => w.rule === "short-declarative-run"),
    true,
  );

  const configMax2 = {
    banned: [],
    cadence: { min_sentence_length_variance: 0.0, max_short_declarative_run: 2 },
    specificity: { min_concrete_tokens_per_100_words: 0 },
  };
  assert.equal(
    lintText(fourShort, { config: configMax2 }).warnings.some((w) => w.rule === "short-declarative-run"),
    true,
  );
});

test("loadCvFacts throws when explicit --cv-facts path is missing (no silent bypass)", () => {
  assert.throws(() => loadCvFacts("/nonexistent/path/to/cv-facts.json"));
});

test("lint.mjs and cover-letter-engine.mjs lint produce identical violations and concrete stats", () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-lint-"));
  try {
    const letter = join(tmp, "letter.md");
    const facts = join(tmp, "cv-facts.json");
    writeFileSync(
      facts,
      JSON.stringify({ forbidden_phrases: ["ten years of banking"], warn_phrases: ["world-class"] }),
    );
    writeFileSync(
      letter,
      "Transformation guided my 2025 analysis of 12 projects, showing a rich tapestry and ten years of banking experience.",
    );

    const run = (script, extra) => {
      try {
        execFileSync("node", [join(engineDir, script), ...extra], { encoding: "utf8" });
        return null;
      } catch (err) {
        assert.equal(err.status, 1);
        return JSON.parse(err.stdout);
      }
    };

    const r1 = run("lint.mjs", [letter, "--cv-facts", facts]);
    const r2 = run("cover-letter-engine.mjs", ["lint", letter, "--cv-facts", facts]);
    assert.deepEqual(r1.violations, r2.violations);
    assert.deepEqual(r1.stats, r2.stats);
    assert.equal(r1.stats.concrete_tokens, 2); // 2025 and 12 (not Transformation)
    assert.equal(r1.pass, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("factdiff passes when facts are preserved and fails when facts are dropped", () => {
  const before =
    "In 2025 I analyzed 52 projects across 10 markets (15% growth). Proof: https://example.org/dash.";
  const preserved =
    "My 2025 study covered 52 projects in 10 markets with 15% growth; see https://example.org/dash.";
  const dropped = "My study covered projects across regional markets with strong growth.";

  const ok = factdiff(before, preserved);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.lost, []);

  const bad = factdiff(before, dropped);
  assert.equal(bad.ok, false);
  assert.ok(bad.lost.includes("2025"));
  assert.ok(bad.lost.includes("https://example.org/dash."));
  assert.ok(factTokens(before).has("2025"));
});
