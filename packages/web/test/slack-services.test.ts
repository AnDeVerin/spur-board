import { browserOperations } from '@spur-board/contracts/browser';
import { describe, expect, it } from 'vitest';
import { formatDataTime } from '../src/board/model.ts';
import { panelBoxes } from '../src/board/services.ts';
import { HEALTHY, SLACK_UP, T, T_TEXT, healthy, service, status } from './board-fixtures.ts';

function slackBox(value: unknown, readFailed = false) {
  const snapshot = {
    status: value === undefined ? undefined : browserOperations['status.get'].output.parse(value),
    readFailed,
    unreadable: false,
    update: undefined,
    lastGoodAt: undefined,
  };
  return panelBoxes(snapshot, formatDataTime).find((box) => box.id === 'slack');
}

describe('Slack services panel', () => {
  it('shows the slack box only when status has a slack services row', () => {
    const services = HEALTHY.filter((row) => row.service !== 'slack');
    expect(slackBox(status(undefined, [], { services, transport: [SLACK_UP] }))).toBeUndefined();
    expect(slackBox(undefined, true)).toBeUndefined();
    expect(slackBox(healthy(), true)?.rows).toEqual([
      { key: 'Unknown while the daemon does not answer.', note: true },
    ]);
  });

  it.each([
    ['2026-11-15T14:35:00.000Z', '14:35 15/11/26'],
    ['2026-11-15T14:45:00.000Z', '14:45 15/11/26'],
  ])(
    'reads Slack service health and suspended spaces with a connection time of %s',
    (lastGoodAt, shown) => {
      const slack = slackBox(
        status(undefined, [], {
          services: [
            service('slack', 'failing', {
              since: T,
              lastGoodAt,
              reason: 'token_revoked',
            }),
          ],
          transport: [{ ...SLACK_UP, state: 'down', spaces: ['feed', 'orchestrators'] }],
        }),
      );
      expect(slack?.health).toEqual({ tone: 'error', word: 'down' });
      expect(slack?.rows).toEqual([
        { key: 'Down since', text: T_TEXT },
        { key: 'Last seen connected', text: shown },
        { key: 'Reason', text: 'token_revoked' },
        { key: 'Spaces', text: 'feed, orchestrators' },
      ]);
    },
  );

  it('uses a dash for missing Slack times and omits an absent reason while down', () => {
    const slack = slackBox(
      status(undefined, [], {
        services: [service('slack', 'failing', { reason: null })],
      }),
    );
    expect(slack?.rows).toEqual([
      { key: 'Down since', text: '—' },
      { key: 'Last seen connected', text: '—' },
    ]);
  });

  it('uses a dash when a healthy service has never reported a connection', () => {
    expect(slackBox(healthy())?.rows).toEqual([
      { key: 'Up since', text: '09:00 15/11/26' },
      { key: 'Last seen connected', text: '—' },
    ]);
  });
});
