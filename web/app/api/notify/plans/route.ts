import { NextResponse } from "next/server";

import { loadPlanningData } from "@/server/planning";
import { checkPlans } from "@/server/plans";

export const dynamic = "force-dynamic";

async function run(mode: "check" | "test" | "preview") {
  const data = await loadPlanningData();
  if (!data.ok) return NextResponse.json({ error: data.message }, { status: 503 });
  try {
    const r = await checkPlans(data.data, mode);
    return NextResponse.json({ raised: r.raised, sent: r.sent, pending: r.pending, reason: r.reason, unread: r.alerts.filter((a) => a.read == null).length });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}

/** The plan alerts as they stand, nothing raised or sent. */
export async function GET() {
  return run("preview");
}

/** Raise the sky alerts (window closing, back in season) and push new alerts; `?test=1` sends the latest one regardless. */
export async function POST(request: Request) {
  return run(new URL(request.url).searchParams.get("test") === "1" ? "test" : "check");
}
