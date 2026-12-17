import test from "node:test";
import assert from "node:assert/strict";
import { parseYamlSubset, parseScalar } from "../read-portals.mjs";

test("empty top-level key does not swallow subsequent top-level keys", () => {
  const yaml = `
# portals config
tracked_companies:
search_queries:
  - "site:example.org energy analyst"
  - "site:jobs.org climate finance"
max_posting_age_days: 45
`;
  const parsed = parseYamlSubset(yaml);
  assert.equal(parsed.tracked_companies, null);
  assert.deepEqual(parsed.search_queries, [
    "site:example.org energy analyst",
    "site:jobs.org climate finance",
  ]);
  assert.equal(parsed.max_posting_age_days, 45);
});

test("top-level scalars are converted cleanly (numbers, booleans, inline empty arrays, quoted strings)", () => {
  const yaml = `
max_posting_age_days: 30 # days
enabled: true
strict_mode: false
tracked_companies: []
extra: {}
quoted_num: "007"
empty_val: null
`;
  const parsed = parseYamlSubset(yaml);
  assert.equal(parsed.max_posting_age_days, 30);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.strict_mode, false);
  assert.deepEqual(parsed.tracked_companies, []);
  assert.deepEqual(parsed.extra, {});
  assert.equal(parsed.quoted_num, "007");
  assert.equal(parsed.empty_val, null);
});

test("nested maps, nested lists, and zero-indented lists parse accurately", () => {
  const yaml = `
title_filter:
  positive:
    - analyst
    - researcher
  negative:
    - director
  empty_sub:
  threshold: 7
location_filter:
  allow:
    - Singapore
    - Jakarta
search_queries:
- "site:boards.greenhouse.io climate"
- "site:jobs.lever.co energy"
`;
  const parsed = parseYamlSubset(yaml);
  assert.deepEqual(parsed.title_filter, {
    positive: ["analyst", "researcher"],
    negative: ["director"],
    empty_sub: null,
    threshold: 7,
  });
  assert.deepEqual(parsed.location_filter, { allow: ["Singapore", "Jakarta"] });
  assert.deepEqual(parsed.search_queries, [
    "site:boards.greenhouse.io climate",
    "site:jobs.lever.co energy",
  ]);
  assert.equal(parseScalar("12.5"), 12.5);
});
