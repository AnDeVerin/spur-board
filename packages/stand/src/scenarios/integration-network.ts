// The integration listener on another loopback address, as on a trusted network: a scoped token
// reads, a flooding token is held at its limit, and the console is not on that address.
import { connect } from 'node:net';
import { flow, ISSUE, toReview } from './dispatcher.ts';
import { openJiraIssues, settledUnless } from './helpers.ts';
import type { Scenario } from './index.ts';
import type { IntegrationAnswer } from './integration-call.ts';
import { approveIntegration, bearerOf, requestIntegration } from './integration-scope.ts';

const BIND = '127.0.0.2';
const READER = 'stand-network-reader';
const FLOODER = 'stand-flooder';
/** Low, so a flood is cheap, and high enough that re-checks of `settled` keep the read at 200. */
const PER_MINUTE = 10;

/** The error code of a connection to `host:port`, or `connected`. */
function connectResult(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2000 });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve('timeout');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code ?? 'error');
    });
  });
}

export const integrationNetwork: Scenario = {
  name: 'integration-network',
  summary: `The integration listener on ${BIND} with ${String(PER_MINUTE)} requests per token a minute; token ${READER} reads ${ISSUE} in Review, ${FLOODER} is held at that limit. Linux only.`,
  config: {
    ...flow(),
    integrations: { bind: BIND, limits: { integrationRequestsPerMinute: PER_MINUTE } },
  },
  async seed(board, fakes) {
    await openJiraIssues(fakes, 1);
    await toReview(board, fakes);
    for (const name of [READER, FLOODER])
      await approveIntegration(fakes, name, await requestIntegration(board, fakes, name));
    await board.wait('outbox-drained');
    return { tasks: { readable: ISSUE }, tokens: { reader: READER, flooder: FLOODER } };
  },
  async settled({ board }) {
    const { daemonUrl, integrationsUrl } = board.listeners;
    const read = await board.integration(bearerOf(READER), 'task.get', { task: ISSUE });
    let flooded: IntegrationAnswer | undefined;
    for (let sent = 0; sent <= PER_MINUTE; sent += 1) {
      flooded = await board.integration(bearerOf(FLOODER), 'status.get', {});
      if (flooded.status !== 200) break;
    }
    const daemonPort = Number(new URL(daemonUrl).port);
    const console = await connectResult(BIND, daemonPort);
    const root =
      integrationsUrl === undefined
        ? undefined
        : await fetch(`${integrationsUrl}/`, { signal: AbortSignal.timeout(5000) });
    const rootCode =
      root === undefined ? undefined : ((await root.json()) as { code?: string }).code;
    return settledUnless([
      ...(integrationsUrl?.startsWith(`http://${BIND}:`) === true
        ? []
        : [`the integration listener is at ${String(integrationsUrl)}`]),
      ...(read.status === 200 && JSON.stringify(read.body).includes(ISSUE)
        ? []
        : [`a read of ${ISSUE} answered ${JSON.stringify(read)}`]),
      ...(flooded?.status === 429 &&
      flooded.body.code === 'rate_limited' &&
      Number(flooded.retryAfter) >= 1
        ? []
        : [`a flood of ${FLOODER} ended with ${JSON.stringify(flooded)}`]),
      ...(console === 'ECONNREFUSED'
        ? []
        : [`${BIND}:${String(daemonPort)} answered the connection with ${console}`]),
      ...(root?.status === 404 && rootCode === 'not_found'
        ? []
        : [`GET / on the listener answered ${String(root?.status)} ${String(rootCode)}`]),
    ]);
  },
};
