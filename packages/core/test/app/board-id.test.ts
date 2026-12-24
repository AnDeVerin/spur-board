import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readBoardId } from '../../src/app/board-id.ts';
import { openStore, type Store } from '../../src/index.ts';

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

function open(file: string): Store {
  const store = openStore(file);
  stores.push(store);
  return store;
}

describe('board id', () => {
  it('creates a random id once and keeps it across a reopen', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'board-id-')), 'board.sqlite');
    const first = open(file);
    const id = await readBoardId(first);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await readBoardId(first)).toBe(id);
    await first.close();
    stores.splice(0);
    expect(await readBoardId(open(file))).toBe(id);
  });

  it('gives two separately created boards different ids', async () => {
    const a = open(join(mkdtempSync(join(tmpdir(), 'board-id-')), 'board.sqlite'));
    const b = open(join(mkdtempSync(join(tmpdir(), 'board-id-')), 'board.sqlite'));
    expect(await readBoardId(a)).not.toBe(await readBoardId(b));
  });
});
