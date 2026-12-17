#!/usr/bin/env node
// Minimal YAML-subset reader for career-ops portals.yml → JSON on stdout.
// Supports the shapes this file uses: nested maps, string lists, scalars,
// empty keys, inline empty lists/maps, booleans, and numbers.

import { readFileSync } from "node:fs";
import { loadPaths, isMainModule } from "./paths.mjs";

export function parseScalar(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") return null;

  // Quoted string: preserve contents verbatim without numeric coercion or comment stripping.
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }

  // Strip unquoted inline comments preceded by whitespace.
  const value = trimmed.replace(/\s+#.*$/, "").trim();
  if (value === "" || value === "null" || value === "~") return null;
  if (value === "[]") return [];
  if (value === "{}") return {};
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

export function parseYamlSubset(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");

  function nextSignificant(startIdx) {
    let j = startIdx;
    while (j < lines.length) {
      const l = lines[j];
      const trimmed = l.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        j++;
        continue;
      }
      return {
        index: j,
        indent: l.length - l.trimStart().length,
        isList: trimmed.startsWith("- ") || trimmed === "-",
      };
    }
    return null;
  }

  function parseList(startIdx, indent) {
    const items = [];
    let i = startIdx;
    while (i < lines.length) {
      const line = lines[i];
      const t = line.trim();
      if (!t || t.startsWith("#")) {
        i++;
        continue;
      }
      const cur = line.length - line.trimStart().length;
      if (cur < indent) break;
      if (cur > indent || !(t.startsWith("- ") || t === "-")) break;
      const itemRaw = t === "-" ? "" : t.slice(2).trim();
      items.push(parseScalar(itemRaw));
      i++;
    }
    return [items, i];
  }

  function parseMap(startIdx, indent) {
    const obj = {};
    let i = startIdx;
    while (i < lines.length) {
      const line = lines[i];
      const t = line.trim();
      if (!t || t.startsWith("#")) {
        i++;
        continue;
      }
      const cur = line.length - line.trimStart().length;
      if (cur < indent) break;
      if (cur > indent) {
        i++;
        continue;
      }
      if (t.startsWith("- ") || t === "-") break;

      const m = t.match(/^([^:]+):\s*(.*)$/);
      if (!m) {
        i++;
        continue;
      }
      const key = m[1].trim();
      const rest = m[2].trim();

      // Inline scalar (ignore pure-comment rest like `key: # comment`)
      if (rest !== "" && !rest.startsWith("#")) {
        obj[key] = parseScalar(rest);
        i++;
        continue;
      }

      const next = nextSignificant(i + 1);
      if (next === null) {
        obj[key] = null;
        i++;
        continue;
      }

      // YAML allows block sequence items at the same indent as the parent key
      // (e.g. `search_queries:\n- "foo"`), whereas nested maps must be strictly indented.
      if (next.isList && next.indent >= indent) {
        const [items, nextIdx] = parseList(next.index, next.indent);
        obj[key] = items;
        i = nextIdx;
        continue;
      }

      if (next.indent <= indent) {
        obj[key] = null;
        i++;
        continue;
      }

      const [sub, nextIdx] = parseMap(next.index, next.indent);
      obj[key] = sub;
      i = nextIdx;
    }
    return [obj, i];
  }

  const first = nextSignificant(0);
  if (!first) return {};
  const [result] = parseMap(first.index, first.indent);
  return result;
}

function runCli() {
  const filePath = process.argv[2] ?? loadPaths().files?.portals_yml;
  if (!filePath) {
    console.error("No portals.yml path provided or configured in engine/.paths.json");
    process.exit(2);
  }
  const parsed = parseYamlSubset(readFileSync(filePath, "utf8"));
  console.log(JSON.stringify(parsed, null, 2));
}

if (isMainModule(import.meta.url)) {
  runCli();
}
