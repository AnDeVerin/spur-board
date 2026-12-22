import { settledUnless } from './helpers.ts';
import type { Scenario } from './index.ts';
import { integrationApproval, requestIntegration } from './integration-scope.ts';

const NAME = 'stand-watcher';

/** A pending integration token request whose approval line waits in Slack; it stops before the click. */
export const integrationTokenApproval: Scenario = {
  name: 'integration-token-approval',
  summary: `Integration token ${NAME} for project stand pending, its approval message posted to the fake Slack.`,
  async seed(board, fakes) {
    const message = await requestIntegration(board, fakes, NAME);
    await board.wait('outbox-drained');
    return { tokens: { watcher: NAME }, messages: { approval: String(message.n) } };
  },
  async settled({ board, fakes, entities }) {
    const { tokens } = await board.call('operator', 'token.list', {});
    const token = tokens.find(({ name }) => name === NAME);
    const message = await integrationApproval(fakes, NAME);
    return settledUnless([
      ...(token?.status === 'pending' && token.kind === 'integration'
        ? []
        : [`integration token ${NAME} is ${token?.status ?? 'missing'}`]),
      ...(message !== undefined && String(message.n) === entities.messages?.['approval']
        ? []
        : ['the approval message is not the one named']),
    ]);
  },
};
