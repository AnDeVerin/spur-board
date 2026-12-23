import type { RouteResult } from '../control.ts';
import type { ScenarioFakes, SlackMessage } from './index.ts';

/** The fakes over the stand's own routes, never over HTTP: a seed runs inside the control queue. */
export function createScenarioFakes(routes: {
  fake(body: { system: string; verb: string; args: unknown }): Promise<RouteResult>;
  slackOutbox(): Promise<RouteResult>;
  slackClick(body: { message: number; button: string; text?: string }): Promise<RouteResult>;
  slackCommand(body: { text: string }): Promise<RouteResult>;
}): ScenarioFakes {
  const ok = async (what: string, result: Promise<RouteResult>): Promise<unknown> => {
    const { status, body } = await result;
    if (status < 200 || status >= 300)
      throw new Error(`${what} answered ${String(status)}: ${JSON.stringify(body)}`);
    return body;
  };
  return {
    spur: (verb, args = {}) => ok(`fake spur ${verb}`, routes.fake({ system: 'spur', verb, args })),
    provider: (verb, args = {}) =>
      ok(`fake provider ${verb}`, routes.fake({ system: 'provider', verb, args })),
    github: (verb, args = {}) =>
      ok(`fake github ${verb}`, routes.fake({ system: 'github', verb, args })),
    jira: (verb, args = {}) => ok(`fake jira ${verb}`, routes.fake({ system: 'jira', verb, args })),
    slack: {
      outbox: async () =>
        (await ok('fake slack outbox', routes.slackOutbox())) as {
          messages: SlackMessage[];
          violations: unknown[];
        },
      click: (message, button, text) =>
        ok(
          'fake slack click',
          routes.slackClick({ message, button, ...(text === undefined ? {} : { text }) }),
        ),
      command: async (text) =>
        (await ok('fake slack command', routes.slackCommand({ text }))) as {
          ok: true;
          responses: unknown[];
        },
    },
  };
}
