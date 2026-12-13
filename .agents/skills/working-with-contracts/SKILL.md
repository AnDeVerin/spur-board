---
name: working-with-contracts
description: Rules for changing packages/contracts - zod schemas, config fields, enums, journal event kinds, port contracts, breaking changes and PR order. Use when you add or change anything under packages/contracts/ or review such a diff. Don't use for package boundaries (use working-in-the-monorepo).
---

# Working with contracts

`packages/contracts/` holds the shapes every package agrees on. Where a test or lint enforces a
rule, the rule names it.

## When to use

- Any edit under `packages/contracts/`, or to `scripts/gen-config-schema.ts` or
  `scripts/gen-ops-snapshot.ts`.
- For package boundaries and dependencies, use `working-in-the-monorepo`.

## Single source of types

Each shape is defined once, as a zod schema or a named `as const` list. Read
`.agents/skills/working-with-contracts/references/single-source.md`.

## Add a config field

Read `.agents/skills/working-with-contracts/references/config-field.md`.

## Add an enum value

Read `.agents/skills/working-with-contracts/references/enum-value.md`.

## Add a journal event kind

- Add it to `EVENT_KINDS`.
- Add its payload to `eventPayloadSchemas` as `z.looseObject` (or a `z.discriminatedUnion` of
  loose objects), enum fields as `z.enum(<LIST>)`. The `satisfies` makes a missing payload a
  compile error.
- Add a `samples` entry in `packages/contracts/test/events.test.ts` and update the kind-count test
  under `describe('event kinds')` there. That is a changed expected value: list it under Changed
  checks (`gitflow`).
- An existing kind only gains optional payload fields. Renaming or removing a kind or field, or
  adding a required field, is a user-visible break.
- `parseEvent` returns `skipped` for a kind it does not know. Callers treat `skipped` as ignore,
  never as an error.
- Envelope: `eventEnvelopeSchema` is a plain `z.object` and drops unknown keys. Add a new envelope
  field to it as optional; a required one makes stored lines `invalid`, a user-visible break.
- An older release skips a new kind and keeps a new optional top-level payload field (payloads
  are loose; a fact schema inside one stays strict): no migration. A new envelope field is a new
  `event` column and brings its own migration.
- An older release rejects a new `ACTORS`, payload or stored enum value: the row fails its schema,
  or an operation output throws in `entry.output.parse` (`packages/core/src/app/queries.ts`).
- Core reads stored JSON of strict schemas, such as the fact snapshots in
  `packages/contracts/src/facts.ts` and `turnHandedSchema`, with a throwing `parseJson`
  (`packages/core/src/store/json.ts`), so an older release rejects a new field in them. A `meta`
  cache whose reader catches that throw and rebuilds the row on a later poll, such as
  `cancelledChecksSchema`, needs no migration.
- Data the previous release rejects ships with a migration; a marker migration is enough.
  `board rollback` restores the pre-update backup when the migration count changed
  (`schemaChanged` in `packages/cli/src/update.ts`). Add a case to `describe('board rollback')` in
  `packages/cli/test/update.test.ts`: the update installs the real
  `packages/core/src/store/migrations` files, the snapshot holds them without this PR's file, and
  rollback reports `database: 'restored'`. State in the PR Risk section and the squash commit body
  that a rollback loses board activity made after the update. No `BREAKING CHANGE:` footer for it.
- Do not bump `EVENT_VERSION` for a new kind, a new optional field or a new enum value. Bump it
  only for an envelope change the current reader cannot read; that bump is a user-visible break,
  and the reader keeps parsing every earlier `v`.

## Add or change an operation

Operations, error codes and typed IDs: read
`.agents/skills/working-with-contracts/references/operation.md`.

## Port contract

Adding or changing a port, its obligations or capabilities: read
`.agents/skills/working-with-contracts/references/port-contract.md`.

## Breaking changes

Read references/breaking-changes.md for the user-visible break and rename rules.

## PR order

- Contract-first for a new port, port member or required field: the contracts PR merges before
  consumers. It may carry enforcing tooling in `scripts/`, `eslint/` or `packages/testkit/`. A
  new required port member is the exception once implementations exist: see
  `references/port-contract.md`.
- A new kind, enum value or optional field ships in one PR with its first writer and
  reader, the contracts change as its first commit; the squash merge lands them as one commit.
- A rename is never contract-first. An internal rename is one PR with contracts and every
  consumer.
- A user-visible rename of stored data or config is the expand PR, contracts and writers
  together; config renames get a later removal PR.

## Checks

- After a config, operation, error code, enum or ID schema change, run `pnpm gen`, commit every
  file it changes, then run `pnpm check`.
