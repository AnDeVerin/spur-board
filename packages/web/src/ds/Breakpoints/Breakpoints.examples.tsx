import { quiet } from '../Quiet/Quiet.tsx';
import { breakpoints } from './Breakpoints.tsx';
import styles from './Breakpoints.module.css';

// Matching is shown by CSS alone, so the example calls no matchMedia while it renders.
export function List() {
  return (
    <div className={quiet} style={{ display: 'grid', gap: 'var(--space-2)' }}>
      <p style={{ margin: 0, color: 'var(--color-text-tertiary)' }}>
        Resize the window below 1180px to see medium match, below 760px to see narrow match
      </p>
      <ul className={styles.list}>
        {Object.entries(breakpoints).map(([name, query]) => (
          <li key={name} className={styles.row} data-name={name}>
            <span className={styles.name}>{name}</span>
            <code className={styles.query}>{query}</code>
            <span className={styles.no}>does not match now</span>
            <span className={`${styles.yes ?? ''} ${styles.match ?? ''}`}>matches now</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
