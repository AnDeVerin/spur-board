# Add or change an operation

The catalog is `OPERATIONS` in `packages/contracts/src/ops/catalog.ts`. The daemon route, the
CLI and the MCP tools are generated from it, so one entry is the whole contract. The tests named
here are in `packages/contracts/test/ops.test.ts`.

## Entry

- Build every entry with `defineOperation` (`packages/contracts/src/ops/define.ts`). It adds the
  common errors, the MCP name (`id` with `.` -> `_`) and the idempotency key bindings.
- Input and output are `z.strictObject`, or a `z.discriminatedUnion` on `mode` of strict objects.
  Every property has `.describe()`; the "describes every property and closes every object" test
  fails otherwise.
- An object without properties is allowed only for the two opaque JSON Schema payloads in the
  `schema.get` output; the "opaque payloads only at the two named schema.get fields" test pins
  them.
- No `.transform` or `.preprocess`. `catalogSnapshotBody` converts inputs in both modes and
  outputs in output mode, so a `.transform` throws; a `.preprocess` passes, so review rejects it.
- Never put the idempotency key in an input schema; `defineOperation` binds `--key` and
  `idempotencyKey` for every mutation and `null` for every query.
- IDs use `blockIdSchema`, `commentIdSchema`, `itemIdSchema`, `taskKeySchema`; actors use
  `actorIdSchema` (`packages/contracts/src/ids.ts`). A wrong-kind ID then gives `wrong_id_kind`
  through `errorCodeOf`.
- A comment in any output is `commentSchema`, reused as is, never a copy: the "comment shape"
  tests compare it. Every `at` or `*At` field is `z.iso.datetime()`.
- `cli.args` name input properties, present in every union branch.
- At least one example; every example input and output must parse.

## Grants and errors

- Grants are `'any'` or a list of rules `{grant, mode?, blockTypes?, flows?}` from `GRANTS`. A
  `mode` names a branch of the input's `mode` discriminator; `flows` limits the rule to tasks of
  those flows. A caller that matches no rule gets `forbidden`, including a flow mismatch inside a
  rule. When the block type is what refuses the mode, a caller who may close the block in another
  mode gets `wrong_block_type` with that mode in the hint (`authorize`,
  `packages/core/src/app/authorize.ts`).
- `preconditions.blockTypes` is the state check: a block of another type gives
  `wrong_block_type`. List `wrong_block_type` only on an operation with preconditions, and on
  `block.unblock` for its modes.
- List only the operation's own errors. `usage`, `forbidden`, `identity_unavailable`, `starting`,
  `stopping` and `not_implemented` (and `idempotency_key_mismatch` for a mutation) are added for you
  (`COMMON_ERRORS` in `packages/contracts/src/ops/define.ts`). Only codes with an HTTP status;
  client-side codes never appear.
- Adding or changing an error code, hint or exit code: read `handling-errors`.
- A mutation that changes a task lists `task_archived`; the test pins the exceptions.
- Update the literal table under `describe('grants')`. A changed row is a changed expected value:
  list it under Changed checks (`gitflow`).

## Bindings

- Every operation has a CLI command and an MCP name, both unique.
- Slack only for the operations in the exceptions list of the "binds every op to CLI and MCP"
  test; adding one changes that list, a Changed checks entry.
- A union input declares `cli.modes`: one `{mode, flag, value}` per branch, e.g. `--done` filling
  `ref`, or `value: null` for a bare flag. A plain input has none. The "binds one CLI flag per
  branch" test checks it.
- `cli.view` shapes only TTY output. Its `when` names a boolean input field, and its `hide.flag`
  is free of input, mode, `--key` and `--json` flags; `defineOperation` refuses either, and the
  "binds a CLI view to a boolean input field and a free flag" test checks it.
- `cli.notice` names a top-level output field typed `z.literal(true).optional()`; the "binds a
  CLI notice to an optional true output field" test checks it.
- A union input's JSON Schema root is `oneOf` with no `type`; the MCP generator has to add
  `type: 'object'`.
- MCP annotations in `packages/cli/src/mcp.ts`: `kind` sets `readOnlyHint` and `idempotentHint`;
  `destructiveHint` is `mcp.destructive`, `false` for a query and `true` by default for a
  mutation. Set `destructive: false` only on a mutation whose handler inserts rows and updates
  only rows it inserted earlier in the same call; delivery, notification and operator-item rows
  count, and so does an `onConflict` `doNothing` insert. An update or delete of a row that
  existed before the call keeps `true`. The non-destructive test under `describe('catalog')`
  pins the list; changing it is a Changed checks entry.

## Snapshot

- Run `pnpm gen` and commit every file it changes; step 6 of `adding-an-operation` lists them.
- `describe('snapshot')` in `packages/contracts/test/ops.test.ts` fails when
  `packages/contracts/ops.snapshot.json` is stale. Never edit it by hand.
- Its `version` is the sha256 of the rest of the file; there is no runtime version constant.
  The `schema.get` example uses a placeholder version.
- The first test in `describe('snapshot')` (`packages/contracts/test/ops.test.ts`) also pins a
  literal hash of the catalog without `columns.describe`: `GRANTS`, `EXIT_CODES`, every `ERRORS`
  entry and every other operation, its `.describe()` texts included (`catalogSnapshotBody`,
  `packages/contracts/src/ops/snapshot.ts`). `pnpm gen` rewrites the snapshot file, not this pin:
  after such a change replace the hash in the test by hand, add a line to the comment above it,
  and list it under Changed checks (`gitflow`).

## Exports

- Export a symbol only when `src/index.ts` re-exports it or another `src/` or `scripts/` file
  imports it; knip fails on an export used only in its own file.

## Breaking changes

- User-visible breaks: removing or renaming an operation or a field, a new required input
  field, a tightened input constraint, a removed output field, an error-code change that
  `.agents/skills/handling-errors/references/add-a-code.md` "Breaking changes" calls breaking.
  Follow "Breaking changes" in `SKILL.md`; operations need no expand step.
- A new operation or a new optional input field is not breaking.
- A new output field is `.optional()`, described as absent from an older daemon
  (`packages/contracts/src/ops/schemas.ts`), and sent only while its feature is in use. The CLI
  decodes each operation reply with its own strict output schema (`decodeResponse` in
  `packages/cli/src/client.ts`) and fails with `outcome_unknown`: a CLI newer than its daemon on
  a missing required field, a CLI older than its daemon on any new key. A mutation replayed by
  its idempotency key returns the result stored before the field existed (`replayOperation` in
  `packages/core/src/app/commands.ts`), so its absence alone does not prove an older daemon.
