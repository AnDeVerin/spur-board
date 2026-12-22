import {
  OPERATIONS,
  errorCodeOf,
  parseActorId,
  type ActorId,
  type Config,
} from '@spur-board/contracts';
import type { Kysely } from 'kysely';
import type { z } from 'zod';
import type { Tables } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import { authorize, type ResolvedTarget } from './authorize.ts';
import { CommandError } from './commands.ts';
import { writeDeniedEvent } from './denied-event.ts';
import { integrationScope } from './integration-tokens.ts';
import { integrationView } from './integration-views.ts';

type CatalogQuery = Extract<(typeof OPERATIONS)[number], { kind: 'query' }>;
type QueryId = CatalogQuery['id'];
type Entry<Id extends QueryId> = Extract<CatalogQuery, { id: Id }>;

/**
 * `scope` is set for an integration caller only: the projects it reads, from its token's row in the
 * same transaction. A handler must read nothing of another project then.
 */
export interface Query<Id extends QueryId> {
  readonly id: Id;
  resolveTargets(
    trx: Kysely<Tables>,
    input: z.output<Entry<Id>['input']>,
    actor: ActorId,
    scope?: ReadonlySet<string>,
  ): Promise<readonly ResolvedTarget[]>;
  /** Runs after authorization and outside the transaction; final reading reauthorizes. */
  prepare?(db: Kysely<Tables>, input: z.output<Entry<Id>['input']>, actor: ActorId): Promise<void>;
  run(
    trx: Kysely<Tables>,
    input: z.output<Entry<Id>['input']>,
    actor: ActorId,
    scope?: ReadonlySet<string>,
  ): Promise<z.input<Entry<Id>['output']>>;
}

export type QueryRun = <Id extends QueryId>(
  query: Query<Id>,
  input: z.input<Entry<Id>['input']>,
  actor: ActorId,
) => Promise<z.output<Entry<Id>['output']>>;

/** What an integration reads as a missing target, and so also as one outside its projects. */
const missingTarget = () => new CommandError('not_found', 'Check the target ID.');

/**
 * Authorize a catalog query against current state before reading its result. For an integration
 * caller the value is its allowlisted view of the result, which has its own output schema
 * (`INTEGRATION_OPERATIONS`), and a target outside its projects is a missing one.
 */
export function createQuery(deps: {
  store: Store;
  clock: { now(): number };
  config: Config;
}): QueryRun {
  const { store, clock, config } = deps;
  return async (query, input, actor) => {
    const entry = OPERATIONS.find((candidate) => candidate.id === query.id);
    if (entry?.kind !== 'query') throw new CommandError('usage', 'Use a catalog query.');
    const parsed = entry.input.safeParse(input);
    if (!parsed.success)
      throw new CommandError(errorCodeOf(parsed.error), 'Fix the operation input.');
    const parsedInput = parsed.data as z.output<Entry<typeof query.id>['input']>;
    const caller = parseActorId(actor);
    const integration = caller?.actor === 'integration' ? caller.name : undefined;
    const view = integration === undefined ? undefined : integrationView(entry.id);
    if (integration !== undefined && view === undefined)
      throw new CommandError('not_found', 'This route is not available.');
    const resolve = async (trx: Kysely<Tables>, scope: ReadonlySet<string> | undefined) => {
      if (scope === undefined) return query.resolveTargets(trx, parsedInput, actor);
      let targets: readonly ResolvedTarget[];
      try {
        targets = await query.resolveTargets(trx, parsedInput, actor, scope);
      } catch (error) {
        // A key no project takes must read as a key no task has.
        if (error instanceof CommandError && error.code === 'not_found') throw missingTarget();
        throw error;
      }
      return targets.map((target) =>
        target.kind === 'found' && !scope.has(target.value.project)
          ? { kind: 'missing' as const }
          : target,
      );
    };
    const read = (prepare: boolean) =>
      store.transaction(async (trx) => {
        const scope =
          integration === undefined
            ? undefined
            : await integrationScope(trx, integration, config, new Date(clock.now()));
        const targets = await resolve(trx, scope);
        for (const target of targets.length === 0 ? [{ kind: 'missing' as const }] : targets) {
          const decision = authorize(entry.grants, actor, { config, target, scope });
          if (decision.status === 'denied') {
            await writeDeniedEvent(trx, {
              config,
              actor,
              operation: entry.id,
              input: parsedInput,
              target,
              at: new Date(clock.now()).toISOString(),
            });
            return { status: 'denied' as const, hint: decision.hint };
          }
        }
        if (targets.some((target) => target.kind === 'missing')) {
          throw missingTarget();
        }
        if (targets.length === 0 && entry.grants !== 'any' && entry.id !== 'token.list') {
          throw new CommandError('not_found', 'Resolve an authorization target before reading.');
        }
        if (prepare) return { status: 'prepared' as const };
        const value = entry.output.parse(await query.run(trx, parsedInput, actor, scope));
        return {
          status: 'done' as const,
          value: view === undefined ? value : await view(trx, value, config),
        };
      });
    // What `prepare` does calls out (`refresh` reads GitHub), which an integration never causes.
    if (query.prepare !== undefined && integration === undefined) {
      const preflight = await read(true);
      if (preflight.status === 'denied') throw new CommandError('forbidden', preflight.hint);
      await query.prepare(store.db, parsedInput, actor);
    }
    const result = await read(false);
    if (result.status === 'prepared') throw new Error('Query result was not read');
    if (result.status === 'denied') throw new CommandError('forbidden', result.hint);
    return result.value as z.output<Entry<typeof query.id>['output']>;
  };
}
