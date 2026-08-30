# caplia

Caplia on the command line. One API, three ways in: REST, MCP, and this CLI.

The CLI is a thin client over the public Caplia Investor API
(`api.venture.caplia.ai`). It carries no business logic of its own; every command
maps to a documented REST operation, and `npm run check:contract` verifies that
mapping against the live OpenAPI spec.

It is designed agent-first: any AI agent with a shell (Claude Code, Codex, Cursor,
a CI runner) can use Caplia with zero client configuration.

## Install

```bash
npm install -g caplia   # or: npx caplia <command>
```

Or via Homebrew:

```bash
brew install caplia-tech/tap/caplia
```

## Auth

```bash
caplia auth login       # paste a key; stored in ~/.config/caplia/config.json (mode 600)
caplia auth status      # verify what is configured
```

Or set `CAPLIA_API_KEY` (wins over the stored key; `--key` wins over both).
Keys are minted from the API Keys page in the app. Test keys
(`cap_inv_test_*`, `cap_fnd_test_*`) route automatically to the sandbox at
`api-sandbox.venture.caplia.ai`; live keys route to production. Override the
host with `--api-url` or `CAPLIA_API_URL`.

## Design rules

- **Stdout is data.** JSON whenever stdout is piped; `--json` forces it. Pretty
  tables only when a human is watching a terminal.
- **Errors are structured.** Stderr carries
  `{"error":{"code","message","request_id"},"fix":"..."}` so agents can self-heal.
- **Exit codes are stable:** 0 ok, 1 API error, 2 usage, 3 auth, 4 network/timeout.
- **Long operations block on demand.** `--wait` polls scoring jobs to a terminal
  state instead of making the caller come back later.
- **No silent truncation.** List commands return `next_cursor`; `--all` follows
  every page and warns on stderr if it stops early.

## Commands

Run `caplia --help` for the full list. Highlights:

```bash
caplia search "climate fintech"
caplia companies list --stage seed --all --json
caplia companies scores <company-id>
caplia decks submit deck.pdf --company-name "Acme" --wait   # scored in ~1-3 min
caplia views companies deal-flow --all
caplia me scores                                            # founder keys
caplia me drafts create deck.pdf --wait                     # private draft scoring
caplia skill --install   # writes the agent skill to ./.claude/skills/caplia/
caplia openapi           # the full API contract
```

Data room commands (documents, folders, download URLs) are deliberately out of
scope for v1.

## Development

```bash
npm install
npm run build            # tsc -> dist/
npm test                 # builds, then runs the mock-server smoke tests
npm run check:contract   # verify the command registry against the sandbox OpenAPI spec
```

Zero runtime dependencies by design: Node >= 18.17 built-ins only. The command
registry lives in `src/commands.ts`; each entry declares the REST operations it
maps to, which is what the contract check verifies.
