#!/usr/bin/env node
// career-hq API client for engine workflows. Run via world.run("node", [...]).
// Usage:
//   node api.mjs get-application <id>          → application + opportunity + posting JSON
//   node api.mjs get-profile                   → profile source pointers + settings
//   node api.mjs push-document '<json>'        → create document (+version, lint)
//   node api.mjs push-fit '<json>'             → record fit analysis
//   node api.mjs push-candidate '<json>'       → push sweep candidate into inbox
//   node api.mjs set-status <appId> <status> '<note>'
//   node api.mjs complete-task <taskId> '<resultJson>'
// Config: CAREER_HQ_URL or engine/.api-url; CAREER_HQ_API_KEY or engine/.engine-env(.dev)

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export class ApiError extends Error {
  constructor(path, status, detail) {
    super(`${path} → ${status}`);
    this.name = "ApiError";
    this.path = path;
    this.status = status;
    this.detail = detail;
  }
}

/**
 * Resolve API base URL with consistent precedence:
 *   1. explicit baseUrl override
 *   2. CAREER_HQ_URL environment variable
 *   3. engine/.api-url file (single line)
 * Fails fast if none are configured (no hardcoded deployment URL).
 */
export function resolveBaseUrl(opts = {}) {
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? here;

  const explicit = typeof opts.baseUrl === "string" ? opts.baseUrl.trim() : "";
  if (explicit) return explicit.replace(/\/+$/, "");

  const fromEnv = typeof env.CAREER_HQ_URL === "string" ? env.CAREER_HQ_URL.trim() : "";
  if (fromEnv) return fromEnv.replace(/\/+$/, "");

  try {
    const fromFile = readFileSync(join(dir, ".api-url"), "utf8").trim();
    if (fromFile) return fromFile.replace(/\/+$/, "");
  } catch {
    // fall through to explicit error
  }

  throw new Error(
    "No career-hq API URL configured. Set CAREER_HQ_URL or create engine/.api-url (single line, e.g. https://your-worker.workers.dev).",
  );
}

/**
 * Resolve API key with consistent precedence:
 *   1. explicit apiKey override
 *   2. CAREER_HQ_API_KEY environment variable
 *   3. engine/.engine-env-dev (for localhost/127.0.0.1) or engine/.engine-env
 */
export function resolveApiKey(opts = {}) {
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? here;
  const base = opts.baseUrl ?? "";

  const explicit = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
  if (explicit) return explicit;

  const fromEnv = typeof env.CAREER_HQ_API_KEY === "string" ? env.CAREER_HQ_API_KEY.trim() : "";
  if (fromEnv) return fromEnv;

  const isDev = /localhost|127\.0\.0\.1/.test(base);
  const envFile = isDev ? ".engine-env-dev" : ".engine-env";
  try {
    const content = readFileSync(join(dir, envFile), "utf8");
    const match = content.match(/CAREER_HQ_API_KEY=(\S+)/);
    if (match?.[1]) return match[1];
  } catch {
    // fall through to explicit error
  }

  throw new Error(
    `No career-hq API key configured. Set CAREER_HQ_API_KEY or create engine/${envFile} with CAREER_HQ_API_KEY=<key>.`,
  );
}

export function getApiConfig(opts = {}) {
  const base = resolveBaseUrl(opts);
  const key = resolveApiKey({ ...opts, baseUrl: base });
  return { base, key };
}

export async function apiCall(path, opts = {}) {
  const method = opts.method ?? "GET";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { base, key } =
    opts.base && opts.key
      ? { base: opts.base.replace(/\/+$/, ""), key: opts.key }
      : getApiConfig(opts);

  const res = await fetchImpl(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(path, res.status, json);
  }
  return json;
}

async function runCli() {
  const [cmd, ...rest] = process.argv.slice(2);
  let config;
  try {
    config = getApiConfig();
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }));
    process.exit(2);
  }

  const call = (path, method = "GET", body) =>
    apiCall(path, { method, body, base: config.base, key: config.key });

  try {
    switch (cmd) {
      case "get-application": {
        const id = rest[0];
        if (!id) {
          console.error(JSON.stringify({ error: "application id required" }));
          process.exit(2);
        }
        console.log(JSON.stringify(await call(`/api/engine/applications/${id}`)));
        break;
      }
      case "get-profile": {
        console.log(JSON.stringify(await call("/api/engine/profile")));
        break;
      }
      case "push-document": {
        console.log(JSON.stringify(await call("/api/engine/documents", "POST", JSON.parse(rest[0]))));
        break;
      }
      case "push-fit": {
        console.log(JSON.stringify(await call("/api/engine/fit", "POST", JSON.parse(rest[0]))));
        break;
      }
      case "push-candidate": {
        console.log(JSON.stringify(await call("/api/engine/candidates", "POST", JSON.parse(rest[0]))));
        break;
      }
      case "set-status": {
        console.log(
          JSON.stringify(
            await call(`/api/engine/applications/${rest[0]}/status`, "POST", {
              status: rest[1],
              source: "engine",
              note: rest[2] ?? undefined,
            }),
          ),
        );
        break;
      }
      case "complete-task": {
        console.log(
          JSON.stringify(
            await call(`/api/engine/tasks/${rest[0]}/complete`, "POST", JSON.parse(rest[1] ?? "{}")),
          ),
        );
        break;
      }
      default:
        console.error(JSON.stringify({ error: `unknown command: ${cmd}` }));
        process.exit(2);
    }
  } catch (err) {
    if (err instanceof ApiError) {
      console.error(JSON.stringify({ error: err.status, detail: err.detail }));
      process.exit(1);
    }
    console.error(JSON.stringify({ error: String(err) }));
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  await runCli();
}
