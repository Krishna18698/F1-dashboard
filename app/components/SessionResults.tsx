"use client";

import { useEffect, useRef, useState } from "react";
import { formatLap, hex } from "@/lib/format";

interface Row {
  pos: number;
  tla: string;
  team_colour: string;
  best: number | null;
  gap: string;
}
interface Res {
  status: string;
  session_name?: string;
  mode?: "race" | "quali" | "practice";
  complete?: boolean;
  live?: boolean;
  endedAtMs?: number;
  top?: Row[];
}

const RESULT_TTL = 24 * 60 * 60 * 1000; // keep the result bar for 24h after the session ends
// Renderable only if it's a live result, or a completed one dated within the last 24h.
// Anything else renders NOTHING (not a placeholder) → the bar never flashes in and
// collapses out on reload, which was sliding the page.
// A complete result must also have ENDED: one stamped with a future end was an exercise F1 ran
// under a race that hadn't happened, and — saved in the browser — outranked every real result.
const showable = (d: Res | null): d is Res & { top: Row[] } =>
  !!d && d.status !== "off" && !!d.top?.length &&
  (d.complete === false || (!!d.endedAtMs && Date.now() <= d.endedAtMs + RESULT_TTL && d.endedAtMs <= Date.now() + 5 * 60_000));

function Item({ d, isRace }: { d: Row; isRace: boolean }) {
  // F1 fills the LEADER's gap with the lap number ("LAP 1") — not a gap. The leader shows
  // "Leader", as the timing board does.
  const gap = /^LAP\b/i.test(d.gap ?? "") ? (d.pos === 1 ? "Leader" : "") : d.gap;
  const value = isRace ? gap || "—" : formatLap(d.best);
  return (
    <span className="mx-4 inline-flex shrink-0 items-center gap-2">
      <span className="tnum font-mono text-xs font-bold text-white/40">P{d.pos}</span>
      <span className="h-3 w-1 rounded-full" style={{ backgroundColor: hex(d.team_colour) }} />
      <span className="text-sm font-semibold text-white">{d.tla}</span>
      {value && <span className="tnum font-mono text-xs text-white/55">{value}</span>}
      <span className="ml-2 text-white/20">•</span>
    </span>
  );
}

/** Rolling news-ticker of the latest session's standings on the hero card. */
const CACHE_KEY = "pitwall:lastResult";

/**
 * Never replace a result with an older one. The archive tier answers with the most recent
 * session F1 has PUBLISHED, which mid-weekend can be a race from a fortnight ago — that used to
 * overwrite the session actually on screen (and its localStorage copy) with something
 * showable() then refused to draw, blanking the bar. Observed after Italian GP FP1.
 * `>=` rather than `>` so a live session, whose endedAtMs is its fixed scheduled end, still
 * updates itself as laps come in.
 */
// The same session is always an update, whatever its end time says: that can move while it
// runs (a session F1's feed had under another session's name ended up with an estimated end
// later than its real one), and `>=` then refused its final result, leaving the bar on
// "· LIVE" with a mid-session order until the next session started.
/** A finished result for a session other than the one on track: the previous session. */
const contradicts = (d: Res, onTrack: string | null) => !!onTrack && !d.live && d.session_name !== onTrack;

const fresher = (next: Res, prev: Res | null) =>
  !prev || next.session_name === prev.session_name || (next.endedAtMs ?? 0) >= (prev.endedAtMs ?? 0);

export type TickerResult = Res;

export default function SessionResults({ initial, onTrack = null }: { initial?: Res | null; onTrack?: string | null }) {
  // The first frame never contradicts the hero. With a session on track (`onTrack`, the same
  // server answer that puts "On track now" on the hero), a finished result for any other session
  // is the previous one, and waiting for the first poll beats drawing it. The page's own answer
  // is not enough to rule that out: on the live site the page render could not reach the live
  // feed while the ticker's poll could, so it seeded Qualifying's result over the Qatar race.
  // First frame only — later polls follow the server, which knows when the session has changed.
  const [onTrackAtLoad] = useState(onTrack);
  // The server's answer, drawn from the first frame. Starting from the browser's saved copy
  // instead showed the PREVIOUS session until the first poll returned — "Qualifying · RESULT"
  // for seconds over a race that was on track, on every first visit.
  const seeded = showable(initial ?? null) && !contradicts(initial!, onTrackAtLoad) ? initial! : null;
  const [r, setR] = useState<Res | null>(seeded);
  // The poll loop is created once (empty dep array), so reading `r` inside it would always see
  // the first render's value. The ref tracks what is actually on screen.
  const latest = useRef<Res | null>(seeded);

  useEffect(() => {
    let on = true;
    // With a server answer the saved copy is only ever older, so it is not consulted; it is
    // brought up to date instead. Without one (the server ran out of time), it fills in as before.
    let hydrated = latest.current != null;
    if (hydrated) {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(latest.current));
      } catch {}
    }
    let timer: ReturnType<typeof setTimeout>;
    // Guards against the visibilitychange handler below firing while a poll is already in
    // flight and spawning a second, overlapping one (same race useF1Live's poll loop had).
    let inFlight = false;

    const poll = async () => {
      // On first run, show the last known result instantly (persists across reloads).
      if (!hydrated) {
        hydrated = true;
        try {
          const cached = localStorage.getItem(CACHE_KEY);
          if (cached && on) {
            const parsed = JSON.parse(cached) as Res;
            if (showable(parsed) && !contradicts(parsed, onTrackAtLoad)) {
              latest.current = parsed;
              setR(parsed); // don't restore something we won't render
            }
          }
        } catch {}
      }
      // Tab hidden → skip the network refresh (cache already shown); re-check soon.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        if (on) timer = setTimeout(poll, 15_000);
        return;
      }
      if (inFlight) return;
      inFlight = true;
      let complete = true;
      try {
        const d = (await (await fetch("/api/f1results", { cache: "no-store" })).json()) as Res;
        if (!on) return;
        if (d.status === "ok" && d.top?.length) {
          // Poll cadence follows what the server reports even when the result is rejected
          // below, so a live session is still refreshed every 15 s.
          complete = d.complete ?? true;
          // Accept only what we would actually render, and only if it is not older than what
          // is already showing — an "ok" response is not on its own reason to overwrite.
          if (showable(d) && fresher(d, latest.current)) {
            latest.current = d;
            setR(d);
            try {
              localStorage.setItem(CACHE_KEY, JSON.stringify(d));
            } catch {}
          }
        }
        // status "none"/"off" → keep showing the stored result, don't clear.
      } catch {}
      inFlight = false;
      // Live session → refresh often; finished/idle → back off.
      if (on) timer = setTimeout(poll, complete ? 60_000 : 15_000);
    };
    poll();
    // Same fix as useF1Live's poll loop: a long-backgrounded tab gets its timers throttled
    // by the browser, so the scheduled re-poll can fire much later than intended — force an
    // immediate check on refocus instead of waiting for it.
    const onVisible = () => {
      if (document.visibilityState !== "hidden" && !inFlight) {
        clearTimeout(timer);
        poll();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      on = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [onTrackAtLoad]);

  // Render nothing until there's a current, showable result — no reserved-height
  // placeholder, so the bar can't flash in and collapse out (that slid the page).
  if (!showable(r)) return null;
  const isRace = r.mode === "race";
  // In classification order, whatever order it arrived (or was cached) in.
  const top = [...r.top].sort((a, b) => a.pos - b.pos);
  // Slower for longer grids; one full loop ≈ 2.4s per entry.
  const duration = Math.max(20, r.top.length * 2.4);

  return (
    <div className="reveal-in border-t border-white/10 py-3">
      {/* Line 1: session · RESULT */}
      <div className="mb-2 px-6 sm:px-8">
        <span
          className={`eyebrow inline-block rounded-sm px-2 py-1 text-[0.6rem] font-bold tracking-wide ${
            r.live ? "bg-red text-white" : "bg-white/15 text-white/75"
          }`}
        >
          {/* Driven by `live`, not `!complete`. A session that hasn't started yet is also
              "not complete", which had the ticker showing LIVE while the hero was still
              counting down to lights out. */}
          {r.session_name} · {r.live ? "LIVE" : "RESULT"}
        </span>
      </div>

      {/* Line 2: rolling results (edge-to-edge, fades both sides) */}
      <div className="relative overflow-hidden">
        <div className="ticker-track" style={{ animationDuration: `${duration}s` }}>
          {[0, 1].map((copy) => (
            <span key={copy} className="inline-flex shrink-0" aria-hidden={copy === 1}>
              {top.map((d) => (
                <Item key={`${copy}-${d.pos}-${d.tla}`} d={d} isRace={isRace} />
              ))}
            </span>
          ))}
        </div>
        {/* Soft fade at both edges into the card */}
        <div className="pointer-events-none absolute inset-y-0 left-0 w-10 bg-linear-to-r from-carbon to-transparent" />
        <div className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-linear-to-l from-carbon to-transparent" />
      </div>
    </div>
  );
}
