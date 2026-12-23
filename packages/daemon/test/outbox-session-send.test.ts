import { join } from 'node:path';
import { openStore, readBoardId, type Store } from '@spur-board/core';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig, resolvePaths } from '../src/config.ts';
import type { ModuleContext } from '../src/lifecycle.ts';
import { createOutboxModule } from '../src/outbox-module.ts';
import { makeHome } from './home.ts';

// Kept apart from outbox-module.test.ts, which is at its line limit.
describe('outbox scheduler session send port', () => {
  it('sends a doorbell through the given fetch to the source that owns the session id', async () => {
    const home = makeHome();
    const token = 't'.repeat(32);
    const store = openStore(join(home, 'board.sqlite'));
    const loaded = loadConfig(resolvePaths({ BOARD_HOME: home }, home));
    const config = {
      ...loaded.config,
      adapters: {
        ...loaded.config.adapters,
        sessionSources: [
          {
            name: 'provider',
            baseUrl: 'http://provider.test.invalid',
            idPrefix: 'prov-',
            intervalMs: 15_000,
            auth: 'token' as const,
            allowPlainHttp: true,
          },
        ],
      },
    };
    await store.db
      .insertInto('outbox')
      .values({
        kind: 'doorbell',
        dedupe_key: 'doorbell:prov',
        payload: JSON.stringify({ session: 'prov-1', text: 'ring' }),
        state: 'pending',
        next_at: new Date().toISOString(),
        last_error: null,
        external_ref: null,
        parent_outbox_id: null,
        first_attempt_at: null,
        first_delivery_at: null,
      })
      .execute();
    const sent: string[] = [];
    const headers: Headers[] = [];
    const fetcher = vi.fn<typeof fetch>((input, init) => {
      sent.push(new URL(input instanceof Request ? input.url : input).href);
      headers.push(new Headers(init?.headers));
      return Promise.resolve(Response.json({ id: 'prov-1' }));
    });
    const ctx: ModuleContext<Store> = {
      ...loaded,
      secrets: { ...loaded.secrets, SESSION_SOURCE_TOKEN_PROVIDER: token },
      config,
      store,
      log: pino({ level: 'silent' }),
      clock: { now: () => Date.now() },
      logCall: (_call, fn) => fn(),
      state: () => 'ready',
    };
    const module = createOutboxModule(ctx, undefined, { fetch: fetcher });
    const controller = new AbortController();
    try {
      await module.start(controller.signal);
      await expect.poll(() => sent).toEqual(['http://provider.test.invalid/sessions/prov-1/send']);
      const boardId = await readBoardId(store);
      expect(boardId).toMatch(/^[0-9a-f]{32}$/);
      expect(headers.map((h) => [h.get('authorization'), h.get('idempotency-key')])).toEqual([
        [`Bearer ${token}`, `${boardId}:doorbell:prov`],
      ]);
    } finally {
      controller.abort();
      await module.stop();
      await store.close();
    }
  });
});
