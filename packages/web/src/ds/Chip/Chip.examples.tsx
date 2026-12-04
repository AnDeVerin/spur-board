import { Icon } from '../Icon/Icon.tsx';
import { quiet } from '../Quiet/Quiet.tsx';
import { Chip } from './Chip.tsx';

export function Default() {
  return <Chip>healthy</Chip>;
}
export function Warn() {
  return <Chip tone="warn">stale</Chip>;
}
export function WarnOnAttentionRow() {
  return (
    <div
      style={{
        background: 'var(--color-fill-attention)',
        padding: 'var(--space-2) var(--space-3)',
      }}
    >
      watched <Chip tone="warn">back/</Chip>
    </div>
  );
}
export function You() {
  return <Chip tone="you">you</Chip>;
}
export function Ghost() {
  return <Chip tone="ghost">no owner</Chip>;
}
export function Subtle() {
  return (
    <>
      <Chip tone="ghost" subtle>
        draft
      </Chip>{' '}
      <Chip subtle>changes requested</Chip>
    </>
  );
}
export function Titled() {
  return <Chip title="Other open blocks: B7, B9">+2</Chip>;
}
export function Wrapping() {
  return (
    <div style={{ width: 'var(--size-column)', display: 'flex', flexWrap: 'wrap' }}>
      <Chip tone="warn" wrap>
        <Icon name="person" />
        approved before deployment-config/ integration-tests/
      </Chip>
    </div>
  );
}
export function Link() {
  return (
    <Chip href="https://example.com/" label="PR #12, acme/app">
      PR #12
    </Chip>
  );
}
export function LinkFocused() {
  return (
    <div
      className={quiet}
      style={{ display: 'grid', gap: 'var(--space-2)', justifyItems: 'start' }}
    >
      <p style={{ margin: 0, color: 'var(--color-text-tertiary)' }}>
        Hover it, or press Tab for the focus ring
      </p>
      <Chip href="https://example.com/" label="PR #12, acme/app">
        PR #12
      </Chip>
    </div>
  );
}
export function ReadyTint() {
  return <Chip tone="ready">ready</Chip>;
}
export function ReadyTintIcon() {
  return (
    <Chip tone="ready">
      <Icon name="pr" />
      PR 12 merged
    </Chip>
  );
}
export function ErrorTint() {
  return <Chip tone="error">failed</Chip>;
}
export function ErrorTintIcon() {
  return (
    <Chip tone="error">
      <Icon name="block" />
      B161 blocked
    </Chip>
  );
}
