import {
  ALL_COLUMNS,
  CHECKS_GATE_COLUMNS,
  COLUMN_IDS,
  FLOW_COLUMN_IDS,
  FLOW_IDS,
  isColumnId,
  isTodoGroupColumn,
} from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { turnExecutor } from '../../src/domain/dispatch.ts';
import {
  assertFlowColumn,
  DEV_FLOW,
  flowOf,
  flowsOf,
  modeOf,
  REVIEWS_FLOW,
  type FlowCondition,
} from '../../src/domain/flows.ts';
import {
  COLUMN_CONDITIONS,
  threadsFrom,
  type GateProject,
  type TaskGateFacts,
} from '../../src/domain/gates.ts';
import { REVIEWS_COLUMN_CONDITIONS } from '../../src/domain/reviews-rules.ts';

/** The default board: every column on but Triage, none orchestrated. */
const DEFAULT: GateProject = {
  columns: COLUMN_IDS.map((id) => ({ id, enabled: id !== 'triage', orchestrator: 'none' })),
  reposWithoutCi: ['o/no-ci'],
  checksGate: 'dev',
};

const devCondition = (name: FlowCondition['name']): FlowCondition => {
  const condition = DEV_FLOW.columns
    .find((column) => column.id === 'dev')
    ?.conditions.find((c) => c.name === name);
  if (condition === undefined) throw new Error(`dev has no ${name}`);
  return condition;
};

describe('DEV_FLOW', () => {
  it('is the dev flow of a task', () => {
    expect(flowOf({ flow: 'dev' })).toBe(DEV_FLOW);
    expect(DEV_FLOW.columns.map((column) => column.id)).toEqual(COLUMN_IDS);
    expect(DEV_FLOW.columns.map((column) => column.id)).toEqual(FLOW_COLUMN_IDS.dev);
    expect(DEV_FLOW.factsReader).toBe('task-pr');
    expect(DEV_FLOW.operatorOrder).toBe(true);
    expect(DEV_FLOW.columns.some((column) => column.draftsLast !== undefined)).toBe(false);
  });

  it('takes each column condition from the gate table', () => {
    for (const column of DEV_FLOW.columns) {
      const { id } = column;
      if (!isColumnId(id)) throw new Error(`not a dev column: ${id}`);
      const expected = isTodoGroupColumn(id) ? [] : COLUMN_CONDITIONS[id];
      expect(
        column.conditions.map((c) => c.name),
        id,
      ).toEqual(expected);
    }
  });

  it('resolves checks green from the project', () => {
    const checks = devCondition('checks_green');
    for (const checksGate of CHECKS_GATE_COLUMNS) {
      const project = { ...DEFAULT, checksGate };
      expect(checks.enforcedFrom?.(project)).toBe(checksGate);
      expect(checks.params?.(project)).toEqual({ reposWithoutCi: ['o/no-ci'] });
    }
  });

  it('resolves resolved threads as threadsFrom does, clamp included', () => {
    const threads = devCondition('threads_resolved');
    const onReview: GateProject = {
      ...DEFAULT,
      columns: DEFAULT.columns.map((c) =>
        c.id === 'review' ? { ...c, requireResolvedThreads: true } : c,
      ),
    };
    const githubRules: GateProject = {
      ...DEFAULT,
      columns: DEFAULT.columns.map((c) =>
        c.id === 'external-review' ? { ...c, approvalRule: 'github-rules' as const } : c,
      ),
    };
    const blocked: Pick<TaskGateFacts, 'reviewRule'> = {
      reviewRule: { approved: false, changesRequested: false, decision: 'unresolved_threads' },
    };
    expect(threadsFrom(githubRules, blocked)).toBe('external-review');
    for (const [project, facts] of [
      [DEFAULT, undefined],
      [onReview, undefined],
      [githubRules, blocked],
    ] as const) {
      expect(threads.enforcedFrom?.(project, facts)).toBe(threadsFrom(project, facts));
    }
  });

  it('takes each executor from the default executor rule', () => {
    for (const column of DEV_FLOW.columns) {
      const { id } = column;
      if (!isColumnId(id)) throw new Error(`not a dev column: ${id}`);
      expect(column.executor, id).toEqual({
        whenUnbound: turnExecutor(id, 'none', true) === 'worker' ? 'worker' : 'operator',
      });
    }
  });
});

describe('REVIEWS_FLOW', () => {
  it('is the reviews flow of a task, read by the reviews facts reader', () => {
    expect(flowOf({ flow: 'reviews' })).toBe(REVIEWS_FLOW);
    expect(REVIEWS_FLOW.columns.map((column) => column.id)).toEqual([
      'agent-review',
      'yours',
      'author',
      'approved',
      'done',
    ]);
    expect(REVIEWS_FLOW.columns.map((column) => column.id)).toEqual(FLOW_COLUMN_IDS.reviews);
    expect(REVIEWS_FLOW.factsReader).toBe('reviews-pr');
    expect(REVIEWS_FLOW.operatorOrder).toBe(false);
  });

  it('takes each column condition from the round rules', () => {
    expect(
      Object.fromEntries(
        REVIEWS_FLOW.columns.map((column) => [column.id, column.conditions.map((c) => c.name)]),
      ),
    ).toEqual({
      'agent-review': ['not_draft', 'review_submitted', 'request_withdrawn'],
      yours: ['review_submitted', 'request_withdrawn'],
      author: ['review_requested'],
      approved: ['review_requested', 'approval_dismissed', 'new_head_after_approve'],
      done: [],
    });
    for (const column of REVIEWS_FLOW.columns)
      expect(
        column.conditions.map((c) => c.name),
        column.id,
      ).toEqual(REVIEWS_COLUMN_CONDITIONS[column.id]);
  });

  it('runs Review through an orchestrator and Yours by the operator, drafts last in Review and Author', () => {
    expect(
      REVIEWS_FLOW.columns.map(({ id, executor, draftsLast }) => ({ id, executor, draftsLast })),
    ).toEqual([
      { id: 'agent-review', executor: { kind: 'orchestrator' }, draftsLast: true },
      { id: 'yours', executor: { kind: 'operator' }, draftsLast: undefined },
      { id: 'author', executor: null, draftsLast: true },
      { id: 'approved', executor: null, draftsLast: undefined },
      { id: 'done', executor: null, draftsLast: undefined },
    ]);
  });
});

const reviews = (mode: 'on' | 'shadow') => ({
  mode,
  teams: [],
  waitAfterMs: 900_000,
  cancelAfterMs: 300_000,
  roundOnNewHeadAfterApprove: true,
  verdictLevel: 'auto' as const,
});

describe('modeOf', () => {
  it('gives the dev flow dispatcher.mode, with or without a reviews block', () => {
    expect(modeOf({ dispatcher: { mode: 'on', submitConfirmMs: 1 } }, 'dev')).toBe('on');
    expect(modeOf({ dispatcher: { mode: 'shadow', submitConfirmMs: 1 } }, 'dev')).toBe('shadow');
    expect(
      modeOf(
        { dispatcher: { mode: 'shadow', submitConfirmMs: 1 }, flows: { reviews: reviews('on') } },
        'dev',
      ),
    ).toBe('shadow');
  });

  it('gives the reviews flow its own mode, apart from dispatcher.mode', () => {
    expect(
      modeOf(
        { dispatcher: { mode: 'shadow', submitConfirmMs: 1 }, flows: { reviews: reviews('on') } },
        'reviews',
      ),
    ).toBe('on');
    expect(
      modeOf(
        { dispatcher: { mode: 'on', submitConfirmMs: 1 }, flows: { reviews: reviews('shadow') } },
        'reviews',
      ),
    ).toBe('shadow');
  });

  it.each([undefined, {}])(
    'gives the reviews flow shadow without its block (flows %j)',
    (flows) => {
      expect(modeOf({ dispatcher: { mode: 'on', submitConfirmMs: 1 }, flows }, 'reviews')).toBe(
        'shadow',
      );
    },
  );
});

describe('flowsOf', () => {
  it.each([undefined, {}])('lists only dev without a reviews block (flows %j)', (flows) => {
    expect(flowsOf({ flows })).toEqual(['dev']);
  });

  it('lists dev and reviews with a reviews block', () => {
    expect(flowsOf({ flows: { reviews: reviews('shadow') } })).toEqual(['dev', 'reviews']);
  });
});

describe('assertFlowColumn', () => {
  it('refuses a column outside the flow', () => {
    expect(() => {
      assertFlowColumn('reviews', 'dev');
    }).toThrow('Column "dev" is not in the reviews flow');
    expect(() => {
      assertFlowColumn('dev', 'review');
    }).not.toThrow();
  });

  it('reads the flow descriptor for every flow and column', () => {
    for (const flow of FLOW_IDS) {
      for (const { id } of ALL_COLUMNS) {
        const inFlow = flowOf({ flow }).columns.some((column) => column.id === id);
        if (inFlow)
          expect(() => {
            assertFlowColumn(flow, id);
          }, `${flow} ${id}`).not.toThrow();
        else
          expect(() => {
            assertFlowColumn(flow, id);
          }, `${flow} ${id}`).toThrow();
      }
    }
  });
});
