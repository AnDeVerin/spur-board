import { Fragment, useId } from 'react';
import { Chip, focusRing, Icon, quiet, StatusDot } from '../ds/index.ts';
import { age, holdMark } from './card.ts';
import { open } from './Card.tsx';
import { taskLinkHref } from '../lib/links.ts';
import { matchesFilter, openHref, shortKey, type BoardRow } from './model.ts';
import {
  cardMarks,
  doneWords,
  enteredAt,
  requestPr,
  requestRef,
  workedColumn,
  type CardMarks,
} from './reviews.ts';
import styles from './RequestCard.module.css';

const classes = (...names: (string | undefined)[]) => names.filter(Boolean).join(' ');

/** The cancellation in flight, on a card and on a Done row. */
const Cancelling = () => (
  <span className={styles.live} data-tone="warn">
    <StatusDot tone="warn" hollow />
    cancelling the round…
  </span>
);

/** A chip, then its note for a screen reader; a space before it keeps the words apart. */
function MarkChip({ chip, subtle }: { chip: CardMarks['chips'][number]; subtle: boolean }) {
  return (
    <>
      {' '}
      <Chip tone={chip.tone} title={chip.title} wrap subtle={subtle}>
        {chip.text}
      </Chip>
      {chip.note !== undefined && <span className={styles.hidden}> {chip.note}</span>}
    </>
  );
}

/** What runs now, the chips, and why a draft gets no round. */
function Marks({ marks, id, subtle }: { marks: CardMarks; id: string; subtle: boolean }) {
  const { running, cancelling, chips, paused } = marks;
  return (
    <span id={id} className={styles.marks}>
      {cancelling && <Cancelling />}
      {running && (
        <span className={styles.live}>
          <StatusDot tone="working" />
          round running
        </span>
      )}
      {chips.map((chip) => (
        // A space between marks keeps the words apart in the description; flex drops it.
        <Fragment key={chip.text}>
          <MarkChip chip={chip} subtle={subtle} />
          {chip.text === 'draft' && paused && (
            <>
              {' '}
              <span className={styles.paused}>no round until ready</span>
            </>
          )}
        </Fragment>
      ))}
    </span>
  );
}

/**
 * A review request: a link to `?open=<key>` with the pull request's number and title, author,
 * round, head, time in the column and its marks. In Done it is a row with the reason. Dimmed,
 * never removed, when the filter misses; `frozen` dims it as stale data; `draft` mutes its colours.
 * Without pull request facts it shows the number alone. The number is that of the request's pull
 * request, the follow-up one when there is one, and a sibling link to it on GitHub, laid over a
 * hidden copy of itself in the card, since a link cannot hold another.
 */
export function RequestCard({
  row,
  filter,
  frozen,
  draft,
  now,
  onOpen,
}: {
  row: BoardRow;
  filter: string;
  /** The pull request source is blind: the card shows what was known at its last read. */
  frozen: boolean;
  /** A draft the author works on: muted by colour, never by opacity. */
  draft: boolean;
  now: number | undefined;
  /** Asks the board to open the task. */
  onOpen: (key: string) => void;
}) {
  const id = useId();
  const pr = requestPr(row);
  // A Done row has no marks but a cancellation in flight and a hold; its reason stands in their place.
  const marks = workedColumn(row) === 'done' ? undefined : cardMarks(row, now);
  const hold = holdMark(row);
  const marked =
    marks === undefined
      ? row.cancelling !== undefined || hold !== null
      : marks.running || marks.cancelling || marks.chips.length > 0;
  const since = enteredAt(row);
  const ref = requestRef(row);
  // The number of the pull request the card links to, which a follow-up one can make differ
  // from the key's; the key still names and opens the task.
  const number = shortKey(ref);
  const time = since !== null && (
    <span className={styles.age} title="Time in this column">
      {age(since, now)}
    </span>
  );
  const github = taskLinkHref({ kind: 'pr', ref });
  const wrap = {
    className: classes(styles.wrap, quiet),
    'data-dimmed': matchesFilter(row, filter) ? undefined : '',
    'data-frozen': frozen ? '' : undefined,
    'data-draft': draft ? '' : undefined,
  };
  // In the card the number keeps its place, hidden under the link when there is one.
  const shown =
    github === null ? (
      <b className={styles.number}>{number}</b>
    ) : (
      <b className={classes(styles.number, styles.slot)} aria-hidden="true">
        {number}
      </b>
    );
  const prLink = (done: boolean) =>
    github !== null && (
      <a
        className={classes(styles.prLink, done ? styles.prDone : undefined, focusRing)}
        href={github}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${number}, pull request on GitHub, opens in a new tab`}
        title={`Open ${ref} on GitHub`}
      >
        <b className={styles.number}>{number}</b>
      </a>
    );
  const link = {
    href: openHref(row.key),
    title: pr?.title ?? row.key,
    'aria-label': pr === undefined ? number : `${number} ${pr.title}`,
    'aria-describedby': marked ? `${id}-meta ${id}-marks` : `${id}-meta`,
    onClick: (event: Parameters<typeof open>[0]) => {
      open(event, row.key, onOpen);
    },
  };
  if (marks === undefined) {
    const reason = doneWords(row);
    return (
      <div {...wrap}>
        <a className={classes(styles.done, focusRing)} {...link}>
          <span className={styles.doneLine}>
            <span className={styles.doneIcon} data-loud={reason?.loud === true ? '' : undefined}>
              <Icon name={reason?.icon ?? 'check'} />
            </span>
            {shown}
            <span className={styles.doneTitle}>{pr?.title}</span>
            {time}
          </span>
          <span id={`${id}-meta`} className={styles.meta}>
            {reason?.loud === true ? (
              <Chip tone="warn">{reason.words}</Chip>
            ) : (
              reason && <span className={styles.whole}>{reason.words}</span>
            )}
            {pr && (
              <span className={styles.author} title={pr.author}>
                {reason && ' · '}
                {pr.author}
              </span>
            )}
          </span>
          {marked && (
            <span id={`${id}-marks`} className={styles.marks}>
              {row.cancelling !== undefined && <Cancelling />}
              {hold && <MarkChip chip={hold} subtle={draft} />}
            </span>
          )}
        </a>
        {prLink(true)}
      </div>
    );
  }
  const round = row.review?.round ?? null;
  return (
    <div {...wrap}>
      <a className={classes(styles.card, focusRing)} data-rail={marks.rail} {...link}>
        <span className={styles.title}>
          {shown}
          {pr?.title}
        </span>
        <span id={`${id}-meta`} className={styles.meta}>
          {pr && (
            <span className={styles.who}>
              <span className={styles.author} title={pr.author}>
                {pr.author}
              </span>
              <span className={styles.whole}>
                {round !== null && ` · round ${String(round)}`}
                {` · ${pr.headSha.slice(0, 7)}`}
              </span>
            </span>
          )}{' '}
          {time}
        </span>
        {marked && <Marks marks={marks} id={`${id}-marks`} subtle={draft} />}
      </a>
      {prLink(false)}
    </div>
  );
}
