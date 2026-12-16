import { FilterChip, Tip } from "@/components/ui";
import { filterColor } from "@/lib/format";
import type { NightPriority } from "@/lib/planning/priority";
import { FILTER_NAMES } from "@/lib/planning/rig";
import styles from "./planning.module.css";
import dash from "./dashboard.module.css";

export function FilterPriorityList({ priority, compact }: { priority: NightPriority; compact?: boolean }) {
  if (!priority.filters.length) return <p className="muted">No filters in the rig.</p>;
  return (
    <ol className={compact ? dash.priority : styles.priorityList}>
      {priority.filters.map((f, i) => (
        <li key={f.letter} className={compact ? dash.filter : styles.priorityItem}>
          <span className={styles.rank}>{i + 1}</span>
          <Tip tip={f.reason}>
            <span className={styles.priorityName}>
              <FilterChip filter={f.letter} />
              {FILTER_NAMES[f.letter]}
            </span>
          </Tip>
          <span className={styles.bar} style={{ width: compact ? "100%" : 64, display: "block" }} aria-hidden>
            {f.efficiency != null ? <span style={{ width: `${Math.round(f.efficiency * 100)}%`, background: filterColor(f.letter) }} /> : null}
          </span>
          <span className="num" style={{ color: "var(--text-secondary)" }}>
            {f.efficiency != null ? `${Math.round(f.efficiency * 100)} %` : "—"}
          </span>
          {!compact && (
            <span className={styles.priorityReason}>
              {f.reason}
              {f.byRule ? <span className={styles.priorityRule}>RULE</span> : null}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
