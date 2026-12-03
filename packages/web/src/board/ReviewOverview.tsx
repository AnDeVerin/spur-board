// The Overview of a review request: what it is, the operator's actions, its facts and its rounds.
import {
  Banner,
  Chip,
  focusRing,
  Icon,
  KeyValueBox,
  quiet,
  Skeleton,
  StatusDot,
} from '../ds/index.ts';
import type { ReactNode } from 'react';
import type { BoardData, BoardTask } from './data.ts';
import type { BoardRow } from './model.ts';
import { ReviewActions } from './ReviewActions.tsx';
import {
  cancellingNotice,
  lateNotice,
  requestLink,
  reviewFacts,
  roundLines,
  type RoundLine,
} from './review-task-model.ts';
import { requestPr } from './reviews.ts';
import { whySummary } from './task-model.ts';
import { TaskSection } from './TaskSection.tsx';
import styles from './ReviewOverview.module.css';

const ReviewLink = ({ href }: { href: string }) => (
  <a
    className={`${styles.link ?? ''} ${focusRing}`}
    href={href}
    target="_blank"
    rel="noopener noreferrer"
  >
    Review on GitHub
  </a>
);

function Round({ line }: { line: RoundLine }) {
  const { title, head, live, chip, words, links, missing, note, sub } = line;
  return (
    <li className={`${quiet} ${styles.round ?? ''}`}>
      <span className={styles.main}>
        <b>{title}</b>
        {head !== null && <code className={styles.sha}>{head}</code>}
        {live !== null && (
          <span className={styles.live} data-tone={live.tone}>
            <StatusDot tone={live.tone} hollow={live.hollow} />
            {live.text}
          </span>
        )}
        {chip !== null && <Chip tone={chip.tone}>{chip.text}</Chip>}
        {words.map((text) => (
          <span key={text} className={styles.words}>
            {text}
          </span>
        ))}
        {(links.length > 0 || missing !== null) && (
          <span className={styles.end}>
            {links.map((href) => (
              <ReviewLink key={href} href={href} />
            ))}
            {missing !== null && <span className={styles.missing}>{missing}</span>}
          </span>
        )}
      </span>
      {note !== null && <span className={styles.words}>{note}</span>}
      <span className={styles.sub}>{sub}</span>
    </li>
  );
}

/**
 * Title, author and "Open on GitHub", then what is in flight, the actions, Facts and Rounds. The
 * actions sit above the facts so a form opens in view. Without a status row (a task of another
 * project) it shows what `task.get` tells.
 */
export function ReviewOverview({
  value,
  row,
  pending,
  now,
  shown,
  unavailable,
  takeOverIntent,
  roundAsks,
  links,
}: {
  value: BoardTask;
  row: BoardRow | undefined;
  /** The first status read has not settled. */
  pending: boolean;
  now: number;
  /** Overview shows, not History. */
  shown: boolean;
  /** Why the board cannot send an action now; undefined while it can. */
  unavailable: string | undefined;
  takeOverIntent: BoardData['takeOverIntent'];
  roundAsks: BoardData['roundAsks'];
  /** The task's other link chips, as the task view shows them; none renders nothing. */
  links: ReactNode;
}) {
  const pr = row && requestPr(row);
  const link = requestLink(value, row);
  const cancelling = cancellingNotice(value, now);
  const late = lateNotice(value, row, now);
  const lines = roundLines(value, now);
  // Without the row's review, Facts falls back to what the task waits for.
  const fallback = !pending && row?.review === undefined && value.task.membership !== 'archived';
  return (
    <>
      <div className={`${quiet} ${styles.top ?? ''}`}>
        {pr && <h2 className={styles.title}>{pr.title}</h2>}
        {(pr !== undefined || link !== null || links !== null) && (
          <div className={styles.links}>
            {pr && (
              <span className={styles.author}>
                <Icon name="person" />
                {pr.author}
              </span>
            )}
            {link && (
              <Chip href={link.href} label={link.label}>
                <Icon name="pr" />
                Open on GitHub
              </Chip>
            )}
            {links}
          </div>
        )}
        {cancelling !== null && (
          <Banner variant="info" icon="clock" detail={cancelling}>
            Cancelling the round…
          </Banner>
        )}
        {late && (
          <Banner
            variant="warning"
            icon="pulse"
            detail={
              <>
                {late.text} {late.href !== null && <ReviewLink href={late.href} />}
              </>
            }
          >
            The verdict went out before the stop
          </Banner>
        )}
        <ReviewActions
          value={value}
          row={row}
          shown={shown}
          unavailable={unavailable}
          takeOverIntent={takeOverIntent}
          roundAsks={roundAsks}
        />
      </div>
      <TaskSection id="facts" title="Facts" summary={fallback ? whySummary(value) : undefined}>
        {pending ? <Skeleton /> : <KeyValueBox rows={reviewFacts(value, row, now)} />}
      </TaskSection>
      <TaskSection id="rounds" title="Rounds" count={lines.length}>
        {lines.length === 0 ? (
          <p className={styles.none}>No round has started.</p>
        ) : (
          <ol className={styles.rounds} reversed>
            {lines.map((line) => (
              <Round key={line.key} line={line} />
            ))}
          </ol>
        )}
      </TaskSection>
    </>
  );
}
