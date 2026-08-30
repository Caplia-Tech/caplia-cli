export const SKILL_MD = `---
name: caplia
description: Use the Caplia CLI to search companies, read Caplia Scores (CRI) and metrics, submit pitch decks for scoring, and manage pipelines on the Caplia platform. Trigger whenever the task involves Caplia companies, scores, decks, theses, pipelines, or the Caplia Investor API.
---

# Caplia CLI

\`caplia\` is a thin client over the Caplia Investor API (https://api.venture.caplia.ai).
It is designed for agents: JSON output by default when piped, structured errors on
stderr, stable exit codes, and synchronous \`--wait\` flags for long operations.

## Auth

- Set \`CAPLIA_API_KEY\`, or run \`caplia auth login\` once (stores the key in
  ~/.config/caplia/config.json, mode 600). \`caplia auth status\` verifies it.
- Investor keys (\`cap_inv_*\`) see the team's deal flow. Founder keys (\`cap_fnd_*\`)
  are scoped to one company and use the \`caplia me ...\` commands.
- Test keys (\`cap_inv_test_*\`) route automatically to the sandbox
  (api-sandbox.venture.caplia.ai); live keys route to production. Override with
  \`--api-url\` or \`CAPLIA_API_URL\`.

## Output and errors

- Stdout carries data only. When piped it is always JSON; \`--json\` forces it.
- Errors are JSON on stderr: \`{"error":{"code","message","request_id"},"fix":"..."}\`.
  Act on the \`fix\` field before retrying.
- Exit codes: 0 ok, 1 API error, 2 usage error, 3 auth problem, 4 network/timeout.
- List commands paginate with \`next_cursor\`; pass \`--cursor <c>\` to continue or
  \`--all\` to fetch every page.

## Commands (investor keys)

- \`caplia search "<query>"\` semantic company search
- \`caplia companies list [--stage s] [--property name --value v] [--all]\`
- \`caplia companies get <id>\` | \`caplia companies scores <id>\` | \`caplia companies metrics <id>\`
- \`caplia companies create --name <name> [--website w] [--property k=v ...] [--pipeline <id> ...]\`
- \`caplia companies note <id> --body "<text>"\` add a deal note
- \`caplia theses list\` | \`caplia properties list\` | \`caplia pipelines list\`
- \`caplia views list\` | \`caplia views companies <key> [--all]\`
- \`caplia decks submit <file.pdf> [--company-name n] [--property k=v ...] [--pipeline <id> ...] --wait\`
  submits a deck for scoring; \`--wait\` polls until the score is ready (usually
  1-3 minutes) and prints the completed job. STORE the returned company_id: it is
  the durable reference for reading the company back.
- \`caplia jobs get <job-id> [--wait]\` poll an intake job

## Commands (founder keys)

- \`caplia me company\` | \`caplia me update [--name n] [--stage s] ...\`
- \`caplia me scores\` | \`caplia me metrics\`
- \`caplia me drafts create <file.pdf> --wait\` private draft scoring loop
- \`caplia me drafts list|get <id>\` and \`caplia me drafts publish <id>\` to go live

## Discovery

- \`caplia --help\` and \`caplia <command> --help\` describe every flag.
- \`caplia openapi\` prints the full OpenAPI 3.1 contract.
- \`caplia properties list\` shows valid custom-property names and options before
  filtering companies or tagging a deck submission.

## Examples

\`\`\`bash
# Score a deck and read the result in one shot
caplia decks submit deck.pdf --company-name "Acme" --wait --json

# Every company in a view, as JSON
caplia views companies deal-flow --all --json

# Companies tagged with a custom property
caplia companies list --property "Award Category" --value "Climate Tech"
\`\`\`
`;
