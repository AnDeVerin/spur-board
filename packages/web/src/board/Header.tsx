import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import {
  Button,
  Chip,
  Icon,
  Logo,
  quiet,
  StatusDot,
  Tabs,
  TextInput,
  type StatusDotTone,
} from '../ds/index.ts';
import { projectFlows, type BoardFlow, type BoardProject, type FlowId } from './model.ts';
import styles from './Header.module.css';

/** The id of the flow tablist; the board's `TabPanel` builds its ids from it. */
export const FLOW_TABS_ID = 'flow-tabs';

const FLOW_LABEL: Record<FlowId, string> = { dev: 'Dev', reviews: 'Reviews' };

/**
 * Project switcher: a ds Button disclosing a plain list of projects. Escape, an outside
 * pointerdown, focus moving to an element outside it and a history move close it; Escape and a
 * choice return focus to the trigger, which ds Button reaches only through this wrapper. The
 * history move matters because a panel can open from the address while the list is open.
 * Its Escape marks the event handled, so an open HoverMenu or layer does not close on the same
 * key; an Escape already handled (`defaultPrevented`) or composing leaves the list open.
 */
function Switcher({
  projects,
  project,
  onChoose,
}: {
  projects: readonly BoardProject[] | undefined;
  project: BoardProject | undefined;
  onChoose: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const listId = useId();
  const focusTrigger = () => wrapper.current?.querySelector('button')?.focus();
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !wrapper.current?.contains(event.target))
        setOpen(false);
    };
    const close = () => {
      setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('popstate', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('popstate', close);
    };
  }, [open]);
  return (
    <div
      ref={wrapper}
      className={styles.switcher}
      onBlur={(event) => {
        // Focus that leaves for no element (a click on the list's padding, a window switch)
        // keeps it open; the outside pointerdown covers clicks elsewhere.
        const next = event.relatedTarget;
        if (open && next instanceof Node && !event.currentTarget.contains(next)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault();
        setOpen(false);
        focusTrigger();
      }}
    >
      <Button
        disabled={projects === undefined}
        expanded={open}
        controls={listId}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <span className={styles.label}>
          <span className={styles.id}>{project?.id ?? '–'}</span>
          <Icon name="caret" />
        </span>
      </Button>
      <ul id={listId} className={styles.list} hidden={!open} aria-label="Projects">
        {projects?.map((candidate) => (
          <li key={candidate.id} className={`${styles.item ?? ''} ${quiet}`}>
            <Button
              onClick={() => {
                onChoose(candidate.id);
                setOpen(false);
                focusTrigger();
              }}
            >
              <span className={styles.label}>
                <span className={styles.id}>{candidate.id}</span>
                <span className={styles.flows}>
                  {` · ${projectFlows(candidate)
                    .map(({ id }) => FLOW_LABEL[id])
                    .join(', ')}`}
                </span>
                {candidate.id === project?.id && <Icon name="check" label="current" />}
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Board header: logo, switcher and, for a project with more than one flow, the flow tabs; the
 * filter; the live indicator and the inbox button.
 */
export function Header({
  projects,
  project,
  onChoose,
  flows,
  flow,
  onFlow,
  reviewsWaiting,
  filter,
  onFilter,
  indicator,
  inbox,
  inboxTrigger,
  inboxOpen,
  onInbox,
}: {
  projects: readonly BoardProject[] | undefined;
  project: BoardProject | undefined;
  onChoose: (id: string) => void;
  flows: readonly BoardFlow[] | undefined;
  flow: FlowId;
  onFlow: (flow: FlowId) => void;
  /** The count of the Reviews tab, whichever flow shows; undefined for none. */
  reviewsWaiting: number | undefined;
  filter: string;
  onFilter: (value: string) => void;
  indicator: { tone: StatusDotTone; word: string };
  inbox: number | undefined;
  inboxTrigger: RefObject<HTMLSpanElement | null>;
  inboxOpen: boolean;
  onInbox: () => void;
}) {
  return (
    <header className={styles.header}>
      <div className={styles.lead}>
        <span className={styles.brand} title="spur-board">
          <Logo label="spur-board" />
        </span>
        <Switcher projects={projects} project={project} onChoose={onChoose} />
        {flows !== undefined && flows.length > 1 && (
          <div className={styles.tabs}>
            <Tabs
              id={FLOW_TABS_ID}
              label="Flow"
              tabs={flows.map(({ id }) => ({
                value: id,
                label: FLOW_LABEL[id],
                count: id === 'reviews' ? reviewsWaiting : undefined,
              }))}
              value={flow}
              onChange={(value) => {
                onFlow(value === 'reviews' ? 'reviews' : 'dev');
              }}
            />
          </div>
        )}
      </div>
      <div className={styles.search}>
        <TextInput
          value={filter}
          onChange={onFilter}
          label="Filter tasks"
          placeholder="Task key, session or block id"
          icon="search"
        />
      </div>
      <div className={styles.right}>
        <span
          className={styles.live}
          data-tone={indicator.tone}
          title="Live updates"
          aria-live="polite"
        >
          <StatusDot tone={indicator.tone} />
          {indicator.word}
        </span>
        <span ref={inboxTrigger}>
          <Button expanded={inboxOpen} onClick={onInbox}>
            <span className={styles.label}>
              <Icon name="inbox" />
              inbox
              <Chip tone={inbox !== undefined && inbox > 0 ? 'you' : 'default'}>
                {inbox === undefined ? '–' : String(inbox)}
              </Chip>
            </span>
          </Button>
        </span>
      </div>
    </header>
  );
}
