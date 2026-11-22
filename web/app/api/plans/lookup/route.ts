import { NextResponse } from "next/server";

import { lookupCandidate } from "@/server/candidates";

export const dynamic = "force-dynamic";

/** `?q=NGC 7000` → a plan candidate (position, size, names) from the catalog or Telescopius. */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams.get("q") ?? "";
  return NextResponse.json(await lookupCandidate(q));
}
