#!/usr/bin/env node
// Verifies the CLI's command registry against the live OpenAPI contract.
// Usage: node scripts/check-contract.mjs [spec-url-or-path]
// Default spec: the sandbox (staging) API.
import { readFileSync } from "node:fs";
import { COMMANDS } from "../dist/commands.js";

const source = process.argv[2] ?? "https://api-sandbox.venture.caplia.ai/v1/openapi.json";

let spec;
if (source.startsWith("http")) {
  const res = await fetch(source, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    console.error(`Failed to fetch spec from ${source}: ${res.status}`);
    process.exit(1);
  }
  spec = await res.json();
} else {
  spec = JSON.parse(readFileSync(source, "utf8"));
}

const specOps = new Set();
for (const [path, methods] of Object.entries(spec.paths ?? {})) {
  for (const method of Object.keys(methods)) {
    if (["get", "post", "put", "patch", "delete"].includes(method)) {
      specOps.add(`${method.toUpperCase()} ${path}`);
    }
  }
}

// Deliberately not covered by the CLI (v1 scope decisions).
const EXCLUDED = [
  /\/documents/, // data room: excluded from CLI v1
  /\/folders/, // data room: excluded from CLI v1
  /\/uploads\//, // public embed-widget token flow, not a CLI concern
  /\/connect\//, // public embed recognition, not a CLI concern
];

const cliOps = new Map(); // op -> command name
let unknown = 0;
for (const cmd of COMMANDS) {
  for (const op of cmd.ops) {
    const sig = `${op.method} ${op.path}`;
    cliOps.set(sig, cmd.name);
    if (!specOps.has(sig)) {
      console.error(`FAIL  ${cmd.name}: maps to ${sig}, which is not in the OpenAPI spec`);
      unknown++;
    }
  }
}

let uncovered = 0;
for (const sig of [...specOps].sort()) {
  if (cliOps.has(sig)) continue;
  const path = sig.split(" ")[1];
  if (EXCLUDED.some((re) => re.test(path))) continue;
  console.warn(`WARN  no CLI command covers ${sig}`);
  uncovered++;
}

console.log(
  `contract check: ${cliOps.size} CLI operations, ${specOps.size} spec operations, ` +
    `${unknown} unknown, ${uncovered} uncovered (excluding data room + embed routes)`,
);
process.exit(unknown > 0 ? 1 : 0);
