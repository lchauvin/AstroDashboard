import { NextResponse } from "next/server";

import { checkTonight } from "@/server/notify";
import { loadPlanningData } from "@/server/planning";
import { checkPlans } from "@/server/plans";

export const dynamic = "force-dynamic";

/** Tonight's notification without sending it: what the phone would get, and whether it is due. */
export async function GET() {
  return respond(await checkTonight("preview"));
}

/**
 * Called by the scheduled task (scripts/notify-tonight.ps1): sends tonight's verdict when it is due,
 * and the plan reminders (start dates, windows closing) — those also show on the dashboard's bell.
 * `?test=1` sends tonight's verdict regardless (Settings → Notifications → Send test).
 */
export async function POST(request: Request) {
  const test = new URL(request.url).searchParams.get("test") === "1";
  let plans: unknown = null;
  if (!test) {
    try {
      const data = await loadPlanningData();
      if (data.ok) {
        const r = await checkPlans(data.data, "check");
        plans = { raised: r.raised, sent: r.sent, reason: r.reason };
      }
    } catch (e) {
      plans = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  try {
    const r = await checkTonight(test ? "test" : "check");
    return r.ok ? NextResponse.json({ ...r.result, plans }) : NextResponse.json({ error: r.error, plans }, { status: r.status });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e), plans }, { status: 502 });
  }
}

function respond(r: Awaited<ReturnType<typeof checkTonight>>) {
  return r.ok ? NextResponse.json(r.result) : NextResponse.json({ error: r.error }, { status: r.status });
}
