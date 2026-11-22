import { STATUS_LABEL, type PlanStatus } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";

export function StatusBadge({ status, goalsMet = false }: { status: PlanStatus; goalsMet?: boolean }) {
  return (
    <span className={`${styles.status} ${styles[`status_${status}`] ?? ""}`}>
      {STATUS_LABEL[status]}
      {goalsMet && status !== "done" ? " · goals met" : ""}
    </span>
  );
}
