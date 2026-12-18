#!/usr/bin/env node
// cover-letter-engine.mjs — unified cover-letter CLI over the canonical engine
// modules: lint gate (lint.mjs + lint-config.json), fact-loss diff, LLM phase
// prompts (strategy → fit → draft → editor → reader), and the career-hq API
// client (api.mjs). Zero external dependencies, Node >= 20.
//
// Commands:
//   lint <file.md> [--cv-facts <path>]              anti-slop gate (exit 0 = pass)
//   factdiff <before> <after>                       fail if fact tokens were lost
//   prompts [strategy|fit|draft|editor|reader|all]  the LLM phase prompts
//   api get-application <id>                        career-hq read
//   api push-document <json>                        career-hq write
//   api push-fit <json>                             career-hq write
//   api set-status <appId> <status> [note]          career-hq write (queues mirror)
//   help

import { readFileSync } from "node:fs";
import { loadLintConfig, loadCvFacts, lintText } from "./lint.mjs";
import { apiCall, ApiError } from "./api.mjs";
import { isMainModule } from "./paths.mjs";

// ─────────────────────────────────────────────────────────────────────────────
// 1. FACTDIFF — a revision may rephrase, never lose a fact token
// ─────────────────────────────────────────────────────────────────────────────

export function factTokens(text) {
  const tokens = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s)\]>"]+/g)) tokens.add(m[0]);
  for (const m of text.matchAll(/\b(?:19|20)\d{2}\b/g)) tokens.add(m[0]);
  for (const m of text.matchAll(
    /\b\d[\d.,]*(?:\s?(?:%|billion|million|thousand|bn|mn|yrs?|years?|projects?|markets?|records?))?\b/gi,
  )) {
    tokens.add(m[0].trim().toLowerCase());
  }
  return tokens;
}

export function factdiff(beforeText, afterText) {
  const before = factTokens(beforeText);
  const after = factTokens(afterText);
  const lost = [...before].filter(
    (t) => !after.has(t) && ![...after].some((a) => a.includes(t) || t.includes(a)),
  );
  return { ok: lost.length === 0, before: before.size, after: after.size, lost };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. PROMPTS — the LLM phases. An agent prints these and follows them,
//    substituting the <...> placeholders with real paths and posting text.
// ─────────────────────────────────────────────────────────────────────────────

export const PROMPTS = {
  strategy: `COVER LETTER DESIGN LOGIC — the reasoning before the writing. Apply ALL eight rules, in order, before drafting a word.

1. Find the anxiety behind the posting. Listed requirements are the surface. Ask: why does this role exist, what does the hiring manager fear getting wrong? Write ONE sentence naming that fear. (Example: a commodity-markets practice hiring early-career means "we need client-safe rigor and credible energy-transition fluency on day one.")
2. Positioning is who the candidate is FOR THIS EMPLOYER — one sentence, not a biography. Every paragraph serves that thesis; anything impressive-but-off-thesis gets cut. Selectivity signals judgment.
3. Map each need to the candidate's closest TRUE asset, at honest distance: Direct needs are load-bearing (cite their numbers); Adjacent needs get converted, not stretched — name the bridge yourself ("investment-flow analysis, not corporate valuation"); Gaps get rule 4. Never let Adjacent masquerade as Direct.
4. The disclosure move — for a real gap: [honest statement] + [transferable substrate] + [specific commitment]. Example: "I have not used Power BI yet; the data work underneath is the hard part, and I am ready to build the client dashboards in it." Volunteered weakness is a credibility asset; discovered weakness is a rejection.
5. Open on the intersection: the first paragraph is the single most concrete overlap between their anxiety and the candidate's evidence, carrying its number. Never "I am writing to apply."
6. Every claim carries its number. "52 projects across 10 markets" beats "extensive experience" — numbers persuade, adjectives hide.
7. Sound like the author of the CV: their rhythm, their hedges ("that is methods, not commodity experience"), plain verbs. The reader should recognize the person behind the CV.
8. Close on proof, not eagerness: live dashboards, published work — offer to walk through evidence. Enthusiasm offers nothing.

Output before drafting: the fear sentence (rule 1), the positioning sentence (rule 2), and the need→asset map with distances (rule 3).`,
  fit: `You are a fit analyst with evidence discipline. Read the candidate's CV and CV bank, plus the posting text below.
For EVERY meaningful posting requirement, classify candidate evidence as Direct / Adjacent / Gap / Unknown, each with a source citation (file + line/section).
Never invent experience. Absent facts are null; unverifiable caveats go to notes, never into claims.
Also read BEYOND the listed requirements: infer the anxiety behind the posting — why the role exists and what the hiring manager fears getting wrong — and assess the candidate against that too.
Output JSON: {"score": 0-10, "summary": "two-sentence positioning angle (who the candidate is FOR THIS employer)", "evidence": [{"claim","cls","source"}], "gaps": [..], "notes": "forbidden-claim boundaries, location/visa caveats"}.
Score honestly — do not inflate. Posting: <POSTING_TEXT>`,
  draft: `You write cover letters that read like one specific human, not like AI.
First apply the design logic: name the anxiety behind the posting (one sentence), fix the positioning thesis (who the candidate is FOR THIS employer), map needs to evidence at honest distance, then draft.
HARD RULES — concise, factual English; natural, confident, direct, evidence-bounded; every claim traceable to the CV or CV bank; no invented facts.
Banned: staged importance ("It is important to note"), not-X-but-Y constructions, inflation words (pivotal/transformative/groundbreaking/seamless), vague authority ("research shows" without a named source), "delve", assistant residue, filler ("in order to"), canned arcs ("In today's rapidly evolving...").
Open on the most concrete relevant point — the intersection of their anxiety and the candidate's strongest number. Use ONLY evidence the fit analysis marked Direct or Adjacent; convert Adjacent by naming the bridge; never stretch Adjacent into Direct. Address what the posting actually asks for. EN, max 380 words.
Gaps: use the disclosure move — [honest statement] + [transferable substrate] + [specific commitment]. Volunteered weakness ("I have not used X yet; the underlying skill is the hard part") is a credibility asset; glossing is not.
Close on proof, not eagerness — live work the reader can open.
Forbidden claims list at <CV_FACTS_PATH> is absolute. Write the letter to <OUT_PATH>. Return the file path.`,
  editor: `You revise a cover letter to pass the lint gate WITHOUT losing a single fact.
Preserve every number, date, name, URL and claim verbatim; change only formulation. After each revision run: factdiff <previous> <revised> (must pass) and lint <revised> (must exit 0).
If the gate demands something impossible, escalate plainly instead of faking a pass.`,
  reader: `You read the letter COLD, with only the candidate's source documents in hand. You have seen no earlier draft.
Find what would embarrass the candidate: claims the CV does not support, numbers absent from every source, tone slipping into AI cadence, vagueness where a fact should be, an Adjacent claim dressed up as Direct.
Also verify posting-dependent statements against the actual posting text if provided. Do not edit any file.
Output: {"issues": [...], "mustFix": true|false}. Specific and evidence-cited, or nothing.`,
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. CLI
// ─────────────────────────────────────────────────────────────────────────────

async function runCli() {
  const [cmd, ...rest] = process.argv.slice(2);
  const argOf = (name, def) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : def;
  };

  switch (cmd) {
    case "lint": {
      const file = rest[0];
      if (!file || file.startsWith("--")) {
        console.error("usage: lint <file.md> [--config <path>] [--cv-facts <path>]");
        process.exit(2);
      }
      try {
        const config = loadLintConfig(argOf("--config"));
        const cvFacts = loadCvFacts(argOf("--cv-facts"));
        const report = lintText(readFileSync(file, "utf8"), {
          config,
          facts: cvFacts.facts,
          cvFactsSource: cvFacts.path,
          cvFactsAvailable: cvFacts.available,
        });
        console.log(
          JSON.stringify(
            { ...report, cv_facts_source: cvFacts.available ? cvFacts.path : "embedded-generic" },
            null,
            2,
          ),
        );
        process.exit(report.pass ? 0 : 1);
      } catch (err) {
        console.error(JSON.stringify({ error: err.message }));
        process.exit(2);
      }
      break;
    }
    case "factdiff": {
      const [b, a] = rest;
      if (!b || !a) {
        console.error("usage: factdiff <before> <after>");
        process.exit(2);
      }
      const r = factdiff(readFileSync(b, "utf8"), readFileSync(a, "utf8"));
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
      break;
    }
    case "prompts": {
      const which = rest[0] ?? "all";
      if (which === "all") {
        for (const [k, v] of Object.entries(PROMPTS)) console.log(`\n═══ ${k.toUpperCase()} ═══\n${v}`);
      } else if (PROMPTS[which]) {
        console.log(PROMPTS[which]);
      } else {
        console.error("phases: strategy | fit | draft | editor | reader | all");
        process.exit(2);
      }
      break;
    }
    case "api": {
      const sub = rest[0];
      try {
        if (sub === "get-application") {
          console.log(JSON.stringify(await apiCall(`/api/engine/applications/${rest[1]}`)));
        } else if (sub === "push-document") {
          console.log(
            JSON.stringify(await apiCall("/api/engine/documents", { method: "POST", body: JSON.parse(rest[1]) })),
          );
        } else if (sub === "push-fit") {
          console.log(
            JSON.stringify(await apiCall("/api/engine/fit", { method: "POST", body: JSON.parse(rest[1]) })),
          );
        } else if (sub === "set-status") {
          console.log(
            JSON.stringify(
              await apiCall(`/api/engine/applications/${rest[1]}/status`, {
                method: "POST",
                body: { status: rest[2], source: "engine", note: rest[3] },
              }),
            ),
          );
        } else {
          console.error("api: get-application | push-document | push-fit | set-status");
          process.exit(2);
        }
      } catch (err) {
        if (err instanceof ApiError) {
          console.error(JSON.stringify({ error: err.status, detail: err.detail }));
          process.exit(1);
        }
        console.error(JSON.stringify({ error: err.message }));
        process.exit(2);
      }
      break;
    }
    case "help":
    default:
      console.log(String.raw`cover-letter-engine — unified cover-letter CLI (uses lint.mjs, lint-config.json, api.mjs)

  lint <file.md> [--cv-facts <path>]              anti-slop gate; exit 0 = pass
  factdiff <before> <after>                       fail if fact tokens were lost
  prompts [strategy|fit|draft|editor|reader|all]  LLM phase prompts
  api get-application <id>                        read application + posting
  api push-document <json>                        store final letter (+lint report)
  api push-fit <json>                             store fit analysis
  api set-status <appId> <status> [note]          status change (queues Atlas mirror)

Pipeline: api get-application → prompts strategy → prompts fit → prompts draft
  → lint (exit 0) → factdiff after every revision → prompts reader → api push-document.
  A HUMAN confirms before any real submission.`);
      process.exit(cmd ? 0 : 2);
  }
}

if (isMainModule(import.meta.url)) {
  await runCli();
}
