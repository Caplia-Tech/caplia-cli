import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import {
  type FlagSpec,
  type FlagValues,
  boolFlag,
  intFlag,
  listFlag,
  strFlag,
} from "./args.js";
import {
  KEY_PATTERN,
  maskKey,
  parseKey,
  readConfig,
  resolveAuth,
  writeConfig,
} from "./config.js";
import { CliError, EXIT_API, EXIT_AUTH, EXIT_NETWORK, EXIT_USAGE } from "./errors.js";
import { apiRequest, type MultipartPayload, type RequestOpts } from "./http.js";
import { note, printData } from "./output.js";
import { SKILL_MD } from "./skill.js";

export interface Ctx {
  positionals: string[];
  flags: FlagValues;
  json: boolean;
  key?: string;
  apiUrl?: string;
  command: string;
}

export interface CommandDef {
  name: string;
  summary: string;
  args: { name: string; required: boolean; desc: string }[];
  flags: FlagSpec[];
  /** REST operations this command maps to; scripts/check-contract.mjs verifies these. */
  ops: { method: string; path: string }[];
  run(ctx: Ctx): Promise<number | void>;
}

function req(ctx: Ctx, opts: Omit<RequestOpts, "key" | "apiUrl" | "tool">): Promise<any> {
  return apiRequest({ ...opts, key: ctx.key, apiUrl: ctx.apiUrl, tool: ctx.command.replace(/ /g, "-") });
}

function requireArg(ctx: Ctx, index: number, name: string): string {
  const v = ctx.positionals[index];
  if (!v) {
    throw new CliError(`Missing required argument <${name}>`, {
      code: "usage",
      exitCode: EXIT_USAGE,
      fix: `Run \`caplia ${ctx.command} --help\``,
    });
  }
  return v;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Parse repeated `--property "Name=Value"` flags into an object. */
function propertiesFrom(flags: FlagValues): Record<string, string> | undefined {
  const pairs = listFlag(flags, "property");
  if (pairs.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new CliError(`--property expects "Name=Value", got '${pair}'`, {
        code: "usage",
        exitCode: EXIT_USAGE,
        fix: "Discover valid names and options with `caplia properties list`",
      });
    }
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

const PAGINATION_FLAGS: FlagSpec[] = [
  { name: "limit", type: "string", desc: "Page size" },
  { name: "cursor", type: "string", desc: "Cursor from a previous page's next_cursor" },
  { name: "all", type: "boolean", desc: "Follow cursors and fetch every page" },
];

const WAIT_FLAGS: FlagSpec[] = [
  { name: "wait", type: "boolean", desc: "Poll until the job reaches a terminal state" },
  { name: "timeout", type: "string", desc: "Seconds to wait before giving up (default 600)" },
];

const MAX_PAGES = 50;

async function fetchAllPages(
  ctx: Ctx,
  path: string,
  baseQuery: Record<string, string | number | undefined>,
): Promise<{ data: unknown[]; next_cursor: string | null }> {
  const out: unknown[] = [];
  let cursor = strFlag(ctx.flags, "cursor");
  let pages = 0;
  do {
    const page = await req(ctx, { path, query: { ...baseQuery, cursor } });
    out.push(...(page.data ?? []));
    cursor = page.next_cursor ?? undefined;
    pages++;
  } while (cursor && pages < MAX_PAGES);
  if (cursor) {
    process.stderr.write(
      `warning: stopped after ${MAX_PAGES} pages; more results remain (continue with --cursor ${cursor})\n`,
    );
  }
  return { data: out, next_cursor: cursor ?? null };
}

async function listCommand(ctx: Ctx, path: string, baseQuery: Record<string, string | number | undefined>) {
  if (boolFlag(ctx.flags, "all")) {
    printData(await fetchAllPages(ctx, path, baseQuery), ctx.json);
    return;
  }
  const page = await req(ctx, {
    path,
    query: { ...baseQuery, cursor: strFlag(ctx.flags, "cursor"), limit: intFlag(ctx.flags, "limit") },
  });
  printData(page, ctx.json);
}

async function pollJob(ctx: Ctx, jobId: string): Promise<any> {
  const timeoutSec = intFlag(ctx.flags, "timeout") ?? 600;
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const job = await req(ctx, { path: `/v1/jobs/${jobId}` });
    if (job.status === "completed" || job.status === "failed") return job;
    if (Date.now() > deadline) {
      throw new CliError(`Timed out after ${timeoutSec}s waiting for job ${jobId}`, {
        code: "timeout",
        exitCode: EXIT_NETWORK,
        fix: `The job is still running. Poll it with \`caplia jobs get ${jobId} --wait\``,
      });
    }
    note(`job ${jobId}: ${job.status}…`);
    await sleep(5000);
  }
}

async function pollDraft(ctx: Ctx, draftId: string): Promise<any> {
  const timeoutSec = intFlag(ctx.flags, "timeout") ?? 600;
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const draft = await req(ctx, { path: `/v1/me/deck/drafts/${draftId}` });
    if (draft.status !== "scoring" && draft.status !== "queued") return draft;
    if (Date.now() > deadline) {
      throw new CliError(`Timed out after ${timeoutSec}s waiting for draft ${draftId}`, {
        code: "timeout",
        exitCode: EXIT_NETWORK,
        fix: `Scoring is still running. Check it with \`caplia me drafts get ${draftId}\``,
      });
    }
    note(`draft ${draftId}: ${draft.status}…`);
    await sleep(5000);
  }
}

function fileForm(filePath: string, extraFields: Record<string, string | undefined> = {}): MultipartPayload {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    throw new CliError(`Cannot read file '${filePath}'`, {
      code: "usage",
      exitCode: EXIT_USAGE,
      fix: "Check the path. The file must be a PDF.",
    });
  }
  const boundary = "----caplia" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const [k, v] of Object.entries(extraFields)) {
    if (v === undefined) continue;
    chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  const filename = basename(filePath).replace(/"/g, "'");
  chunks.push(
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`,
    ),
  );
  chunks.push(new Uint8Array(buf));
  chunks.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    body.set(c, offset);
    offset += c.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function hiddenPrompt(promptText: string): Promise<string> {
  return new Promise((resolve) => {
    process.stderr.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\n" || ch === "\r" || ch === "\u0004") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          resolve(buf.trim());
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf.split("\n")[0].trim()));
  });
}

/** Cheapest authenticated probe that works for the given key type. */
async function probeKey(ctx: Ctx, key: string): Promise<{ ok: true; key_type: string; env: string; base_url: string }> {
  const info = parseKey(key);
  if (!info) {
    throw new CliError("That does not look like a Caplia API key", {
      code: "usage",
      exitCode: EXIT_USAGE,
      fix: "Keys look like cap_inv_test_… or cap_fnd_live_… and are minted from the API Keys page in the app.",
    });
  }
  const probePath = info.type === "founder" ? "/v1/me/company" : "/v1/pipelines";
  await apiRequest({ path: probePath, key, apiUrl: ctx.apiUrl, tool: "auth" });
  const { baseUrl } = resolveAuth({ key, apiUrl: ctx.apiUrl });
  return { ok: true, key_type: info.type, env: info.env, base_url: baseUrl };
}

export const COMMANDS: CommandDef[] = [
  {
    name: "auth login",
    summary: "Store an API key for future commands",
    args: [],
    flags: [],
    ops: [],
    async run(ctx) {
      let key = ctx.key ?? process.env.CAPLIA_API_KEY;
      if (!key) {
        key = process.stdin.isTTY
          ? await hiddenPrompt("Paste your Caplia API key (input hidden): ")
          : await readStdinLine();
      }
      if (!key) {
        throw new CliError("No key provided", {
          code: "usage",
          exitCode: EXIT_USAGE,
          fix: "Pass --key <key>, pipe the key on stdin, or run interactively.",
        });
      }
      if (!KEY_PATTERN.test(key)) {
        throw new CliError("Invalid API key format", {
          code: "usage",
          exitCode: EXIT_USAGE,
          fix: "Keys look like cap_inv_test_… or cap_fnd_live_… and are minted from the API Keys page in the app.",
        });
      }
      const result = await probeKey(ctx, key);
      writeConfig({ ...readConfig(), api_key: key });
      printData({ ...result, stored: "config" }, ctx.json);
    },
  },
  {
    name: "auth status",
    summary: "Show and verify the configured API key",
    args: [],
    flags: [],
    ops: [],
    async run(ctx) {
      const { key, baseUrl, keySource } = resolveAuth({ key: ctx.key, apiUrl: ctx.apiUrl });
      if (!key) {
        throw new CliError("No API key configured", {
          code: "unauthenticated",
          exitCode: EXIT_AUTH,
          fix: "Run `caplia auth login` or set CAPLIA_API_KEY.",
        });
      }
      const result = await probeKey(ctx, key);
      printData({ ...result, key: maskKey(key), source: keySource, base_url: baseUrl }, ctx.json);
    },
  },
  {
    name: "auth logout",
    summary: "Remove the stored API key",
    args: [],
    flags: [],
    ops: [],
    async run(ctx) {
      const cfg = readConfig();
      delete cfg.api_key;
      writeConfig(cfg);
      printData({ ok: true, removed: "api_key" }, ctx.json);
    },
  },
  {
    name: "health",
    summary: "Check the API is up (no auth required)",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/health" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/health", auth: false }), ctx.json);
    },
  },
  {
    name: "search",
    summary: "Search companies",
    args: [{ name: "query", required: true, desc: "Search text" }],
    flags: [{ name: "limit", type: "string", desc: "Maximum results" }],
    ops: [{ method: "GET", path: "/v1/search" }],
    async run(ctx) {
      const q = requireArg(ctx, 0, "query");
      printData(await req(ctx, { path: "/v1/search", query: { q, limit: intFlag(ctx.flags, "limit") } }), ctx.json);
    },
  },
  {
    name: "companies list",
    summary: "List companies visible to this key",
    args: [],
    flags: [
      { name: "stage", type: "string", desc: "Filter by stage" },
      { name: "property", type: "string", desc: "Custom property name to filter on (requires --value)" },
      { name: "value", type: "string", desc: "Custom property value to match (requires --property)" },
      ...PAGINATION_FLAGS,
    ],
    ops: [{ method: "GET", path: "/v1/companies" }],
    async run(ctx) {
      const property = strFlag(ctx.flags, "property");
      const value = strFlag(ctx.flags, "value");
      if ((property === undefined) !== (value === undefined)) {
        throw new CliError("--property and --value must be passed together", {
          code: "usage",
          exitCode: EXIT_USAGE,
          fix: "Discover valid names and options with `caplia properties list`",
        });
      }
      await listCommand(ctx, "/v1/companies", { stage: strFlag(ctx.flags, "stage"), property, value });
    },
  },
  {
    name: "companies get",
    summary: "Get a company",
    args: [{ name: "id", required: true, desc: "Company id" }],
    flags: [],
    ops: [{ method: "GET", path: "/v1/companies/{id}" }],
    async run(ctx) {
      printData(await req(ctx, { path: `/v1/companies/${requireArg(ctx, 0, "id")}` }), ctx.json);
    },
  },
  {
    name: "companies create",
    summary: "Create a company",
    args: [],
    flags: [
      { name: "name", type: "string", desc: "Company name (required)" },
      { name: "website", type: "string", desc: "Website URL" },
      { name: "industry", type: "string", desc: "Industry" },
      { name: "stage", type: "string", desc: "Stage" },
      { name: "property", type: "list", desc: 'Custom property, repeatable: --property "Name=Value"' },
      { name: "pipeline", type: "list", desc: "Pipeline id to add the company to, repeatable" },
    ],
    ops: [{ method: "POST", path: "/v1/companies" }],
    async run(ctx) {
      const name = strFlag(ctx.flags, "name");
      if (!name) {
        throw new CliError("--name is required", { code: "usage", exitCode: EXIT_USAGE });
      }
      const pipelines = listFlag(ctx.flags, "pipeline");
      const body = {
        name,
        website: strFlag(ctx.flags, "website"),
        industry: strFlag(ctx.flags, "industry"),
        stage: strFlag(ctx.flags, "stage"),
        properties: propertiesFrom(ctx.flags),
        pipeline_ids: pipelines.length ? pipelines : undefined,
      };
      printData(await req(ctx, { method: "POST", path: "/v1/companies", body }), ctx.json);
    },
  },
  {
    name: "companies scores",
    summary: "Get a company's Caplia Score (CRI) and thesis matches",
    args: [{ name: "id", required: true, desc: "Company id" }],
    flags: [],
    ops: [{ method: "GET", path: "/v1/companies/{id}/scores" }],
    async run(ctx) {
      printData(await req(ctx, { path: `/v1/companies/${requireArg(ctx, 0, "id")}/scores` }), ctx.json);
    },
  },
  {
    name: "companies metrics",
    summary: "Get a company's traction and key metrics",
    args: [{ name: "id", required: true, desc: "Company id" }],
    flags: [],
    ops: [{ method: "GET", path: "/v1/companies/{id}/metrics" }],
    async run(ctx) {
      printData(await req(ctx, { path: `/v1/companies/${requireArg(ctx, 0, "id")}/metrics` }), ctx.json);
    },
  },
  {
    name: "companies note",
    summary: "Add a deal note to a company",
    args: [{ name: "id", required: true, desc: "Company id" }],
    flags: [{ name: "body", type: "string", desc: "Note text (required)" }],
    ops: [{ method: "POST", path: "/v1/companies/{id}/notes" }],
    async run(ctx) {
      const body = strFlag(ctx.flags, "body");
      if (!body) throw new CliError("--body is required", { code: "usage", exitCode: EXIT_USAGE });
      const id = requireArg(ctx, 0, "id");
      printData(await req(ctx, { method: "POST", path: `/v1/companies/${id}/notes`, body: { body } }), ctx.json);
    },
  },
  {
    name: "theses list",
    summary: "List investment theses",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/theses" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/theses" }), ctx.json);
    },
  },
  {
    name: "properties list",
    summary: "List the team's custom properties and their options",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/properties" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/properties" }), ctx.json);
    },
  },
  {
    name: "pipelines list",
    summary: "List pipelines this key can submit into",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/pipelines" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/pipelines" }), ctx.json);
    },
  },
  {
    name: "views list",
    summary: "List pipeline views",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/views" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/views" }), ctx.json);
    },
  },
  {
    name: "views companies",
    summary: "List companies in a view",
    args: [{ name: "key", required: true, desc: "View key" }],
    flags: [...PAGINATION_FLAGS],
    ops: [{ method: "GET", path: "/v1/views/{key}/companies" }],
    async run(ctx) {
      const key = requireArg(ctx, 0, "key");
      await listCommand(ctx, `/v1/views/${key}/companies`, {});
    },
  },
  {
    name: "decks submit",
    summary: "Submit a pitch deck for scoring",
    args: [{ name: "file", required: true, desc: "Path to the deck PDF" }],
    flags: [
      { name: "company-name", type: "string", desc: "Company name" },
      { name: "company-url", type: "string", desc: "Company website" },
      { name: "notes", type: "string", desc: "Submission notes" },
      { name: "founder-name", type: "string", desc: "Founder name" },
      { name: "founder-email", type: "string", desc: "Founder email" },
      { name: "property", type: "list", desc: 'Custom property, repeatable: --property "Name=Value"' },
      { name: "pipeline", type: "list", desc: "Pipeline id to submit into, repeatable" },
      ...WAIT_FLAGS,
    ],
    ops: [
      { method: "POST", path: "/v1/decks" },
      { method: "GET", path: "/v1/jobs/{id}" },
    ],
    async run(ctx) {
      const filePath = requireArg(ctx, 0, "file");
      const properties = propertiesFrom(ctx.flags);
      const pipelines = listFlag(ctx.flags, "pipeline");
      const form = fileForm(filePath, {
        company_name: strFlag(ctx.flags, "company-name"),
        company_url: strFlag(ctx.flags, "company-url"),
        notes: strFlag(ctx.flags, "notes"),
        founder_name: strFlag(ctx.flags, "founder-name"),
        founder_email: strFlag(ctx.flags, "founder-email"),
        properties: properties ? JSON.stringify(properties) : undefined,
        pipeline_ids: pipelines.length ? pipelines.join(",") : undefined,
      });
      const submitted = await req(ctx, { method: "POST", path: "/v1/decks", multipart: form });
      if (!boolFlag(ctx.flags, "wait")) {
        printData(submitted, ctx.json);
        return;
      }
      note(`submitted; polling job ${submitted.job_id} (company_id ${submitted.company_id})…`);
      const job = await pollJob(ctx, submitted.job_id);
      printData({ company_id: submitted.company_id, ...job }, ctx.json);
      if (job.status === "failed") return EXIT_API;
    },
  },
  {
    name: "jobs get",
    summary: "Get intake job status",
    args: [{ name: "id", required: true, desc: "Job id" }],
    flags: [...WAIT_FLAGS],
    ops: [{ method: "GET", path: "/v1/jobs/{id}" }],
    async run(ctx) {
      const id = requireArg(ctx, 0, "id");
      if (!boolFlag(ctx.flags, "wait")) {
        printData(await req(ctx, { path: `/v1/jobs/${id}` }), ctx.json);
        return;
      }
      const job = await pollJob(ctx, id);
      printData(job, ctx.json);
      if (job.status === "failed") return EXIT_API;
    },
  },
  {
    name: "me company",
    summary: "Get my company (founder keys)",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/me/company" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/me/company" }), ctx.json);
    },
  },
  {
    name: "me update",
    summary: "Update my company profile (founder keys)",
    args: [],
    flags: [
      { name: "name", type: "string", desc: "Company name" },
      { name: "website", type: "string", desc: "Website URL" },
      { name: "industry", type: "string", desc: "Industry" },
      { name: "stage", type: "string", desc: "Stage" },
      { name: "problem-statement", type: "string", desc: "Problem statement" },
    ],
    ops: [{ method: "PATCH", path: "/v1/me/company" }],
    async run(ctx) {
      const body: Record<string, string> = {};
      for (const [flag, field] of [
        ["name", "name"],
        ["website", "website"],
        ["industry", "industry"],
        ["stage", "stage"],
        ["problem-statement", "problem_statement"],
      ] as const) {
        const v = strFlag(ctx.flags, flag);
        if (v !== undefined) body[field] = v;
      }
      if (Object.keys(body).length === 0) {
        throw new CliError("Nothing to update", {
          code: "usage",
          exitCode: EXIT_USAGE,
          fix: "Pass at least one of --name, --website, --industry, --stage, --problem-statement",
        });
      }
      printData(await req(ctx, { method: "PATCH", path: "/v1/me/company", body }), ctx.json);
    },
  },
  {
    name: "me scores",
    summary: "Get my Caplia Score (founder keys)",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/me/scores" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/me/scores" }), ctx.json);
    },
  },
  {
    name: "me metrics",
    summary: "Get my metrics (founder keys)",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/me/metrics" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/me/metrics" }), ctx.json);
    },
  },
  {
    name: "me drafts create",
    summary: "Score a deck draft privately (founder keys)",
    args: [{ name: "file", required: true, desc: "Path to the deck PDF" }],
    flags: [...WAIT_FLAGS],
    ops: [
      { method: "POST", path: "/v1/me/deck/drafts" },
      { method: "GET", path: "/v1/me/deck/drafts/{id}" },
    ],
    async run(ctx) {
      const form = fileForm(requireArg(ctx, 0, "file"));
      const created = await req(ctx, { method: "POST", path: "/v1/me/deck/drafts", multipart: form });
      if (!boolFlag(ctx.flags, "wait")) {
        printData(created, ctx.json);
        return;
      }
      note(`draft ${created.draft_id} scoring…`);
      const draft = await pollDraft(ctx, created.draft_id);
      printData(draft, ctx.json);
      if (draft.status === "failed") return EXIT_API;
    },
  },
  {
    name: "me drafts list",
    summary: "List my deck drafts (founder keys)",
    args: [],
    flags: [],
    ops: [{ method: "GET", path: "/v1/me/deck/drafts" }],
    async run(ctx) {
      printData(await req(ctx, { path: "/v1/me/deck/drafts" }), ctx.json);
    },
  },
  {
    name: "me drafts get",
    summary: "Get a deck draft with its score breakdown (founder keys)",
    args: [{ name: "id", required: true, desc: "Draft id" }],
    flags: [],
    ops: [{ method: "GET", path: "/v1/me/deck/drafts/{id}" }],
    async run(ctx) {
      printData(await req(ctx, { path: `/v1/me/deck/drafts/${requireArg(ctx, 0, "id")}` }), ctx.json);
    },
  },
  {
    name: "me drafts publish",
    summary: "Publish a scored draft as my live deck (founder keys)",
    args: [{ name: "id", required: true, desc: "Draft id" }],
    flags: [],
    ops: [{ method: "POST", path: "/v1/me/deck/drafts/{id}/publish" }],
    async run(ctx) {
      const id = requireArg(ctx, 0, "id");
      printData(await req(ctx, { method: "POST", path: `/v1/me/deck/drafts/${id}/publish` }), ctx.json);
    },
  },
  {
    name: "openapi",
    summary: "Print the API's OpenAPI contract (no auth required)",
    args: [],
    flags: [],
    ops: [],
    async run(ctx) {
      const spec = await req(ctx, { path: "/v1/openapi.json", auth: false });
      process.stdout.write(JSON.stringify(spec, null, 2) + "\n");
    },
  },
  {
    name: "docs",
    summary: "Where the full documentation lives",
    args: [],
    flags: [],
    ops: [],
    async run(ctx) {
      printData(
        {
          docs: "https://docs.venture.caplia.ai",
          mcp_guide: "https://docs.venture.caplia.ai/integrations/mcp",
          openapi: "run `caplia openapi`",
          agent_skill: "run `caplia skill --install`",
        },
        ctx.json,
      );
    },
  },
  {
    name: "skill",
    summary: "Print the agent skill file; --install writes it into .claude/skills/",
    args: [],
    flags: [
      { name: "install", type: "boolean", desc: "Write SKILL.md to ./.claude/skills/caplia/" },
      { name: "global", type: "boolean", desc: "With --install, write to ~/.claude/skills/caplia/ instead" },
    ],
    ops: [],
    async run(ctx) {
      if (!boolFlag(ctx.flags, "install")) {
        process.stdout.write(SKILL_MD);
        return;
      }
      const root = boolFlag(ctx.flags, "global") ? join(homedir(), ".claude") : join(process.cwd(), ".claude");
      const dir = join(root, "skills", "caplia");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "SKILL.md");
      writeFileSync(path, SKILL_MD);
      printData({ ok: true, installed: path }, ctx.json);
    },
  },
];
