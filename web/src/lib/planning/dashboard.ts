import type { TargetPlan, GoalStatus } from "./plan";
import { seasonEnd } from "./visibility";

export function goalProgress(goals: GoalStatus[]) {
  const set = goals.filter((g) => g.goal && g.goal.mode !== "none");
  if (!set.length || set.some((g) => g.goalHours == null || !Number.isFinite(g.goalHours))) return null;
  const total = set.reduce((sum, g) => sum + g.goalHours!, 0);
  const left = set.reduce((sum, g) => sum + Math.max(0, g.goalHours! - g.goodHours), 0);
  return total > 0 ? (total - left) / total : null;
}

export function projectRow(p: TargetPlan, minimum: number) {
  const { key, title, subtitle, tonightHours, maxAlt, best, advice, hours30, hours90, season, score } = p;
  const goals = p.goals.map((g) => ({
    letter: g.letter,
    good: g.goodHours,
    goal: g.goalHours,
    remaining: g.remainingHours,
    note: g.pending || g.flag,
    efficiency: p.tonight.find((f) => f.letter === g.letter && f.hours > 0)?.efficiency,
  }));
  return {
    key,
    title,
    subtitle,
    tonightHours,
    maxAlt,
    best,
    advice,
    hours30,
    hours90,
    season,
    score,
    goals,
    minimum,
    stage: p.target?.stage,
    progress: goalProgress(p.goals),
    pending: goals.some((g) => g.goal == null && g.note),
    left: goals.find((g) => g.letter === best?.letter)?.remaining ?? null,
    closes: seasonEnd(season ?? [], minimum),
  };
}

export function ideaRow(p: TargetPlan) {
  const { key, title, subtitle, classLabel, tonightHours, hours90, best, listed, discoveryScore, season } = p;
  const fit = !p.info?.majAxArcmin ? "Unknown" : p.fit >= 0.9 ? "Excellent" : p.fit >= 0.65 ? "Good" : "Partial";
  return { key, title, subtitle, classLabel, tonightHours, hours90, best, listed, discoveryScore, season, fit };
}
