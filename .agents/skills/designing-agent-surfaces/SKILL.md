---
name: designing-agent-surfaces
description: Rules for what agents see from the board - MCP tool names, descriptions, schemas and annotations, and CLI output, stdout and help. Use when you change packages/cli/ or how an operation reads to an agent. Don't use for adding an operation (use adding-an-operation) or errors (use handling-errors).
---

# Designing agent surfaces

The CLI (`packages/cli/src/cli.ts`) and the MCP server (`packages/cli/src/mcp.ts`) are generated
from the catalog in `packages/contracts/src/ops/catalog.ts` and call `/v1/ops/:id` in
`packages/core/src/api/ops-route.ts`. Fix a surface in the catalog entry or the generator, never
per operation. Errors, `usage`, hints and exit codes on every surface: `handling-errors`. A PR
that changes these rules updates this skill in the same PR.

## MCP tools

- Tool names and annotations: "Entry" and "Bindings" in
  `.agents/skills/working-with-contracts/references/operation.md`.
- `toolDescription` in `packages/cli/src/mcp.ts` joins the description, `whenToUse`,
  `whenNotToUse` and the first example. Keep the description one short sentence; lead
  `whenToUse` with the situation, and make `whenNotToUse` name the neighbour tool an agent
  should pick instead (the guidance test under `describe('catalog')` checks the form).
- `outputSchema` is the operation's `output`; the handler returns the result as
  `structuredContent`. Change the catalog output, not the tool.
- Two operations have a detailed mode, off by default: `status.get` compact rows include turns, PR summaries and navigation links; `detail`
  adds full facts. `task.get` always returns the open turn; its `why` starts with
  `waitsFor` and adds the gates, holds, open turn and last moves, and its `detail` adds the last 5 closed turns;
  its `includePrFacts` adds the stored facts and summary of each linked PR, as `status.get` `detail` shows them.
  A reviews task always lists its `rounds`, uncapped.
  The `status.get` default size budget is pinned in `packages/core/test/app/registry.test.ts`.
- No operation has a limit, cursor or pagination; the unlinked rows of `status.get` have no
  count cap, but finished rows older than 7 days are left out and counted in its
  `hiddenUnlinkedPrs` and `hiddenUnlinkedSessions` (`packages/core/src/app/status.ts`).
  `inbox.operator` keeps at most 20 `handled` entries from the last 24 h
  (`packages/core/src/app/operator-inbox.ts`). A new
  list operation that can grow without bound states its bound or its paging shape in its issue
  before implementation.
- Tests: `describe('board mcp')` in `packages/cli/test/mcp.test.ts` and its snapshot.

## CLI

- `--json`, or stdout that is not a TTY, prints JSON; a TTY gets the human format.
- A catalog `cli.view` (`CliView` in `packages/contracts/src/ops/define.ts`) shapes one
  operation's TTY output: a lead line, entries left out, and the flag that keeps them. JSON is
  never shaped.
- A catalog `cli.notice` (`CliNotice`) prints one lead line on a TTY when its `true` output field
  is set (`task.add` `otherSpelling`). JSON never carries it.
- Stdout carries only the result. The idempotency key, hints and errors go to stderr.
- The CLI never prompts. A future prompt checks `isTTY` and has a flag that skips it.
- Help shows every catalog example, checked under `describe('catalog commands')` in
  `packages/cli/test/commands.test.ts`. Write examples an agent can copy.
- A catalog positional whose input field is optional registers as `[arg]` in help, `docs/cli.md`
  and the product skill (`registerOptions` in `packages/cli/src/cli.ts`, `scripts/gen-skill.ts`).
- Human output passes daemon text through `escapeTerminalControls`
  (`packages/cli/src/terminal.ts`).

## Stdio

- `board mcp` stdout is JSON-RPC only; diagnostics go to stderr (`startMcp` in
  `packages/cli/src/mcp.ts`).
- `packages/cli/src/bin.mjs` starts a bare `board mcp` without loading `cli.ts`. `cli.ts`
  registers `mcp` only for help and `docs/cli.md`; its action refuses with `usage`. The stdout
  test in `packages/cli/test/mcp.test.ts` checks that `cli.ts` is not loaded.
- Checks: the `no-console` rule for `packages/cli/src/` in `eslint.config.js`, the stdout test at
  the end of `packages/cli/test/mcp.test.ts`, and `handshake` in `scripts/package-smoke-mcp.ts`.
