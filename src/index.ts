#!/usr/bin/env node
import { GLOBAL_FLAGS, parseFlags, strFlag, boolFlag } from "./args.js";
import { COMMANDS, type CommandDef, type Ctx } from "./commands.js";
import { CliError, EXIT_USAGE } from "./errors.js";
import { printError, wantsJson } from "./output.js";
import { VERSION } from "./version.js";

function findCommand(argv: string[]): { cmd: CommandDef; rest: string[] } | null {
  // Longest name wins: "me drafts create" before "me".
  const words = argv.filter((a) => !a.startsWith("--"));
  for (let take = Math.min(3, words.length); take >= 1; take--) {
    const name = words.slice(0, take).join(" ");
    const cmd = COMMANDS.find((c) => c.name === name);
    if (cmd) {
      // Remove exactly the matched command words, keep flags and later positionals.
      const rest: string[] = [];
      let matched = 0;
      for (const a of argv) {
        if (!a.startsWith("--") && matched < take) {
          matched++;
          continue;
        }
        rest.push(a);
      }
      return { cmd, rest };
    }
  }
  return null;
}

function commandHelp(cmd: CommandDef): string {
  const argStr = cmd.args.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(" ");
  const lines = [
    `Usage: caplia ${cmd.name}${argStr ? " " + argStr : ""} [flags]`,
    "",
    cmd.summary,
  ];
  if (cmd.args.length) {
    lines.push("", "Arguments:");
    for (const a of cmd.args) lines.push(`  ${a.name.padEnd(18)} ${a.desc}`);
  }
  const allFlags = [...cmd.flags, ...GLOBAL_FLAGS];
  lines.push("", "Flags:");
  for (const f of allFlags) {
    const label = f.type === "boolean" ? `--${f.name}` : `--${f.name} <value>`;
    lines.push(`  ${label.padEnd(24)} ${f.desc}`);
  }
  return lines.join("\n") + "\n";
}

function topHelp(): string {
  const lines = [
    `caplia ${VERSION} - Caplia on the command line, built for AI agents and humans alike`,
    "",
    "Usage: caplia <command> [arguments] [flags]",
    "",
    "Commands:",
  ];
  for (const cmd of COMMANDS) {
    lines.push(`  ${cmd.name.padEnd(22)} ${cmd.summary}`);
  }
  lines.push(
    "",
    "Global flags:",
    ...GLOBAL_FLAGS.map((f) => `  --${f.name.padEnd(20)} ${f.desc}`),
    "",
    "Auth: set CAPLIA_API_KEY or run `caplia auth login`. Test keys (cap_*_test_*)",
    "route to the sandbox automatically; live keys route to production.",
    "",
    "Output: JSON whenever stdout is piped (or --json). Errors are structured JSON",
    "on stderr with a machine-readable code and a suggested fix.",
    "Exit codes: 0 ok, 1 API error, 2 usage, 3 auth, 4 network/timeout.",
    "",
    "Agents: run `caplia skill` for a compact usage guide, or `caplia skill --install`",
    "to drop it into ./.claude/skills/caplia/SKILL.md.",
  );
  return lines.join("\n") + "\n";
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") {
    process.stdout.write(topHelp());
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "version") {
    process.stdout.write(`caplia/${VERSION} node/${process.version}\n`);
    return 0;
  }

  const found = findCommand(argv);
  if (!found) {
    throw new CliError(`Unknown command: ${argv.filter((a) => !a.startsWith("--")).slice(0, 2).join(" ")}`, {
      code: "usage",
      exitCode: EXIT_USAGE,
      fix: "Run `caplia --help` for the full command list",
    });
  }

  const { cmd, rest } = found;
  const { positionals, flags } = parseFlags(rest, [...cmd.flags, ...GLOBAL_FLAGS]);

  if (boolFlag(flags, "help")) {
    process.stdout.write(commandHelp(cmd));
    return 0;
  }

  const ctx: Ctx = {
    positionals,
    flags,
    json: wantsJson(flags),
    key: strFlag(flags, "key"),
    apiUrl: strFlag(flags, "api-url"),
    command: cmd.name,
  };
  const code = await cmd.run(ctx);
  return code ?? 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    const jsonMode = process.argv.includes("--json") || !process.stdout.isTTY;
    if (err instanceof CliError) {
      printError(err, jsonMode);
      process.exit(err.exitCode);
    }
    const wrapped = new CliError(err instanceof Error ? err.message : String(err), {
      code: "internal",
      exitCode: 1,
    });
    printError(wrapped, jsonMode);
    process.exit(1);
  });
