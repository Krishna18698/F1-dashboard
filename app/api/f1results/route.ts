import { latestSessionResult } from "@/lib/latestSessionResult";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 20;

/**
 * Top finishers of the current / most-recently-completed session, for the hero's ticker poll.
 * The tiers (socket, OpenF1, session snapshot, round snapshot, archive) live in
 * lib/latestSessionResult.ts, shared with the page render that draws the ticker's first frame.
 */
export async function GET() {
  return Response.json(await latestSessionResult());
}
