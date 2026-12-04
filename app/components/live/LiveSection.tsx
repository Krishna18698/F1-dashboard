"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useF1Live } from "./useF1Live";
import { findBattles } from "./findBattles";
import MyTokenCard from "./MyTokenCard";
import RaceControl from "./RaceControl";
import { useHasFrames } from "./framesStore";
import { useCountdown } from "./useCountdown";
import { getStoredVisitorToken } from "@/lib/visitorToken";
import { F1_LIVE } from "@/lib/live/liveConfig";

// The tracking interface only renders once a session (or replay) is on screen; an idle visit
// shows a small card instead. Loaded on demand, so that visit doesn't download and parse the
// map, board, tyre and analysis code. Each placeholder holds its component's shape while the
// chunk arrives, so nothing shifts.
const TrackMap = dynamic(() => import("./TrackMap"), {
  loading: () => (
    <div className="flex shrink-0 flex-col">
      <span className="eyebrow mb-2 block text-[0.6rem] text-muted">
        Driver <span className="text-red">Tracker</span>
      </span>
      <div className="relative aspect-square w-full overflow-hidden rounded-lg carbon-bg ring-1 ring-white/10">
        <div className="skeleton-dark absolute inset-6 rounded-full opacity-60" />
      </div>
    </div>
  ),
});
const TimingBoard = dynamic(() => import("./TimingBoard"), { loading: () => <div className="skeleton-dark min-h-[28rem] flex-1 rounded-lg" /> });
const TyreTracker = dynamic(() => import("./TyreTracker"), { loading: () => <div className="skeleton-dark h-[32rem] rounded-lg" /> });
const TyreAllocation = dynamic(() => import("./TyreAllocation"), { loading: () => <div className="skeleton-dark h-64 rounded-lg" /> });
const SectorDeltas = dynamic(() => import("./SectorDeltas"), { loading: () => <div className="skeleton-dark h-72 rounded-lg" /> });
const Battles = dynamic(() => import("./Battles"), { loading: () => <div className="skeleton-dark h-20 rounded-lg" /> });
const TelemetryCard = dynamic(() => import("./TelemetryCard"), { loading: () => <div className="skeleton-dark mt-3 h-20 rounded-lg" /> });
const AnalysisPanel = dynamic(() => import("./AnalysisPanel"), { loading: () => <div className="skeleton-dark mt-6 h-64 rounded-lg" /> });
const ReplayControls = dynamic(() => import("./ReplayControls"), { loading: () => <div className="skeleton-dark mb-3 h-24 rounded-lg" /> });
const ReplaySessionPicker = dynamic(() => import("./ReplayControls").then((m) => m.ReplaySessionPicker));

type View = "live" | "replay";

/** Live/Replay switch — sits above the whole section so it's reachable regardless of
 *  whether anything's currently live. Defaults to "live"; switching is the user's own
 *  explicit choice, never automatic. */
function ViewToggle({ view, onChange }: { view: View; onChange: (v: View) => void }) {
  return (
    <div className="mb-3 inline-flex rounded-full border border-line p-0.5">
      {(["live", "replay"] as const).map((v) => (
        <button
          key={v}
          onClick={() => onChange(v)}
          className={`rounded-full px-3 py-1 text-[0.65rem] font-bold tracking-wider transition-colors ${
            view === v ? (v === "live" ? "bg-red text-white" : "bg-ink text-white") : "text-muted hover:text-ink"
          }`}
        >
          {v.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

/**
 * Says so when the feed has stalled, so that a quiet session reads differently from a dropped
 * connection. Nothing at all while it's healthy. Ticks on its own, so the section isn't
 * re-rendered every second.
 */
function FeedStalled({ updatedAt, reconnecting }: { updatedAt?: number; reconnecting?: boolean }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const id = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, []);
  if (!updatedAt || now == null) return null;
  const ago = Math.max(0, Math.round((now - updatedAt) / 1000));
  // Polls land every ~3 s; four missed in a row is worth saying out loud.
  if (!reconnecting && ago <= 12) return null;
  return (
    <span role="status" className="flex items-center gap-1.5 self-center whitespace-nowrap text-[0.7rem] font-medium text-amber-700">
      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
      {reconnecting ? "Reconnecting…" : `No update for ${ago}s`}
    </span>
  );
}

function Header({
  live,
  label,
  ended,
  updatedAt,
  reconnecting,
  weather,
}: {
  live?: boolean;
  label: string;
  ended?: boolean;
  updatedAt?: number;
  reconnecting?: boolean;
  weather?: { air: number; track: number; rain: boolean } | null;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-end gap-x-4 gap-y-1 border-b-2 border-ink pb-2">
      <h3 className="font-display flex flex-wrap items-center gap-2 text-xl sm:gap-3 sm:text-3xl">
        <span className="whitespace-nowrap">
          Live <span className="italic text-red">Tracking</span>
        </span>
        {live && !ended && (
          <span className="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-red px-2.5 py-1 text-[0.6rem] font-bold tracking-wider text-white">
            <span className="live-dot h-1.5 w-1.5 rounded-full bg-white" />
            LIVE
          </span>
        )}
        {/* Session is over but still F1's current one — the board below is a FINAL
            classification, so say so rather than leaving a red LIVE dot on a finished race. */}
        {ended && (
          <span className="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-ink px-2.5 py-1 text-[0.6rem] font-bold tracking-wider text-white">
            <span aria-hidden>&#127937;</span>
            FINAL
          </span>
        )}
      </h3>
      {live && !ended && <FeedStalled updatedAt={updatedAt} reconnecting={reconnecting} />}
      {weather && (
        <span className="tnum self-center whitespace-nowrap text-[0.7rem] font-medium text-ink-soft">
          Air {weather.air.toFixed(1)}° · Track {weather.track.toFixed(1)}°{weather.rain && <span className="text-sky-700"> · Rain</span>}
        </span>
      )}
      {/* Wraps onto its own line on a phone, where a right-aligned caption reads as detached
          from the heading above it — so it only pulls right once it shares the row. */}
      <span className="eyebrow text-left text-[0.6rem] text-muted sm:ml-auto sm:text-right">{label}</span>
    </div>
  );
}

export default function LiveSection({ serverKnowsNothingLive = false }: { serverKnowsNothingLive?: boolean }) {
  const [view, setView] = useState<View>("live");
  // When switching INTO replay, stamp "now" as the anchor every consumer of replay data
  // (useF1Live for the map/board, RaceControl for messages) uses to compute the virtual
  // clock — so both agree on the same instant instead of each picking their own "now" a
  // few ms apart, and so every switch into replay starts fresh from lights out. Set in the
  // click handler (not an effect) so it lands in the same render/tick as the view change.
  const [replayT0, setReplayT0] = useState(() => Date.now());
  const changeView = (v: View) => {
    if (v === "replay") setReplayT0(Date.now());
    setView(v);
  };
  // The session picked in the replay controls (null: the most recent race).
  const [replaySession, setReplaySession] = useState<{ path: string; year: number } | null>(null);
  // Click-to-follow: selected driver is highlighted on the map + gets a telemetry card.
  const [selected, setSelected] = useState<number | null>(null);
  const s = useF1Live(view, replayT0, serverKnowsNothingLive, replaySession, selected != null);
  // Same signal TrackMap gates its own reveal on — Race Control was popping in well before
  // the map/board actually had anything to show, which read as out of order. Called
  // unconditionally (rules of hooks) even though it only matters in the branch below.
  const trackingReady = useHasFrames();
  // The session clocks, ticked ONCE here and handed to both the timing board and the map's
  // clock chip — two independent tickers would drift half a second apart and show different
  // times side by side. Called unconditionally (rules of hooks); null outside their mode.
  // Held while F1's clock is stopped (a red flag), for qualifying as for practice.
  const segmentClock = useCountdown(s.mode === "quali" ? s.qualifyingRemainingMs : null, s.sessionClockRunning !== false);
  const practiceClock = useCountdown(s.mode === "practice" ? s.sessionRemainingMs : null, s.sessionClockRunning !== false);

  // Whether EITHER a token is available — the owner's (server-known) or a visitor's own
  // (their browser's localStorage) — so the idle state can say "live feed is ready" instead
  // of implying tracking is unavailable when it's really just that nothing's on track yet.
  const [hasVisitorToken, setHasVisitorToken] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setHasVisitorToken(!!getStoredVisitorToken()), 0);
    return () => clearTimeout(id);
  }, []);
  // Only when the OWNER's token covers it and the visitor hasn't added their own — if they
  // have, MyTokenCard below already tells them its status ("active"/expired/issue), and
  // showing this banner too would just repeat the same reassurance twice.
  const showLiveFeedBanner = s.ownerTokenConfigured && !hasVisitorToken;
  // Either token already covers this visitor: the owner's serves everyone, and their own
  // overrides it. Used to keep the idle copy from inviting a token that's already in play.
  const tokenInPlay = s.ownerTokenConfigured || hasVisitorToken;

  if (s.status === "error" || s.status === "idle" || s.status === "loading") {
    // Minimized: nothing is live, so collapse to a slim card explaining what's coming.
    return (
      <div>
        <h3 className="font-display mb-3 text-2xl sm:text-3xl">
          Live <span className="italic text-red">Tracking</span>
        </h3>
        <section className="rounded-lg border border-line bg-panel px-4 py-3">
          <ViewToggle view={view} onChange={changeView} />
          {s.status === "loading" ? (
            <span className="skeleton mt-2 block h-4 w-64" />
          ) : view === "replay" ? (
            <div className="mt-2 pl-5 text-sm">
              {s.replayLiveBlocked ? (
                <>
                  <p className="font-medium text-ink-soft">Replay is unavailable while a session is live.</p>
                  <p className="mt-0.5 text-xs text-muted">It comes back as soon as the session ends.</p>
                </>
              ) : s.archiveLocked ? (
                <>
                  <p className="font-medium text-ink-soft">Replays are unavailable right now.</p>
                  <p className="mt-0.5 text-xs text-muted">
                    F1 now requires an F1 TV login to read its session archive.
                  </p>
                </>
              ) : (
                <p className="font-medium text-ink-soft">No past session is available to replay yet.</p>
              )}
              {/* Also the way out if a picked session turns out to have nothing to play. */}
              {!s.replayLiveBlocked && (
                <div className="mt-3">
                  <ReplaySessionPicker current={replaySession?.path ?? null} onPick={setReplaySession} dark={false} />
                </div>
              )}
            </div>
          ) : (
            <div className="mt-2 pl-5 text-sm">
              {s.scheduledLive ? (
                <>
                  <p className="font-medium text-ink-soft">
                    {s.scheduledLive.location} · {s.scheduledLive.session_name} is happening right now.
                  </p>
                  {/* The board is empty at this point because F1's hub hasn't pushed a driver
                      list yet — /api/f1live only reports "live" once drivers.length > 0, and a
                      published start time leads the feed by a few minutes. A token does NOT
                      change that, so don't imply it will: it only ever adds the map and
                      telemetry. The old copy told everyone to "add your token below" even when
                      one was already configured, pointing at a card MyTokenCard hides in exactly
                      that case — so gate the token sentence on nobody having one. */}
                  <p className="mt-1 text-ink-soft/80">
                    Waiting for F1 to start sending timing for this session — the board appears on
                    its own the moment it does.
                    {!tokenInPlay && (
                      <>
                        {" "}
                        A token adds the driver tracker map and telemetry; everything else works
                        without one.
                      </>
                    )}{" "}
                    Or{" "}
                    <button onClick={() => changeView("replay")} className="font-semibold text-red underline underline-offset-2">
                      see a replay
                    </button>{" "}
                    of the most recent session instead.
                  </p>
                </>
              ) : (
                <>
                  <p className="font-medium text-ink-soft">No live Formula 1 session is currently running.</p>
                  <p className="mt-1 text-ink-soft/80">
                    {/* Say what actually arrives without a token. The old copy listed driver
                        tracking and telemetry alongside everything else, which reads as a promise
                        that all of it appears when a session starts — but those two are the only
                        parts F1 gates. Everything named here works on an anonymous connection. */}
                    When a session starts you&apos;ll get the{" "}
                    <span className="font-medium text-ink-soft">timing board, tyre strategy, sector
                    times and Race Control</span>{" "}
                    live — no token needed. A token adds the driver tracker map and per-car
                    telemetry.{" "}
                    <button onClick={() => changeView("replay")} className="font-semibold text-red underline underline-offset-2">
                      Click here
                    </button>{" "}
                    to see a replay of the most recent session instead.
                  </p>
                </>
              )}
              {showLiveFeedBanner && !s.scheduledLive && (
                <p className="mt-3 rounded-md border border-line bg-white/50 px-3 py-2 text-ink-soft/90">
                  <span className="font-semibold text-ink">Live feed is available</span> — tracking will start
                  automatically the moment an official session goes live, no action needed.
                </p>
              )}
              {/* Wider than the old max-w-md: at 28rem the card's copy wrapped to four cramped
                  lines once it started naming what a token actually unlocks. */}
              <div className="mt-3 max-w-2xl">
                <MyTokenCard tokenIssue={s.tokenIssue} ownerHasToken={s.ownerTokenConfigured} />
              </div>
            </div>
          )}
          <RaceControl ready={false} view={view} replayT0={replayT0} replaySession={replaySession} />
        </section>
      </div>
    );
  }

  const leaderNum = s.order[0];
  // Once eliminated in a prior quali segment (feed's KnockedOut flips true right as the
  // NEXT segment starts), the driver stays on the board — TimingBoard greys the row out and
  // shows an "OUT" chip instead of dropping them entirely. But `s.order` is sorted purely by
  // best lap time, and an eliminated driver's time is frozen from an EARLIER segment — so
  // sorted by raw time alone, "OUT" rows land interleaved among the current segment's danger
  // zone instead of grouped together. Partition instead: still-active drivers first (in their
  // existing order), eliminated drivers pushed to the end (also in their existing order).
  const boardOrder =
    s.mode === "quali" && s.knockedOut
      ? [...s.order.filter((n) => !s.knockedOut!.has(n)), ...s.order.filter((n) => s.knockedOut!.has(n))]
      : s.order;
  const sessionLabel = `${s.session?.location} · ${s.session?.session_name}`;
  const label = s.replay
    ? `Replay · ${sessionLabel}`
    : s.sessionEnded
      ? `${sessionLabel} · final classification`
      : `${sessionLabel} · on track now`;

  // The feed can't carry car positions at all (anonymous hub connection), as opposed to
  // simply not having received any yet — the map would never draw, so don't render one.
  const mapUnavailable = s.mapAvailable === false;
  // Session finished, but still F1's current one — the board is a FINAL classification.
  // Never in replay (that's a past session by definition and already labelled as such).
  const ended = !s.replay && s.sessionEnded === true;
  // "FP1" from "Singapore Grand Prix · Practice 1" — the tag beside a practice session's clock,
  // as "Q1" / "SQ1" is beside qualifying's.
  const practiceTag = /Practice (\d)/i.exec(s.session?.session_name ?? "")?.[1];
  const practiceLabel = practiceTag ? `FP${practiceTag}` : "TIME LEFT";
  // One clock chip, shown on the map and — without a token, where there is no map — on the box
  // that stands in for it.
  const sessionClock =
    s.mode === "quali" && !s.qualifyingSegmentEnded && s.qualifyingPart && segmentClock
      ? { label: `${/sprint/i.test(s.session?.session_name ?? "") ? "SQ" : "Q"}${s.qualifyingPart}`, value: segmentClock }
      : s.mode === "practice" && practiceClock
        ? { label: practiceLabel, value: practiceClock }
        : null;

  return (
    <section>
      <Header live={!s.replay} label={label} ended={ended} updatedAt={s.updatedAt} reconnecting={s.reconnecting} weather={s.weather} />
      <ViewToggle view={view} onChange={changeView} />
      {!s.replay && <MyTokenCard tokenIssue={s.tokenIssue} ownerHasToken={s.ownerTokenConfigured} />}
      {s.replay && s.replayInfo && <ReplayControls info={s.replayInfo} picked={replaySession?.path ?? null} onPick={setReplaySession} />}

      {/* Track map + clean running order side by side */}
      {/* items-stretch (the grid default) lets the shorter column fill the taller one's
          height; the left column then distributes that height between the tracker and the
          tyre card so there's no gap under them — with or without a driver selected. */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Two columns on a wide screen. On a phone they stack, and the left column (map, tyre
            allocation) used to come entirely before the running order — so below lg each column
            dissolves into the grid (`contents`) and `order` puts the board straight after the
            map and any telemetry, with the tyre allocation last. */}
        <div className="contents lg:flex lg:flex-col lg:gap-4">
          {F1_LIVE.driverTrackerDisabled && !s.replay ? (
            <div className="order-1 flex shrink-0 flex-col lg:order-none">
              <span className="eyebrow mb-2 block text-[0.6rem] text-muted">
                Driver <span className="text-red">Tracker</span>
              </span>
              <div className="flex aspect-square w-full items-center justify-center rounded-lg carbon-bg px-6 text-center text-sm text-white/50 ring-1 ring-white/10">
                Temporarily unavailable — F1&apos;s own live position data is having issues
                right now. Timing, tyres, and Race Control are unaffected.
              </div>
            </div>
          ) : mapUnavailable ? (
            /* Everything on this page except the car positions is coming through live — F1
               serves timing/tyres/race control to anyone, but gates Position.z behind a
               token. Say that plainly instead of rendering a map that can never draw. */
            <div className="order-1 flex shrink-0 flex-col lg:order-none">
              <span className="eyebrow mb-2 block text-[0.6rem] text-muted">
                Driver <span className="text-red">Tracker</span>
              </span>
              <div className="relative flex aspect-square w-full flex-col items-center justify-center gap-2 rounded-lg carbon-bg px-6 text-center ring-1 ring-white/10">
                {/* LapCount is NOT one of the token-gated topics (only Position.z and
                    CarData.z are), so the race lap counter is available here too — it just
                    used to be rendered exclusively inside TrackMap, which this placeholder
                    replaces. Same placement/styling as the map's own badge. */}
                {sessionClock && (
                  <span
                    className="tnum absolute right-3 top-3 flex items-center gap-1.5 rounded-md bg-black/60 px-2.5 py-1 font-mono text-[0.65rem] font-bold tracking-wider text-white/85 ring-1 ring-white/15"
                    aria-label="Session clock"
                    title="Time remaining in this session"
                  >
                    <span className="text-white/50">{sessionClock.label}</span>
                    <span className="text-white">{sessionClock.value}</span>
                  </span>
                )}
                {s.mode === "race" && (s.totalLaps ?? 0) > 0 && !s.formationLap && s.sessionStatus !== "Aborted" && (
                  <span
                    className="tnum absolute right-3 top-3 rounded-full bg-black/60 px-2.5 py-1 font-mono text-[0.65rem] font-bold tracking-wider text-white/85"
                    title="Progress through the race — lap X of Y"
                  >
                    LAP {s.currentLap ?? 0}/{s.totalLaps}
                  </span>
                )}
                {/* Same precedence as the map's own tint: a suspended race outranks a
                    formation lap, and both outrank the lap counter. */}
                {s.mode === "race" && s.sessionStatus === "Aborted" && (
                  <span className="absolute right-3 top-3 flex items-center gap-1.5 rounded-full bg-red px-2.5 py-1 text-[0.65rem] font-bold tracking-wider text-white">
                    <span className="live-dot h-1.5 w-1.5 rounded-full bg-white" />
                    RED FLAG
                  </span>
                )}
                {/* No map to tint without a token, so the Safety Car / VSC gets a badge here. */}
                {s.mode === "race" && s.sessionStatus !== "Aborted" && !s.formationLap && ["4", "6", "7"].includes(s.trackStatus ?? "") && (
                  <span
                    className="absolute left-3 top-3 rounded-full px-2.5 py-1 text-[0.65rem] font-bold tracking-wider text-black"
                    style={{ backgroundColor: s.trackStatus === "7" ? "#f5c518" : "#ff8000" }}
                  >
                    {s.trackStatus === "4" ? "SAFETY CAR" : s.trackStatus === "6" ? "VIRTUAL SAFETY CAR" : "VSC ENDING"}
                  </span>
                )}
                {s.mode === "race" && s.sessionStatus !== "Aborted" && s.formationLap && (
                  <span className="absolute right-3 top-3 rounded-full bg-yellow-400/85 px-2.5 py-1 text-[0.65rem] font-bold tracking-wider text-black">
                    FORMATION LAP
                  </span>
                )}
                <p className="text-sm text-white/70">Live driver tracking needs an F1 TV token.</p>
                <p className="text-xs text-white/45">
                  Timing, tyres, and Race Control below are live right now — only the car
                  positions on track are restricted by F1. Add your token below to see them.
                </p>
              </div>
            </div>
          ) : (
            <div className="order-1 flex shrink-0 flex-col lg:order-none">
            <TrackMap
              circuitKey={s.circuitKey}
              drivers={s.drivers}
              leaderNum={leaderNum}
              inPit={s.inPit}
              lapCounts={s.laps}
              retired={s.retired}
              name={s.session?.location}
              trackStatus={s.trackStatus}
              formationLap={s.formationLap}
              startDelayed={s.startDelayed}
              startSuspended={s.startSuspended}
              suspended={s.sessionStatus === "Aborted" || s.startSuspended}
              mode={s.mode}
              laps={s.mode === "race" ? { current: s.currentLap ?? 0, total: s.totalLaps ?? 0 } : undefined}
              clock={sessionClock}
              selectedNum={selected}
              onSelect={setSelected}
            />
            </div>
          )}
          {/* Only where there's live telemetry to show. Without a token CarData is gated, and
              the card collapsed to sector times the timing board already carries in its own
              S1/S2/S3 columns — an near-empty panel restating what's beside it. Selecting a
              driver still highlights their row; there's just no card. */}
          {/* Sectors on this card everywhere but the race: they're how a lap is read in
              qualifying and practice alike, whereas a race is about gaps and strategy — there
              the card is telemetry alone. */}
          {selected != null && !mapUnavailable && (
            <div className="order-2 lg:order-none">
            <TelemetryCard
              num={selected}
              driver={s.drivers.get(selected)}
              onClose={() => setSelected(null)}
              sectors={s.mode !== "race" ? s.sectors?.get(selected) : undefined}
              lapResets={s.lapResets}
              sectorEvents={s.mode !== "race" ? s.sectorEvents : undefined}
            />
            </div>
          )}
          {/* Absorbs the column's spare height, and gives it back when the telemetry card
              appears — so the tracker above keeps a constant size either way. */}
          {(s.mode === "race" || s.mode === "quali") && (
            <div className="order-5 flex min-h-0 flex-1 flex-col lg:order-none">
              <TyreAllocation
                order={s.order}
                drivers={s.drivers}
                positions={s.positions}
                weekendTyresLeft={s.weekendTyresLeft ?? new Map()}
                columns={2}
              />
            </div>
          )}
        </div>
        {/* Right column: the board and the sector analysis that reads off it, stacked. Keeping
            them together means "who is where" and "where each of them is losing it" sit in
            the same column rather than across the page from one another. */}
        <div className="contents lg:flex lg:flex-col lg:gap-4">
        <TimingBoard
          className="order-3 lg:order-none"
          mode={s.mode}
          order={boardOrder}
          drivers={s.drivers}
          positions={s.positions}
          intervals={s.intervals}
          laps={s.laps}
          retired={s.retired}
          inPit={s.inPit}
          sectors={s.sectors}
          qualifyingPart={s.qualifyingPart}
          sprintQuali={/sprint/i.test(s.session?.session_name ?? "")}
          segmentClock={segmentClock}
          practiceClock={practiceClock}
          practiceLabel={practiceTag ? practiceLabel : null}
          qualifyingSegmentEnded={s.qualifyingSegmentEnded}
          nextQualifyingSegmentInMs={s.nextQualifyingSegmentInMs}
          knockedOut={s.knockedOut}
          tookFlag={s.tookFlag}
          fastestLapNum={s.fastestLap?.driver_number ?? null}
          suspended={s.sessionStatus === "Aborted" || s.startSuspended}
          restartAtMs={s.suspendedRestartMs}
          formationLap={s.formationLap}
          startDelayed={s.startDelayed}
          startSuspended={s.startSuspended}
          restartLabel={s.restartLabel}
          trackStatus={s.trackStatus}
          totalLaps={s.totalLaps}
          selectedNum={selected}
          onSelect={setSelected}
        />
          {/* Quali only for now: sector-by-sector deficits are the story of a qualifying lap.
              Race gets the full-width Tyre Tracker below instead. Driven purely by sector
              times, so it behaves the same with or without a token. */}
          {/* Race counterpart of the sector deltas: who is within a second of whom. */}
          {s.mode === "race" && (
            <div className="order-4 lg:order-none">
            <Battles
              drivers={s.drivers}
              result={findBattles({
                order: s.order,
                positions: s.positions,
                intervals: s.intervals,
                inPit: s.inPit,
                retired: s.retired,
                currentLap: s.currentLap,
                trackStatus: s.trackStatus,
                sessionStatus: s.sessionStatus,
                // A delayed start reads the same as the formation lap here: not racing yet.
                formationLap: s.formationLap || s.startDelayed,
              })}
            />
            </div>
          )}
          {s.mode === "quali" && (
            <div className="order-4 lg:order-none">
              <SectorDeltas
                order={s.order}
                drivers={s.drivers}
                positions={s.positions}
                bestSectors={s.bestSectors ?? new Map()}
              />
            </div>
          )}
        </div>
      </div>

      {/* Tyre Tracker — the rich board: gained/lost + gap/int + last + stint bars + fastest lap.
          Race only — practice has no strategy/lap axis, and qualifying gets its own
          Tyre Allocation card instead (segment-scoped, not the race-style stint bar). */}
      {s.mode === "race" && (
        <div className="mt-4">
          <TyreTracker
            order={boardOrder}
            drivers={s.drivers}
            positions={s.positions}
            grids={s.grids}
            intervals={s.intervals}
            laps={s.laps}
            retired={s.retired}
            stints={s.tyreStints ?? new Map()}
            sectors={s.sectors}
            neutralised={
              s.sessionStatus === "Aborted" ||
              ["4", "5", "6", "7"].includes(s.trackStatus ?? "") ||
              !!s.formationLap ||
              !!s.startDelayed ||
              !!s.startSuspended
            }
            totalLaps={s.totalLaps}
            fastestLap={s.fastestLap}
          />
        </div>
      )}

      {/* Races only. In qualifying and practice the board and the map already tell it. */}
      {s.mode === "race" && <AnalysisPanel s={s} />}

      {/* `trackingReady` normally holds Race Control back until the map has frames, so the
          two don't appear out of order. With no map at all there are no frames to wait for —
          gating on them would hide Race Control permanently. */}
      <RaceControl ready={trackingReady || mapUnavailable || ended} view={view} replayT0={replayT0} replaySession={replaySession} />
    </section>
  );
}
