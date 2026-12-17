import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBaseUrl, resolveApiKey, getApiConfig } from "../api.mjs";
import { loadPaths } from "../paths.mjs";

const engineDir = fileURLToPath(new URL("..", import.meta.url));

test("resolveBaseUrl fails fast when CAREER_HQ_URL and .api-url are unset", () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-api-"));
  try {
    assert.throws(
      () => resolveBaseUrl({ dir: tmp, env: {} }),
      /No career-hq API URL configured/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveBaseUrl precedence: explicit > CAREER_HQ_URL > .api-url, stripping trailing slash", () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-api2-"));
  try {
    writeFileSync(join(tmp, ".api-url"), "https://file.example.dev/\n");
    assert.equal(resolveBaseUrl({ dir: tmp, env: {} }), "https://file.example.dev");
    assert.equal(
      resolveBaseUrl({ dir: tmp, env: { CAREER_HQ_URL: "https://env.example.dev///" } }),
      "https://env.example.dev",
    );
    assert.equal(
      resolveBaseUrl({
        dir: tmp,
        env: { CAREER_HQ_URL: "https://env.example.dev" },
        baseUrl: "https://arg.example.dev/",
      }),
      "https://arg.example.dev",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveApiKey selects .engine-env-dev for localhost and .engine-env for remote", () => {
  const tmp = mkdtempSync(join(tmpdir(), "career-hq-key-"));
  try {
    writeFileSync(join(tmp, ".api-url"), "http://localhost:5173\n");
    writeFileSync(join(tmp, ".engine-env"), "CAREER_HQ_API_KEY=prod-key\n");
    writeFileSync(join(tmp, ".engine-env-dev"), "CAREER_HQ_API_KEY=dev-key\n");

    assert.equal(getApiConfig({ dir: tmp, env: {} }).key, "dev-key");
    assert.equal(
      getApiConfig({ dir: tmp, env: { CAREER_HQ_URL: "https://remote.example.dev" } }).key,
      "prod-key",
    );
    assert.equal(
      resolveApiKey({ dir: tmp, env: { CAREER_HQ_API_KEY: "env-override" }, baseUrl: "https://x.dev" }),
      "env-override",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("paths.example.json has generic placeholders and loadPaths expands $HOME", () => {
  const raw = readFileSync(join(engineDir, "paths.example.json"), "utf8");
  assert.equal(raw.includes("Faiz-Atlas"), false);
  assert.equal(raw.includes("Documents/Codex"), false);

  const tmp = mkdtempSync(join(tmpdir(), "career-hq-paths-"));
  try {
    writeFileSync(join(tmp, "paths.example.json"), raw);
    const loaded = loadPaths({ dir: tmp, home: "/tmp/fakehome" });
    assert.equal(loaded.files.cv_facts, "/tmp/fakehome/career-data/config/cv-facts.json");
    assert.equal(loaded.files.changelog_md, "/tmp/fakehome/career-notes/changelog.md");

    writeFileSync(
      join(tmp, ".paths.json"),
      JSON.stringify({ files: { portals_yml: "$HOME/custom/portals.yml" } }),
    );
    const overridden = loadPaths({ dir: tmp, home: "/tmp/fakehome" });
    assert.equal(overridden.files.portals_yml, "/tmp/fakehome/custom/portals.yml");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
