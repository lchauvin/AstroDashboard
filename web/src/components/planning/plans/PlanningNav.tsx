import Link from "next/link";

import styles from "./plans.module.css";

const TABS = [
  { key: "overview", href: "/planning", label: "Overview" },
  { key: "plans", href: "/planning/plans", label: "Plans" },
  { key: "targets", href: "/planning/targets", label: "All targets" },
] as const;

/** Planning's sections: tonight's overview, your plans, and the full ranking. `query` keeps the chosen site. */
export function PlanningNav({ active, query = "" }: { active: (typeof TABS)[number]["key"]; query?: string }) {
  return (
    <nav className={styles.subnav} aria-label="Planning">
      {TABS.map((t) => (
        <Link key={t.key} href={`${t.href}${t.key === "plans" ? "" : query}`} className={t.key === active ? styles.subnavActive : undefined} aria-current={t.key === active ? "page" : undefined}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
