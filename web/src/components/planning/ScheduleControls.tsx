"use client";

import { useRouter } from "next/navigation";

import styles from "./planning.module.css";
import { scheduleHref, type ScheduleQuery } from "./scheduleHref";

const BLOCKS = [1, 1.5, 2, 2.5, 3, 4];

/** Main target, shortest block and ideas for the night page's schedule; the state lives in the URL. */
export function ScheduleControls({
  date,
  query,
  options,
  minBlockDefault,
  ideasDefault,
}: {
  date: string;
  query: ScheduleQuery;
  options: { key: string; title: string }[];
  minBlockDefault: number;
  ideasDefault: boolean;
}) {
  const router = useRouter();
  const go = (patch: Partial<ScheduleQuery>) => router.push(scheduleHref(date, query, patch), { scroll: false });
  const blocks = [...new Set([...BLOCKS, minBlockDefault, query.minBlock ?? minBlockDefault])].sort((a, b) => a - b);
  return (
    <div className={styles.controls}>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>Main target</span>
        <select className={styles.input} value={query.main ?? ""} onChange={(e) => go({ main: e.target.value || null })}>
          <option value="">Best sequence</option>
          {options.map((o) => (
            <option key={o.key} value={o.key}>
              {o.title}
            </option>
          ))}
        </select>
      </label>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>Shortest block</span>
        <select
          className={styles.input}
          value={String(query.minBlock ?? minBlockDefault)}
          onChange={(e) => {
            const v = Number(e.target.value);
            go({ minBlock: v === minBlockDefault ? null : v });
          }}
        >
          {blocks.map((h) => (
            <option key={h} value={h}>
              {h} h{h === minBlockDefault ? " (default)" : ""}
            </option>
          ))}
        </select>
      </label>
      <label className={styles.check}>
        <input type="checkbox" checked={query.ideas ?? ideasDefault} onChange={(e) => go({ ideas: e.target.checked === ideasDefault ? null : e.target.checked })} />
        New ideas for the gaps
      </label>
    </div>
  );
}
