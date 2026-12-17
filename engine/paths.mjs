#!/usr/bin/env node
// Emit or load the engine's machine paths. Reads engine/.paths.json when
// present (gitignored — real absolute paths); otherwise falls back to
// paths.example.json with $HOME expanded. Used by engine scripts and workflow
// scripts so no personal paths are hardcoded in code.

import { readFileSync, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export function expandPath(s, home = homedir()) {
  return String(s ?? "").replace(/^\$HOME(?=\/|$)/, home);
}

export function loadPaths(opts = {}) {
  const dir = opts.dir ?? here;
  const home = opts.home ?? homedir();
  let raw;
  if (opts.pathsFile) {
    raw = readFileSync(opts.pathsFile, "utf8");
  } else {
    try {
      raw = readFileSync(join(dir, ".paths.json"), "utf8");
    } catch {
      raw = readFileSync(join(dir, "paths.example.json"), "utf8");
    }
  }
  const cfg = JSON.parse(raw);
  const out = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (typeof v === "string") {
      out[k] = expandPath(v, home);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = {};
      for (const [k2, v2] of Object.entries(v)) {
        out[k][k2] = typeof v2 === "string" ? expandPath(v2, home) : v2;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return fileURLToPath(metaUrl) === resolve(process.argv[1]);
  }
}

if (isMainModule(import.meta.url)) {
  console.log(JSON.stringify(loadPaths(), null, 2));
}
