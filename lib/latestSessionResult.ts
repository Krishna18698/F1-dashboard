import "server-only";
import { liveSocketResults } from "@/lib/live/liveSocket";
import { getSchedule, raceStartISO } from "@/lib/jolpica";
import { liveArchiveLatestEnd, liveArchiveResults } from "@/lib/live/liveArchive";
import { getRoundResult, roundStoreConfigured } from "@/lib/store/roundResults";
import { getLatestSessionResult, saveSessionResult, type StoredSessionRow } from "@/lib/store/sessionResults";
import { openF1LatestResult } from "@/lib/openf1/openf1Results";

/**
 * Top finishers of the current / most-recently-completed session — what the hero's ticker shows.
 * Served by /api/f1results (the ticker's poll) AND rendered into the page, so the ticker's first
 * frame is already the current session. It used to start from the browser's saved copy and only
 * correct itself once its first poll came back, so every first visit showed the PREVIOUS session
 * for a few seconds: "Qualifying · RESULT" over a race that was on track.
 *
 * Tiers, cheapest first:
 *
 *  1. The live socket. Tried first whether or not a token is configured — F1's hub serves
 *     DriverList/TimingData to unauthenticated clients, so this is real-time and tokenless.
 *     Answers in milliseconds, and returns null once the socket's window has closed.
 *
 *  2. The durable snapshot. The classification stops changing at the chequered flag, so once
 *     it is stored there is nothing to recompute — this is a single small row.
 *
 * Every tier that yields a FINISHED classification writes it back to the session snapshot (see
 * `capture` below), so the store fills from whichever source happens to answer rather than only
 * from the socket's 5-minute window.
 *
 *  2b. The session snapshot. Same idea as (2) but for ANY session type, and the reason the
 *     ticker no longer goes blank after practice or qualifying: the socket is the only source
 *     that ever holds those, and it shuts 5 minutes after the session ends. Verified during
 *     Italian GP FP1 — the whole meeting was still missing from F1's archive index while the
 *     session was running, so without this tier the ticker fell back to a race from twelve
 *     days earlier and then refused to draw it (24 h TTL), leaving the hero empty.
 *
 *  2c. OpenF1, when 2b has nothing — a session that ended while nobody had the site open was
 *     never captured, and this retains results independently. Free tier is locked out for the
 *     duration of any live F1 session (past sessions included), so it is a genuine fallback
 *     rather than a replacement for 2b; see lib/openf1/openf1Results.ts.
 *
 *  3. The static archive. Correct but EXPENSIVE: it pulls the session's full streams, and
 *     TimingData alone is ~7.5 MB for a race. Measured at 8-9 s on a cold serverless start.
 *     Caching it does not help — at that size it exceeds Vercel's per-entry data-cache limit,
 *     so it is never actually stored and every cold lambda pays the download again. Which is
 *     precisely why tier 2 exists; this is the last resort, for when no snapshot was captured.
 *     The page render skips it (`archive: false`) and leaves it to the poll.
 */
// Session names already written by THIS instance, so a poll every 60 s does not become a
// database write every 60 s. Per-lambda on Vercel, which is fine: the upsert is idempotent,
// so the worst case is a handful of redundant writes rather than duplicate rows.
const saved = new Set<string>();

/** Slack between a stored `endedAtMs` (from the socket's SessionInfo) and the index's own end
 *  time for the same session, so a few seconds of disagreement doesn't look like a newer
 *  session. Sessions are hours apart, so this can be generous without ever masking a real one. */
const STALE_TOLERANCE_MS = 5 * 60_000;

/**
 * "Finished", with an end time still to come: not a result. The socket refuses a session that
 * hasn't started (an exercise F1 ran under the Mexico City race the evening before came out as
 * that race's result), and this keeps any other path to the same mistake off the ticker.
 */
function finishedInFuture(r: { complete?: boolean; endedAtMs?: number }): boolean {
  return r.complete === true && r.endedAtMs != null && r.endedAtMs > Date.now();
}

/**
 * Store a finished classification, whichever tier produced it.
 *
 * Every source feeds this, not just the socket. Capturing only from the socket meant the store
 * could only ever be filled during the 5 minutes it stays open after a session — miss that and
 * the session was never recorded at all. The archive keeps its copy indefinitely, so letting it
 * capture too means ANY later visit backfills the row, and the expensive multi-megabyte fetch
 * is paid once rather than on every cold start.
 *
 * Incomplete sessions are never stored: a mid-session order would later be served as though it
 * were the final classification. While a session is live the socket answers directly anyway, so
 * nothing is lost by waiting for the flag.
 */
async function capture(
  r: { session_name: string; mode: "race" | "quali" | "practice"; top: StoredSessionRow[]; endedAtMs?: number },
  complete: boolean,
): Promise<void> {
  if (!complete || !r.top.length || r.endedAtMs == null || saved.has(r.session_name)) return;
  // A finished session ends in the past. One that "ends" tomorrow isn't a result (see
  // finishedInFuture), and stored it would shadow every real session until then.
  if (r.endedAtMs > Date.now()) return;
  const ok = await saveSessionResult({
    session_name: r.session_name,
    mode: r.mode,
    top: r.top,
    endedAtMs: r.endedAtMs,
  });
  if (ok) saved.add(r.session_name);
}

export type LatestSessionResult = { status: string } & Record<string, unknown>;

export async function latestSessionResult({
  archive = true,
  store = true,
}: {
  /** Allow the multi-megabyte archive tier (tier 3). The page render passes false. */
  archive?: boolean;
  /** Write finished results back to the session snapshot. The page render passes false, so a
   *  page view is never a database write; the ticker's poll still captures. */
  store?: boolean;
} = {}): Promise<LatestSessionResult> {
  const keep = (r: Parameters<typeof capture>[0], complete: boolean) => (store ? capture(r, complete) : Promise.resolve());
  try {
    // A session on track outranks every finished result. OpenF1 used to be asked first, and
    // anything it had won — but its free tier is locked out while a session runs, so what it
    // serves then is its cached answer from before the session: all through Qatar FP3 the hero
    // read "Practice 2 · RESULT" under "Practice 3 · Live". `live` is liveNow(), the same check
    // that puts "On track now" on the hero, so the two can no longer disagree.
    const socket = await liveSocketResults();
    const result = socket && !finishedInFuture(socket) ? socket : null;
    if (result?.live) return { status: "ok", ...result };

    // Finished results: the hero must use the independent classification when it is
    // available. F1's live hub can expose a completed qualifying snapshot from an
    // intermediate segment, so it cannot outrank OpenF1 for the finished-result ticker.
    const openF1 = await openF1LatestResult();
    if (openF1) {
      await keep(openF1, true);
      return { status: "ok", ...openF1, live: false, complete: true };
    }

    if (result) {
      // A completed qualifying snapshot from the live hub can still contain the last
      // qualifying segment's intermediate order. Prefer a completed independent
      // classification before returning or persisting it; otherwise Q1-era rows can be
      // frozen as the final result in the durable store.
      if (result.complete && !result.live) {
        const official = await openF1LatestResult();
        if (official) {
          await keep(official, true);
          return { status: "ok", ...official, live: false, complete: true };
        }

        const archived = archive ? await liveArchiveResults() : null;
        if (archived && archived.endedAtMs >= (result.endedAtMs ?? 0)) {
          await keep(archived, true);
          return { status: "ok", ...archived };
        }
      }
      // Awaited, not fire-and-forget: a serverless function can be frozen the instant it
      // responds, which would drop a detached write.
      await keep(result, result.complete);
      return { status: "ok", ...result };
    }

    // 2b) Whatever finished most recently, of any type. Cheap (one small row) and the only
    //     thing standing between a finished practice session and an empty ticker.
    // A stored row is only worth serving if nothing newer has finished since. Serving it
    // unconditionally turned the store into a STALENESS FLOOR: it always had an answer, so the
    // archive tier below never ran, the newer session was never fetched — and because capture
    // happens from whichever tier answers, never captured either. Italian GP FP3 sat missing
    // all day behind FP2 for exactly this reason, and the ticker showed a session-old result.
    // The index read here is small; the streams it guards against are megabytes.
    const held = await getLatestSessionResult();
    const latestEnd = await liveArchiveLatestEnd();
    // Trusted only if it is the newest session AND was captured after that session ended. A row
    // written mid-session (the Q2 standings at the Q2->Q3 break, with nobody watching Q3) is
    // provisional: fall through so the archive's final classification replaces it via the
    // upsert in capture(). Without this the first snapshot of a session was final forever.
    const settled = held != null && held.capturedAtMs >= held.endedAtMs;
    const stored =
      held && settled && (latestEnd == null || held.endedAtMs + STALE_TOLERANCE_MS >= latestEnd) ? held : null;
    const fromOpenF1 = stored ? null : await openF1LatestResult();
    // Only OpenF1's answer is worth writing back — `stored` came out of that same table.
    if (fromOpenF1) await keep(fromOpenF1, true);
    const lastSession = stored ?? fromOpenF1;
    if (lastSession) {
      return {
        status: "ok",
        session_name: lastSession.session_name,
        mode: lastSession.mode,
        complete: true,
        live: false,
        endedAtMs: lastSession.endedAtMs,
        top: lastSession.top,
      };
    }

    if (roundStoreConfigured()) {
      // The round comes from the SCHEDULE, not the socket. Asking liveSocketStatus() for it was
      // self-defeating: the socket is shut outside its window, which is precisely when this tier
      // is supposed to answer — so it returned no round, the snapshot was skipped, and every
      // request fell through to the multi-megabyte archive it exists to avoid.
      const now = Date.now();
      const round = (await getSchedule().catch(() => []))
        .filter((r) => Date.parse(raceStartISO(r)) <= now)
        .reduce((max, r) => Math.max(max, Number(r.round) || 0), 0);
      const snap = round > 0 ? await getRoundResult(round) : null;
      if (snap) {
        return {
          status: "ok",
          session_name: snap.sessionName,
          mode: "race",
          complete: true,
          live: false,
          // Without this the ticker discarded this tier outright: showable() requires an
          // endedAtMs on any complete result, so the snapshot this tier exists to serve was
          // never actually drawn. capturedAt is taken at the flag, so it stands in for the
          // session end to within seconds.
          endedAtMs: snap.capturedAt,
          top: snap.places,
        };
      }
    }

    if (!archive) return { status: "none" };
    const free = await liveArchiveResults();
    if (free) await keep(free, free.complete);
    return free ? { status: "ok", ...free } : { status: "none" };
  } catch {
    return { status: "none" };
  }
}
