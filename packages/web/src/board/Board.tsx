import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Banner, Button, TabPanel } from '../ds/index.ts';
import type { BoardData, BoardSnapshot, TaskState } from './data.ts';
import {
  banners,
  boardColumns,
  chosenProject,
  flowOf,
  indicator,
  isDevColumn,
  openHref,
  projectFlows,
  shownFlow,
  withParam,
  type BoardBanner,
  type FlowId,
} from './model.ts';
import type { HelpRequest } from './ColumnHelp.tsx';
import { Columns, type ColumnsView } from './Columns.tsx';
import { FLOW_TABS_ID, Header } from './Header.tsx';
import { BlockPanel } from './BlockPanel.tsx';
import { InboxPanel, type NoSessionClick } from './InboxPanel.tsx';
import { Figures, ReviewsBoard } from './ReviewsBoard.tsx';
import { isReviewRow, reviewColumns, reviewFigures, type ReviewColumn } from './reviews.ts';
import { blockParam, taskParam } from './task-model.ts';
import { TaskView, type TaskTitle } from './TaskView.tsx';
import styles from './Board.module.css';

/** Skeleton columns before `config.get` answers, as in the prototype. */
const UNNAMED = [undefined, undefined, undefined, undefined];
const WRITES = 'Answers and comments cannot be sent.';
const MOVES = 'Moves cannot be sent.';
const REVIEWS = 'Review actions cannot be sent.';

function columnsView(snapshot: BoardSnapshot): ColumnsView {
  const project = chosenProject(snapshot);
  if (snapshot.status === undefined) {
    if (snapshot.readFailed) return { kind: 'failed' };
    return { kind: 'loading', names: project?.columns.map(({ id }) => id) ?? UNNAMED };
  }
  // The Dev tab shows every row that is not on the Reviews board.
  const rows = snapshot.status.tasks.filter((row) => !isReviewRow(row));
  if (rows.length === 0) return { kind: 'empty', project: snapshot.project ?? '' };
  const configured = project?.columns ?? [];
  const ids = new Set<string>(configured.map(({ id }) => id));
  return {
    kind: 'columns',
    columns: boardColumns(configured, rows, {
      project: snapshot.project,
      sources: snapshot.status.sources,
    }),
    unknown: rows.filter((row) => !ids.has(row.column)),
  };
}

/** The Reviews view; `board` draws the columns, or what stands in their place. */
function reviewsView(
  snapshot: BoardSnapshot,
  board: (columns: ReviewColumn[] | 'empty' | 'failed') => ReactNode,
): ColumnsView {
  if (snapshot.status === undefined)
    return snapshot.readFailed ? { kind: 'failed' } : { kind: 'loading', names: UNNAMED };
  const rows = snapshot.status.tasks.filter(isReviewRow);
  const columns =
    rows.length === 0 ? 'empty' : reviewColumns(snapshot.columns, snapshot.project, rows);
  return columns === 'pending'
    ? { kind: 'loading', names: UNNAMED }
    : { kind: 'reviews', board: board(columns) };
}

/** Whether the view shows a head for `column`: a column with tasks; a spine has none. */
const hasHead = (view: ColumnsView, column: string) =>
  view.kind === 'columns' && view.columns.some((c) => c.id === column && c.rows.length > 0);

/** The ticket title comes from the held `status.get` row; the task view reads no other. */
function taskTitle(snapshot: BoardSnapshot, task: TaskState): TaskTitle {
  if (snapshot.status === undefined)
    return snapshot.readFailed ? { state: 'none' } : { state: 'loading' };
  const key = task.value?.task.key ?? task.key;
  const text = snapshot.status.tasks.find((row) => row.key === key)?.ticket?.title;
  return text === undefined ? { state: 'none' } : { state: 'ready', text };
}

/** Why the board cannot send `action`; undefined while it can. */
function unavailable(snapshot: BoardSnapshot, action: string): string | undefined {
  const reason = snapshot.readFailed
    ? snapshot.update !== undefined
      ? `The board was updated to ${snapshot.update.version}.`
      : snapshot.unreadable
        ? "The board daemon's answer could not be read."
        : 'The board daemon does not answer.'
    : snapshot.stream === 'offline'
      ? 'Live updates are lost.'
      : undefined;
  return reason === undefined ? undefined : `${reason} ${action}`;
}

/** The current URL without `open`, keeping the other params and the hash. */
function withoutOpen(): string {
  const params = new URLSearchParams(location.search);
  params.delete('open');
  const search = params.toString();
  return `${location.pathname}${search === '' ? '' : `?${search}`}${location.hash}`;
}

/** The current URL with `flow` set to `value`, or without it for null, keeping the hash. */
const withFlow = (search: string, value: string | null) =>
  `${location.pathname}${withParam(search, 'flow', value)}${location.hash}`;

function inboxBackground(): boolean {
  const state: unknown = history.state;
  return (
    new URLSearchParams(location.search).get('open') === 'inbox' ||
    ((taskParam(location.search) !== null || blockParam(location.search) !== null) &&
      typeof state === 'object' &&
      state !== null &&
      'inbox' in state &&
      state.inbox === true)
  );
}

function inboxProject(): string | null {
  const state: unknown = history.state;
  return inboxBackground() &&
    typeof state === 'object' &&
    state !== null &&
    'project' in state &&
    typeof state.project === 'string'
    ? state.project
    : null;
}

/**
 * The board screen: header, banners, the columns of the chosen project and the task view that
 * `?open=<task key>` names, on load, on Back and Forward, and on a card click. A project with
 * more than one flow shows the flow that `?flow=` names (none is Dev) in a tab panel.
 */
export function Board({ data }: { data: BoardData }) {
  const snapshot = useSyncExternalStore(data.subscribe, data.snapshot);
  const [filter, setFilter] = useState('');
  const [openKey, setOpenKey] = useState(() => taskParam(location.search));
  const [blockId, setBlockId] = useState(() => blockParam(location.search));
  const [inboxOpen, setInboxOpen] = useState(inboxBackground);
  const [pendingProject, setPendingProject] = useState(inboxProject);
  // The raw `?flow=` param; the shown flow falls back to Dev when the project lacks it.
  const [flowParam, setFlowParam] = useState(() => flowOf(location.search));
  // The update banner's Reload was pressed and the page is about to go.
  const [reloadPressed, setReloadPressed] = useState(false);
  // An inbox no-session row's column help, waiting for that project's columns and head.
  const [helpRequest, setHelpRequest] = useState<HelpRequest | null>(null);
  const inboxTrigger = useRef<HTMLSpanElement>(null);
  const wasInboxOpen = useRef(inboxOpen);
  // The inbox closed for a column help, which takes focus instead of the Inbox button.
  const skipInboxFocus = useRef(false);
  // The task key whose card takes focus after close when the task view returned it nowhere.
  const closed = useRef<string | null>(null);
  useEffect(() => {
    const onPop = () => {
      setOpenKey(taskParam(location.search));
      setBlockId(blockParam(location.search));
      setInboxOpen(inboxBackground());
      setPendingProject(inboxProject());
      setFlowParam(flowOf(location.search));
      setHelpRequest(null);
    };
    addEventListener('popstate', onPop);
    return () => {
      removeEventListener('popstate', onPop);
    };
  }, []);
  const { config } = snapshot;
  // A project change adds no history entry. Leaving for a configured project without the
  // `?flow=` flow drops the param from the current entry, so coming back does not jump to that
  // flow. An id no project has (a System `_board` block) changes no project and keeps the flow.
  const choose = useCallback(
    (id: string) => {
      const target = config?.projects.find((candidate) => candidate.id === id);
      if (
        flowParam !== null &&
        target !== undefined &&
        !projectFlows(target).some((f) => f.id === flowParam)
      ) {
        history.replaceState(history.state, '', withFlow(location.search, null));
        setFlowParam(null);
      }
      data.choose(id);
    },
    [data, config, flowParam],
  );
  useEffect(() => {
    if (pendingProject === null) return;
    if ((openKey === null && blockId === null) || !inboxOpen) {
      setPendingProject(null);
      return;
    }
    if (config === undefined) return;
    choose(pendingProject);
    setPendingProject(null);
  }, [choose, openKey, blockId, inboxOpen, pendingProject, config]);
  useEffect(() => {
    data.open(openKey);
  }, [data, openKey]);
  useEffect(() => {
    data.openBlock(blockId);
  }, [data, blockId]);
  useEffect(() => {
    if (wasInboxOpen.current && !inboxOpen && !skipInboxFocus.current)
      inboxTrigger.current?.querySelector('button')?.focus();
    skipInboxFocus.current = false;
    wasInboxOpen.current = inboxOpen;
  }, [inboxOpen]);
  const onHistory = useCallback(
    (shown: boolean) => {
      data.showHistory(shown);
    },
    [data],
  );
  const { task } = snapshot;
  // Runs after the task view's layer returned focus to its opener on unmount.
  useEffect(() => {
    const key = closed.current;
    if (task !== undefined || key === null || inboxOpen) return;
    closed.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const href = openHref(key);
    [...document.querySelectorAll<HTMLElement>('main a[href]')]
      .find((link) => link.getAttribute('href') === href)
      ?.focus();
  }, [task, inboxOpen]);
  const chosen = chosenProject(snapshot);
  const flows = chosen && projectFlows(chosen);
  const flow = shownFlow(chosen, flowParam);
  const onFlow = (next: FlowId) => {
    if (next === flow) return;
    const param = next === 'dev' ? null : next;
    history.pushState(null, '', withFlow(location.search, param));
    setFlowParam(param);
  };
  const list = banners(snapshot, flow);
  // The Dev view; the inbox's column help reads it whichever flow is shown.
  const view = columnsView(snapshot);
  const stale = list[0]?.variant === 'error';
  const openTask = (key: string) => {
    history.pushState(null, '', withParam(location.search, 'open', key));
    setOpenKey(key);
  };
  const shown =
    flow === 'reviews'
      ? reviewsView(snapshot, (columns) => (
          <ReviewsBoard
            columns={columns}
            sources={snapshot.status?.sources ?? []}
            filter={filter}
            stale={stale}
            now={snapshot.lastGoodAt}
            onOpen={openTask}
          />
        ))
      : view;
  const figures = snapshot.status && reviewFigures(snapshot.status.tasks);
  const requested =
    helpRequest !== null && snapshot.project === helpRequest.project ? helpRequest : null;
  const requestedHead = requested !== null && hasHead(view, requested.column);
  // After a switch, once the requested project's view settles without the column's head, or its
  // read fails, the task opens from the board instead: `task.get` does not need `status.get`.
  useEffect(() => {
    if (requested === null || requestedHead || view.kind === 'loading') return;
    setHelpRequest(null);
    history.pushState(null, '', withParam(location.search, 'open', requested.task));
    setOpenKey(requested.task);
  }, [requested, requestedHead, view.kind]);
  // A reviews entry opens its task on the Reviews tab; any other leaves the flow as it is.
  const openFromInbox = (project: string, task: string, flow?: FlowId) => {
    setPendingProject(project);
    const { search } = location;
    const base = flow === 'reviews' ? withParam(search, 'flow', flow) : search;
    history.pushState({ inbox: true, project }, '', withParam(base, 'open', task));
    setFlowParam(flowOf(base));
    setOpenKey(task);
  };
  const openBlockFromInbox = (project: string, id: string) => {
    setPendingProject(project);
    history.pushState(
      { inbox: true, project },
      '',
      withParam(location.search, 'open', `block:${id}`),
    );
    setBlockId(id);
  };
  // Nothing until config.get answers and the shown project's view settles. Then the shown
  // project's row opens the column's help, or its task over the inbox when there is no head to
  // open (an unknown project or column, a reviews column, a spine, a failed read); another
  // project's row asks for help and the effect above decides once that project's view settles.
  const noSessionClick = (project: string, column: string): NoSessionClick =>
    snapshot.config === undefined || view.kind === 'loading'
      ? 'wait'
      : !isDevColumn(column) ||
          !snapshot.config.projects.some(({ id }) => id === project) ||
          (snapshot.project === project && !hasHead(view, column))
        ? 'task'
        : 'help';
  const onColumnHelp = (request: HelpRequest) => {
    const click = noSessionClick(request.project, request.column);
    if (click === 'wait') return;
    if (click === 'task') {
      const flow = isDevColumn(request.column) ? undefined : 'reviews';
      openFromInbox(request.project, request.task, flow);
      return;
    }
    // The help opens on a Dev column, so the board leaves any other flow.
    history.pushState(null, '', withFlow(withParam(location.search, 'open', null), null));
    setFlowParam(null);
    skipInboxFocus.current = true;
    setInboxOpen(false);
    setOpenKey(null);
    if (snapshot.project !== request.project) data.choose(request.project);
    setHelpRequest(request);
  };
  const project = snapshot.config?.projects.find(({ id }) => id === task?.value?.task.project);
  const boardBanner = (banner: BoardBanner) => (
    <Banner
      key={banner.variant}
      variant={banner.variant}
      icon={banner.icon}
      detail={banner.detail}
      action={
        banner.action === 'reload' ? (
          <Button
            busy={reloadPressed}
            onClick={() => {
              // False when the page stays to warn that unsent text cannot be kept.
              setReloadPressed(data.reload());
            }}
          >
            {reloadPressed ? 'Reloading' : 'Reload'}
          </Button>
        ) : banner.variant === 'error' ? (
          <Button
            busy={snapshot.retrying}
            onClick={() => {
              data.retry();
            }}
          >
            {snapshot.retrying ? 'Retrying' : 'Retry now'}
          </Button>
        ) : undefined
      }
    >
      {banner.text}
    </Banner>
  );
  const board = (
    <main
      className={styles.main}
      aria-label="Board"
      aria-busy={shown.kind === 'loading' || undefined}
    >
      <Columns
        key={snapshot.project}
        view={shown}
        sorts={{
          get: (column) => data.columnSort(snapshot.project ?? '', column),
          set: (column, sort) => {
            data.setColumnSort(snapshot.project ?? '', column, sort);
          },
        }}
        folds={{
          get: (group) => data.columnFold(snapshot.project ?? '', group),
          set: (group, folded) => {
            data.setColumnFold(snapshot.project ?? '', group, folded);
          },
        }}
        filter={filter}
        stale={stale}
        now={snapshot.lastGoodAt}
        spurUiOrigin={snapshot.config?.web.spurUiOrigin ?? null}
        ticketBrowseBase={chosen?.ticketBrowseBase ?? null}
        onOpen={openTask}
        moveIntent={data.moveIntent}
        orderIntent={data.orderIntent}
        moveUnavailable={unavailable(snapshot, MOVES)}
        columns={snapshot.columns}
        onHelpOpen={() => {
          data.readColumns();
        }}
        helpRequest={requestedHead ? requested : null}
        onHelpTaken={() => {
          setHelpRequest(null);
        }}
      />
    </main>
  );
  // An open task view or inbox makes the board banners inert, so each repeats the update banner.
  const update = list.find((banner) => banner.action === 'reload');
  const notice = update === undefined ? undefined : boardBanner(update);
  return (
    <>
      <Header
        projects={snapshot.config?.projects}
        project={chosen}
        onChoose={(project) => {
          setHelpRequest(null);
          choose(project);
        }}
        flows={flows}
        flow={flow}
        onFlow={onFlow}
        reviewsWaiting={figures?.us === 0 ? undefined : figures?.us}
        filter={filter}
        onFilter={setFilter}
        indicator={indicator(snapshot)}
        inbox={snapshot.inbox?.items.length}
        inboxTrigger={inboxTrigger}
        inboxOpen={inboxOpen}
        onInbox={() => {
          history.pushState(null, '', withParam(location.search, 'open', 'inbox'));
          setHelpRequest(null);
          setInboxOpen(true);
          setOpenKey(null);
        }}
      />
      {flow === 'reviews' && <Figures figures={figures} />}
      {list.length > 0 && (
        <div className={styles.banners}>{list.map((banner) => boardBanner(banner))}</div>
      )}
      <div className={styles.flow}>
        {flows !== undefined && flows.length > 1 ? (
          <TabPanel tabsId={FLOW_TABS_ID} value={flow}>
            {board}
          </TabPanel>
        ) : (
          board
        )}
      </div>
      {inboxOpen && (
        <InboxPanel
          snapshot={snapshot}
          notice={notice}
          now={data.now()}
          closeItem={data.closeItemIntent}
          onClose={() => {
            history.pushState(null, '', withoutOpen());
            setInboxOpen(false);
            setOpenKey(null);
            setBlockId(null);
          }}
          onOpen={(entry) => {
            if (entry.task !== null) openFromInbox(entry.project, entry.task, entry.flow);
            else if (entry.kind === 'block') openBlockFromInbox(entry.project, entry.id);
          }}
          onColumnHelp={onColumnHelp}
          noSessionClick={noSessionClick}
        />
      )}
      {snapshot.block !== undefined && (
        <BlockPanel
          key={snapshot.block.id}
          block={snapshot.block}
          config={snapshot.config}
          now={data.now()}
          offline={snapshot.stream === 'offline'}
          notice={notice}
          unavailable={unavailable(snapshot, WRITES)}
          drafts={data.drafts}
          onClose={() => {
            history.pushState(
              null,
              '',
              inboxOpen ? withParam(location.search, 'open', 'inbox') : withoutOpen(),
            );
            setBlockId(null);
          }}
          onRetry={() => {
            data.retryBlock();
          }}
          answerIntent={data.blockAnswerIntent}
          followUpIntent={data.blockFollowUpIntent}
          refreshBlock={data.refreshBlock}
        />
      )}
      {task !== undefined && (
        <TaskView
          key={task.key}
          task={task}
          history={snapshot.history}
          title={taskTitle(snapshot, task)}
          row={snapshot.status?.tasks.find((row) => row.key === (task.value?.task.key ?? task.key))}
          columns={project?.columns ?? []}
          spurUiOrigin={snapshot.config?.web.spurUiOrigin ?? null}
          ticketBrowseBase={project?.ticketBrowseBase ?? null}
          now={data.now()}
          statusReadAt={snapshot.lastGoodAt}
          offline={snapshot.stream === 'offline'}
          config={snapshot.config}
          unavailable={unavailable(snapshot, WRITES)}
          moveIntent={data.moveIntent}
          moveUnavailable={unavailable(snapshot, MOVES)}
          notice={notice}
          answerIntent={data.answerIntent}
          followUpIntent={data.followUpIntent}
          commentIntent={data.commentIntent}
          readCommentIntent={data.readCommentIntent}
          submitTurnIntent={data.submitTurnIntent}
          returnTurnIntent={data.returnTurnIntent}
          endWaitIntent={data.endWaitIntent}
          takeOverIntent={data.takeOverIntent}
          roundAsks={data.roundAsks}
          reviewUnavailable={unavailable(snapshot, REVIEWS)}
          described={snapshot.columns?.value}
          drafts={data.drafts}
          refreshTask={data.refreshTask}
          sections={{ get: data.sectionOpen, set: data.setSectionOpen }}
          onClose={() => {
            closed.current = task.value?.task.key ?? task.key;
            history.pushState(
              null,
              '',
              inboxOpen ? withParam(location.search, 'open', 'inbox') : withoutOpen(),
            );
            setOpenKey(null);
          }}
          onRetry={() => {
            data.retryTask();
          }}
          onHistory={onHistory}
          onRetryHistory={() => {
            data.retryHistory();
          }}
        />
      )}
    </>
  );
}
