import { scanTransaction } from './secrets.ts';
import { prSourceId, type Config, repoSlugs } from '@spur-board/contracts';
import type { Store } from '../store/store.ts';
import type { WarnSkipped } from '../store/json.ts';
import { archiveTask } from './archive.ts';
import { reconcileQuestionAddressees } from './blocks.ts';
import { awaitsDoneNotice } from './column-notices.ts';
import { dispatchJournaled, dispatchPendingSubmits } from './dispatch.ts';
import { reconcileItems } from './fromYou.ts';
import { remindStuckTurns } from './quiet-turns.ts';
import { wakeWaitingTurns } from './turn-waits.ts';
import { lastLocalSlot } from '../domain/slot.ts';

/** One board tick, including an archive slot missed during downtime. */
export async function tickBoard(deps: {
  store: Store;
  config: Config;
  clock: { now(): number };
  completeSince: ReadonlyMap<string, string>;
  /** The observation core's `healthySince`: the stalled-review waits count from it. */
  healthySince?: ReadonlyMap<string, string>;
  /** Reports a malformed row the tick skipped; the observation core's `warnSkipped`. */
  warnSkipped?: WarnSkipped;
}): Promise<void> {
  const { store, config, clock, completeSince } = deps;
  const now = clock.now();
  const at = new Date(now).toISOString();
  const slot = new Date(
    lastLocalSlot(now, config.digest.tz, config.archive.doneWeekday),
  ).toISOString();
  await scanTransaction(
    store,
    config,
    async (trx) => {
      const sourceStates = await trx
        .selectFrom('source_state')
        .select(['source', 'blind_reason'])
        .execute();
      const blind = new Set(
        sourceStates
          .filter((source) => source.blind_reason !== null)
          .map((source) => source.source),
      );
      const tasks = await trx
        .selectFrom('task')
        .selectAll()
        .where('membership', '!=', 'archived')
        .execute();
      for (const task of tasks) {
        if (task.terminal_at === null || task.terminal_at > slot || task.archive_slot_at === slot)
          continue;
        const project = config.projects.find((entry) => entry.id === task.project);
        // Only the repos gate the slot, re-checked here at slot time: a terminal task has no open
        // PR, which holds only once every repo polled completely, unblind, since its last change.
        // Spur and the tracker are not checked: they cannot show an open PR.
        if (
          project === undefined ||
          repoSlugs(project).some((repo) => {
            const source = prSourceId(project.id, repo);
            const complete = completeSince.get(source);
            return (
              blind.has(source) ||
              complete === undefined ||
              complete <= (task.last_change_at ?? task.created_at)
            );
          })
        )
          continue;
        // A Done notice still due or unread holds the slot; a later tick archives the task.
        if (await awaitsDoneNotice(trx, config, task)) continue;
        await trx
          .updateTable('task')
          .set({ archive_slot_at: slot })
          .where('id', '=', task.id)
          .execute();
        await archiveTask(trx, { task, reason: 'done', actor: 'system', at });
      }
      await reconcileQuestionAddressees(trx, config, at);
      await dispatchJournaled(trx, { config, at: new Date(now), complete: completeSince });
      // A pending submit's bound passes, or a poll confirms it, with no journal entry.
      await dispatchPendingSubmits(trx, { config, at: new Date(now), complete: completeSince });
      await wakeWaitingTurns(trx, config, new Date(now));
      await remindStuckTurns(trx, config, new Date(now));
      await reconcileItems(
        trx,
        config,
        now,
        completeSince,
        deps.warnSkipped,
        undefined,
        deps.healthySince,
      );
    },
    clock,
  );
}
