import {
  buildCatalogSnapshot,
  columnNotice,
  columnTurnTimings,
  externalQuietAfterMs,
  COLUMNS,
  mirrorSourceId,
  OPERATIONS,
  readyMirrorOf,
  resolveWebOrigin,
  roleCanUseOperation,
  type Config,
  type PrPoller,
  type TicketCommentReader,
} from '@spur-board/contracts';
import type { statusOutputSchema } from '@spur-board/contracts/browser';
import type { z } from 'zod';
import { operatorWhenUnbound } from '../domain/dispatch.ts';
import { flowsOf, modeOf } from '../domain/flows.ts';
import { authorize, projectTarget } from './authorize.ts';
import { createBlockMutations } from './blocks.ts';
import { createColumnsQuery } from './columns.ts';
import { createItemMutations, type ReapplyInbound } from './items.ts';
import { createLinkMutations } from './links.ts';
import { createMembershipMutations } from './membership.ts';
import { createOrderMutations } from './order.ts';
import { createOperatorInbox } from './operator-inbox.ts';
import type { OperationHandlers } from './operations.ts';
import type { Query } from './queries.ts';
import { createReviewActions } from './review-actions.ts';
import { createReviewReportMutation } from './review-report-command.ts';
import { getStatus } from './status.ts';
import { sourceHealth } from './status-services.ts';
import { sourceView } from './status-views.ts';
import { createTaskQueries, projectTargets, visibleProjects } from './task-queries.ts';
import { tokenListQuery, tokenRevokeMutation } from './tokens.ts';
import type { ConnectionRecord } from './transport-connection.ts';
import { createTurnMutations } from './turn-commands.ts';
import { createTurnWaitMutation } from './turn-wait-commands.ts';

const catalog = await buildCatalogSnapshot(OPERATIONS);

type ConfigView = z.output<Extract<(typeof OPERATIONS)[number], { id: 'config.get' }>['output']>;
type ColumnSource = NonNullable<ConfigView['projects'][number]['columns'][number]['source']>;
const MANUAL_SOURCE: ColumnSource = { kind: 'manual' };

/**
 * `<baseUrl>/browse/` of a Jira tracker, without userinfo, query or fragment; null for a tracker
 * whose keys do not append to one prefix, as GitHub Issues.
 */
function ticketBrowseBase(tracker: Config['projects'][number]['tracker']): string | null {
  if (tracker.type !== 'jira') return null;
  const url = new URL(tracker.baseUrl);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/browse/`;
  return url.href;
}

/**
 * An operation's CLI binding as `schema.get` returns it, with mutable copies of its lists. The
 * terminal `view` and `notice` stay out: the CLI reads them from its own catalog, and an older
 * CLI's strict `schema.get` parse does not know them.
 */
function catalogCli(cli: (typeof OPERATIONS)[number]['cli']) {
  return {
    command: cli.command,
    args: [...cli.args],
    modes: cli.modes?.map((mode) => ({ ...mode })) ?? null,
    ...(cli.defaultMode === undefined ? {} : { defaultMode: cli.defaultMode }),
    key: cli.key,
  };
}

/** Concrete handlers shared by the daemon's HTTP and inbound transports. */
export function createOperationRegistry(deps: {
  config: Config;
  clock: { now(): number };
  completeSince: ReadonlyMap<string, string>;
  /** When each source became usable in this daemon run, reported by `status.get` `sources`. */
  healthySince?: ReadonlyMap<string, string>;
  /** Read at operation time: the last cached host sample, or null before the first. */
  hostMetrics?: () => z.output<typeof statusOutputSchema>['host'];
  /** Configured chat gateway kinds, reported by `status.get` `transport`. */
  gateways?: readonly string[];
  /** Read at operation time: inbound is built after the registry and may be absent. */
  reapplyInbound?: () => ReapplyInbound | undefined;
  /** Read at operation time: the adapter runner starts after the registry and may be absent. */
  prPoller?: () => PrPoller['pollPr'] | undefined;
  /** Read at operation time: the adapter runner's on-demand newest-comment read for `block.hold`. */
  commentReader?: () => TicketCommentReader['newestComment'] | undefined;
  /**
   * Read at operation time: the sources the running adapter runner pauses for the rate budget,
   * reported by `status.get` `sources[].waitsForBudget`; absent before the runner starts.
   */
  budgetWaits?: () => ReadonlySet<string> | undefined;
  /**
   * Read at operation time: each gateway's connection state in this daemon run, for `status.get`
   * `services[].lastGoodAt`; absent before the outbox is built.
   */
  liveConnections?: () => ReadonlyMap<string, ConnectionRecord> | undefined;
  /** Product version of the running daemon, reported by `status.get` `daemon`. */
  productVersion?: string;
  /** Read at operation time: when the last board tick completed, or null before the first. */
  lastDispatchAt?: () => string | null;
  /**
   * Read at operation time: the origin the bound web listener answers on. Absent means resolve it
   * from config, which knows no origin for `web.port: 0`.
   */
  webOrigin?: () => string | undefined;
}): OperationHandlers {
  const { config, clock, completeSince, gateways } = deps;
  const startedAt = new Date(clock.now()).toISOString();
  const productVersion = deps.productVersion ?? 'unknown';
  const lastDispatchAt = deps.lastDispatchAt ?? (() => null);
  const webOrigin =
    deps.webOrigin ?? (() => (config.web.port === 0 ? undefined : resolveWebOrigin(config.web)));
  const items = createItemMutations(deps);
  const membership = createMembershipMutations(config);
  const links = createLinkMutations(config, { prPoller: deps.prPoller });
  const blocks = createBlockMutations(config, {
    commentReader: deps.commentReader,
    prPoller: deps.prPoller,
  });
  const taskQueries = createTaskQueries({
    config,
    clock,
    completeSince,
    prPoller: deps.prPoller,
  });
  const turns = createTurnMutations({ config, prPoller: deps.prPoller, completeSince });
  const reviewActions = createReviewActions(deps);
  const schema: Query<'schema.get'> = {
    id: 'schema.get',
    resolveTargets() {
      return Promise.resolve([]);
    },
    run(_trx, input) {
      const role = input.role;
      return Promise.resolve({
        version: catalog.version,
        operations: catalog.operations
          .filter((operation) => role === undefined || roleCanUseOperation(operation, role))
          .map((operation) => ({
            id: operation.id,
            kind: operation.kind,
            description: operation.description,
            grants:
              operation.grants === 'any'
                ? ('any' as const)
                : operation.grants.map((rule) => ({
                    grant: rule.grant,
                    ...(rule.mode === undefined ? {} : { mode: rule.mode }),
                    ...(rule.blockTypes === undefined ? {} : { blockTypes: [...rule.blockTypes] }),
                    ...(rule.flows === undefined ? {} : { flows: [...rule.flows] }),
                  })),
            errors: [...operation.errors],
            ...(operation.explicitKeyModes === undefined
              ? {}
              : { explicitKeyModes: [...operation.explicitKeyModes] }),
            cli: catalogCli(operation.cli),
            mcp: { ...operation.mcp },
            inputSchema: operation.input,
            outputSchema: operation.output,
          })),
      });
    },
  };
  const configGet: Query<'config.get'> = {
    id: 'config.get',
    resolveTargets(_trx, input, actor) {
      return Promise.resolve(projectTargets(config, input.project, actor));
    },
    async run(trx, input, actor) {
      const visible = visibleProjects(config, actor);
      const shown = config.projects.filter(
        (project) =>
          visible.has(project.id) && (input.project === undefined || input.project === project.id),
      );
      const mirrors = new Map<string, ColumnSource>();
      for (const project of shown) {
        const mirror = readyMirrorOf(project);
        const source = mirrorSourceId(project);
        if (mirror === undefined || source === undefined) continue;
        const row = await trx
          .selectFrom('source_state')
          .selectAll()
          .where('source', '=', source)
          .executeTakeFirst();
        const view = sourceView({
          source,
          row,
          config,
          now: clock.now(),
          points: new Map(),
          completeSince,
          healthySince: deps.healthySince,
          budgetWaits: deps.budgetWaits?.(),
        });
        mirrors.set(project.id, {
          kind: 'mirror',
          tracker: 'github-project',
          name: row?.project_title ?? mirror.project,
          project: mirror.project,
          field: mirror.field,
          value: mirror.value,
          health: sourceHealth(view).state,
          readAt: view.lastCompleteAt,
          ...(view.failure == null ? {} : { error: view.failure }),
        });
      }
      return {
        projects: shown.map((project) => ({
          id: project.id,
          columns: project.columns
            .filter((column) => column.enabled)
            .map((column) => {
              const named =
                column.orchestrator === 'none' || column.orchestrator === 'operator'
                  ? undefined
                  : project.spurProjects.find((spur) => spur.name === column.orchestrator);
              const group = COLUMNS.find((c) => c.id === column.id)?.group ?? null;
              const timings = columnTurnTimings(config, project.id, column.id);
              const notice = columnNotice(config, project.id, column.id);
              return {
                id: column.id,
                executor: {
                  kind:
                    column.orchestrator === 'operator'
                      ? ('operator' as const)
                      : named?.role === 'curator'
                        ? ('curator' as const)
                        : named !== undefined
                          ? ('orchestrator' as const)
                          : column.id === 'external-review'
                            ? ('dispatcher' as const)
                            : operatorWhenUnbound(column.id)
                              ? ('operator' as const)
                              : ('worker' as const),
                  name: named?.name ?? null,
                },
                notify:
                  notice === null
                    ? null
                    : {
                        kind: notice.role,
                        name: notice.recipient,
                        active: modeOf(project, 'dev') === 'on',
                      },
                ...(group === null
                  ? {}
                  : {
                      group,
                      source:
                        column.id === 'ready-for-dev'
                          ? (mirrors.get(project.id) ?? MANUAL_SOURCE)
                          : MANUAL_SOURCE,
                    }),
                ...(timings === null
                  ? {}
                  : {
                      quietTurnAfterMs: timings.quietTurnAfterMs,
                      noRecipientAfterMs: timings.noRecipientAfterMs,
                    }),
                ...(column.id !== 'external-review' || externalQuietAfterMs(project) === 0
                  ? {}
                  : { quietAfterMs: externalQuietAfterMs(project) }),
              };
            }),
          dispatcher: { mode: modeOf(project, 'dev') },
          flows: flowsOf(project).map((id) => ({ id, mode: modeOf(project, id) })),
          spurProjects: project.spurProjects.map((spur) => ({
            name: spur.name,
            role: spur.role,
            displayName: spur.displayName ?? spur.name,
          })),
          ticketBrowseBase: ticketBrowseBase(project.tracker),
          checksGate: project.checksGate,
          operatorGithubLogin: project.operatorGithubLogin,
        })),
        web: {
          publicOrigin: webOrigin() ?? null,
          spurUiOrigin: config.web.spurUiOrigin ?? null,
        },
      };
    },
  };
  const status: Query<'status.get'> = {
    id: 'status.get',
    resolveTargets(_trx, input, actor, scope) {
      return Promise.resolve(projectTargets(config, input.project, actor, scope));
    },
    run(trx, input, actor, scope) {
      return getStatus(
        {
          store: { db: trx },
          config,
          clock,
          completeSince,
          gateways,
          daemon: { version: productVersion, startedAt, lastDispatchAt: lastDispatchAt() },
          healthySince: deps.healthySince,
          budgetWaits: deps.budgetWaits?.(),
          host: deps.hostMetrics?.(),
          liveConnections: deps.liveConnections?.(),
        },
        {
          project: input.project,
          visibleProjects: visibleProjects(config, actor, scope),
          includeBoardItems:
            authorize([{ grant: 'operator' }], actor, { config, target: { kind: 'missing' } })
              .status === 'allowed',
          operatorProjects: new Set(
            config.projects
              .filter(
                (project) =>
                  authorize([{ grant: 'operator' }], actor, {
                    config,
                    target: projectTarget(project.id),
                  }).status === 'allowed',
              )
              .map((project) => project.id),
          ),
          detail: input.detail,
          scoped: scope !== undefined,
        },
      );
    },
  };
  return {
    'schema.get': schema,
    'status.get': status,
    'config.get': configGet,
    'columns.describe': createColumnsQuery(config),
    'task.get': taskQueries.get,
    'task.history': taskQueries.history,
    'block.get': taskQueries.block,
    'inbox.get': taskQueries.inbox,
    'inbox.operator': createOperatorInbox({ config, clock }),
    'token.list': tokenListQuery(clock),
    'token.revoke': tokenRevokeMutation,
    'task.add': membership.add,
    'task.archive': membership.archive,
    'link.add': links.add,
    'link.remove': links.remove,
    'block.ask': blocks.ask,
    'block.create': blocks.create,
    'block.hold': blocks.hold,
    'block.escalate': blocks.escalate,
    'block.answer': blocks.answer,
    'block.followup': blocks.followup,
    'block.unblock': blocks.unblock,
    'comment.add': blocks.add,
    'comment.edit': blocks.edit,
    'inbox.ack': blocks.ack,
    'project.ask': blocks.projectAsk,
    'item.retry': items.retry,
    'item.close': items.close,
    'task.submit': turns.submit,
    'task.return': turns.return,
    'task.wait': createTurnWaitMutation({ config }),
    'review.report': createReviewReportMutation(deps),
    'review.take': reviewActions.take,
    'review.round': reviewActions.round,
    'review.cancelled': reviewActions.cancelled,
    'task.move': turns.move,
    'task.order': createOrderMutations(config).order,
  };
}
