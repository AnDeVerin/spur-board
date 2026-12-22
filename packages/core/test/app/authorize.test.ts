import {
  BLOCK_TYPES,
  COLUMN_IDS,
  GRANTS,
  OPERATIONS,
  RESERVED_PROJECT,
  configSchema,
  type ActorId,
  type BlockType,
  type Config,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { isOperator } from '../../src/app/authorize.ts';
import { deniedProject } from '../../src/app/denied-event.ts';
import {
  CommandError,
  authorize,
  createApply,
  createQuery,
  type AuthorizationTarget,
  type Mutation,
  type Query,
  type Store,
} from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { openTempStore } from '../support/store.ts';
import { conversationConfig } from '../support/conversation.ts';

const config = configSchema.parse({
  projects: [
    {
      id: 'proj',
      tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [
        { name: 'web', role: 'worker' },
        { name: 'qa', role: 'orchestrator' },
        { name: 'ops', role: 'operator' },
      ],
      columns: COLUMN_IDS.map((id) => ({ id, orchestrator: id === 'dev' ? 'qa' : 'none' })),
    },
    {
      id: 'other',
      tracker: { type: 'github-issues', repo: 'x/y', milestone: 'M1' },
      repos: ['x/y'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'foreign', role: 'worker' }],
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
});

const actors = {
  operator: 'operator',
  same: 'agent:web/web-7',
  other: 'agent:foreign/foreign-1',
  worker: 'agent:web/worker-1',
  sameSession: 'agent:web/web-8',
  orchestrator: 'agent:qa/qa-1',
  addressee: 'agent:web/addressee-1',
  author: 'agent:web/author-1',
} as const satisfies Record<string, ActorId>;
type ActorLabel = keyof typeof actors;
type MutationId = Extract<(typeof OPERATIONS)[number], { kind: 'mutation' }>['id'];

function operation(id: string) {
  const entry = OPERATIONS.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new Error(`Missing catalog operation ${id}`);
  return entry;
}

const projectAgents: readonly ActorLabel[] = [
  'same',
  'worker',
  'sameSession',
  'orchestrator',
  'addressee',
  'author',
];
const allowed = {
  'inbox.ack': ['operator', ...projectAgents],
  'token.revoke': ['operator'],
  'task.add': ['operator'],
  'task.archive': ['operator'],
  'link.add': ['operator'],
  'link.remove': ['operator'],
  'item.retry': ['operator'],
  'item.close': ['operator'],
  'block.ask': projectAgents,
  'project.ask': projectAgents,
  'comment.add': ['operator', ...projectAgents],
  'comment.edit': ['operator', ...projectAgents],
  'block.create': ['operator', 'orchestrator'],
  'block.hold': ['operator', 'worker', 'orchestrator', 'addressee'],
  'block.escalate': ['worker', 'addressee'],
  'block.answer': ['operator', 'worker', 'addressee'],
  'block.followup': ['operator'],
  'block.unblock': ['worker', 'addressee'],
  'task.submit': ['operator', 'worker', 'orchestrator', 'addressee'],
  'task.return': ['operator', 'worker', 'orchestrator', 'addressee'],
  'task.wait': ['operator', 'worker', 'orchestrator', 'addressee'],
  'review.report': ['orchestrator'],
  'review.take': ['operator'],
  'review.round': ['operator'],
  'review.cancelled': ['orchestrator'],
  'task.move': ['operator'],
  'task.order': ['operator'],
} satisfies Record<MutationId, readonly ActorLabel[]>;

const block: NonNullable<AuthorizationTarget['block']> = {
  type: 'code',
  author: actors.author,
  addressee_role: 'worker',
};
const target: AuthorizationTarget = {
  project: 'proj',
  task: { id: 1, column: 'dev', flow: 'dev' },
  block,
  workers: [
    { session_id: 'worker-1', role: 'worker', banned: 0 },
    { session_id: 'addressee-1', role: 'worker', banned: 0 },
    { session_id: 'web-8', role: 'worker', banned: 1 },
  ],
};

const cases = [
  ...OPERATIONS.filter((operation) => operation.kind === 'mutation').map((operation) => ({
    operation,
    mode: operation.id === 'block.unblock' ? 'done' : undefined,
    type: operation.id === 'block.answer' ? 'needs_input' : 'code',
    allowed: allowed[operation.id],
  })),
  {
    operation: operation('block.unblock'),
    mode: 'reason',
    type: 'code',
    allowed: ['operator', 'worker', 'orchestrator', 'addressee'],
  },
  {
    operation: operation('block.unblock'),
    mode: 'withdraw',
    type: 'needs_input',
    allowed: ['author'],
  },
] as const;

describe('authorize catalog grants', () => {
  it('covers every current mutation and every unblock mode', () => {
    expect(Object.keys(allowed).sort()).toEqual(
      OPERATIONS.filter((operation) => operation.kind === 'mutation')
        .map((operation) => operation.id)
        .sort(),
    );
    expect(
      cases.filter(({ operation }) => operation.id === 'block.unblock').map(({ mode }) => mode),
    ).toEqual(['done', 'reason', 'withdraw']);
    for (const row of cases) {
      for (const [label, actor] of Object.entries(actors)) {
        const state = {
          config,
          target: {
            kind: 'found' as const,
            value: {
              ...target,
              block: { ...block, type: row.type as BlockType },
            },
          },
          ...(row.mode === undefined ? {} : { mode: row.mode }),
        };
        const expected = (row.allowed as readonly string[]).includes(label) ? 'allowed' : 'denied';
        expect(
          authorize(row.operation.grants, actor, state).status,
          `${row.operation.id}/${row.mode ?? 'default'}/${label}`,
        ).toBe(expected);
      }
    }
  });

  it('uses configured operator projects and task worker links', () => {
    const archive = operation('task.archive');
    const state = { config, target: { kind: 'found' as const, value: target } };
    expect(authorize(archive.grants, 'agent:ops/ops-1', state).status).toBe('allowed');
    expect(authorize(operation('task.submit').grants, 'agent:ops/ops-1', state).status).toBe(
      'allowed',
    );
    const unblock = operation('block.unblock');
    expect(authorize(unblock.grants, actors.sameSession, { ...state, mode: 'done' }).status).toBe(
      'denied',
    );
  });

  it('lets an integration read only projects of its scope, and names it to nobody else', () => {
    const found = { config, target: { kind: 'found' as const, value: target } };
    const caller: ActorId = 'integration:watcher';
    for (const { id, grants } of OPERATIONS) {
      const listed = ['status.get', 'task.get', 'task.history'].includes(id);
      const inScope = { ...found, scope: new Set([target.project]) };
      // `any` admits every caller here; the listener serves the three listed operations only.
      const expected = listed || grants === 'any' ? 'allowed' : 'denied';
      expect(authorize(grants, caller, inScope).status, id).toBe(expected);
      if (!listed) continue;
      expect(authorize(grants, caller, { ...found, scope: new Set(['other']) })).toMatchObject({
        status: 'denied',
        code: 'forbidden',
      });
      expect(authorize(grants, caller, found).status).toBe('denied');
      const denied = authorize(grants, actors.other, found);
      expect(denied).toMatchObject({ status: 'denied' });
      expect(JSON.stringify(denied)).not.toContain('integration');
    }
  });

  describe('project operators without a board-wide operator', () => {
    const board = (operators: Record<string, string | undefined>) =>
      configSchema.parse({
        projects: Object.entries(operators).map(([id, ops]) => ({
          id,
          tracker: { type: 'github-issues', repo: `${id}/r`, milestone: 'M1' },
          repos: [`${id}/r`],
          operatorGithubLogin: 'operator',
          spurProjects: ops === undefined ? [] : [{ name: ops, role: 'operator' }],
        })),
        operator: { slack: 'operator' },
        digest: { tz: 'UTC' },
      });
    const split = board({ alpha: 'alpha-ops', beta: 'beta-ops', gamma: undefined });
    const alphaOps: ActorId = 'agent:alpha-ops/ops-1';
    const betaOps: ActorId = 'agent:beta-ops/ops-1';
    const on = (project: string) => ({
      config: split,
      target: { kind: 'found' as const, value: { ...target, project, workers: [] } },
    });

    it.each([
      [alphaOps, 'alpha', 'allowed'],
      [alphaOps, 'beta', 'denied'],
      [betaOps, 'beta', 'allowed'],
      [betaOps, 'alpha', 'denied'],
      [alphaOps, 'gamma', 'denied'],
      [betaOps, 'gamma', 'denied'],
      ['operator', 'gamma', 'allowed'],
    ] as const)('gives %s the operator grant on %s: %s', (actor, project, status) => {
      expect(authorize(operation('task.archive').grants, actor, on(project)).status).toBe(status);
    });

    it.each([
      ['three-project', alphaOps, 'denied', split],
      ['three-project', betaOps, 'denied', split],
      ['three-project', 'operator', 'allowed', split],
      ['one-project', 'agent:solo-ops/ops-1', 'allowed', board({ solo: 'solo-ops' })],
    ] as const)(
      'on a %s board, gives %s an operator operation without a target: %s',
      (_board, actor, status, state) => {
        expect(
          authorize(operation('token.list').grants, actor, {
            config: state,
            target: { kind: 'missing' },
          }).status,
        ).toBe(status);
      },
    );
  });

  describe('board-wide operator', () => {
    // gamma lists hq as its curator, so hq is no operator there.
    const own: Record<string, unknown[]> = {
      alpha: [{ name: 'alpha-ops', role: 'operator' }],
      beta: [],
      gamma: [{ name: 'hq', role: 'curator' }],
    };
    const wide = configSchema.parse({
      projects: ['alpha', 'beta', 'gamma'].map((id) => ({
        id,
        tracker: { type: 'github-issues', repo: `${id}/r`, milestone: 'M1' },
        repos: [`${id}/r`],
        operatorGithubLogin: 'operator',
        spurProjects: own[id],
      })),
      spurProjects: [{ name: 'hq', role: 'operator' }],
      operator: { slack: 'operator' },
      digest: { tz: 'UTC' },
    });
    const hq: ActorId = 'agent:hq/hq-1';
    const alphaOps: ActorId = 'agent:alpha-ops/ops-1';
    const on = (project: string) => ({
      config: wide,
      target: { kind: 'found' as const, value: { ...target, project, workers: [] } },
    });

    it.each([
      [hq, 'beta', 'allowed'],
      [hq, 'alpha', 'denied'],
      [hq, 'gamma', 'denied'],
      [alphaOps, 'alpha', 'allowed'],
      [alphaOps, 'beta', 'denied'],
      ['operator', 'alpha', 'allowed'],
      ['operator', 'beta', 'allowed'],
    ] as const)('gives %s the operator grant on %s: %s', (actor, project, status) => {
      expect(authorize(operation('task.archive').grants, actor, on(project)).status).toBe(status);
    });

    it.each([
      [hq, 'allowed'],
      [alphaOps, 'denied'],
      ['operator', 'allowed'],
    ] as const)('gives %s an operator operation without a target: %s', (actor, status) => {
      expect(
        authorize(operation('token.list').grants, actor, {
          config: wide,
          target: { kind: 'missing' },
        }).status,
      ).toBe(status);
    });

    it('lets only the operator of the block project answer an operator-addressed block', () => {
      const answer = operation('block.answer');
      const question = (project: string) => {
        const state = on(project);
        return {
          ...state,
          target: {
            ...state.target,
            value: {
              ...state.target.value,
              block: {
                type: 'needs_input' as const,
                author: 'agent:foreign/f-1' as const,
                addressee_role: 'operator' as const,
              },
            },
          },
        };
      };
      expect(authorize(answer.grants, hq, question('beta')).status).toBe('allowed');
      expect(authorize(answer.grants, alphaOps, question('beta')).status).toBe('denied');
      expect(authorize(answer.grants, alphaOps, question('alpha')).status).toBe('allowed');
      expect(authorize(answer.grants, hq, question('alpha')).status).toBe('denied');
      expect(authorize(answer.grants, hq, question('gamma')).status).toBe('denied');
    });

    it('holds only the curator role where a project lists hq as curator', () => {
      expect(isOperator(hq, wide, 'gamma')).toBe(false);
      expect(isOperator(hq, wide, 'beta')).toBe(true);
      expect(isOperator(hq, wide, null)).toBe(true);
      const answer = operation('block.answer');
      const state = on('gamma');
      const curatorQuestion = {
        ...state,
        target: {
          ...state.target,
          value: {
            ...state.target.value,
            block: {
              type: 'needs_input' as const,
              author: 'agent:foreign/f-1' as const,
              addressee_role: 'curator' as const,
            },
          },
        },
      };
      expect(authorize(answer.grants, hq, curatorQuestion).status).toBe('allowed');
      expect(authorize(operation('block.escalate').grants, hq, curatorQuestion).status).toBe(
        'allowed',
      );
    });
  });

  it('resolves each block addressee role against current state', () => {
    const escalate = operation('block.escalate');
    const state = (addressee_role: 'operator' | 'orchestrator:dev' | 'worker') => ({
      config,
      target: {
        kind: 'found' as const,
        value: {
          ...target,
          block: { ...block, addressee_role },
        },
      },
    });
    expect(authorize(escalate.grants, actors.operator, state('operator')).status).toBe('allowed');
    expect(authorize(escalate.grants, actors.same, state('operator')).status).toBe('denied');
    expect(authorize(escalate.grants, actors.orchestrator, state('orchestrator:dev')).status).toBe(
      'allowed',
    );
    expect(authorize(escalate.grants, actors.other, state('orchestrator:dev')).status).toBe(
      'denied',
    );
    expect(authorize(escalate.grants, actors.worker, state('worker')).status).toBe('allowed');
  });

  describe('conversation addressee', () => {
    const board = conversationConfig();
    const conversation = (spur: string, addressee_role: 'curator' | 'worker', task: boolean) => ({
      config: board,
      target: {
        kind: 'found' as const,
        value: {
          ...target,
          task: task ? target.task : null,
          workers: task ? target.workers : [],
          block: {
            type: 'needs_input' as const,
            author: 'operator' as const,
            addressee_role,
            addressee_spur_project: spur,
          },
        },
      },
    });
    const answer = operation('block.answer');
    const escalate = operation('block.escalate');

    it.each([
      ['cur', 'curator', false],
      ['qa', 'worker', false],
      ['qa', 'worker', true],
      ['cur', 'curator', true],
    ] as const)(
      'lets only the %s project hold a %s conversation (on a task: %s)',
      (spur, role, task) => {
        const state = conversation(spur, role, task);
        const holds = (actor: ActorId, grants: typeof answer.grants) =>
          authorize(grants, actor, state).status;
        const target = `agent:${spur}/s-1` as ActorId;
        expect(holds(target, answer.grants)).toBe('allowed');
        expect(holds(target, escalate.grants)).toBe('allowed');
        for (const other of ['agent:cur/s-1', 'agent:qa/s-1', 'agent:web/worker-1'] as const) {
          if (other === target) continue;
          expect(holds(other, answer.grants), other).toBe('denied');
          expect(holds(other, escalate.grants), other).toBe('denied');
        }
        expect(holds('agent:board-pm/pm-1', answer.grants)).toBe('allowed');
        expect(holds('operator', answer.grants)).toBe('allowed');
      },
    );
  });

  describe('curator', () => {
    const curator = 'agent:cur/cur-1';
    const curated = (projHasCurator: boolean) =>
      configSchema.parse({
        ...config,
        projects: config.projects.map((project) => ({
          ...project,
          spurProjects:
            project.id === 'other'
              ? [{ name: 'foreign', role: 'curator' }]
              : projHasCurator
                ? [...project.spurProjects, { name: 'cur', role: 'curator' }]
                : project.spurProjects,
        })),
      });
    const state = (
      addressee_role: NonNullable<AuthorizationTarget['block']>['addressee_role'],
      type: BlockType = 'needs_input',
      mode?: string,
      used = curated(true),
    ) => ({
      config: used,
      target: {
        kind: 'found' as const,
        value: { ...target, block: { ...block, type, addressee_role } },
      },
      ...(mode === undefined ? {} : { mode }),
    });
    const answer = operation('block.answer');
    const unblock = operation('block.unblock');

    it('lets the curator of the board project answer and unblock a curator-addressed block', () => {
      expect(authorize(answer.grants, curator, state('curator')).status).toBe('allowed');
      expect(
        authorize(unblock.grants, curator, state('curator', 'needs_input', 'reason')).status,
      ).toBe('allowed');
    });

    it.each([true, false])(
      "denies another board project's curator on this project's block (own curator: %s)",
      (projHasCurator) => {
        const decision = authorize(
          answer.grants,
          actors.other,
          state('curator', 'needs_input', undefined, curated(projHasCurator)),
        );
        expect(decision.status).toBe('denied');
      },
    );

    it('denies workers and orchestrators on a curator-addressed block', () => {
      for (const actor of [actors.worker, actors.same, actors.orchestrator]) {
        expect(authorize(answer.grants, actor, state('curator')).status, actor).toBe('denied');
      }
    });

    it('keeps the operator override on a curator-addressed block', () => {
      expect(authorize(answer.grants, actors.operator, state('curator')).status).toBe('allowed');
      expect(
        authorize(unblock.grants, actors.operator, state('curator', 'needs_input', 'reason'))
          .status,
      ).toBe('allowed');
    });

    it('denies a curator on blocks addressed to anyone else', () => {
      expect(authorize(answer.grants, curator, state('operator')).status).toBe('denied');
      for (const role of ['worker', 'orchestrator:dev'] as const) {
        expect(authorize(answer.grants, curator, state(role, 'code')).status, role).toBe('denied');
        for (const mode of ['reason', 'done']) {
          expect(
            authorize(unblock.grants, curator, state(role, 'code', mode)).status,
            `${role}/${mode}`,
          ).toBe('denied');
        }
      }
    });

    it('never gives a curator the operator grant', () => {
      for (const id of ['task.archive', 'task.add', 'link.add', 'item.close', 'block.create']) {
        expect(authorize(operation(id).grants, curator, state('curator')).status, id).toBe(
          'denied',
        );
      }
    });
  });

  describe('unblock refusals', () => {
    const curated = configSchema.parse({
      ...config,
      projects: config.projects.map((project) =>
        project.id === 'proj'
          ? {
              ...project,
              spurProjects: [...project.spurProjects, { name: 'cur', role: 'curator' }],
            }
          : project,
      ),
    });
    const callers = { ...actors, curator: 'agent:cur/cur-1', operatorAgent: 'agent:ops/ops-1' };
    type Caller = keyof typeof callers;
    type Block = NonNullable<AuthorizationTarget['block']>;
    const unblock = operation('block.unblock');
    const refusal = (caller: Caller, mode: string, shape: Partial<Block>) => {
      const state = {
        config: curated,
        target: { kind: 'found' as const, value: { ...target, block: { ...block, ...shape } } },
        mode,
      };
      const actor = callers[caller] as ActorId;
      return {
        decision: authorize(unblock.grants, actor, state),
        held: GRANTS.filter((grant) => authorize([{ grant }], actor, state).status === 'allowed'),
      };
    };

    it('never names a role the caller holds, for any type, mode, caller and addressee', () => {
      const codes = new Set<string>();
      for (const type of BLOCK_TYPES)
        for (const mode of ['done', 'reason', 'withdraw'])
          for (const caller of Object.keys(callers) as Caller[])
            for (const author of [actors.author, actors.worker, actors.orchestrator] as const)
              for (const addressee_role of [
                'worker',
                'curator',
                'operator',
                'orchestrator:dev',
              ] as const) {
                const { decision, held } = refusal(caller, mode, { type, author, addressee_role });
                if (decision.status !== 'denied') continue;
                codes.add(decision.code);
                const named = decision.hint.match(/^Allowed role: (.+)\.$/)?.[1]?.split(', ') ?? [];
                const label = `${type}/${mode}/${caller}/${author}/${addressee_role}`;
                expect(
                  named.filter((role) => (held as string[]).includes(role)),
                  label,
                ).toEqual([]);
                expect(named.length > 0, label).toBe(decision.code === 'forbidden');
              }
      expect([...codes].sort()).toEqual(['forbidden', 'wrong_block_type']);
    });

    const ownHold = { type: 'hold', author: actors.worker, addressee_role: 'worker' } as const;
    const othersHold = {
      ...ownHold,
      author: actors.orchestrator,
      addressee_role: 'curator',
    } as const;
    const ownQuestion = {
      type: 'needs_input',
      author: actors.author,
      addressee_role: 'orchestrator:dev',
    } as const;
    const holdHint =
      'This block is a hold: close it with `board unblock <BLOCK> --reason <TEXT>` (MCP mode `reason`).';
    const holdRoles = 'Allowed role: block-addressee, operator, block-author, task-curator.';

    it.each([
      ['worker', 'done', ownHold, 'wrong_block_type', holdHint],
      ['worker', 'withdraw', ownHold, 'wrong_block_type', holdHint],
      ['orchestrator', 'withdraw', othersHold, 'wrong_block_type', holdHint],
      ['curator', 'done', ownHold, 'wrong_block_type', holdHint],
      ['operator', 'done', ownHold, 'wrong_block_type', holdHint],
      ['worker', 'done', othersHold, 'forbidden', holdRoles],
      [
        'author',
        'reason',
        ownQuestion,
        'wrong_block_type',
        'This block is a question: close it with `board unblock <BLOCK> --withdraw <ANSWER>` (MCP mode `withdraw`).',
      ],
      [
        'curator',
        'reason',
        { ...ownQuestion, type: 'external' },
        'forbidden',
        'Allowed role: block-addressee, operator.',
      ],
      ['operator', 'done', { type: 'code' }, 'forbidden', 'Allowed role: task-worker.'],
      ['other', 'done', ownHold, 'forbidden', 'Allowed role: task-worker.'],
      ['other', 'withdraw', ownHold, 'forbidden', 'Allowed role: block-author.'],
    ] as const)('refuses %s with mode %s on %o as %s', (caller, mode, shape, code, hint) => {
      expect(refusal(caller, mode, shape).decision).toEqual({ status: 'denied', code, hint });
    });
  });

  describe('task-curator', () => {
    const curatorConfig = configSchema.parse({
      projects: [
        {
          id: 'proj',
          tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
          repos: ['o/r'],
          operatorGithubLogin: 'operator',
          spurProjects: [
            { name: 'cur', role: 'curator' },
            { name: 'web', role: 'worker' },
          ],
        },
      ],
      operator: { slack: 'operator' },
      digest: { tz: 'UTC' },
    });
    const curator: ActorId = 'agent:cur/cur-1';
    const state = (type: BlockType, mode?: string, reviews = false) => ({
      config: curatorConfig,
      target: {
        kind: 'found' as const,
        value: {
          ...target,
          task: reviews
            ? { id: 1, column: 'done' as const, flow: 'reviews' as const }
            : target.task,
          block: { ...block, type, addressee_role: 'worker' as const },
        },
      },
      ...(mode === undefined ? {} : { mode }),
    });
    const unblock = operation('block.unblock');

    it('lets the curator hold a task of its board project', () => {
      expect(authorize(operation('block.hold').grants, curator, state('code')).status).toBe(
        'allowed',
      );
    });

    it('lets the curator release a hold with a reason, not another block', () => {
      expect(authorize(unblock.grants, curator, state('hold', 'reason')).status).toBe('allowed');
      expect(authorize(unblock.grants, curator, state('code', 'reason')).status).toBe('denied');
    });

    it('denies the curator hold and release on a reviews task, which has no curator', () => {
      const hold = operation('block.hold');
      expect(authorize(hold.grants, curator, state('code', undefined, true)).status).toBe('denied');
      expect(authorize(unblock.grants, curator, state('hold', 'reason', true)).status).toBe(
        'denied',
      );
    });

    it('denies the worker hold on a reviews task, not on a dev task', () => {
      const hold = operation('block.hold');
      expect(authorize(hold.grants, actors.worker, state('code')).status).toBe('allowed');
      expect(authorize(hold.grants, actors.worker, state('code', undefined, true)).status).toBe(
        'denied',
      );
    });

    it("lets a hold's author release it with a reason", () => {
      expect(authorize(unblock.grants, actors.author, state('hold', 'reason')).status).toBe(
        'allowed',
      );
    });
  });

  describe('author rule', () => {
    const unblock = operation('block.unblock');
    const curatorOne = 'agent:cur/cur-1';
    const curatorTwo = 'agent:cur/cur-2';
    const qaOne = 'agent:qa/qa-1';
    const qaTwo = 'agent:qa/qa-2';
    const roles = configSchema.parse({
      ...config,
      projects: config.projects.map((project) => ({
        ...project,
        spurProjects:
          project.id === 'other'
            ? [{ name: 'foreign', role: 'curator' }]
            : [
                ...project.spurProjects,
                { name: 'cur', role: 'curator' },
                { name: 'none', role: 'worker' },
                { name: 'operator', role: 'worker' },
              ],
        ...(project.id === 'other'
          ? {}
          : {
              columns: project.columns.map((column) =>
                column.id === 'qa' ? { ...column, orchestrator: 'operator' } : column,
              ),
            }),
      })),
    });
    const withdraw = (
      actor: ActorId,
      author: ActorId,
      workers: AuthorizationTarget['workers'] = [],
      type: BlockType = 'needs_input',
    ) =>
      authorize(unblock.grants, actor, {
        config: roles,
        mode: 'withdraw',
        target: {
          kind: 'found',
          value: { ...target, workers, block: { ...block, type, author } },
        },
      }).status;
    const link = (session_id: string, role: string | null, banned = 0) => ({
      session_id,
      role,
      banned,
    });

    it('allows a new curator or orchestrator session of the same project', () => {
      expect(withdraw(curatorTwo, curatorOne)).toBe('allowed');
      expect(withdraw(qaTwo, qaOne)).toBe('allowed');
    });

    it('matches an orchestrator of any column of the project', () => {
      const moved: AuthorizationTarget = {
        ...target,
        task: { id: 1, column: 'review', flow: 'dev' },
        workers: [],
        block: { ...block, type: 'needs_input', author: qaOne },
      };
      expect(
        authorize(unblock.grants, qaTwo, {
          config: roles,
          mode: 'withdraw',
          target: { kind: 'found', value: moved },
        }).status,
      ).toBe('allowed');
    });

    it('keeps a worker project on identity by session', () => {
      expect(withdraw('agent:web/web-2', 'agent:web/web-1')).toBe('denied');
      expect(withdraw('agent:web/web-1', 'agent:web/web-1')).toBe('allowed');
    });

    it.each([
      ['worker-linked author', [link('qa-1', 'worker')]],
      ['worker-linked actor', [link('qa-2', 'worker')]],
      ['other-linked author', [link('qa-1', 'other')]],
      ['other-linked actor', [link('qa-2', 'other')]],
      ['banned worker author', [link('qa-1', 'worker', 1)]],
      ['banned other actor', [link('qa-2', 'other', 1)]],
    ])('refuses a session of an orchestrator project with a %s', (_label, workers) => {
      expect(withdraw(qaTwo, qaOne, workers)).toBe('denied');
    });

    it('does not count a banned link with no role on the author', () => {
      expect(withdraw(qaTwo, qaOne, [link('qa-1', null, 1)])).toBe('allowed');
    });

    it('never matches a system-authored block', () => {
      expect(withdraw('system', 'system')).toBe('denied');
      expect(withdraw(curatorTwo, 'system')).toBe('denied');
    });

    it("refuses another project's sessions", () => {
      expect(withdraw('agent:foreign/foreign-2', 'agent:foreign/foreign-1')).toBe('denied');
      expect(withdraw('agent:foreign/foreign-2', curatorOne)).toBe('denied');
      expect(withdraw(curatorTwo, qaOne)).toBe('denied');
    });

    it('does not read the reserved orchestrator names as project names', () => {
      expect(withdraw('agent:none/n-2', 'agent:none/n-1')).toBe('denied');
      expect(withdraw('agent:operator/o-2', 'agent:operator/o-1')).toBe('denied');
    });

    it('refuses to withdraw a code block', () => {
      expect(withdraw(curatorTwo, curatorOne, [], 'code')).toBe('denied');
    });
  });

  it('limits unblock grants to their declared block types', () => {
    const unblock = operation('block.unblock');
    const state = (type: BlockType, mode: string) => ({
      config,
      mode,
      target: { kind: 'found' as const, value: { ...target, block: { ...block, type } } },
    });
    expect(authorize(unblock.grants, actors.worker, state('dependency', 'done')).status).toBe(
      'denied',
    );
    expect(authorize(unblock.grants, actors.author, state('code', 'withdraw')).status).toBe(
      'denied',
    );
    expect(authorize(unblock.grants, actors.orchestrator, state('external', 'reason')).status).toBe(
      'denied',
    );
  });

  it('classifies every operation input key as a project hint or not', () => {
    const HINT = ['task', 'project'];
    const NOT_HINT = [
      'role',
      'entries',
      'name',
      'mode',
      'pr',
      'session',
      'ticket',
      'reason',
      'item',
      'text',
      'comment',
      'type',
      'block',
      'ref',
      'answer',
      'detail',
      'refresh',
      'note',
      'turn',
      'sha',
      'verdict',
      'reviewId',
      'p1',
      'p2',
      'p3',
      'basis',
      'from',
      'why',
      'column',
      'to',
      'findings',
      'anchor',
      'for',
      'end',
      'watch',
      'includePrFacts',
    ];
    const keys = new Set<string>();
    for (const entry of OPERATIONS) {
      const input: z.ZodType = entry.input;
      const shapes =
        input instanceof z.ZodObject
          ? [input]
          : input instanceof z.ZodDiscriminatedUnion
            ? (input.options as z.ZodObject[])
            : [];
      expect(shapes, `${entry.id} input is an object or a union of objects`).not.toHaveLength(0);
      for (const shape of shapes) for (const key of Object.keys(shape.shape)) keys.add(key);
    }
    expect(
      [...keys].filter((key) => !HINT.includes(key) && !NOT_HINT.includes(key)),
      'classify each new input key: a project hint goes in HINT and in deniedProject',
    ).toEqual([]);
  });
});

const stores: Store[] = [];
const clock = { now: () => Date.parse('2026-11-03T10:00:00.000Z') };
function track(store: Store): Store {
  stores.push(store);
  return store;
}
async function seeded(): Promise<Store> {
  const store = track(openTempStore('core-authorize-').store);
  await store.transaction(async (trx) => {
    await trx
      .insertInto('task')
      .values({ ...sampleRows.task, project: 'proj' })
      .execute();
    await trx
      .insertInto('task')
      .values({
        ...sampleRows.task,
        id: 2,
        project: 'other',
        key: 'x/y#202',
        tracker_id: '202',
      })
      .execute();
    await trx
      .insertInto('comment')
      .values([
        { ...sampleRows.comment, id: 1, task_id: 1, block_id: null, acked_revision: null },
        { ...sampleRows.comment, id: 2, task_id: 2, block_id: null, acked_revision: null },
      ])
      .execute();
  });
  return store;
}

let runs = 0;
const ack: Mutation<'inbox.ack'> = {
  id: 'inbox.ack',
  async resolveTargets(trx, input) {
    return Promise.all(
      input.entries.map(async ({ id: text }) => {
        const id = Number(text.slice(1));
        const row = await trx
          .selectFrom('comment')
          .innerJoin('task', 'task.id', 'comment.task_id')
          .select([
            'comment.id as commentId',
            'task.id as taskId',
            'task.project',
            'task.column',
            'task.flow',
          ])
          .where('comment.id', '=', id)
          .executeTakeFirst();
        return row === undefined
          ? { kind: 'missing' as const, id: text }
          : {
              kind: 'found' as const,
              id: `C${String(row.commentId)}`,
              value: {
                project: row.project,
                task: { id: row.taskId, column: row.column, flow: row.flow },
                block: null,
                workers: [],
              },
            };
      }),
    );
  },
  async run(trx, input) {
    runs += 1;
    for (const entry of input.entries) {
      if (!('revision' in entry)) continue;
      await trx
        .updateTable('comment')
        .set({ acked_revision: entry.revision })
        .where('id', '=', Number(entry.id.slice(1)))
        .execute();
    }
    return { acked: input.entries.map(({ id }) => id) };
  },
};

const entries = (...ids: string[]) => ({ entries: ids.map((id) => ({ id, revision: 1 })) });

const emptyAsk: Mutation<'block.ask'> = {
  id: 'block.ask',
  resolveTargets() {
    return Promise.resolve([]);
  },
  run() {
    runs += 1;
    return Promise.reject(new Error('must not run'));
  },
};
const emptyAck: Mutation<'inbox.ack'> = {
  id: 'inbox.ack',
  resolveTargets() {
    return Promise.resolve([]);
  },
  run() {
    runs += 1;
    return Promise.reject(new Error('must not run'));
  },
};
const taskless: Mutation<'task.add'> = {
  id: 'task.add',
  resolveTargets() {
    return Promise.resolve([]);
  },
  run(_trx, input) {
    runs += 1;
    return Promise.resolve({
      task: {
        key: input.task,
        project: 'proj',
        column: 'dev' as const,
        membership: 'active' as const,
      },
    });
  },
};
const retry: Mutation<'item.retry'> = {
  id: 'item.retry',
  resolveTargets() {
    return Promise.resolve([]);
  },
  run(_trx, input) {
    runs += 1;
    return Promise.resolve({
      item: {
        id: input.item,
        task: null,
        at: new Date(clock.now()).toISOString(),
        summary: 'Retry',
      },
    });
  },
};
const close: Mutation<'item.close'> = {
  id: 'item.close',
  resolveTargets() {
    return Promise.resolve([]);
  },
  run(_trx, input) {
    runs += 1;
    return Promise.resolve({
      item: {
        id: input.item,
        task: null,
        at: new Date(clock.now()).toISOString(),
        summary: 'Closed',
      },
    });
  },
};

afterEach(async () => {
  runs = 0;
  for (const store of stores.splice(0)) await store.close();
});

describe('authorization at the command boundary', () => {
  it('commits a denial with actor and operation but no effect or command row', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    const refusal = await apply(ack, entries('C1'), actors.other, 'K').catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(CommandError);
    if (!(refusal instanceof CommandError)) throw new Error('Expected a command refusal');
    expect(refusal.code).toBe('forbidden');
    expect(refusal.hint).toContain('project-agent');
    expect(runs).toBe(0);
    expect(await store.db.selectFrom('command').selectAll().execute()).toHaveLength(0);
    expect(
      (
        await store.db
          .selectFrom('comment')
          .select('acked_revision')
          .where('id', '=', 1)
          .executeTakeFirstOrThrow()
      ).acked_revision,
    ).toBeNull();
    expect(await store.db.selectFrom('event').selectAll().execute()).toMatchObject([
      {
        kind: 'operation_denied',
        project: 'proj',
        task_id: 1,
        actor: 'agent',
        actor_ref: '{"project":"foreign","session":"foreign-1"}',
        payload: '{"operation":"inbox.ack","reason":"Caller does not match the operation grants."}',
        request_id: 'K',
      },
    ]);
  });

  it('refuses the operator token a non-turn inbox entry with a denial row', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    const refusal = await apply(ack, entries('C1'), actors.operator, 'K').catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(CommandError);
    if (!(refusal instanceof CommandError)) throw new Error('Expected a command refusal');
    expect(refusal.code).toBe('forbidden');
    expect(refusal.hint).toContain('T<number>');
    expect(runs).toBe(0);
    expect(await store.db.selectFrom('command').selectAll().execute()).toHaveLength(0);
    expect(
      (
        await store.db
          .selectFrom('comment')
          .select('acked_revision')
          .where('id', '=', 1)
          .executeTakeFirstOrThrow()
      ).acked_revision,
    ).toBeNull();
    const events = await store.db.selectFrom('event').selectAll().execute();
    expect(events).toHaveLength(1);
    expect(events).toMatchObject([
      { kind: 'operation_denied', actor: 'operator', task_id: 1, request_id: 'K' },
    ]);
  });

  it('authorizes every found batch target before applying any acknowledgement', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    await expect(apply(ack, entries('C1', 'C2'), actors.same, 'K')).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(runs).toBe(0);
    expect(await store.db.selectFrom('comment').select('acked_revision').execute()).toEqual([
      { acked_revision: null },
      { acked_revision: null },
    ]);
    expect(await store.db.selectFrom('event').selectAll().execute()).toHaveLength(1);
  });

  it('defers a missing target until a found target is authorized', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    await expect(apply(ack, entries('C999', 'C1'), actors.other, 'K')).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(apply(ack, entries('C999', 'C1'), actors.same, 'other-key')).rejects.toMatchObject(
      { code: 'not_found' },
    );
    expect(runs).toBe(0);
  });

  it('rejects empty targets for target-dependent mutations and permits operator-only taskless calls', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    await expect(
      apply(emptyAsk, { task: 'o/r#101', text: 'Question?' }, actors.same, 'A'),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(apply(emptyAck, entries('C1'), actors.same, 'B')).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(runs).toBe(0);
    await expect(apply(taskless, { task: 'o/r#103' }, actors.same, 'C')).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect((await apply(taskless, { task: 'o/r#103' }, actors.operator)).task.key).toBe('o/r#103');
    expect((await apply(retry, { item: 'I1' }, actors.operator)).item.id).toBe('I1');
    expect((await apply(close, { item: 'I1' }, actors.operator)).item.id).toBe('I1');
    expect(runs).toBe(3);
  });

  it('does not let a partial inbox resolver skip an item', async () => {
    const store = await seeded();
    const partial: Mutation<'inbox.ack'> = {
      ...ack,
      resolveTargets(trx, input, actor) {
        const first = input.entries.at(0);
        if (first === undefined) throw new Error('Expected a comment ID');
        return ack.resolveTargets(trx, { entries: [first] }, actor);
      },
    };
    await expect(
      createApply({ store, clock, config })(partial, entries('C1', 'C2'), actors.same, 'K'),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(runs).toBe(0);
  });

  it('does not let a duplicate inbox target authorize another requested comment', async () => {
    const store = await seeded();
    const duplicate: Mutation<'inbox.ack'> = {
      ...ack,
      async resolveTargets(trx, input, actor) {
        const first = input.entries.at(0);
        if (first === undefined) throw new Error('Expected a comment ID');
        const [target] = await ack.resolveTargets(trx, { entries: [first] }, actor);
        if (target === undefined) throw new Error('Expected a resolved target');
        return input.entries.map(() => target);
      },
    };
    await expect(
      createApply({ store, clock, config })(duplicate, entries('C1', 'C2'), actors.same, 'K'),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(runs).toBe(0);
    expect(await store.db.selectFrom('comment').select('acked_revision').execute()).toEqual([
      { acked_revision: null },
      { acked_revision: null },
    ]);
    expect(await store.db.selectFrom('command').selectAll().execute()).toHaveLength(0);
  });

  it('applies an inbox acknowledgement when the resolved ID matches', async () => {
    const store = await seeded();
    const result = await createApply({ store, clock, config })(
      ack,
      entries('C1'),
      actors.same,
      'K',
    );
    expect(result.acked).toEqual(['C1']);
    expect(runs).toBe(1);
    expect(
      (
        await store.db
          .selectFrom('comment')
          .select('acked_revision')
          .where('id', '=', 1)
          .executeTakeFirstOrThrow()
      ).acked_revision,
    ).toBe(1);
  });

  it('rejects a query or unknown operation ID before the handler runs', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    const query = { ...taskless, id: 'status.get' } as unknown as Mutation<'task.add'>;
    const unknown = { ...taskless, id: 'unknown' } as unknown as Mutation<'task.add'>;
    await expect(apply(query, { task: 'o/r#103' }, actors.operator)).rejects.toBeInstanceOf(
      CommandError,
    );
    await expect(apply(unknown, { task: 'o/r#103' }, actors.operator)).rejects.toBeInstanceOf(
      CommandError,
    );
    expect(runs).toBe(0);
  });

  it('returns forbidden before a handler state check on an existing target', async () => {
    const store = await seeded();
    const check: Mutation<'block.ask'> = {
      id: 'block.ask',
      resolveTargets() {
        return Promise.resolve([{ kind: 'found', value: target }]);
      },
      run() {
        return Promise.reject(new CommandError('task_archived', 'Task is archived.'));
      },
    };
    const apply = createApply({ store, clock, config });
    await expect(
      apply(check, { task: 'o/r#101', text: 'Question?' }, actors.other, 'K'),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      apply(check, { task: 'o/r#101', text: 'Question?' }, actors.same, 'other'),
    ).rejects.toMatchObject({ code: 'task_archived' });
    expect(await store.db.selectFrom('event').selectAll().execute()).toHaveLength(1);
  });

  it('lets an authorized caller reach a wrong-block-type state check', async () => {
    const store = await seeded();
    const answer: Mutation<'block.answer'> = {
      id: 'block.answer',
      resolveTargets() {
        return Promise.resolve([{ kind: 'found', value: target }]);
      },
      run() {
        return Promise.reject(new CommandError('wrong_block_type', 'Answer a question block.'));
      },
    };
    await expect(
      createApply({ store, clock, config })(
        answer,
        { block: 'B1', text: 'Answer' },
        'operator',
        'K',
      ),
    ).rejects.toMatchObject({ code: 'wrong_block_type' });
    expect(await store.db.selectFrom('event').selectAll().execute()).toHaveLength(0);
    expect(await store.db.selectFrom('command').selectAll().execute()).toHaveLength(0);
  });
});

describe('target-less denial project', () => {
  const stranger = 'agent:stranger/s-1';
  const rows = (store: Store) =>
    store.db
      .selectFrom('event')
      .select(['kind', 'project', 'task_id', 'actor'])
      .orderBy('id')
      .execute();

  it('journals under the project the task key names', async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    await expect(apply(taskless, { task: 'x/y#5' }, actors.same, 'D1')).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await rows(store)).toEqual([
      { kind: 'operation_denied', project: 'other', task_id: null, actor: 'agent' },
    ]);
  });

  it('uses a configured project input and falls through on an unconfigured one', () => {
    expect(deniedProject(config, actors.same, { project: 'other' })).toBe('other');
    expect(deniedProject(config, actors.same, { project: 'nope' })).toBe('proj');
    expect(deniedProject(config, stranger, { project: 'nope' })).toBe(RESERVED_PROJECT);
    expect(deniedProject(config, 'operator', undefined)).toBe(RESERVED_PROJECT);
    expect(deniedProject(config, stranger, 'o/r#1')).toBe(RESERVED_PROJECT);
    expect(deniedProject(config, stranger, { task: 7, project: null })).toBe(RESERVED_PROJECT);
  });

  it("journals under the actor's only board project", async () => {
    const store = await seeded();
    const apply = createApply({ store, clock, config });
    await expect(apply(taskless, { task: 'zz/q#1' }, actors.same, 'D2')).rejects.toMatchObject({
      code: 'forbidden',
    });
    const tokenList: Query<'token.list'> = {
      id: 'token.list',
      resolveTargets: () => Promise.resolve([]),
      run: () => Promise.reject(new Error('must not run')),
    };
    await expect(
      createQuery({ store, clock, config })(tokenList, {}, actors.same),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await rows(store)).toEqual([
      { kind: 'operation_denied', project: 'proj', task_id: null, actor: 'agent' },
      { kind: 'operation_denied', project: 'proj', task_id: null, actor: 'agent' },
    ]);
  });

  it('falls back to the reserved project', async () => {
    const store = await seeded();
    await expect(
      createApply({ store, clock, config })(taskless, { task: 'zz/q#1' }, stranger, 'D3'),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // configSchema refuses a Spur project under two board projects, so this is built without it.
    const shared: Config = {
      ...config,
      projects: config.projects.map((project) => ({
        ...project,
        spurProjects: [...project.spurProjects, { name: 'shared', role: 'worker' }],
      })),
    };
    await expect(
      createApply({ store, clock, config: shared })(
        taskless,
        { task: 'zz/q#1' },
        'agent:shared/s-1',
        'D4',
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await rows(store)).toEqual([
      { kind: 'operation_denied', project: RESERVED_PROJECT, task_id: null, actor: 'agent' },
      { kind: 'operation_denied', project: RESERVED_PROJECT, task_id: null, actor: 'agent' },
    ]);
  });

  it('never journals a target-less denial under a configured board project', async () => {
    const store = await seeded();
    const withBoard = configSchema.parse({
      ...config,
      projects: [
        ...config.projects,
        {
          id: 'board',
          tracker: { type: 'github-issues', repo: 'b/c', milestone: 'M1' },
          repos: ['b/c'],
          operatorGithubLogin: 'operator',
        },
      ],
    });
    const apply = createApply({ store, clock, config: withBoard });
    await expect(apply(taskless, { task: 'zz/q#1' }, stranger, 'D5')).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(apply(taskless, { task: 'b/c#1' }, stranger, 'D6')).rejects.toMatchObject({
      code: 'forbidden',
    });
    const [unmapped, named] = await rows(store);
    expect(unmapped?.project).toBe(RESERVED_PROJECT);
    expect(unmapped?.project).not.toBe('board');
    expect(named?.project).toBe('board');
  });
});
