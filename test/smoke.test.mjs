import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const TEST_KEY = "cap_inv_test_" + "a".repeat(32);

function runCli(args, env = {}, input) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { env: { ...process.env, CAPLIA_CONFIG_DIR: mkdtempSync(join(tmpdir(), "caplia-test-")), ...env } },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
    if (input !== undefined) child.stdin.end(input);
  });
}

/** Mock API implementing just enough surface for the smoke tests. */
function startMock() {
  let jobPolls = 0;
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization });
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "x-request-id": "req_test_1" });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/v1/health") return send(200, { status: "ok", version: "v1" });

    if (req.headers.authorization !== `Bearer ${TEST_KEY}`) {
      return send(401, { error: { code: "unauthenticated", message: "Invalid or revoked API key", request_id: "req_test_1" } });
    }

    if (url.pathname === "/v1/pipelines") return send(200, { pipelines: [{ id: "pl_1", name: "Deal Flow" }] });

    if (url.pathname === "/v1/companies") {
      if (url.searchParams.get("cursor") === "c2") {
        return send(200, { data: [{ id: "co_2", name: "Beta Ltd" }], next_cursor: null });
      }
      return send(200, { data: [{ id: "co_1", name: "Acme Ltd" }], next_cursor: "c2" });
    }

    if (url.pathname === "/v1/decks" && req.method === "POST") {
      // Drain the multipart body.
      for await (const _ of req) { /* noop */ }
      return send(202, { job_id: "job_1", company_id: "co_9", status: "queued", poll_url: "/v1/jobs/job_1" });
    }

    if (url.pathname === "/v1/jobs/job_1") {
      jobPolls++;
      if (jobPolls < 2) return send(200, { job_id: "job_1", company_id: "co_9", status: "processing" });
      return send(200, { job_id: "job_1", company_id: "co_9", status: "completed", results: { composite_score: 71 } });
    }

    return send(404, { error: { code: "not_found", message: "Endpoint not found", request_id: "req_test_1" } });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}`, requests });
    });
  });
}

test("smoke", async (t) => {
  const { server, base } = await startMock();
  const env = { CAPLIA_API_URL: base, CAPLIA_API_KEY: TEST_KEY };
  t.after(() => server.close());

  await t.test("health works without auth and emits JSON when piped", async () => {
    const r = await runCli(["health"], { CAPLIA_API_URL: base });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { status: "ok", version: "v1" });
  });

  await t.test("companies list sends the bearer key and returns a page", async () => {
    const r = await runCli(["companies", "list"], env);
    assert.equal(r.code, 0);
    const page = JSON.parse(r.stdout);
    assert.equal(page.data[0].id, "co_1");
    assert.equal(page.next_cursor, "c2");
  });

  await t.test("companies list --all follows cursors", async () => {
    const r = await runCli(["companies", "list", "--all"], env);
    assert.equal(r.code, 0);
    const all = JSON.parse(r.stdout);
    assert.equal(all.data.length, 2);
    assert.equal(all.next_cursor, null);
  });

  await t.test("missing key exits 3 with a structured error and fix", async () => {
    const r = await runCli(["companies", "list"], { CAPLIA_API_URL: base, CAPLIA_API_KEY: "" });
    assert.equal(r.code, 3);
    const err = JSON.parse(r.stderr);
    assert.equal(err.error.code, "unauthenticated");
    assert.match(err.fix, /auth login/);
  });

  await t.test("API 401 exits 3 and surfaces request_id", async () => {
    const r = await runCli(["companies", "list"], { ...env, CAPLIA_API_KEY: "cap_inv_test_" + "b".repeat(32) });
    assert.equal(r.code, 3);
    const err = JSON.parse(r.stderr);
    assert.equal(err.error.code, "unauthenticated");
    assert.equal(err.error.request_id, "req_test_1");
  });

  await t.test("unknown command exits 2", async () => {
    const r = await runCli(["frobnicate"], env);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stderr).error.code, "usage");
  });

  await t.test("usage error for --property without --value", async () => {
    const r = await runCli(["companies", "list", "--property", "Sector"], env);
    assert.equal(r.code, 2);
    assert.match(JSON.parse(r.stderr).error.message, /--property and --value/);
  });

  await t.test("decks submit --wait polls the job to completion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "caplia-deck-"));
    const deck = join(dir, "deck.pdf");
    writeFileSync(deck, "%PDF-1.4 fake");
    const r = await runCli(["decks", "submit", deck, "--company-name", "Acme", "--wait"], env);
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.company_id, "co_9");
    assert.equal(out.status, "completed");
    assert.equal(out.results.composite_score, 71);
  });

  await t.test("auth login via stdin validates and stores the key", async () => {
    const r = await runCli(["auth", "login"], { CAPLIA_API_URL: base }, TEST_KEY + "\n");
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.key_type, "investor");
    assert.equal(out.env, "test");
  });

  await t.test("auth login rejects a malformed key", async () => {
    const r = await runCli(["auth", "login"], { CAPLIA_API_URL: base }, "not-a-key\n");
    assert.equal(r.code, 2);
  });

  await t.test("skill prints the agent guide", async () => {
    const r = await runCli(["skill"], env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /name: caplia/);
    assert.match(r.stdout, /decks submit/);
  });

  await t.test("--help exits 0 and lists commands", async () => {
    const r = await runCli(["--help"], env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /decks submit/);
    assert.match(r.stdout, /Exit codes/);
  });
});
