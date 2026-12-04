import { Icon, quiet } from '../ds/index.ts';
import type { BoardSource } from './model.ts';
import { RequestCard } from './RequestCard.tsx';
import {
  executorLine,
  isDraft,
  isFrozen,
  type ReviewColumn,
  type reviewFigures,
} from './reviews.ts';
import columnStyles from './Columns.module.css';
import styles from './ReviewsBoard.module.css';

const classes = (...names: (string | undefined)[]) => names.filter(Boolean).join(' ');

/**
 * The line under the header: how many requests wait for us and for their authors. It is blank, and
 * as tall, before the first status, so nothing below it moves.
 */
export function Figures({ figures }: { figures: ReturnType<typeof reviewFigures> | undefined }) {
  return (
    <p className={styles.figures} role="status">
      {figures === undefined ? (
        '\u00a0'
      ) : (
        <>
          <b>{figures.us}</b> wait for us · <b>{figures.author}</b> wait for the author
        </>
      )}
    </p>
  );
}

interface Shared {
  /** `status.get` sources: a blind pull request source freezes the cards of its repo. */
  sources: readonly BoardSource[];
  filter: string;
  /** The data is old: every column dims, and no card dims again inside it. */
  stale: boolean;
  now: number | undefined;
  onOpen: (key: string) => void;
}

function Column({
  column,
  sources,
  filter,
  stale,
  now,
  onOpen,
}: { column: ReviewColumn } & Shared) {
  const { words, icon } = executorLine(column);
  const dim = stale ? '' : undefined;
  // A spine has no executor line: its tooltip, also its accessible name, has both texts.
  if (column.rows.length === 0)
    return (
      <section
        className={classes(columnStyles.spine, quiet)}
        data-stale={dim}
        title={`${column.name}: empty · ${words} · ${column.executor.text}`}
      >
        <span className={columnStyles.count}>0</span>
        <h2 className={classes(columnStyles.label, columnStyles.spineName)}>{column.name}</h2>
      </section>
    );
  return (
    <section className={styles.column} data-stale={dim}>
      <div className={classes(columnStyles.head, quiet)}>
        <div className={columnStyles.name}>
          <h2 className={columnStyles.label}>{column.name}</h2>
          <span className={columnStyles.count}>{column.rows.length}</span>
        </div>
        <div className={columnStyles.exec} title={column.executor.text}>
          {icon && <Icon name={icon} />}
          <span className={columnStyles.execText}>{words}</span>
        </div>
      </div>
      <div className={classes(columnStyles.body, column.id === 'done' ? styles.done : undefined)}>
        {column.rows.map((row) => {
          const frozen = !stale && isFrozen(row, sources);
          return (
            <RequestCard
              key={row.key}
              row={row}
              filter={filter}
              frozen={frozen}
              // A stale column or a frozen card already fades it whole.
              draft={!stale && !frozen && column.id === 'author' && isDraft(row)}
              now={now}
              onOpen={onOpen}
            />
          );
        })}
      </div>
    </section>
  );
}

/** The Reviews board inside `main`: its columns, or the message that stands in their place. */
export function ReviewsBoard({
  columns,
  ...shared
}: { columns: readonly ReviewColumn[] | 'empty' | 'failed' } & Shared) {
  if (columns === 'empty')
    return (
      <div className={columnStyles.blank}>
        <p className={columnStyles.blankTitle}>Nobody is waiting for your review</p>
        <p className={columnStyles.blankText}>Review requests appear here.</p>
      </div>
    );
  if (columns === 'failed')
    return (
      <div className={columnStyles.blank}>
        <p className={columnStyles.blankText}>
          The columns could not be read. The board tries again.
        </p>
      </div>
    );
  return columns.map((column) => <Column key={column.id} column={column} {...shared} />);
}
