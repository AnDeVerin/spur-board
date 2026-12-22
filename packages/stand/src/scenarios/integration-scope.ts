// The read-only access of an external service: two integration tokens of project `stand` and what
// their bearers read on the integration listener.
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { flow, ISSUE, PR, STEP_MS, toReview } from './dispatcher.ts';
import { jiraKey, openJiraIssues, settledUnless } from './helpers.ts';
import type { Board, Scenario, ScenarioFakes, SlackMessage } from './index.ts';
import type { IntegrationAnswer } from './integration-call.ts';

const READER = 'stand-reader';
const REVOKED = 'stand-revoked';
/** What the approved token `name` sends. It is fixed, so `settled` still has it after a restore. */
export const bearerOf = (name: string): string => `${name}-dummy-bearer`;
const VALID_MS = 2 * 60 * 60_000;
const FOREIGN = jiraKey(1);
const ABSENT = jiraKey(404);
const APPROVE = /^token:\d+:approve$/;

/** The posted approval line of integration token `name`, while it waits for its press. */
export async function integrationApproval(
  fakes: ScenarioFakes,
  name: string,
): Promise<SlackMessage | undefined> {
  const { messages } = await fakes.slack.outbox();
  return messages.find(
    (message) =>
      message.text.includes(`integration token ${name} `) &&
      message.actions.some((action) => APPROVE.test(action)),
  );
}

/** Requests integration token `name` for project `stand` and waits for its approval line. */
export async function requestIntegration(
  board: Board,
  fakes: ScenarioFakes,
  name: string,
  validUntil?: string,
): Promise<SlackMessage> {
  await board.requestToken({
    kind: 'integration',
    name,
    folder: `/stand/${name}`,
    host: 'stand',
    hash: createHash('sha256').update(bearerOf(name)).digest('hex'),
    projects: ['stand'],
    ...(validUntil === undefined ? {} : { validUntil }),
  });
  let message: SlackMessage | undefined;
  await board.until(`approval of ${name} posted`, STEP_MS, async () => {
    message = await integrationApproval(fakes, name);
    return message !== undefined;
  });
  if (message === undefined) throw new Error(`no approval of ${name}`);
  return message;
}

export async function approveIntegration(
  fakes: ScenarioFakes,
  name: string,
  message: SlackMessage,
): Promise<void> {
  const button = message.actions.find((action) => APPROVE.test(action));
  if (button === undefined) throw new Error(`no approve button for ${name}`);
  await fakes.slack.click(message.n, button);
}

/** Everything of an answer but the request id, which each request gets anew. */
const withoutRequestId = ({ status, body }: IntegrationAnswer) => ({
  status,
  body: { ...body, requestId: '' },
});

/**
 * Issue 1 of `stand` in Review with PR #1, ticket STAND-1 of `stand-jira`, and two approved tokens
 * that read `stand` only: one valid for two hours, one revoked.
 */
export const integrationScope: Scenario = {
  name: 'integration-scope',
  summary: `Integration tokens ${READER}, valid two hours, and ${REVOKED}, revoked, both limited to project stand; ${ISSUE} in Review and ${FOREIGN} outside their scope.`,
  config: flow(),
  async seed(board, fakes, clock) {
    await openJiraIssues(fakes, 1);
    await toReview(board, fakes);
    const validUntil = new Date(clock.now() + VALID_MS).toISOString();
    await approveIntegration(
      fakes,
      READER,
      await requestIntegration(board, fakes, READER, validUntil),
    );
    await approveIntegration(fakes, REVOKED, await requestIntegration(board, fakes, REVOKED));
    await board.call('operator', 'token.revoke', { name: REVOKED }, randomUUID());
    await board.wait('outbox-drained');
    return {
      tasks: { readable: ISSUE, foreign: FOREIGN },
      prs: { readable: PR },
      tokens: { reader: READER, revoked: REVOKED },
    };
  },
  async settled({ board }) {
    const read = (id: string, input: object, name = READER) =>
      board.integration(bearerOf(name), id, input);
    const [status, task, history, mutation, unknown, foreign, absent, revoked] = [
      await read('status.get', { detail: true }),
      await read('task.get', { task: ISSUE, why: true, detail: true }),
      await read('task.history', { task: ISSUE }),
      await read('comment.add', { task: ISSUE, text: 'Refused before anything is written.' }),
      await read('no.such', {}),
      await read('task.get', { task: FOREIGN }),
      await read('task.get', { task: ABSENT }),
      await read('status.get', {}, REVOKED),
    ];
    const { tasks } = await board.call('operator', 'status.get', {});
    const answers = JSON.stringify([status, task, history]);
    const { events } = (history.body.value ?? {}) as { events?: unknown[] };
    const secrets = ['agent:', 'stand-jira', FOREIGN, ...Object.values(board.roles)];
    return settledUnless([
      ...(tasks.some(({ key }) => key === FOREIGN) ? [] : [`the board has no task ${FOREIGN}`]),
      ...[status, task, history].flatMap((answer) =>
        answer.status === 200 && JSON.stringify(answer).includes(ISSUE)
          ? []
          : [`a read of ${ISSUE} answered ${JSON.stringify(answer)}`],
      ),
      ...(events !== undefined && events.length > 0 ? [] : [`${ISSUE} has no history`]),
      ...secrets
        .filter((secret) => answers.includes(secret))
        .map((secret) => `an answer names ${secret}`),
      ...(mutation.status === 404 && mutation.body.code === 'not_found'
        ? []
        : [`comment.add answered ${JSON.stringify(mutation)}`]),
      ...(isDeepStrictEqual(withoutRequestId(mutation), withoutRequestId(unknown))
        ? []
        : ['a mutation and an unknown operation answer differently']),
      ...(foreign.status === 404 && foreign.body.code === 'not_found'
        ? []
        : [`${FOREIGN} answered ${JSON.stringify(foreign)}`]),
      ...(isDeepStrictEqual(withoutRequestId(foreign), withoutRequestId(absent))
        ? []
        : [`${FOREIGN} and the absent ${ABSENT} answer differently`]),
      ...(revoked.status === 403 && revoked.body.code === 'forbidden'
        ? []
        : [`the revoked token answered ${JSON.stringify(revoked)}`]),
    ]);
  },
};
