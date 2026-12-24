import { startAdapters, type AdapterRunner, type StartAdaptersOptions } from '@spur-board/adapters';
import { BOARD_TICK_MS, err, type PrPoller, type TicketCommentReader } from '@spur-board/contracts';
import {
  createObservationCore,
  retireSessionSources,
  tickBoard,
  type Store,
} from '@spur-board/core';
import type { ModuleContext, ModuleEntry } from './lifecycle.ts';
import { createJob } from './scheduler.ts';

interface BoardModuleOptions {
  /** Test seams preserve the real core and lifecycle behavior. */
  core?: ReturnType<typeof createObservationCore>;
  /**
   * Replaces `startAdapters`; a stand-in runner may leave out `pollPr`, `newestComment` and
   * `budgetWaits`.
   */
  startAdapters?: (...args: Parameters<typeof startAdapters>) => AdapterRunner;
  tick?: typeof tickBoard;
  /** Called only after a tick resolves; a failed or stalled tick never calls it. */
  onTick?: () => void;
  /** The board's release, sent to every session provider the runner polls. */
  productVersion?: string;
}

/**
 * Compose the board's timer and adapter runner without adding lifecycle state to main. `tick`
 * runs the board-core job once more behind its active run and resolves when that run settles.
 * `pollPr` forwards to the running runner: `stopped` before its start and after its stop,
 * `unsupported` for a runner without on-demand polls; `newestComment` forwards the same way.
 * `budgetWaits` reads the running runner's
 * rate budget pauses, none before its start and after its stop.
 */
export function createBoardModules(
  ctxFor: (name: string) => ModuleContext<Store>,
  options: BoardModuleOptions = {},
): {
  entries: ModuleEntry[];
  tick: () => Promise<void>;
  pollPr: PrPoller['pollPr'];
  newestComment: TicketCommentReader['newestComment'];
  budgetWaits: () => ReadonlySet<string> | undefined;
} {
  const coreCtx = ctxFor('board-core');
  const adapterCtx = ctxFor('board-adapters');
  const core =
    options.core ??
    createObservationCore({
      store: coreCtx.store,
      config: coreCtx.config,
      clock: coreCtx.clock,
      warn: (fields, message) => {
        coreCtx.log.warn(fields, message);
      },
      warnSession: (fields, message) => {
        coreCtx.log.warn(fields, message);
      },
    });
  const tick = options.tick ?? tickBoard;
  const boardCore = createJob({
    run: async () => {
      await tick({
        store: coreCtx.store,
        config: coreCtx.config,
        clock: coreCtx.clock,
        completeSince: core.completeSince,
        healthySince: core.healthySince,
        warnSkipped: core.warnSkipped,
      });
      options.onTick?.();
    },
    intervalMs: BOARD_TICK_MS,
    onError: (err) => {
      coreCtx.log.error({ err }, 'board tick failed');
    },
  });
  let runner: AdapterRunner | undefined;
  const entries: ModuleEntry[] = [
    {
      name: 'board-core',
      stopStage: 'final',
      module: {
        // Retire the session sources the config no longer lists before the first tick and poll.
        async start(signal) {
          await retireSessionSources(coreCtx.store, coreCtx.config, coreCtx.clock);
          await boardCore.start(signal);
        },
        stop: () => boardCore.stop(),
      },
    },
    {
      name: 'board-adapters',
      stopStage: 'pollers',
      module: {
        async start(startSignal) {
          const adapterOptions: StartAdaptersOptions = {
            secrets: adapterCtx.secrets,
            now: () => adapterCtx.clock.now(),
            fetch: (url, init) => adapterCtx.logCall('adapter.fetch', () => fetch(url, init)),
            warn: (message) => {
              adapterCtx.log.warn({ message }, 'adapter warning');
            },
            onPollFailure: ({ source, step, kind, error, issues }) => {
              adapterCtx.log.warn(
                { source, step, kind, err: error, ...(issues === undefined ? {} : { issues }) },
                'adapter poll failed',
              );
            },
            onSpurNotice: async (notice) => {
              if (notice.kind === 'restart') adapterCtx.log.info('spur restarted');
              else await core.notice(notice.kind, notice.value);
            },
            ...(options.productVersion === undefined
              ? {}
              : { productVersion: options.productVersion }),
          };
          runner = (options.startAdapters ?? startAdapters)(
            adapterCtx.config,
            core,
            adapterOptions,
          );
          if (startSignal.aborted) await runner.stop();
        },
        async stop() {
          const current = runner;
          runner = undefined;
          await current?.stop();
        },
      },
    },
  ];
  const pollPr: PrPoller['pollPr'] = (source, ref, pollOptions) => {
    if (runner === undefined) {
      return Promise.resolve(
        err({ kind: 'stopped', message: 'The adapter runner is not running.' }),
      );
    }
    if (runner.pollPr === undefined) {
      return Promise.resolve(
        err({ kind: 'unsupported', message: 'The adapter runner polls no PR on demand.' }),
      );
    }
    return runner.pollPr(source, ref, pollOptions);
  };
  const newestComment: TicketCommentReader['newestComment'] = (source, ref, readOptions) => {
    if (runner === undefined) {
      return Promise.resolve(
        err({ kind: 'stopped', message: 'The adapter runner is not running.' }),
      );
    }
    if (runner.newestComment === undefined) {
      return Promise.resolve(
        err({ kind: 'unsupported', message: 'The adapter runner reads no ticket comment.' }),
      );
    }
    return runner.newestComment(source, ref, readOptions);
  };
  return {
    entries,
    tick: () => boardCore.trigger(),
    pollPr,
    newestComment,
    budgetWaits: () => runner?.budgetWaits,
  };
}
