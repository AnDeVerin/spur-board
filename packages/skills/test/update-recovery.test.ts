import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');

describe('rollback recovery copy docs', () => {
  it('name the recovery copy and say the Board does not merge it back', () => {
    for (const path of [
      '../../../TROUBLESHOOTING.md',
      '../../../docs/how-board-works-reviews-setup.md',
      '../setup/references/update.md',
    ]) {
      const text = flat(read(path)).toLowerCase();
      expect(text, path).toContain('.recovery.sqlite');
      expect(text, path).toContain('does not merge it back');
      expect(text, path).toContain('the next successful update removes it');
    }
  });

  it('name the update_source_too_old refusal and the 1.34.0 first step', () => {
    for (const path of [
      '../../../SETUP.md',
      '../../../TROUBLESHOOTING.md',
      '../setup/references/update.md',
    ]) {
      const text = flat(read(path));
      expect(text, path).toContain('update_source_too_old');
      expect(text, path).toContain('`board update 1.34.0`');
    }
  });
});
