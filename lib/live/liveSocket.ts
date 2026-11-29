/**
 * Socket to F1's official live-timing feed (SignalR Core), authenticated with an F1 TV
 * token. Server-only.
 *
 * Two ways this gets used:
 *  1. The site's own `F1_TV_TOKEN` — ONE persistent, long-lived connection shared by every
 *     visitor (the original design). Holds a continuously-buffered ~3.3 Hz Position.z stream
 *     so the client can play it back on a delay with smooth interpolation.
 *  2. A VISITOR's own token (`liveSocketStateForVisitor`) — an isolated session of its own,
 *     kept open between that visitor's polls so it builds the history synchronized playback
 *     needs, and closed a minute after their last poll (or when the token expires). Never
 *     shares state with the owner's session or with any other token.
 *
 * (Persistent connections need a long-running process — great locally / on a persistent
 * host. On stateless serverless the connection can't persist across invocations anyway, so
 * both paths converge on "reconnect and fetch a fresh window" there.)
 */
import { PRE_START_LIVE_MS, QUALI_DURATION_MS, QUALI_LAST_LAP_GRACE_MS, SPRINT_QUALI_DURATION_MS, WEEKEND_FLIP_MS } from "../sessionWindows";
import "server-only";
import * as signalR from "@microsoft/signalr";
import { compoundOfLap, previousSegmentBest } from "../bestLapTyre";
import WsImpl from "ws";
import zlib from "zlib";
import { createHash } from "crypto";
import { DRY_COMPOUNDS, flatSessions, parseLapTime, weekendTyresLeftForMeeting, WEEKEND_ALLOCATION } from "../archive/archiveParser";
import { decodeTokenExpiry, looksLikeJwt } from "../tokenExpiry";
import { getNextRace, weekendSessions, withinFeedWindow } from "../jolpica";

const g = globalThis as unknown as { WebSocket?: unknown };
if (typeof g.WebSocket === "undefined") g.WebSocket = WsImpl;

const HUB = "https://livetiming.formula1.com/signalrcore";
const TOPICS = ["DriverList", "TimingData", "TimingAppData", "TimingStats", "Position.z", "SessionInfo", "SessionStatus", "ChampionshipPrediction", "RaceControlMessages", "TrackStatus", "LapCount", "CarData.z", "SessionData", "ExtrapolatedClock", "WeatherData"];
const ENDED = new Set(["finished", "finalised", "ends"]);
/** Without word from Race Control, how long past the scheduled start before a session counts
 *  as late. Race Control can stay quiet through a real delay (Melbourne FP3 2026: nothing until
 *  17 minutes past), and the formation lap takes a few seconds to appear in the feed. */
const START_DELAY_GRACE_MS = 2 * 60_000;
/** Race Control announcing a late start. See `startDelayAnnounced`. */
const START_DELAY_WORDS =
  /DELAYED START|START OF .*WILL BE DELAYED|\b(?:SESSION|RACE|SPRINT|QUALIFYING|SPRINT QUALIFYING|FORMATION LAP|Q1|SQ1) WILL START AT \d{1,2}:\d{2}/i;

/** How long a snapshot refresh may take before the connection is presumed dead. */
const REFRESH_TIMEOUT_MS = 4000;
const BUFFER_MS = 45_000; // keep ~45s of position frames (covers a 20s playback delay)
// How far past the map's instant each poll says what's coming: a poll interval, with margin.
const BOARD_AHEAD_MS = 4_500;
/**
 * Position history a poll may receive: the map's 20 s playback delay (TrackMap DELAY_MS) plus
 * margin. Only the FIRST poll gets all of it — later ones ask for just what's newer (`since`).
 * It used to be the last 150 frames, written when that was ~45 s; F1 now sends ~22 frames a
 * second, so 150 was 6.7 s. The map anchors 20 s behind the newest frame, found no data there,
 * and held every car still for ~10 s after the page opened (Austin quali 2026, phone and desktop).
 */
const FIRST_POLL_FRAMES_MS = 26_000;
// Sprint Qualifying (SQ1/SQ2/SQ3) runs shorter segments than a Saturday qualifying — the
// whole session is ~44 min end-to-end where a normal quali is ~60. Both arrive with
// Type "Qualifying", so they're only distinguishable by name.
function qualiSegmentMs(part: number, sessionName?: string): number {
  const sprint = /sprint/i.test(sessionName ?? "");
  return (sprint ? SPRINT_QUALI_DURATION_MS : QUALI_DURATION_MS)[part] ?? 0;
}
// Gap between the end of one segment and the green light of the next. Measured off F1's own
// StatusSeries at Zandvoort SQ: SQ1 Finished 14:42:00 -> SQ2 Started 14:49:00, and SQ2
// Finished 14:59:00 -> SQ3 Started 15:06:00 — 7 min both times. A Saturday qualifying's
// breaks aren't measured yet, so it uses the same value until one is observed. This is only
// ever used to COUNT DOWN to the next segment; the moment F1 actually starts it, the real
// segment clock takes over, so an inaccurate estimate self-corrects rather than persisting.
const QUALI_BREAK_MS = 7 * 60_000;
const QUALI_LAST_PART = 3;
/** Longest break between qualifying segments worth learning from; anything longer was stretched. */
const MAX_LEARNED_BREAK_MS = 10 * 60_000;
// Grace after a CONFIRMED end — F1's own "Finished"/ArchiveStatus, not a schedule guess. That
// is why it is far tighter than POST_END_LIVE_MS in sessionWindows.ts: there is nothing to absorb
// here, the session is known to be over. The two are different quantities, not a disagreement.
const LIVE_GRACE_MS = 120_000;
// How long the FINAL classification stays on the Driver Live Tracker after a session ends,
// measured from F1's OWN "Finished" timestamp. Then the tracker goes idle. The result isn't
// lost when this lapses — the hero results ticker keeps it for 24h, which is the right home
// for "what happened earlier"; the live tracker is for what's happening now.
const SHOW_FINISHED_MAX_MS = 2 * 60_000;
/**
 * When the socket to F1 may be OPENED, as a window around each scheduled session.
 *
 * Named for what it gates — socket lifetime — not for anything about a race. An earlier name,
 * CONNECT_AFTER_MS, sat next to three genuine race durations (2 h typical, 3 h FIA maximum,
 * 6 h next-race rollover) and read like a fourth. It is not one: a race is over long before
 * this window closes.
 *
 * The socket keeps a WebSocket to livetiming.formula1.com; establishing one costs negotiate +
 * handshake + Subscribe + snapshot, which is the single largest cost of a cold serverless
 * render. For most of the calendar — every day between race weekends — it can only report
 * "nothing is live", something the weekend schedule already knows without any socket.
 *
 * BOTH are short, because nothing needs the socket outside them. Measured against the Dutch GP
 * archive, the classification is byte-identical from lap 70 through the end of the session — it
 * stops changing AT the flag. An open socket afterwards fetches nothing new.
 *
 * It used to be held for 8 h purely because a serverless cold start has no memory of the race
 * and had to re-read those same unchanged values to fill the results ticker and the computed
 * championship points. lib/store/roundResults.ts keeps the final classification instead, so
 * that reason is gone and the socket closes 5 min after the flag.
 *
 * Whether a session is LIVE is a different question entirely, answered by liveNow() and the
 * windows in sessionWindows.ts — nothing here keeps a finished session on screen.
 */
const SOCKET_OPEN_BEFORE_MS = 5 * 60_000;
const SOCKET_OPEN_AFTER_MS = 5 * 60_000;
/** Memoised so the gate itself never costs a request per socket call. */
let feedWindow: { at: number; open: boolean } | null = null;

async function feedWindowOpen(): Promise<boolean> {
  if (feedWindow && Date.now() - feedWindow.at < 300_000) return feedWindow.open;

  // Two independent schedules, then fail open. They come from different providers, so an
  // outage at one does not decide whether the site has live timing.
  //
  //  1. Jolpica — start times plus an assumed duration per session type.
  //  2. F1's own Index.json — carries a real StartDate AND EndDate per session, so it needs no
  //     assumption at all. Second only because it is the same host as the socket itself: if F1
  //     is unreachable, the socket was not going to connect either way.
  //  3. Neither answered — OPEN. A schedule we could not fetch must never be the reason a live
  //     session looks dead; the worst case is one socket that reports nothing.
  let open: boolean | null = null;
  try {
    const race = await getNextRace();
    if (race) open = withinFeedWindow(race, SOCKET_OPEN_BEFORE_MS, SOCKET_OPEN_AFTER_MS);
  } catch {
    // fall through to F1's own index
  }
  if (open === null) {
    try {
      const now = Date.now();
      // Only a YES counts from the index. It lists a session once F1 publishes that session's
      // feed, which can be well after it starts (the Qatar race was still missing 40 minutes
      // in), and an index F1 refuses comes back empty rather than as an error. Its silence is
      // "no answer", so it falls through to OPEN below; read as "nothing on", it kept the
      // socket shut through the Qatar race on a machine Jolpica was refusing (403).
      const sessions = await flatSessions();
      if (sessions.some((s) => now >= s.startMs - SOCKET_OPEN_BEFORE_MS && now <= s.endMs + SOCKET_OPEN_AFTER_MS)) {
        open = true;
      }
    } catch {
      open = null;
    }
  }
  if (open === null) return true;

  feedWindow = { at: Date.now(), open };
  return open;
}


// A visitor's first poll waits this long after connecting, so a few incremental position/
// telemetry updates land beyond the initial snapshot. Later polls reuse their open session.
const VISITOR_COLLECT_MS = 2_500;
// Open visitor sessions per server instance (one per token; see liveSocketStateForVisitor).
const MAX_CONCURRENT_VISITOR_CONNECTIONS = 20;
// How long to wait after a failed connect before trying again. Long enough to stop four
// polling routes hammering the hub when nothing is live, short enough that a session
// starting is picked up promptly.
const CONNECT_RETRY_COOLDOWN_MS = 20_000;

type Dict = Record<string, unknown>;
interface RawDriver {
  RacingNumber?: string;
  Tla?: string;
  FullName?: string;
  TeamName?: string;
  TeamColour?: string;
}
export interface PosFrame {
  t: number; // epoch ms
  c: Record<string, [number, number]>; // driver_number → [x, y]
}
interface RcMessage {
  Utc?: string;
  Category?: string;
  Message?: string;
  Flag?: string;
  Scope?: string;
  Sector?: number;
  Status?: string;
  Mode?: string;
  /** When it was issued, on the map's clock — lets the page reveal it as the map gets there. */
  t?: number;
  RacingNumber?: string;
  Lap?: number;
}
export interface TelFrame {
  t: number; // epoch ms (sample's own Utc)
  c: Record<string, [number, number, number, number]>; // num → [rpm, speed, gear, throttle]
}
type SessionInfo = {
  Key?: number;
  Type?: string;
  Name?: string;
  StartDate?: string;
  EndDate?: string;
  GmtOffset?: string;
  Path?: string;
  ArchiveStatus?: { Status?: string };
  Meeting?: { Name?: string; Number?: number; Location?: string; Circuit?: { ShortName?: string; Key?: number } };
};
type Championship = {
  Drivers?: Record<string, { PredictedPoints?: number }>;
  Teams?: Record<string, { TeamName?: string; PredictedPoints?: number }>;
};

/* ------------------------------- derivation types -------------------------------- */
export interface F1LiveDriver {
  driver_number: number;
  name_acronym: string;
  team_colour: string;
  team_name: string;
  full_name: string;
}
export interface SectorTime {
  value: string; // e.g. "31.490" — empty while the sector is still being run
  overallFastest: boolean; // purple: fastest anyone has gone in this sector
  personalFastest: boolean; // green: this driver's own best
  segments: number[]; // raw mini-sector Status codes (see MINI_SECTOR docs in the UI)
}
export interface SpeedTrap {
  value: string;
  overallFastest: boolean;
  personalFastest: boolean;
}
export interface F1LiveRow {
  driver_number: number;
  position: number;
  gap_to_leader: string;
  interval: string;
  best: number | null;
  last: number | null;
  laps: number;
  compound: string;
  tyre_laps: number;
  in_pit: boolean;
  /** Compound the best lap was set on (SOFT, MEDIUM, …), or null before one is set. */
  best_compound: string | null;
  /** Qualifying: an earlier segment's best, while this segment has none yet. */
  prev_best?: number | null;
  prev_best_compound?: string | null;
  retired: boolean; // crashed / DNF (feed Retired or Stopped)
  knocked_out: boolean; // eliminated in a prior quali segment (feed KnockedOut)
  took_flag: boolean; // crossed the line after the chequered flag (practice/quali; feed line Status bit 1024)
  grid: number; // starting grid position (0 = unknown) — for gained/lost indicator
  stints: { compound: string; laps: number; age: number; isNew: boolean; segment: number | null }[]; // full tyre history (strategy bar)
  weekendTyresLeft: { compound: string; left: number }[]; // fresh sets left vs. the weekend allocation
  sectors: SectorTime[]; // S1/S2/S3 with F1's own purple/green flags
  bestSectors: (number | null)[]; // best S1/S2/S3 of the session, seconds
  speeds: Record<string, SpeedTrap>; // I1 / I2 / FL / ST speed traps
}
/** One moment's changes to the board, due at `t` on the map's clock (see changesAhead). */
export interface BoardChange {
  t: number;
  rows?: Record<number, Partial<F1LiveRow>>;
  order?: number[];
  currentLap?: number;
  trackStatus?: string | null;
  sessionStatus?: string | null;
  fastestLap?: FastestLap | null;
}
export interface FastestLap {
  driver_number: number;
  tla: string;
  time: string; // e.g. "1:33.562"
  lap: number;
}
export interface F1LiveState {
  mode: "race" | "quali" | "practice";
  session: { location: string; session_name: string };
  circuitKey?: number;
  drivers: F1LiveDriver[];
  order: number[];
  rows: Record<number, F1LiveRow>;
  frames: PosFrame[]; // recent window for smooth client playback
  totalLaps: number; // race distance (0 outside a race) — strategy bar axis
  currentLap: number;
  fastestLap: FastestLap | null;
  /** F1 SessionStatus: "Started" | "Aborted" (red flag) | "Inactive" | "Finished" | "Ends". */
  sessionStatus: string | null;
  /** When race control has announced a restart ("RACE WILL RESUME AT 15:33"), that instant as
   *  epoch ms. Null if no restart has been announced since the session was suspended. */
  suspendedRestartMs: number | null;
  /** What the announced time is for, from Race Control's wording: "FORMATION LAP", "RESUMES"… */
  restartLabel?: string | null;
  trackStatus: string | null; // TrackStatus code (1 clear, 2 yellow, 4 SC, 5 red, 6 VSC, 7 VSC ending)
  telFrames: TelFrame[]; // recent timestamped telemetry window (client plays back at the map's clock)
  qualifyingPart: number | null; // 1=Q1, 2=Q2, 3=Q3 (quali sessions only)
  qualifyingRemainingMs: number | null; // live countdown in the current segment
  /** Ms left in the session itself (not a qualifying segment), or null when unknown.
   *  Practice has no lap count and no segments, so without this its board had no clock at
   *  all — the one thing you actually want to know during a practice hour. */
  sessionRemainingMs: number | null;
  /** Whether F1's session clock is counting down right now; false while it is held. */
  sessionClockRunning: boolean | null;
  /** Current segment's clock has run out and the next one hasn't gone green yet. */
  qualifyingSegmentEnded: boolean;
  /** Estimated ms until the NEXT segment starts, during that break. Null on the last
   *  segment, or once the estimate has elapsed and we're just waiting on F1. */
  nextQualifyingSegmentInMs: number | null;
  formationLap: boolean; // race hasn't gone green yet (SessionData StatusSeries "Started")
  /** Past the race's scheduled start, but it hasn't started and the field isn't moving yet. */
  startDelayed?: boolean;
  /** Race Control suspended the starting procedure (red flag before lights out). */
  startSuspended?: boolean;
  /**
   * Whether car POSITIONS can be served at all. True on any token-backed connection; false
   * on an anonymous one — F1 gates Position.z/CarData.z behind a token while serving the
   * timing topics to anyone. Lets the UI distinguish "no frames have arrived yet" from
   * "frames will never arrive", and show an honest placeholder instead of a dead map.
   */
  mapAvailable: boolean;
  /** Session is over, but this is still F1's current session — the board is showing a FINAL
   *  classification rather than a live one. */
  sessionEnded: boolean;
  /** Mini-sector transitions the car dots haven't reached yet (the map plays ~20s behind). */
  segmentEvents?: { t: number; n: number; s: number; i: number; c: number }[];
  /** Line crossings ahead of the dots, so the card can blank on time rather than on the
   *  next poll. */
  lapResets?: { t: number; n: number }[];
  /** Upcoming sector-display changes (a time landing, the lap clearing) on the map's clock. */
  sectorEvents?: { t: number; n: number; s: SectorTime[] }[];
  /** Board changes due before the next poll, for the page to apply as the map reaches them. */
  ahead?: BoardChange[];
  /** Air and track temperature (°C) and whether it's raining. */
  weather?: { air: number; track: number; rain: boolean } | null;
  sectorsSynced?: boolean;
}
export interface SessionResult {
  session_name: string;
  mode: "race" | "quali" | "practice";
  complete: boolean;
  /** Genuinely running right now — the SAME test the hero countdown uses, so the ticker can
   *  never claim LIVE while the countdown is still ticking. `complete` can't stand in for
   *  this: a session that hasn't STARTED is also "not complete". */
  live: boolean;
  endedAtMs?: number; // when the session ended — client hides the bar 24h later
  top: { pos: number; tla: string; team_colour: string; best: number | null; gap: string }[];
}
export type VisitorSocketResult =
  | { status: "ok"; state: F1LiveState }
  | { status: "invalid_token" }
  | { status: "no_session" }
  | { status: "too_many" };

/* --------------------------- pure helpers (no session state) --------------------------- */
/** True for {"0":…,"3":…} — F1's shorthand for "these indices of an array changed". */
function isIndexPatch(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v as Record<string, unknown>);
  return keys.length > 0 && keys.every((k) => /^\d+$/.test(k));
}

function deepMerge(target: Dict, src: Dict) {
  for (const [k, v] of Object.entries(src)) {
    const cur = target[k];
    // See the matching guard in archiveParser.ts: an index-keyed patch against a stored array must
    // merge by index instead of replacing the array with just the changed member.
    if (Array.isArray(cur) && isIndexPatch(v)) {
      for (const [ik, iv] of Object.entries(v)) {
        const i = Number(ik);
        const slot = (cur as unknown[])[i];
        if (iv && typeof iv === "object" && !Array.isArray(iv) && slot && typeof slot === "object" && !Array.isArray(slot)) {
          deepMerge(slot as Dict, iv as Dict);
        } else {
          (cur as unknown[])[i] = iv;
        }
      }
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur)) {
      deepMerge(cur as Dict, v as Dict);
    } else {
      target[k] = v;
    }
  }
}

function decodeZ(payload: string): { Position?: { Timestamp: string; Entries: Record<string, { X: number; Y: number }> }[] } {
  return JSON.parse(zlib.inflateRawSync(Buffer.from(payload, "base64")).toString("utf8"));
}

function offsetMs(gmt?: string): number {
  const m = gmt?.match(/(-?\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return 0;
  const sign = m[1].startsWith("-") ? -1 : 1;
  return sign * (Math.abs(+m[1]) * 3600 + +m[2] * 60 + +m[3]) * 1000;
}

/** F1 sends repeated structures as arrays in the Subscribe snapshot but as index-keyed
 *  objects in incremental deltas ({"0":{...},"2":{...}}), and deepMerge preserves whichever
 *  arrived. `allStints` already deals with this for tyre stints; sectors/segments need the
 *  same treatment or `.map` throws on a live delta and the whole route 500s. */
function asList<T>(v: unknown, minLength = 0): (T | undefined)[] {
  const pad = (a: (T | undefined)[]) => {
    // A sparse array serializes its holes as `null`, which then blows up any consumer doing
    // `x.foo` on the client. Materialize every slot up to minLength so the wire format is
    // always dense.
    for (let i = 0; i < Math.max(minLength, a.length); i++) if (!(i in a)) a[i] = undefined;
    return a;
  };
  if (Array.isArray(v)) return pad([...(v as T[])]);
  if (v && typeof v === "object") {
    // Place each entry at ITS OWN numeric key, not in encounter order. A delta often carries
    // just the one member that changed ({"1": {...}} = sector 2 only); compacting that into a
    // dense array moved sector 2's data to index 0, so S1 displayed S2's time (seen live:
    // ANT showing 28.294 for both S1 and S2). Gaps stay undefined and fall back to the
    // remembered value for that slot.
    const out: (T | undefined)[] = [];
    for (const k of Object.keys(v as Record<string, T>)) {
      const i = Number(k);
      if (!Number.isNaN(i) && i >= 0 && i < 64) out[i] = (v as Record<string, T>)[k];
    }
    return pad(out);
  }
  return pad([]);
}

function modeOf(type?: string): F1LiveState["mode"] {
  const t = (type ?? "").toLowerCase();
  if (t.includes("qual")) return "quali";
  if (t.includes("practice")) return "practice";
  return "race";
}

/**
 * Tyre-age (TimingAppData) and lap-count (TimingData) are two independently-updating feed
 * topics — around Safety Car / Red Flag periods they can drift a few laps out of sync, so a
 * driver's stint widths can sum to MORE than their actual completed laps (bars overshooting
 * the shared lap axis / not lining up between drivers). Clamp the total to the driver's real
 * lap count, trimming the CURRENT (most recent) stint first since it's the one still live.
 */
function clampStintsToLaps<T extends { laps: number }>(stints: T[], totalLaps: number, inPit = false): T[] {
  if (!stints.length) return stints;
  const diff = stints.reduce((a, s) => a + s.laps, 0) - totalLaps;
  if (diff > 0) {
    const out = stints.map((s) => ({ ...s }));
    let remaining = diff;
    for (let i = out.length - 1; i >= 0 && remaining > 0; i--) {
      const cut = Math.min(out[i].laps, remaining);
      out[i].laps -= cut;
      remaining -= cut;
    }
    return out;
  }
  // Stint length comes from TimingAppData while the lap time comes from TimingData, and F1
  // publishes those independently — measured 1.0s to 5.0s apart at Zandvoort. That gap made
  // the Tyre Tracker's bar visibly lag its own Last column by a beat every single lap. The
  // driver's own lap count (TimingData, the SAME topic as the lap time) is the more current of
  // the two, so credit the running stint with the lap immediately rather than waiting.
  //
  // Bounded to a single lap, and skipped in the pit lane: that is exactly when the in-lap
  // belongs to the tyre coming OFF while F1 has already opened the next stint, so guessing
  // would put the lap on the wrong tyre. There, F1's own data wins.
  if (diff === -1 && !inPit) {
    const out = stints.map((s) => ({ ...s }));
    out[out.length - 1].laps += 1;
    return out;
  }
  return stints;
}

/**
 * Everything below is ONE session's worth of connection + state + derivation, in a factory
 * so it can be instantiated either once (the owner's persistent singleton, below) or fresh
 * per visitor request (`liveSocketStateForVisitor`) with zero shared state between instances.
 */
function createLiveSocketSession(opts: { allowAnonymous?: boolean; token?: string } = {}) {
  let conn: signalR.HubConnection | null = null;
  let starting: Promise<void> | null = null;
  let lastRefresh = 0;
  /** The visitor token this connection was opened with (undefined: the site's own). */
  let connToken: string | undefined;
  // True once connected WITHOUT any token (see ensureConnection). Everything the map needs
  // is missing in that mode, so callers must be able to tell "no cars to show" apart from
  // "not allowed to see the cars".
  let anonymous = false;
  // When F1 drops an idle connection, the next request used to immediately open a brand-new
  // one. With four routes polling that produced continuous churn — one dev log showed 112
  // connects against 66 failed transport starts — and a wall of SignalR errors every few
  // seconds. Wait a little before trying again; a live session connects first time and never
  // reaches this.
  let lastConnectFailAt = 0;

  let timing: Record<string, Dict> = {};
  let app: Record<string, Dict> = {};
  /** F1's TimingStats per driver — its own session-best sectors (BestSectors), which survive a
   *  fresh connection where bestSectorOf only knows the laps this process happened to see. */
  let stats: Record<string, Dict> = {};
  let drivers: Record<string, RawDriver> = {};
  // What the app treats as the session: the hub's SessionInfo, or a corrected copy when it
  // describes a different session from the one running (see relabel).
  let sessionInfo: SessionInfo | null = null;
  // SessionInfo exactly as F1 sent it.
  let hubSessionInfo: SessionInfo | null = null;
  // The weekend schedule's name for a relabelled session, keyed by the start it was matched to.
  let scheduledLabel: { started: number; name: string; type: string } | null = null;
  let scheduleLookupFor: number | null = null;
  let sessionStatus: { Status?: string } | null = null;
  let frameBuffer: PosFrame[] = [];
  const recentFrames = () => {
    const from = (frameBuffer.at(-1)?.t ?? 0) - FIRST_POLL_FRAMES_MS;
    let i = frameBuffer.length;
    while (i > 0 && frameBuffer[i - 1].t >= from) i--;
    return frameBuffer.slice(i);
  };
  // Live championship projection — PERSISTS across sessions (not reset by resetOnNewSession),
  // so post-race points survive after the feed clears the topic, until Jolpica catches up.
  let championship: Championship | null = null;
  // Per-event race control messages (keyed by index) + track status — reset per session.
  let raceControl: Record<string, RcMessage> = {};
  let trackStatus: { Status?: string; Message?: string } | null = null;
  // Each TrackStatus change on F1's own clock (the feed's stamp — the clock the car positions
  // are on), so Race Control can show the flag at the instant the map is drawing.
  let trackStatusLog: { t: number; status: string | null }[] = [];
  let weather: { air: number; track: number; rain: boolean } | null = null;
  // Race lap counter (races only) — drives the tyre-strategy bar's lap axis.
  let lapCount: { CurrentLap?: number; TotalLaps?: number } | null = null;
  // Which qualifying segment is live (1=Q1, 2=Q2, 3=Q3) — from SessionData's QualifyingPart.
  let qualifyingPart: number | null = null;
  // FULL history of when each segment began (epoch ms) — powers the live countdown AND lets
  // each tyre stint be attributed to the segment it started in (stintFirstSeenAt below).
  let qualifyingPartHistory: { startMs: number; part: number }[] = [];
  // driver num -> stint index -> epoch ms it was FIRST seen, so a stint can be matched to the
  // qualifyingPartHistory entry active at that moment (which Q1/Q2/Q3 it began in).
  let stintFirstSeenAt: Record<string, Record<string, number>> = {};
  // SessionData's StatusSeries carries SessionStatus:"Started" — F1's own explicit race-start
  // signal (same one the free-feed replay path anchors formation-lap detection to).
  let sessionStartedTs: number | null = null;
  /** When the field was first seen moving as a pack before the green light — the formation lap
   *  has begun. Latched until the race starts, so the pause on the grid before lights out does
   *  not flip it back. */
  let formationSeenAt: number | null = null;
  // The LATEST SessionStatus:"Started", as opposed to the first. A qualifying session emits
  // one per segment (measured at Zandvoort SQ: Started 14:30:00 → Finished 14:42:00 for SQ1,
  // then another pair for SQ2), so this is what marks the current segment actually going
  // green. `sessionStartedTs` deliberately stays pinned to the first one — that's lights-out
  // for formation-lap detection, a different question.
  let segmentStartedTs: number | null = null;
  // F1's own timestamp for the chequered flag / session end (StatusSeries "Finished"). Unlike
  // endedAt / raceLapsCompleteAt this is the REAL instant, not when this process happened to
  // notice — so "how long ago did it end" survives a fresh connection or a serverless restart.
  let sessionFinishedTs: number | null = null;
  // Ordered SessionStatus transitions with F1's own timestamps ("Started"/"Finished"/...).
  // Qualifying emits a Started+Finished pair PER SEGMENT, so this is what lets the segment
  // clock use real boundaries instead of assumed durations, and lets the inter-segment break
  // be MEASURED from this very session rather than assumed.
  let statusHistory: { ts: number; status: string }[] = [];
  let sessionClock: { remainingMs: number; running: boolean; atMs: number } | null = null;
  /**
   * Timestamped history of each driver's sector/mini-sector state.
   *
   * The map deliberately renders ~20s behind the freshest position frame so the dots can be
   * interpolated smoothly, and the client sends that playback instant back as `asOf`. The
   * free-feed path already honours it (getF1LiveState's `infoUptoMs`), but the socket was
   * always answering with live "now" — so in the token environment the sectors and
   * mini-sector bars ran ~20s AHEAD of the car they belong to, which is exactly the
   * "sectors and driver tracker aren't in sync" symptom. Keeping a short history lets the
   * socket answer for the same instant the dots are showing.
   */
  let sectorLog: Record<string, { t: number; s: SectorTime[] }[]> = {};
  /** Rolling snapshots of the RUNNING ORDER only, so it can be served at the map's playback
   *  clock. Sectors have their own per-driver log (sectorLog); tyre stints stay live. */
  let orderHistory: {
    t: number;
    order: number[];
    currentLap: number;
    trackStatus: string | null;
    sessionStatus: string | null;
    fastestLap: FastestLap | null;
    by: Record<number, F1LiveRow>;
  }[] = [];
  // The session and qualifying clocks as they stood at each poll, so they too can be served at
  // the map's instant — the feed's own clock reads ~20 s ahead of the cars.
  let clockHistory: {
    t: number;
    remainingMs: number | null; // qualifying segment
    segmentEnded: boolean;
    nextInMs: number | null;
    part: number | null;
    sessionRemainingMs: number | null;
  }[] = [];
  let lastFeedSnapshot = 0;
  /**
   * Which lap a sector time belongs to. F1 keeps a sector's Value across the start/finish
   * line and only overwrites it when that sector is next completed, so between the final
   * mini-sector being reached and the new time being written the sector looks finished while
   * still holding LAST lap's number. Recording when each Value was written, and when the
   * driver's mini-sectors were last blanked, is what tells the two apart. The static feed
   * derives this by re-walking its delta history; live has to record it as updates land.
   */
  let valueSetAt: Record<string, number[]> = {};
  /** Best S1/S2/S3 each driver has managed this session, in seconds. Live sector values only
   *  describe the current lap, so the "where is the lap being lost" comparison needs this. */
  let bestSectorOf: Record<string, (number | null)[]> = {};
  let lapResetAt: Record<string, number> = {};
  /** Newest F1 stamp on a TimingData message — where an unstamped snapshot is placed. */
  let lastTimingStamp: number | null = null;
  /** Mini-sector transitions and line crossings, timestamped, for the window the car dots
   *  haven't rendered yet (the map plays ~20s behind). Lets the client light a segment and
   *  blank the card at the moment the dot arrives instead of on the next poll. */
  let segmentEvents: { t: number; n: number; s: number; i: number; c: number }[] = [];
  let lapResets: { t: number; n: number }[] = [];
  // When the race's own LapCount first reached TotalLaps (the chequered flag, from real lap
  // data — not a schedule guess). SessionStatus/ArchiveStatus can lag well behind the actual
  // flag (podium/post-race coverage keeps the session "Started" for a while) — this is a more
  // direct signal for "is the race actually over" than waiting on those.
  let raceLapsCompleteAt: number | null = null;
  // Rolling buffer of timestamped car telemetry (CarData.z channels: 0=RPM 2=Speed 3=Gear
  // 4=Throttle) — ~4Hz per-sample Utc, played back by the client on the same delayed clock
  // as the position dots so the card matches the car on screen and updates continuously.
  let telBuffer: TelFrame[] = [];
  // When the current session first ended (epoch ms) — powers the live-tracking grace and
  // the hero's "race ended → flip to next weekend" timing. Only set if we actually SAW the
  // session live (so connecting long after a race can't fake a fresh "just ended"). Reset per session.
  let endedAt: number | null = null;
  let sawLive = false;

  function resetOnNewSession(info: NonNullable<typeof sessionInfo>) {
    if (sessionInfo?.Key && info?.Key && info.Key !== sessionInfo.Key) {
      timing = {};
      app = {};
      stats = {};
      drivers = {};
      frameBuffer = [];
      sessionStatus = null;
      raceControl = {};
      trackStatus = null;
      trackStatusLog = [];
      weather = null;
      lapCount = null;
      qualifyingPart = null;
      qualifyingPartHistory = [];
      stintFirstSeenAt = {};
      sessionStartedTs = null;
      formationSeenAt = null;
      segmentStartedTs = null;
      sessionFinishedTs = null;
      statusHistory = [];
      sessionClock = null;
      sectorLog = {};
      orderHistory = [];
      clockHistory = [];
      valueSetAt = {};
      bestSectorOf = {};
      lapResetAt = {};
      lastTimingStamp = null;
      segmentEvents = [];
      lapResets = [];
      raceLapsCompleteAt = null;
      telBuffer = [];
      endedAt = null;
      sawLive = false;
      scheduledLabel = null;
      scheduleLookupFor = null;
    }
    hubSessionInfo = info;
    relabel();
  }

  /**
   * F1's hub can carry one session under ANOTHER session's SessionInfo. Mexico City FP3 2026
   * ran with SessionInfo saying "Race" — the next afternoon's start, path and key — while
   * everything else was FP3: SessionStatus "Started" at 17:32Z, a 60-minute clock, FP3's Race
   * Control messages and timing. Taken as given, that was a race that hadn't started: the app
   * sat idle through a running session (locally and in production), and at FP3's flag it would
   * have read "the Grand Prix is over" — stored FP3's order as the race result and flipped the
   * hero to the next round.
   *
   * So when F1's own StatusSeries has a session starting hours before SessionInfo's start, and
   * that session is running or has just finished, SessionInfo is describing the wrong one. The
   * start then is the real one, the type comes from the data (a qualifying segment, a lap count,
   * else practice) and the name from the weekend's schedule — the session scheduled nearest that
   * start. Meeting, path and key stay as F1 sent them.
   */
  function relabel() {
    const hub = hubSessionInfo;
    sessionInfo = hub;
    if (!hub?.StartDate || sessionStartedTs == null) return;
    const off = offsetMs(hub.GmtOffset);
    const labelledStart = Date.parse(hub.StartDate + "Z") - off;
    const started = sessionStartedTs;
    const status = (sessionStatus?.Status ?? "").toLowerCase();
    const running = status === "started" || status === "aborted";
    const justFinished = sessionFinishedTs != null && sessionFinishedTs > started;
    const mislabelled = labelledStart - started > 2 * 3600_000 && Date.now() - started < 4 * 3600_000 && (running || justFinished);
    if (!mislabelled) return;
    const named = scheduledLabel?.started === started ? scheduledLabel : null;
    const type = named?.type ?? ((qualifyingPart ?? 0) > 0 ? "Qualifying" : lapCount?.TotalLaps ? "Race" : "Practice");
    sessionInfo = { ...hub, Name: named?.name ?? type, Type: type, StartDate: new Date(started + off).toISOString().slice(0, 19), EndDate: undefined };
    if (!named && scheduleLookupFor !== started) void nameFromSchedule(started);
  }

  async function nameFromSchedule(started: number) {
    scheduleLookupFor = started;
    try {
      const race = await getNextRace();
      let best: { label: string; off: number } | null = null;
      for (const w of race ? weekendSessions(race) : []) {
        const d = Math.abs(Date.parse(w.iso) - started);
        if (!best || d < best.off) best = { label: w.label, off: d };
      }
      // Within the window a delayed start could plausibly move it; otherwise keep the type.
      if (!best || best.off > 45 * 60_000) return;
      const type = best.label.includes("Practice") ? "Practice" : best.label.includes("Qualifying") ? "Qualifying" : "Race";
      scheduledLabel = { started, name: best.label, type };
      relabel();
    } catch {}
  }

  function pushFrames(payload: string) {
    try {
      for (const f of decodeZ(payload).Position ?? []) {
        const t = Date.parse(f.Timestamp);
        if (!Number.isFinite(t)) continue;
        const c: Record<string, [number, number]> = {};
        for (const [n, p] of Object.entries(f.Entries)) if (p.X || p.Y) c[n] = [p.X, p.Y];
        if (Object.keys(c).length) frameBuffer.push({ t, c });
      }
      frameBuffer.sort((a, b) => a.t - b.t);
      const cutoff = (frameBuffer.at(-1)?.t ?? 0) - BUFFER_MS;
      if (frameBuffer.length > 40) frameBuffer = frameBuffer.filter((f) => f.t >= cutoff);
    } catch {}
  }

  function applyCarData(payload: string) {
    try {
      const dec = JSON.parse(zlib.inflateRawSync(Buffer.from(payload, "base64")).toString("utf8")) as {
        Entries?: { Utc?: string; Cars?: Record<string, { Channels?: Record<string, number> }> }[];
      };
      let lastT = telBuffer.at(-1)?.t ?? 0;
      for (const e of dec.Entries ?? []) {
        const t = e.Utc ? Date.parse(e.Utc) : NaN;
        if (!Number.isFinite(t) || t <= lastT || !e.Cars) continue; // re-Subscribe snapshots overlap
        const c: TelFrame["c"] = {};
        for (const [num, car] of Object.entries(e.Cars)) {
          const ch = car.Channels;
          // Throttle/brake arrive as 104 when a car has NO live telemetry (measured on every
          // stationary car in the pits, alongside rpm/speed/gear all 0, while a car actually
          // running reports a real 0-100). Clamping that to 100 made a parked car read
          // "THROTTLE 100%". Anything above 100 is the no-data sentinel, not a reading.
          const thr = ch?.["4"] ?? 0;
          if (ch) c[num] = [ch["0"] ?? 0, ch["2"] ?? 0, ch["3"] ?? 0, thr > 100 ? 0 : thr];
        }
        if (Object.keys(c).length) {
          telBuffer.push({ t, c });
          lastT = t;
        }
      }
      const cutoff = (telBuffer.at(-1)?.t ?? 0) - BUFFER_MS;
      if (telBuffer.length > 40 && telBuffer[0].t < cutoff) telBuffer = telBuffer.filter((f) => f.t >= cutoff);
    } catch {}
  }

  /**
   * A driver's best S1/S2/S3 this session, in seconds — F1's own (TimingStats.BestSectors).
   * What we tallied ourselves only covers laps this connection saw: after a dev reload or on a
   * fresh serverless instance it was the in-laps, and "Where the lap is lost" put the pole-sitter
   * 4.7 s off in S1 (Singapore 2026 Q3). Ours is only the fallback when F1 sends none.
   */
  function bestSectorsOf(n: string): (number | null)[] {
    const official = asList<{ Value?: string }>(stats[n]?.BestSectors, 3).map((b) => (b?.Value ? parseLapTime(b.Value) : null));
    return official.some((v) => v != null) ? official : (bestSectorOf[n] ?? [null, null, null]);
  }

  /** A driver's three sectors as the card and board show them, from the merged timing state. */
  function sectorsOf(n: string): SectorTime[] {
    const t = timing[n] as { Sectors?: unknown } | undefined;
    const secs = asList<{
      Value?: string;
      PreviousValue?: string;
      OverallFastest?: boolean;
      PersonalFastest?: boolean;
      Segments?: unknown;
    }>(t?.Sectors, 3);
    const segs = secs.map((sec) => asList<{ Status?: number }>(sec?.Segments).map((g) => Number(g?.Status ?? 0)));
    return secs.map((sec, si) => {
      const segments = segs[si];
      // No line crossing seen yet — a fresh connection, i.e. most serverless requests. F1 keeps
      // last lap's times until each sector is completed again, so there's no write time to
      // compare; the mini-sectors say instead: on a new lap they're zeroed until reached. Done
      // this lap = its last mini-sector reached, or the car already into a later sector. Not
      // "every mini-sector": F1 skips some (PIA's S1 in Singapore 2026 Q2 never got 2 and 3).
      // Without this a cold start showed HAM's previous lap for 3 s (same session).
      const current =
        lapResetAt[n] == null
          ? (segments.at(-1) ?? 1) !== 0 || segs.slice(si + 1).some((l) => l.some((c) => c !== 0))
          : (valueSetAt[n]?.[si] ?? 0) >= lapResetAt[n];
      // Only the CURRENT lap's time — no PreviousValue fallback and no carry-forward of
      // the last completed reading. Both were added to stop the card blanking mid-lap,
      // but they also kept last lap's times on screen after a driver had started a new
      // one. The bar should empty at the line and refill sector by sector.
      return {
        // Blank unless this time was written AFTER the last line crossing — otherwise
        // the ~90ms gap before F1 writes the new time shows last lap's value, and a poll
        // landing in it displays that for a full poll cycle.
        value: current ? sec?.Value || "" : "",
        overallFastest: Boolean(sec?.OverallFastest),
        personalFastest: Boolean(sec?.PersonalFastest),
        // Segments always reflect the CURRENT lap in progress — that's the point of the
        // mini-sector bars — so they're never carried over.
        // Read straight from the accumulated state. deepMerge already folds each sparse
        // delta into the stored Sectors[].Segments, so this is complete WITHOUT keeping a
        // second memory of our own — and crucially it resets when F1 resets it at the
        // start of a new lap. An earlier attempt to stop the bars flashing by merging
        // into a remembered set carried the PREVIOUS lap's mini-sectors into the new one,
        // so a driver who had just started a lap appeared almost through sector 1.
        segments,
      };
    });
  }

  /** Upcoming changes to what a driver's sectors SHOW (a time appearing, or the lap clearing),
   *  after `asOfMs` — so the card can apply each at the instant the dot gets there instead of
   *  waiting for the next 3 s poll. Mini-sector-only changes are left out; the card shows one
   *  bar per sector, so they change nothing on screen and would only bloat the payload. */
  function sectorEventsAfter(asOfMs: number): { t: number; n: number; s: SectorTime[] }[] {
    const out: { t: number; n: number; s: SectorTime[] }[] = [];
    for (const [n, log] of Object.entries(sectorLog)) {
      let prev = "";
      for (const h of log) {
        const key = h.s.map((x) => x.value).join("|");
        if (h.t > asOfMs && key !== prev) out.push({ t: h.t, n: +n, s: h.s });
        prev = key;
      }
    }
    return out;
  }

  /** The sectors as they stood at `asOfMs` on the map's clock — so a time appears as the car on
   *  the map finishes the sector, and the lap clears as it crosses the line, not ~20 s early. */
  function sectorsAt(n: string, asOfMs: number): SectorTime[] | null {
    const log = sectorLog[n];
    if (!log?.length) return null;
    let pick = log[0];
    for (const h of log) {
      if (h.t <= asOfMs) pick = h;
      else break;
    }
    return pick.s;
  }

  function applyFeed(topic: string, data: unknown, stamp?: string) {
    if (!data) return;
    if (topic === "TimingData") {
      // Placed on the MAP's clock — F1's own UTC, which the GPS samples the dots play back and
      // the client's `asOf` are both on — using the timestamp F1 puts on the message itself.
      // Wall time put the "new lap" reset ~6.5 s after the dot crossed the line (Baku quali
      // 2026, 29 crossings); the newest GPS sample at arrival still landed S3 ~0.5 s early.
      // Only a message without a stamp (none seen) falls back to that approximation.
      // No stamp means the subscribe SNAPSHOT: state from before we connected, so it is placed
      // at the start of time. Stamped "now" it sat ~20 s ahead of the map, and every driver's
      // sectors were served from before it — all blank — until the map caught up (seen after a
      // reconnect during the Sepang 2026 race).
      const stamped = stamp ? Date.parse(stamp) : NaN;
      const live = Number.isFinite(stamped);
      if (live) lastTimingStamp = Math.max(lastTimingStamp ?? 0, stamped);
      // A snapshot after live messages (refreshIfStale re-subscribes every 4 s, and every
      // reconnect) describes the state as of the newest message we have, not the start of time.
      const now = live ? stamped : (lastTimingStamp ?? 0);
      for (const [n, u] of Object.entries((data as { Lines?: Record<string, Dict> }).Lines ?? {})) {
        // Note WHEN each sector time was written and when the mini-sectors were blanked,
        // BEFORE merging — afterwards the update is indistinguishable from earlier state.
        const secs = (u as { Sectors?: unknown }).Sectors;
        if (secs && typeof secs === "object") {
          // Compared against what we already hold, not read on its own: F1 re-sends a car's
          // whole unchanged sector snapshot every ~5 s (measured live, Baku quali 2026: ANT's
          // identical half-lap snapshot 22 times in two minutes, HAM's while parked in the
          // garage). Counting zeros per message took every re-send for a line crossing and
          // blanked the followed driver's sectors each time. Only a mini-sector going from
          // reached to 0 is a reset; an unchanged one is not news and is not an event either.
          const prevSecs = (
            timing[n] as { Sectors?: Record<string, { Value?: string; Segments?: Record<string, { Status?: number }> }> } | undefined
          )?.Sectors;
          let cleared = 0;
          for (const [sk, sv] of Object.entries(secs as Record<string, { Value?: string; Segments?: unknown }>)) {
            const si = Number(sk);
            if (!Number.isNaN(si) && sv?.Value) {
              // A snapshot repeats every time we already hold. Re-stamping those as new made
              // them look older than the last line crossing (stamped 0) and blanked each one
              // within 4 s of landing — Singapore 2026 Q2, HAM's S2 vanished mid-S3. Only a
              // time the snapshot actually changes is news.
              if (live || prevSecs?.[sk]?.Value !== sv.Value) (valueSetAt[n] ??= [])[si] = now;
              const secs = parseLapTime(sv.Value);
              if (secs != null) {
                const cur = (bestSectorOf[n] ??= [null, null, null])[si];
                if (cur == null || secs < cur) bestSectorOf[n][si] = secs;
              }
            }
            const segs = sv?.Segments;
            if (segs && typeof segs === "object") {
              for (const [gk, gv] of Object.entries(segs as Record<string, { Status?: number }>)) {
                const gi = Number(gk);
                const code = Number(gv?.Status ?? NaN);
                if (Number.isNaN(gi) || Number.isNaN(code)) continue;
                const prev = Number(prevSecs?.[sk]?.Segments?.[gk]?.Status ?? 0);
                if (code === prev) continue;
                if (code === 0) cleared++;
                segmentEvents.push({ t: now, n: +n, s: si, i: gi, c: code });
              }
            }
          }
          // One update CLEARING a dozen-plus reached mini-sectors is the line crossing (or F1
          // resetting everyone for a new qualifying segment).
          if (cleared >= 12) {
            lapResetAt[n] = now;
            lapResets.push({ t: now, n: +n });
          }
        }
        // Log the sectors as they were BEFORE and after this update, so they can be served at
        // any instant in the window rather than always as of now (see sectorsAt).
        const touchesSectors = !!(u as { Sectors?: unknown }).Sectors;
        const log = (sectorLog[n] ??= []);
        // The state before this update, as the window's starting point — only if there was one.
        if (touchesSectors && !log.length && timing[n]) log.push({ t: now - 1, s: sectorsOf(n) });
        deepMerge((timing[n] ??= {}), u);
        if (touchesSectors) {
          log.push({ t: now, s: sectorsOf(n) });
          // Keep the window, plus the last entry before it as the state at its start.
          const keepFrom = now - BUFFER_MS;
          let first = 0;
          while (first < log.length - 1 && log[first + 1].t < keepFrom) first++;
          if (first > 0) log.splice(0, first);
        }
      }
      const cutoff = now - BUFFER_MS;
      if (segmentEvents.length > 400) segmentEvents = segmentEvents.filter((e) => e.t >= cutoff);
      if (lapResets.length > 40) lapResets = lapResets.filter((e) => e.t >= cutoff);
    } else if (topic === "TimingStats") {
      for (const [n, u] of Object.entries((data as { Lines?: Record<string, Dict> }).Lines ?? {})) {
        deepMerge((stats[n] ??= {}), u);
      }
    } else if (topic === "TimingAppData") {
      for (const [n, u] of Object.entries((data as { Lines?: Record<string, Dict> }).Lines ?? {})) {
        const cur = (app[n] ??= {});
        for (const [k, v] of Object.entries(u)) {
          if (k === "Stints") {
            // Normalize array/object stints to an index-keyed store and merge by index,
            // so a lap-count update never wipes the compound set at stint start.
            const store = (cur.Stints ??= {}) as Record<string, Dict>;
            const entries = Array.isArray(v)
              ? (v as unknown[]).map((s, i) => [String(i), s] as [string, unknown])
              : Object.entries(v as Dict);
            for (const [idx, s] of entries) {
              if (s && typeof s === "object") {
                deepMerge((store[idx] ??= {}), s as Dict);
                const seen = (stintFirstSeenAt[n] ??= {});
                if (seen[idx] === undefined) seen[idx] = Date.now();
              }
            }
          } else if (v && typeof v === "object" && !Array.isArray(v)) {
            deepMerge((cur[k] ??= {}) as Dict, v as Dict);
          } else {
            cur[k] = v;
          }
        }
      }
    } else if (topic === "DriverList") {
      for (const [k, v] of Object.entries(data as Dict)) if (/^\d+$/.test(k)) deepMerge((drivers[k] ??= {}) as unknown as Dict, v as Dict);
    } else if (topic === "SessionInfo") {
      resetOnNewSession(data as NonNullable<typeof sessionInfo>);
    } else if (topic === "SessionStatus") {
      sessionStatus = data as typeof sessionStatus;
    } else if (topic === "ChampionshipPrediction") {
      const d = data as NonNullable<typeof championship>;
      if (Object.keys(d?.Drivers ?? {}).length || Object.keys(d?.Teams ?? {}).length) {
        championship ??= {};
        if (d.Drivers) {
          championship.Drivers ??= {};
          for (const [k, v] of Object.entries(d.Drivers)) deepMerge((championship.Drivers[k] ??= {}), v as Dict);
        }
        if (d.Teams) {
          championship.Teams ??= {};
          for (const [k, v] of Object.entries(d.Teams)) deepMerge((championship.Teams[k] ??= {}), v as Dict);
        }
      }
    } else if (topic === "RaceControlMessages") {
      // Snapshot: { Messages: [...] } (array). Deltas: { Messages: { "64": {...} } } (index-keyed).
      const m = (data as { Messages?: unknown }).Messages;
      if (Array.isArray(m)) {
        m.forEach((msg, i) => (raceControl[String(i)] = msg as RcMessage));
      } else if (m && typeof m === "object") {
        for (const [k, v] of Object.entries(m as Dict)) raceControl[k] = v as RcMessage;
      }
    } else if (topic === "WeatherData") {
      const w = data as { AirTemp?: string; TrackTemp?: string; Rainfall?: string };
      const air = Number(w.AirTemp);
      const track = Number(w.TrackTemp);
      if (Number.isFinite(air) && Number.isFinite(track)) weather = { air, track, rain: Number(w.Rainfall) > 0 };
    } else if (topic === "TrackStatus") {
      trackStatus = data as typeof trackStatus;
      // A snapshot carries no stamp: treat it as known from the newest data, so an older
      // instant falls back to whatever was logged before it.
      const at = stamp ? Date.parse(stamp) : NaN;
      trackStatusLog.push({ t: Number.isFinite(at) ? at : (frameBuffer.at(-1)?.t ?? Date.now()), status: trackStatus?.Status ?? null });
      trackStatusLog.sort((a, b) => a.t - b.t);
      if (trackStatusLog.length > 60) trackStatusLog = trackStatusLog.slice(-60);
    } else if (topic === "ExtrapolatedClock") {
      // F1's own session clock. `Remaining` is the authority and `Extrapolating` says whether
      // it is running — it stops dead for a red flag and is adjusted afterwards, which is how
      // a 60-minute practice can occupy 77 minutes of wall clock (Madrid FP3, 10:30-11:47).
      const c = data as { Remaining?: string; Extrapolating?: boolean; Utc?: string };
      if (c.Remaining) {
        const [h, m, sec] = c.Remaining.split(":").map(Number);
        sessionClock = {
          remainingMs: ((h || 0) * 3600 + (m || 0) * 60 + (sec || 0)) * 1000,
          // Absent on some lines; "missing" is not "stopped", so carry the last value.
          running: c.Extrapolating ?? sessionClock?.running ?? false,
          atMs: c.Utc ? Date.parse(c.Utc) : Date.now(),
        };
      }
    } else if (topic === "LapCount") {
      lapCount = { ...(lapCount ?? {}), ...(data as { CurrentLap?: number; TotalLaps?: number }) };
    } else if (topic === "SessionData") {
      // Series is index-keyed deltas: { "2": { Utc, QualifyingPart: 2 } }. Only Qualifying
      // sessions carry this; keep the latest value seen (1=Q1, 2=Q2, 3=Q3) and record when
      // it started (for the live countdown + attributing stints to the segment they began in).
      const d = data as {
        Series?: Record<string, { Utc?: string; QualifyingPart?: number }>;
        StatusSeries?: Record<string, { Utc?: string; SessionStatus?: string }> | { Utc?: string; SessionStatus?: string }[];
      };
      for (const v of Object.values(d.Series ?? {})) {
        if (v.QualifyingPart != null) {
          qualifyingPart = v.QualifyingPart;
          const startMs = v.Utc ? Date.parse(v.Utc) : Date.now();
          qualifyingPartHistory.push({ startMs, part: v.QualifyingPart });
        }
      }
      const statusEntries = Array.isArray(d.StatusSeries) ? d.StatusSeries : Object.values(d.StatusSeries ?? {});
      for (const st of statusEntries) {
        if (!st.SessionStatus) continue;
        const ts = st.Utc ? Date.parse(st.Utc) : Date.now();
        if (!Number.isFinite(ts)) continue;
        if (!statusHistory.some((h) => h.ts === ts && h.status === st.SessionStatus)) {
          statusHistory.push({ ts, status: st.SessionStatus });
          statusHistory.sort((a, b) => a.ts - b.ts);
        }
        if (st.SessionStatus === "Started") {
          if (sessionStartedTs === null) sessionStartedTs = ts; // first only — lights out
          if (segmentStartedTs === null || ts > segmentStartedTs) segmentStartedTs = ts;
        }
        // F1 stamps the real end instant here. Everything else that tracks "when did this
        // end" (endedAt, raceLapsCompleteAt) records when THIS PROCESS first noticed, which
        // restarts on every fresh connection — useless for "how long ago did it finish".
        if (st.SessionStatus === "Finished" && (sessionFinishedTs === null || ts > sessionFinishedTs)) {
          sessionFinishedTs = ts;
        }
      }
    } else if (topic === "Position.z") {
      pushFrames(data as string);
    } else if (topic === "CarData.z") {
      applyCarData(data as string);
    }
    if (topic === "SessionData" || topic === "SessionStatus" || topic === "LapCount") relabel();
    if (stamp && (topic === "TimingData" || topic === "TimingAppData" || topic === "TrackStatus" || topic === "LapCount" || topic === "SessionStatus")) snapshotFromFeed();
  }

  function applySnapshot(snap: Record<string, unknown>) {
    if (!snap) return;
    if (snap.SessionInfo) resetOnNewSession(snap.SessionInfo as NonNullable<typeof sessionInfo>);
    if (snap.SessionStatus) sessionStatus = snap.SessionStatus as typeof sessionStatus;
    if (snap.ChampionshipPrediction) applyFeed("ChampionshipPrediction", snap.ChampionshipPrediction);
    if (snap.RaceControlMessages) applyFeed("RaceControlMessages", snap.RaceControlMessages);
    if (snap.TrackStatus) applyFeed("TrackStatus", snap.TrackStatus);
    if (snap.WeatherData) applyFeed("WeatherData", snap.WeatherData);
    if (snap.LapCount) applyFeed("LapCount", snap.LapCount);
    if (snap.SessionData) applyFeed("SessionData", snap.SessionData);
    if (snap.DriverList) applyFeed("DriverList", snap.DriverList);
    if (snap.TimingData) applyFeed("TimingData", snap.TimingData);
    if (snap.TimingAppData) applyFeed("TimingAppData", snap.TimingAppData);
    if (snap.TimingStats) applyFeed("TimingStats", snap.TimingStats);
    // The session clock is only re-sent when it starts or stops, so a connection opened mid-
    // session (every serverless request in production) had no clock at all until one of those:
    // practice showed no timer to anyone without a long-lived connection (Singapore FP1 2026).
    if (snap.ExtrapolatedClock) applyFeed("ExtrapolatedClock", snap.ExtrapolatedClock);
    if (snap["Position.z"]) pushFrames(snap["Position.z"] as string);
    if (snap["CarData.z"]) applyCarData(snap["CarData.z"] as string);
    relabel();
  }

  /**
   * `tokenOverride` lets a visitor's own token be used instead of the site's F1_TV_TOKEN —
   * everything else about the connection is identical either way.
   *
   * With NO token at all, this connects ANONYMOUSLY, but only for sessions created with
   * `allowAnonymous` (the site's own singleton — never the per-visitor path, where a token
   * failing to authenticate must stay distinguishable from no token being sent).
   *
   * Measured, not assumed — an A-B Subscribe against the SAME session, once anonymous and
   * once with a token, showed exactly two topics differing: Position.z and CarData.z are
   * empty anonymously and populated with a token. Everything else (DriverList, TimingData,
   * TimingAppData, SessionInfo, SessionStatus, SessionData, RaceControlMessages, TrackStatus)
   * is byte-for-byte identical either way. LapCount was empty in BOTH — it is populated by
   * session type, not withheld by auth, so don't mistake its absence on a practice session for
   * gating. ChampionshipPrediction was ALSO empty in both, but that test proves nothing about
   * it: F1 carries no projection during practice for anyone. Race-day evidence since suggests
   * it IS gated (tokenless prod saw none while a token-backed instance saw a full set).
   *
   * That covers the timing board, tyres, race control and results — all of which the
   * tokenless deployment previously had to source from F1's free STATIC feed, which
   * publishes its archive hours late (it had no Dutch GP data at all while FP1's results
   * were already complete on the hub).
   */
  async function ensureConnection(tokenOverride?: string): Promise<boolean> {
    // A visitor's session is bound to their token for its whole life: a reconnect (or any call
    // that passes no token) must never fall back to the site's own F1_TV_TOKEN.
    connToken = tokenOverride ?? opts.token;
    const token = connToken ?? process.env.F1_TV_TOKEN?.trim();
    if (!token && !opts.allowAnonymous) return false;
    if (conn && conn.state === signalR.HubConnectionState.Connected) return true;
    if (Date.now() - lastConnectFailAt < CONNECT_RETRY_COOLDOWN_MS) return false;
    // Checked only when about to open a NEW socket — an established one is always reused, so
    // a session running past its scheduled window is never dropped mid-flight.
    if (!(await feedWindowOpen())) return false;
    if (starting) {
      await starting.catch(() => {});
      return conn?.state === signalR.HubConnectionState.Connected;
    }
    starting = (async () => {
      const c = new signalR.HubConnectionBuilder()
        .withUrl(HUB, {
          ...(token ? { accessTokenFactory: () => token } : {}),
          transport: signalR.HttpTransportType.WebSockets,
          headers: { "User-Agent": "BestHTTP" },
        })
        .withAutomaticReconnect()
        // SignalR logs its own transport failures at Error level. We already handle a failed
        // connection by falling back, so those lines are noise that buried anything real in
        // the dev console. Our own one-liner below records it instead.
        .configureLogging(signalR.LogLevel.None)
        .build();
      // Every message carries F1's own UTC timestamp as a third argument — the same clock as the
      // GPS samples the map plays back, so it is what timing events are placed on (see applyFeed).
      c.on("feed", (topic: string, data: unknown, stamp?: string) => {
        try {
          applyFeed(topic, data, stamp);
        } catch {}
      });
      c.onreconnected(async () => {
        try {
          applySnapshot((await c.invoke("Subscribe", TOPICS)) as Record<string, unknown>);
        } catch {}
      });
      await c.start();
      conn = c;
      // An EXPIRED token connects fine but F1 then withholds car positions exactly as for no token
      // at all, so treat it as none: the page shows the "needs a token" box (with its clock and
      // flag badges) instead of a map stuck on "Loading drivers…" (Singapore FP1 2026).
      anonymous = !token || decodeTokenExpiry(token).expired;
      applySnapshot((await c.invoke("Subscribe", TOPICS)) as Record<string, unknown>);
      lastRefresh = Date.now();
    })();
    try {
      await starting;
      return true;
    } catch {
      conn = null;
      lastConnectFailAt = Date.now();
      return false;
    } finally {
      starting = null;
    }
  }

  /**
   * Re-Subscribe periodically to refresh SessionInfo/SessionStatus. The continuous
   * feed can miss the end-of-session transition, leaving state stale ("still live");
   * this pulls a fresh snapshot every few seconds so pre/post-session is caught.
   */
  async function refreshIfStale() {
    if (conn?.state === signalR.HubConnectionState.Connected && Date.now() - lastRefresh > 4000) {
      lastRefresh = Date.now();
      const c = conn;
      try {
        const snap = await Promise.race([
          c.invoke("Subscribe", TOPICS),
          new Promise((_, reject) => setTimeout(() => reject(new Error("refresh timed out")), REFRESH_TIMEOUT_MS)),
        ]);
        applySnapshot(snap as Record<string, unknown>);
      } catch {
        // A serverless instance frozen between requests wakes with a socket that still says
        // Connected but is dead, and everything it missed is gone with it. Answering from that
        // state served a lap that was already over: HAM's previous lap for 15 s after he had
        // crossed the line (Singapore 2026 Q3). Open a fresh connection; its snapshot is current.
        if (conn === c) conn = null;
        c.stop().catch(() => {});
        await ensureConnection(connToken);
      }
    }
  }

  /** Connect with an explicit (visitor) token and stay open for `collectMs` so a few
   *  incremental position/telemetry updates land beyond the initial snapshot. Does NOT loop
   *  or self-refresh afterward — the caller reads state once, then disconnects. */
  async function connectAndCollect(token: string, collectMs: number): Promise<boolean> {
    const ok = await ensureConnection(token);
    if (!ok) return false;
    await new Promise((r) => setTimeout(r, collectMs));
    return true;
  }

  /** Always safe to call, even if never connected. The owner's singleton never calls this
   *  (its connection is meant to live for the process lifetime); every visitor session must. */
  async function disconnect() {
    try {
      await conn?.stop();
    } catch {}
    conn = null;
  }

  /**
   * When the CURRENT qualifying segment actually began running.
   *
   * F1 publishes `SessionData.Series[].QualifyingPart` while the session is still being SET
   * UP, well before the lights go green — at Zandvoort's Sprint Qualifying, part 1 was
   * announced at 14:16:31Z but the session only started at 14:30:00Z. Counting the segment
   * clock from the announcement burned ~13 min of a 12 min segment before a car had moved,
   * so a freshly-started SQ1 displayed "2:32 left".
   *
   * The green light for the current segment (`StatusSeries` → `SessionStatus: "Started"`,
   * tracked as `segmentStartedTs` — qualifying emits one per segment) is the real start.
   * Take whichever of the two is later: that fixes an early announcement, and degrades to
   * the announcement alone if a session never publishes a per-segment "Started".
   */
  /**
   * Length of the most recent gap between one segment ending and the next going green,
   * measured from this session's own transitions — so Q1->Q2 teaches Q2->Q3 instead of
   * trusting a hardcoded constant across every event.
   *
   * Must scan FORWARD to the next "Started" rather than requiring it to be the immediately
   * following entry: F1 emits an "Inactive" between the two (measured at Zandvoort —
   * Finished 14:18:00, Inactive 14:24:05, Started 14:25:00). Pairing only on adjacency meant
   * this never matched and the estimate silently never self-corrected.
   */
  function measuredBreakMs(): number | null {
    let found: number | null = null;
    for (let i = 0; i < statusHistory.length; i++) {
      if (statusHistory[i].status !== "Finished") continue;
      const next = statusHistory.slice(i + 1).find((h) => h.status === "Started");
      if (!next) continue;
      const observed = next.ts - statusHistory[i].ts;
      // Normal breaks run ~7 min. One stretched by a stoppage is not a guide to the next: Singapore
      // SQ 2026's SQ1->SQ2 took 19 min, and learning it put "SQ3 IN" at ~15 min for a 7 min break.
      if (observed > 60_000 && observed < MAX_LEARNED_BREAK_MS) found = observed;
    }
    return found;
  }

  function qualiSegmentStart(): number {
    const announced = qualifyingPartHistory.at(-1)!.startMs;
    return segmentStartedTs != null ? Math.max(announced, segmentStartedTs) : announced;
  }

  /** Which qualifying segment (1/2/3) was active at a given epoch ms, from the history of
   *  segment-start times. Falls back to Q1 if a stint predates the first recorded transition
   *  (e.g. we connected mid-Q1, before any SessionData message had arrived). */
  function segmentAt(ms: number): number | null {
    if (!qualifyingPartHistory.length) return null;
    let seg = qualifyingPartHistory[0].part;
    for (const h of qualifyingPartHistory) {
      if (h.startMs <= ms) seg = h.part;
      else break;
    }
    return seg;
  }

  /** Every stint a driver has run, in order (laps = race laps this stint, age = laps on tyre). */
  function allStints(
    numStr: string,
  ): { compound: string; laps: number; age: number; isNew: boolean; segment: number | null }[] {
    const st = app[numStr]?.Stints as unknown;
    let entries: [string, Dict][] = [];
    if (Array.isArray(st)) entries = (st as Dict[]).map((s, i) => [String(i), s]);
    else if (st && typeof st === "object") {
      entries = Object.keys(st as Dict)
        .map(Number)
        .sort((a, b) => a - b)
        .map((k) => [String(k), (st as Dict)[k] as Dict]);
    }
    return entries
      .map(([idx, s]) => {
        const total = Number((s as { TotalLaps?: number }).TotalLaps ?? 0);
        const start = Number((s as { StartLaps?: number }).StartLaps ?? 0);
        const compound = String((s as { Compound?: string }).Compound ?? "").toUpperCase();
        // "New" arrives as the STRING "true"/"false", not a real boolean.
        const isNew = String((s as { New?: string | boolean }).New) === "true";
        const firstSeen = stintFirstSeenAt[numStr]?.[idx];
        const segment = firstSeen != null ? segmentAt(firstSeen) : null;
        // laps = race laps this stint (bar width); age = laps on that tyre (icon number).
        return { compound: compound || "UNKNOWN", laps: Math.max(0, total - start), age: total, isNew, segment };
      })
      .filter((s) => s.compound !== "UNKNOWN" || s.laps > 0);
  }

  /** How many fresh sets of each dry compound have been mounted so far THIS live session,
   *  per driver — the live-session half of the weekend allocation tally (the other half,
   *  FP1–3, comes from the free static feed via weekendTyresLeftForMeeting). */
  function countNewSetsLive(): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const [numStr, upd] of Object.entries(app)) {
      const stints = (upd.Stints ?? {}) as Record<string, { Compound?: string; New?: string | boolean }>;
      for (const st of Object.values(stints)) {
        if (String(st.New) !== "true") continue;
        const compound = String(st.Compound ?? "").toUpperCase();
        if (!DRY_COMPOUNDS.includes(compound as (typeof DRY_COMPOUNDS)[number])) continue;
        const bucket = (out[numStr] ??= {});
        bucket[compound] = (bucket[compound] ?? 0) + 1;
      }
    }
    return out;
  }

  /** Current tyre: last stint, with tyre AGE (TotalLaps incl. any scrub) for the board. */
  function currentStint(numStr: string): { compound: string; laps: number } {
    const st = app[numStr]?.Stints as unknown;
    let stint: { Compound?: string; TotalLaps?: number } | undefined;
    if (Array.isArray(st) && st.length) stint = st[st.length - 1] as { Compound?: string; TotalLaps?: number };
    else if (st && typeof st === "object") {
      const ks = Object.keys(st as Dict).map(Number).sort((a, b) => a - b);
      if (ks.length) stint = (st as Dict)[ks[ks.length - 1]] as { Compound?: string; TotalLaps?: number };
    }
    return { compound: stint?.Compound ?? "UNKNOWN", laps: Number(stint?.TotalLaps ?? 0) };
  }

  function sessionName(): string {
    const m = sessionInfo?.Meeting;
    return `${m?.Name ?? ""} · ${sessionInfo?.Name ?? ""}`.replace(/^ · /, "");
  }

  /**
   * Is a session on track right now? Live from 1 min before its scheduled start until
   * it ends — so Q1/Q2/Q3 (and any red-flag) breaks stay "live", but pre-show and
   * post-show are skipped. Falls back to SessionStatus if no scheduled start is known.
   */
  function liveNow(): boolean {
    if (!sessionInfo) {
      endedAt = null;
      sawLive = false;
      return false;
    }
    const status = (sessionStatus?.Status ?? "").toLowerCase();
    // Race: the chequered flag is when LapCount's CurrentLap first reaches TotalLaps — a
    // direct signal from real lap data, not a guess. SessionStatus/ArchiveStatus can lag well
    // behind that (podium/post-race coverage keeps the session "Started" a while longer), so
    // trust the lap count first: 20 min after the laps are actually done, call it over,
    // regardless of what SessionStatus still says.
    if (modeOf(sessionInfo.Type) === "race" && lapCount?.TotalLaps && (lapCount.CurrentLap ?? 0) >= lapCount.TotalLaps) {
      if (raceLapsCompleteAt === null) raceLapsCompleteAt = Date.now();
      if (Date.now() > raceLapsCompleteAt + 20 * 60_000) {
        if (sawLive && endedAt == null) endedAt = raceLapsCompleteAt;
        return false;
      }
    } else {
      raceLapsCompleteAt = null; // not (yet) at the final lap — e.g. resumed after a red flag
    }
    // Qualifying (and Sprint Qualifying) run as Q1/Q2/Q3 segments inside ONE session, and
    // F1's SessionStatus topic flips to "Finished" at the end of EACH segment — a short gap
    // before the next one starts, not the session actually ending. Confirmed directly against
    // the live feed (SessionStatus:"Finished" mid-session while SessionInfo still showed
    // Type:"Qualifying" with almost an hour left on the scheduled window) — treating every
    // "Finished" as final made the whole app drop to idle during a normal Q2→Q3 break. Trust
    // the session's own scheduled end time over that transient status while still within it.
    const isMultiSegment = (sessionInfo.Type ?? "").toLowerCase().includes("qualifying");
    // `sessionStartedTs != null` matters: this override only exists to hold a session "live"
    // through the gaps BETWEEN segments. Without that guard it also fired before the session
    // had begun — the hub publishes the next Qualifying's SessionInfo well ahead of time, so
    // the whole app reported a not-yet-started quali as live from the moment it appeared.
    // A "Finished" before the LAST segment is always a break, whatever the schedule says (an
    // abandoned session gets "Finalised"/"Ends" instead, and still ends here): Singapore
    // SQ 2026 was stopped and ran past its scheduled end (13:14), so the "Finished" closing SQ2
    // at 13:21 read as the end of the session and the whole site went idle before SQ3.
    if (isMultiSegment && sessionStartedTs != null && (qualifyingPart ?? 0) > 0 && (qualifyingPart ?? 0) < QUALI_LAST_PART && status === "finished") {
      endedAt = null;
      sawLive = true;
      return true;
    }
    if (isMultiSegment && sessionInfo.EndDate && sessionStartedTs != null) {
      const endMs = Date.parse(sessionInfo.EndDate + "Z") - offsetMs(sessionInfo.GmtOffset);
      if (Number.isFinite(endMs) && Date.now() < endMs) {
        endedAt = null;
        sawLive = true;
        return true;
      }
    }
    if (sessionInfo.ArchiveStatus?.Status === "Complete" || ENDED.has(status)) {
      // Prefer F1's OWN "Finished" timestamp. Date.now() here records when this process
      // noticed, which on a fresh connection (every serverless invocation) fakes a "just
      // ended" no matter how long ago it really was — that's what kept the post-session
      // windows from ever expiring. Falling back to now() only when we watched it run
      // keeps the old behaviour for a feed that never publishes the timestamp.
      if (endedAt == null) endedAt = sessionFinishedTs ?? (sawLive ? Date.now() : null);
      return false;
    }
    endedAt = null; // still running (or resumed after a red flag)
    // Not started, and Race Control has put the start back: not live until shortly before it.
    // The hero and schedule then count down to the announced time instead of showing "live".
    if (sessionStartedTs == null) {
      const announced = restartAtMs();
      if (announced != null && Date.now() < announced - PRE_START_LIVE_MS) return false;
    }
    let live: boolean;
    if (sessionInfo.StartDate) {
      const startMs = Date.parse(sessionInfo.StartDate + "Z") - offsetMs(sessionInfo.GmtOffset);
      live = Number.isFinite(startMs) && Date.now() >= startMs - PRE_START_LIVE_MS;
    } else {
      live = status === "started" || status === "aborted";
    }
    if (live) sawLive = true;
    return live;
  }

  /** Live, OR within the short grace window after a session ends (keeps the map/board up). */
  function liveOrGrace(): boolean {
    if (liveNow()) return true;
    return endedAt != null && Date.now() < endedAt + LIVE_GRACE_MS;
  }

  /**
   * A session that has FINISHED but is still the one F1's hub is serving — i.e. the final
   * classification is real, current, and worth showing rather than throwing away.
   *
   * Previously `socketState()` returned null once `liveOrGrace()` lapsed (2 min past the
   * flag), so the whole Driver Live Tracker collapsed to "no live session" while F1 still had
   * the complete final result — the result flashed up for two minutes and vanished.
   *
   * Bounded by `SHOW_FINISHED_MAX_MS` rather than by the hub advancing to the next session:
   * the gap between sessions is often hours, which left a finished Sprint parked in the live
   * area 40 min after the flag, reading as though it were still running.
   */
  function finishedButCurrent(): boolean {
    // Gate on liveNow(), NOT liveOrGrace(): once F1 says the session is over we want the
    // board labelled FINAL immediately, rather than spending the grace window still showing
    // a red LIVE badge on a finished race and only then switching.
    if (liveNow()) return false;
    if (!sessionInfo) return false;
    // Decided from the DATA, never from whether THIS process happened to watch the session
    // run. On serverless every request can land on a freshly-started instance that connected
    // long after the flag — gating on a `sawLive` flag meant the final classification showed
    // only on the one instance that had been up the whole time, i.e. essentially never in
    // production. F1's own status is what makes it final.
    const status = (sessionStatus?.Status ?? "").toLowerCase();
    const archive = (sessionInfo.ArchiveStatus?.Status ?? "").toLowerCase();
    // ArchiveStatus "Generating" is NOT proof a session is over — F1 reports it on an
    // UPCOMING session too (measured on the Zandvoort qualifying an hour before it started,
    // alongside SessionStatus "Inactive" and an empty StatusSeries). Treating it as finished
    // made a session that hadn't started yet render a "FINAL" board. Require a real end:
    // F1's own Finished transition, an explicitly ended status, or a completed archive.
    if (sessionFinishedTs == null && !ENDED.has(status) && archive !== "complete") return false;
    // Anchor on when it actually ended so a hub parked on an old session can't pin a stale
    // result on screen indefinitely. EndDate is the fallback for a fresh process that has no
    // observed end instant of its own.
    // F1's own "Finished" timestamp FIRST — endedAt/raceLapsCompleteAt are both stamped with
    // Date.now() at the moment this process noticed, so on a fresh connection they read as
    // "just ended" no matter how long ago it really was, and the window never expired.
    const endMs =
      sessionFinishedTs ??
      endedAt ??
      raceLapsCompleteAt ??
      (sessionInfo.EndDate ? Date.parse(sessionInfo.EndDate + "Z") - offsetMs(sessionInfo.GmtOffset) : null);
    // The anchor must be in the PAST. EndDate is the last-resort fallback and is a FUTURE
    // time for a session that hasn't run yet — without this guard that read as "ended
    // moments ago" and kept a not-yet-started session on screen as a final result.
    if (endMs == null || endMs > Date.now()) return false;
    return Date.now() < endMs + SHOW_FINISHED_MAX_MS;
  }

  function classify() {
    const nums = Object.keys(timing).filter((k) => /^\d+$/.test(k) && Object.keys(timing[k]).length);
    const mode = modeOf(sessionInfo?.Type);
    const rows: Record<number, F1LiveRow> = {};
    let fastestLap: FastestLap | null = null;
    let fastestMs = Infinity;
    for (const n of nums) {
      const t = timing[n] as {
        Position?: string | number;
        Line?: number;
        GapToLeader?: string;
        IntervalToPositionAhead?: { Value?: string };
        BestLapTime?: { Value?: string; Lap?: number };
        BestLapTimes?: unknown;
        LastLapTime?: { Value?: string };
        NumberOfLaps?: number;
        InPit?: boolean;
        Retired?: boolean;
        Stopped?: boolean;
        KnockedOut?: boolean;
        Status?: number;
        Sectors?: {
          Value?: string;
          PreviousValue?: string;
          OverallFastest?: boolean;
          PersonalFastest?: boolean;
          Segments?: { Status?: number }[];
        }[];
        Speeds?: Record<string, { Value?: string; OverallFastest?: boolean; PersonalFastest?: boolean }>;
      };
      const stint = currentStint(n);
      const best = parseLapTime(t.BestLapTime?.Value);
      const numberOfLaps = +(t.NumberOfLaps ?? 0);
      rows[+n] = {
        driver_number: +n,
        position: +(t.Position ?? t.Line ?? 99),
        gap_to_leader: t.GapToLeader ?? "",
        interval: t.IntervalToPositionAhead?.Value ?? "",
        best,
        last: parseLapTime(t.LastLapTime?.Value),
        laps: numberOfLaps,
        compound: stint.compound,
        tyre_laps: stint.laps,
        in_pit: Boolean(t.InPit),
        best_compound: best != null ? compoundOfLap(allStints(n), Number(t.BestLapTime?.Lap ?? 0)) : null,
        ...(() => {
          // Qualifying only: an earlier segment's best while this segment has none yet (shown greyed).
          const prev = mode === "quali" && best == null ? previousSegmentBest(t.BestLapTimes) : null;
          return {
            prev_best: prev ? parseLapTime(prev.value) : null,
            prev_best_compound: prev ? compoundOfLap(allStints(n), prev.lap) : null,
          };
        })(),
        retired: Boolean(t.Retired || t.Stopped),
        knocked_out: Boolean(t.KnockedOut),
        // F1 sets this bit on a car's line as it crosses after the chequered flag (each
        // qualifying segment's too), and clears it before the next segment starts. Measured on
        // Madrid qualifying and Bahrain FP3 2026: every car that crossed after the flag got it,
        // cars already in the pits did not.
        took_flag: ((t.Status ?? 0) & 1024) !== 0,
        grid: Number((app[n] as { GridPos?: string | number })?.GridPos ?? 0),
        stints: clampStintsToLaps(allStints(n), numberOfLaps, Boolean(t.InPit)),
        weekendTyresLeft: DRY_COMPOUNDS.map((c) => ({ compound: c, left: WEEKEND_ALLOCATION[c] })), // filled in below
        // Per-sector timings straight from TimingData — ungated, so these work without a
        // token too. `Value` empties out while a sector is being run and `PreviousValue`
        // holds the last completed one, so fall back to it rather than flashing blank.
        sectors: sectorsOf(n),
        bestSectors: bestSectorsOf(n),
        speeds: Object.fromEntries(
          Object.entries(t.Speeds ?? {}).map(([k, v]) => [
            k,
            { value: v?.Value ?? "", overallFastest: Boolean(v?.OverallFastest), personalFastest: Boolean(v?.PersonalFastest) },
          ]),
        ),
      };
      if (best != null && best < fastestMs && t.BestLapTime?.Value) {
        fastestMs = best;
        fastestLap = { driver_number: +n, tla: drivers[n]?.Tla ?? String(n), time: t.BestLapTime.Value, lap: Number(t.BestLapTime.Lap ?? 0) };
      }
    }
    // F1's own classification, in every session. Practice and qualifying used to be sorted by
    // best lap, but in qualifying BestLapTime is the CURRENT segment's best, so a Q1 time and a
    // Q2 time were compared as equals: Mexico City 2026 put ALB (out in Q1, 1:18.630) above SAI
    // (out in Q2, 1:18.885), and the result read P15, P17, P16. F1's Position already ranks
    // each segment's runners above those knocked out before it.
    const order = nums.map(Number).sort((a, b) => rows[a].position - rows[b].position);
    return { nums, mode, rows, order, fastestLap };
  }

  /**
   * Notes the running order for the map's clock to be served from. Keyed by F1's own stamp on
   * the newest timing message — the clock `asOf` is on, and what the sector log already uses.
   * The newest position frame used to be the key, and those arrive in batches several seconds
   * behind the timing, so a change could be filed that much early.
   */
  function recordOrder(rows: Record<number, F1LiveRow>, order: number[], fastestLap: FastestLap | null) {
    const now = lastTimingStamp ?? frameBuffer.at(-1)?.t ?? Date.now();
    const last = orderHistory[orderHistory.length - 1];
    if (last && now - last.t <= 250) return;
    const by: (typeof orderHistory)[number]["by"] = {};
    for (const [n, r] of Object.entries(rows)) {
      by[+n] = { ...r };
    }
    orderHistory.push({
      t: now,
      order: [...order],
      currentLap: Number(lapCount?.CurrentLap ?? 0),
      trackStatus: trackStatus?.Status ?? null,
      sessionStatus: sessionStatus?.Status ?? null,
      fastestLap,
      by,
    });
    const cutoff = now - BUFFER_MS;
    if (orderHistory.length > 20 && orderHistory[0].t < cutoff) orderHistory = orderHistory.filter((h) => h.t >= cutoff);
  }

  /** The same from the feed itself, at most every 0.4 s: with snapshots only at each poll, a
   *  value could be a whole poll older than the instant asked for, on top of the poll's own
   *  wait. */
  function snapshotFromFeed() {
    const now = Date.now();
    if (now - lastFeedSnapshot < 400 || !sessionInfo) return;
    lastFeedSnapshot = now;
    const { rows, order, fastestLap } = classify();
    if (order.length) recordOrder(rows, order, fastestLap);
  }

  /**
   * What changes on the board in the next few seconds of the map's clock. The feed is ~20 s
   * ahead of the map, so this is already known: each poll carries it, stamped, and the page
   * applies each change as the cars reach it. Without this every card waited for the next poll
   * — up to 3 s behind the map — however fresh the server's data was.
   */
  function changesAhead(asOfMs: number): BoardChange[] {
    const same = (a: F1LiveRow, b: F1LiveRow) =>
      JSON.stringify({ ...a, sectors: 0, weekendTyresLeft: 0 }) === JSON.stringify({ ...b, sectors: 0, weekendTyresLeft: 0 });
    const out: BoardChange[] = [];
    let prev: (typeof orderHistory)[number] | undefined;
    for (const h of orderHistory) {
      if (h.t > asOfMs + BOARD_AHEAD_MS) break;
      if (h.t > asOfMs && prev) {
        const change: BoardChange = { t: h.t };
        for (const [n, r] of Object.entries(h.by)) {
          const was = prev.by[+n];
          if (!was || !same(was, r)) (change.rows ??= {})[+n] = { ...r, sectors: undefined, weekendTyresLeft: undefined };
        }
        if (h.order.join() !== prev.order.join()) change.order = h.order;
        if (h.currentLap !== prev.currentLap) change.currentLap = h.currentLap;
        if (h.trackStatus !== prev.trackStatus) change.trackStatus = h.trackStatus;
        if (h.sessionStatus !== prev.sessionStatus) change.sessionStatus = h.sessionStatus;
        if (h.fastestLap?.time !== prev.fastestLap?.time) change.fastestLap = h.fastestLap;
        if (Object.keys(change).length > 1) out.push(change);
      }
      prev = h;
    }
    return out;
  }

  async function socketState(asOfMs?: number): Promise<F1LiveState | null> {
    if (!(await ensureConnection())) return null;
    await refreshIfStale();
    // Live, OR finished-but-still-the-hub's-current-session (final classification stays up
    // instead of the whole tracker vanishing 2 min after the flag).
    const ended = finishedButCurrent();
    if (!sessionInfo || (!liveOrGrace() && !ended)) return null;

    const { nums, mode, rows, order, fastestLap } = classify();
    if (!nums.length) return null;

    const driverList: F1LiveDriver[] = Object.entries(drivers).map(([k, d]) => ({
      driver_number: +k,
      name_acronym: d.Tla ?? String(k),
      team_colour: d.TeamColour ?? "",
      team_name: d.TeamName ?? "",
      full_name: d.FullName ?? "",
    }));

    // Weekend tyre allocation — quali and race (matches the card's own visibility). Needs the
    // current session's own start time to know which past FP1–3/Quali sessions of the same
    // meeting count against the same allocation.
    if ((mode === "quali" || mode === "race") && sessionInfo.Meeting?.Name && sessionInfo.StartDate) {
      const beforeStartMs = Date.parse(sessionInfo.StartDate + "Z") - offsetMs(sessionInfo.GmtOffset);
      try {
        const weekendMap = await weekendTyresLeftForMeeting(sessionInfo.Meeting.Name, beforeStartMs, countNewSetsLive());
        for (const n of nums) if (weekendMap[n]) rows[+n].weekendTyresLeft = weekendMap[n];
      } catch {}
    }

    // Qualifying segment clock. Three states, in order:
    //   running  -> remainingMs counts down inside the segment
    //   ended    -> its clock hit zero; F1 hasn't started the next one yet (the ~7 min break)
    //   next-in  -> estimated countdown to the next segment's green light, during that break
    // `nextInMs` is an ESTIMATE (see QUALI_BREAK_MS); it's only shown during the break and is
    // replaced by the real clock the instant F1 starts the segment, so it can't drift.
    const qualiClock = (() => {
      const none = { remainingMs: null as number | null, segmentEnded: false, nextInMs: null as number | null, part: qualifyingPart };
      if (!qualifyingPart || !qualifyingPartHistory.length) return none;
      // F1 announces QualifyingPart 1 BEFORE the session starts — measured 13:46:45 for a
      // 14:00 qualifying, 13 min early. With no "Started" yet there is no running segment at
      // all, and counting from the announcement had Q1's 18 min clock already down to 7:21
      // three minutes before the session began. Show the segment chip, but no clock, until
      // F1 actually goes green.
      // Has the CURRENTLY-ANNOUNCED part actually gone green? F1 announces the next part
      // during the break (Q2 announced ~1 min before its green light), so qualifyingPart
      // flips early. Comparing the last "Started" against this part's announcement is what
      // distinguishes "Q2 is running" from "Q2 is announced but we're still in the break" —
      // without it the board read "Q2 ENDED" during the Q1->Q2 gap.
      const announcedAt = qualifyingPartHistory.at(-1)!.startMs;
      const partHasStarted = segmentStartedTs != null && segmentStartedTs >= announcedAt;
      if (!partHasStarted) {
        // Nothing has run yet at all (pre-session) — no clock, no "ended".
        if (qualifyingPart <= 1 && segmentStartedTs == null) return none;
        // Otherwise the PREVIOUS part just ended and we're counting down to this one.
        const prevEnd = [...statusHistory].reverse().find((h) => h.status === "Finished")?.ts ?? null;
        const brk = measuredBreakMs() ?? QUALI_BREAK_MS;
        const until = prevEnd != null ? prevEnd + brk - Date.now() : null;
        return {
          remainingMs: 0,
          segmentEnded: true,
          nextInMs: until != null && until > 0 ? until : null,
          part: Math.max(1, qualifyingPart - 1),
        };
      }
      const now = Date.now();
      const segStart = qualiSegmentStart();

      // Is the CURRENT segment over? Answered by F1's own transitions where possible — a
      // "Finished" later than the last "Started" means we're in the break — and only falling
      // back to the assumed duration when the feed hasn't said so yet. That matters because
      // a red-flagged or extended segment doesn't respect the assumed 12/10/8 at all.
      const lastStarted = [...statusHistory].reverse().find((h) => h.status === "Started")?.ts ?? null;
      const lastFinished = [...statusHistory].reverse().find((h) => h.status === "Finished")?.ts ?? null;
      const finishedPerFeed = lastFinished != null && (lastStarted == null || lastFinished > lastStarted);
      const assumedEndsAt = segStart + qualiSegmentMs(qualifyingPart, sessionInfo.Name);
      const segEndedAt = finishedPerFeed ? lastFinished! : assumedEndsAt;

      // The clock reaching zero is NOT the end of a segment: every car already on a flying lap
      // gets to finish it, and at Monza that is ~80 s during which the board used to read
      // "Q3 ENDED" while Q3 was still being decided. F1's own "Finished" is the real signal, so
      // while the feed is still talking to us that is the only thing allowed to end a segment.
      // The assumed 12/10/8 stays as a backstop for a feed gone quiet, but only after a lap's
      // grace — until then the clock simply shows 0:00, which is what a timing screen does.
      // F1's own segment clock, when it has sent one. It stops for a red flag and resumes where
      // it was; the assumed 12/10/8 cannot. Singapore SQ1 2026 was stopped: counting the assumed
      // 12 min the board read "SQ1 ENDED" at 12:44 while F1's clock still had 5:32 to run, then
      // restarted at 12:00 when the session resumed.
      if (!finishedPerFeed && sessionClock) {
        const left = sessionClock.running
          ? Math.max(0, sessionClock.remainingMs - (now - sessionClock.atMs))
          : sessionClock.remainingMs;
        // Run out and stopped, and F1 still hasn't said "Finished": the last-lap grace, then the
        // backstop below takes over.
        const ranOut = left === 0 && !sessionClock.running && now > sessionClock.atMs + QUALI_LAST_LAP_GRACE_MS;
        if (!ranOut) return { remainingMs: left, segmentEnded: false, nextInMs: null as number | null, part: qualifyingPart };
      }
      if (!finishedPerFeed && !sessionClock && now < assumedEndsAt + QUALI_LAST_LAP_GRACE_MS) {
        return {
          remainingMs: Math.max(0, assumedEndsAt - now),
          segmentEnded: false,
          nextInMs: null as number | null,
          part: qualifyingPart,
        };
      }
      if (qualifyingPart >= QUALI_LAST_PART) return { remainingMs: 0, segmentEnded: true, nextInMs: null as number | null, part: qualifyingPart };

      // Break length: MEASURED from this same session's earlier Finished -> Started
      // transition when one has already happened (Q1->Q2 teaches us Q2->Q3), falling back to
      // the value measured at Zandvoort only for the first break of a session. Self-correcting
      // rather than trusting one hardcoded number across every event.
      const breakMs = measuredBreakMs() ?? QUALI_BREAK_MS;
      const untilNext = segEndedAt + breakMs - now;
      return { remainingMs: 0, segmentEnded: true, nextInMs: untilNext > 0 ? untilNext : null, part: qualifyingPart };
    })();

    // Sectors at the map's playback instant (`asOf`), like the running order below. They used to
    // be served live on purpose — an earlier rewind keyed them by wall time, which overshot and
    // made them trail the car. On live Baku quali 2026 that left every time ~20 s AHEAD of the
    // dot: S3 appeared around Turn 20 and was cleared moments later by F1's new-lap reset, long
    // before the car on the map reached the line. Keyed by the map's own clock, a sector now
    // lands as its car finishes it on screen. Without `asOf` (no map) they stay live.
    if (asOfMs) {
      for (const n of nums) {
        const at = sectorsAt(n, asOfMs);
        if (at) rows[+n].sectors = at;
      }
    }

    // --- Running order, rewound to the map's playback clock ----------------------------
    // The dots render ~20s behind the freshest frame so they interpolate smoothly, and the
    // client sends that playback instant back as `asOf`. Until now `asOf` only filtered
    // segmentEvents/lapResets — positions, gaps, lap count and flags were all served at the
    // CURRENT instant, so the board showed an overtake roughly 20s before the dots performed
    // it. Confirmed by differential probe: a request with `asOf` 120s in the past returned
    // byte-identical rows, proving the parameter was doing nothing here.
    //
    // Only the running-order fields are rewound. Mini-sectors stay live on purpose (see the
    // note above), and tyre stints stay live too — they turn over at a pit stop, which the
    // board already signals through `in_pit`.
    let outOrder = order;
    // With the order, so the fastest lap changes hands as the car on the map finishes it — the
    // same instant its purple time appears in the Tyre Tracker's LAST column.
    let outFastest = fastestLap;
    let outLap = Number(lapCount?.CurrentLap ?? 0);
    let outTrack = trackStatus?.Status ?? null;
    let outStatus = sessionStatus?.Status ?? null;
    const liveSessionRemainingMs = (() => {
      if (!sessionClock) return null;
      return sessionClock.running ? Math.max(0, sessionClock.remainingMs - (Date.now() - sessionClock.atMs)) : sessionClock.remainingMs;
    })();
    let outClock = {
      remainingMs: qualiClock.remainingMs,
      segmentEnded: qualiClock.segmentEnded,
      nextInMs: qualiClock.nextInMs,
      part: qualiClock.part ?? qualifyingPart,
      sessionRemainingMs: liveSessionRemainingMs,
    };
    {
      const clockAt = lastTimingStamp ?? frameBuffer.at(-1)?.t ?? Date.now();
      if (!clockHistory.length || clockAt - clockHistory[clockHistory.length - 1].t > 500) {
        clockHistory.push({ t: clockAt, ...outClock });
        if (clockHistory.length > 400) clockHistory = clockHistory.slice(-300);
      }
      // Key these by the SAME clock the client's `asOf` is derived from: F1's own position
      // timestamps (see pushFrames — `Date.parse(f.Timestamp)`), NOT local wall time. Keying
      // by Date.now() put the snapshots on a clock running ahead of the frame clock by the
      // feed's delivery latency, so the rewind overshot.
      //
      // Measured against wall time at Zandvoort, lag behind live: the car dots sit ~24.1s back
      // (Date.now() − asOf; note `since` − asOf reads only ~18s, because the newest frame the
      // client holds is itself 7-9s old — that is the wrong yardstick). The board read 27.4s
      // with Date.now() keying (~3.3s behind the dots) and 23.2s with the frame clock (~0.9s
      // ahead, inside the 0-3s the board is stale between polls anyway).
      recordOrder(rows, order, fastestLap);
      if (asOfMs) {
        // Newest snapshot at or before the requested instant. If the buffer doesn't reach that
        // far back yet (fresh connection), the oldest one is the closest honest answer.
        let pick: (typeof orderHistory)[number] | undefined;
        for (const h of orderHistory) {
          if (h.t <= asOfMs) pick = h;
          else break;
        }
        pick ??= orderHistory[0];
        if (pick) {
          outOrder = pick.order.filter((n) => rows[n]);
          outLap = pick.currentLap;
          outTrack = pick.trackStatus;
          outStatus = pick.sessionStatus;
          outFastest = pick.fastestLap;
          // The whole row, so nothing on the board or the Tyre Tracker runs ahead of the cars:
          // a best lap before the car finished it, a new compound before it pitted. Sectors have
          // their own finer log (above); the weekend allocation doesn't move during a session.
          for (const [k, v] of Object.entries(pick.by)) {
            const r = rows[+k];
            if (r) Object.assign(r, v, { sectors: r.sectors, weekendTyresLeft: r.weekendTyresLeft });
          }
        }
        // The clocks, as of the same instant. A running one has counted down since it was noted.
        const held = clockHistory.findLast((c) => c.t <= asOfMs) ?? clockHistory[0];
        if (held) {
          const gone = sessionClock?.running === false ? 0 : Math.max(0, asOfMs - held.t);
          outClock = {
            remainingMs: held.remainingMs != null && !held.segmentEnded ? Math.max(0, held.remainingMs - gone) : held.remainingMs,
            segmentEnded: held.segmentEnded,
            nextInMs: held.nextInMs != null ? Math.max(0, held.nextInMs - gone) : null,
            part: held.part,
            sessionRemainingMs: held.sessionRemainingMs != null ? Math.max(0, held.sessionRemainingMs - gone) : null,
          };
        }
      }
    }

    return {
      mode,
      session: { location: sessionInfo.Meeting?.Location ?? sessionInfo.Meeting?.Circuit?.ShortName ?? "F1", session_name: sessionName() },
      circuitKey: sessionInfo.Meeting?.Circuit?.Key,
      drivers: driverList,
      order: outOrder,
      rows,
      frames: recentFrames(),
      totalLaps: mode === "race" ? Number(lapCount?.TotalLaps ?? 0) : 0,
      currentLap: outLap,
      fastestLap: outFastest,
      trackStatus: outTrack,
      weather,
      sessionStatus: outStatus,
      suspendedRestartMs: restartAtMs(),
      restartLabel: restartLabel(),
      telFrames: telBuffer.slice(-200), // ~45s at ~4Hz
      qualifyingPart: outClock.part,
      qualifyingRemainingMs: outClock.remainingMs,
      // From F1's clock, never from EndDate: a scheduled end cannot know about a red flag, so
      // it would have run 18 minutes fast through Madrid FP3 and then sat at zero while the
      // session was still going.
      sessionRemainingMs: outClock.sessionRemainingMs,
      sessionClockRunning: sessionClock ? sessionClock.running : null,
      qualifyingSegmentEnded: outClock.segmentEnded,
      nextQualifyingSegmentInMs: outClock.nextInMs,
      // Two different situations, because the green light is known at different times.
      // REPLAY-style (the whole session already loaded): sessionStartedTs is known up front,
      // so the formation lap is simply "before it".
      // LIVE: the "Started" event HASN'T HAPPENED YET during the formation lap — that's the
      // whole point of it — so sessionStartedTs is still null and `now < sessionStartedTs`
      // could never once be true. Live formation lap is instead "a race is running, cars are
      // on their lap, and no green light has arrived": LapCount is published (CurrentLap 1)
      // while SessionStatus is still Inactive. Measured during the Zandvoort Sprint at
      // 10:01:52Z — LapCount {CurrentLap:1,TotalLaps:24}, SessionStatus "Inactive", and no
      // "Started" anywhere in StatusSeries.
      // F1 publishes CurrentLap 1 BEFORE the formation lap begins, so that alone also covered the
      // cars sitting on the grid through a delayed start (Sepang 2026: rain, start delayed, all 22
      // cars at 0 km/h while the site said "Formation lap"). With car positions, it now also takes
      // the field actually driving off. Without them (anonymous connection) there is no way to
      // tell, so the old rule stands.
      // A suspended start cancels the formation lap; the next one is latched afresh once the field
      // drives off again with the red flag gone (driving into the pit lane under red is not it).
      ...(() => {
        const sus = sessionStartedTs == null ? startSuspendedAt() : null;
        if (sus != null && formationSeenAt != null && formationSeenAt < sus) formationSeenAt = null;
        return {};
      })(),
      startSuspended:
        !ended &&
        mode === "race" &&
        sessionStartedTs == null &&
        startSuspendedAt() != null &&
        formationSeenAt == null,
      formationLap:
        !ended &&
        mode === "race" &&
        ((sessionStartedTs != null
          ? Date.now() < sessionStartedTs
          : Number(lapCount?.CurrentLap ?? 0) >= 1 &&
            // Without positions a suspension can't be told apart from the next formation lap, so it
            // holds until the race starts rather than claiming both at once.
            ((anonymous && startSuspendedAt() == null) ||
              (!anonymous &&
                (formationSeenAt ??= fieldMoving() && (startSuspendedAt() == null || trackStatus?.Status !== "5") ? Date.now() : null) !=
                  null))) ||
          restartFormationLap()),
      // Not started, and either Race Control has said so or it's well past the scheduled start.
      // Races additionally need the field to still be on the grid (no formation lap yet, start
      // not suspended). Never at the scheduled minute itself: the formation lap takes a few
      // seconds to show in the feed, and São Paulo 2026 flashed START DELAYED at 14:00 while the
      // field left on time.
      startDelayed:
        !ended &&
        (mode !== "race" || !anonymous) &&
        sessionStartedTs == null &&
        formationSeenAt == null &&
        startSuspendedAt() == null &&
        (startDelayAnnounced() || (scheduledStartMs() ?? Infinity) + START_DELAY_GRACE_MS < Date.now()),
      mapAvailable: !anonymous,
      sessionEnded: ended,
      // Only what's still ahead of the dots is useful to the client; anything older has
      // already been folded into the rows above.
      segmentEvents: asOfMs ? segmentEvents.filter((e) => e.t > asOfMs) : [],
      lapResets: asOfMs ? lapResets.filter((e) => e.t > asOfMs) : [],
      sectorEvents: asOfMs ? sectorEventsAfter(asOfMs) : [],
      ahead: asOfMs ? changesAhead(asOfMs) : [],
      // False when the sectors are live rather than at the map's instant (no `asOf` yet): the
      // page then waits for synced ones instead of showing these and jumping back 20 s later.
      sectorsSynced: asOfMs != null,
    };
  }

  /**
   * Live championship projection from the feed — instant updated points during/right
   * after a Sprint or Race, keyed by driver TLA and constructor name. `round` is the
   * meeting number so the client can prefer Jolpica once it has caught up.
   */
  async function getChampionship(): Promise<{
    available: boolean;
    round?: number;
    driverPoints?: Record<string, number>;
    constructorPoints?: Record<string, number>;
  }> {
    if (!(await ensureConnection())) return { available: false };
    await refreshIfStale();
    if (!championship?.Drivers) return { available: false };

    const driverPoints: Record<string, number> = {};
    for (const [num, d] of Object.entries(championship.Drivers)) {
      const tla = drivers[num]?.Tla;
      if (tla && d.PredictedPoints != null) driverPoints[tla] = d.PredictedPoints;
    }
    const constructorPoints: Record<string, number> = {};
    for (const t of Object.values(championship.Teams ?? {})) {
      if (t.TeamName && t.PredictedPoints != null) constructorPoints[t.TeamName] = t.PredictedPoints;
    }
    if (!Object.keys(driverPoints).length) return { available: false };
    return { available: true, round: sessionInfo?.Meeting?.Number ?? 0, driverPoints, constructorPoints };
  }

  /** Race control messages for the current event — only while a session is live. */
  /**
   * Race control announces a restart as circuit-LOCAL wall clock ("RACE WILL RESUME AT 15:33"),
   * with no date and no zone. The message's own Utc stamp supplies the date and GmtOffset the
   * zone, so this reconstructs the actual instant rather than trusting the viewer's clock to
   * be in the circuit's timezone. Takes the most recently SENT such message — a delayed restart
   * is announced again with a later time, and the newest one wins.
   */
  /** What the latest announced start/resume time is FOR, worded for the countdown chip. */
  function restartLabel(): string | null {
    let best: { sent: number; msg: string } | null = null;
    for (const m of Object.values(raceControl)) {
      if (!/(?:RESUME(?:D)?|START(?:S)?) AT \d{1,2}:\d{2}/i.test(m.Message ?? "") || !m.Utc) continue;
      const sent = Date.parse(m.Utc + "Z");
      if (Number.isFinite(sent) && (!best || sent > best.sent)) best = { sent, msg: m.Message ?? "" };
    }
    if (!best) return null;
    if (/FORMATION LAP/i.test(best.msg)) return "FORMATION LAP IN";
    if (/RESUME/i.test(best.msg)) return "RESUMES IN";
    return "STARTS IN";
  }

  function restartAtMs(): number | null {
    const off = offsetMs(sessionInfo?.GmtOffset);
    let bestSent = -Infinity;
    let target: number | null = null;
    for (const m of Object.values(raceControl)) {
      // "RACE WILL RESUME AT 14:30", and before a suspended start "FORMATION LAP WILL START AT".
      const hit = /(?:RESUME(?:D)?|START(?:S)?) AT (\d{1,2}):(\d{2})/i.exec(m.Message ?? "");
      if (!hit || !m.Utc) continue;
      const sent = Date.parse(m.Utc + "Z");
      if (!Number.isFinite(sent) || sent <= bestSent) continue;
      // Calendar date at the circuit when the message was sent.
      const localDay = new Date(sent + off);
      target =
        Date.UTC(localDay.getUTCFullYear(), localDay.getUTCMonth(), localDay.getUTCDate(), +hit[1], +hit[2]) - off;
      bestSent = sent;
    }
    // Only a time still ahead: an announcement already overtaken (Sepang 2026: "FORMATION LAP
    // WILL START AT 15:40", then the start was suspended at 15:45) read "RESUMES IN 0:00".
    return target != null && target > Date.now() ? target : null;
  }

  /**
   * Formation laps that follow a red-flag restart. The existing `formationLap` below cannot see
   * these: it is pinned to `sessionStartedTs`, the FIRST "Started" (lights out), so once a race
   * has begun `now < sessionStartedTs` is permanently false. Measured at Zandvoort 2026: the
   * field was non-racing from 13:33:04 (restart) to 13:39:53 (standing start), across laps 3-5,
   * while formationLap reported false and the lap counter climbed as though racing.
   *
   * Detected from race control's own words rather than inferred — F1 states it outright
   * ("STANDING START" on lap 3, "EXTRA FORMATION LAP" on lap 4). TrackStatus is no help: it read
   * "1" (green) throughout, the same trap as the red flag itself.
   *
   * LIMITATION: this feed publishes no explicit "green" message for a standing restart — the
   * only precise marker of the actual start was the gaps compressing at launch, which is a
   * display artefact, not a signal. So the window is closed off the lap counter instead: the
   * announcement lands on lap n, the formation lap is n+1, and the field starts at the end of
   * it. That clears one lap late in the worst case rather than dropping the indicator early.
   */
  /** At least half the cars on the map moving above 30 km/h over the newest ~1.5 s of GPS —
   *  the whole field driving off together, which only happens on the formation lap (or racing).
   *  Reconnaissance laps are a few cars at a time and never reach half. */
  function fieldMoving(): boolean {
    const b = frameBuffer.at(-1);
    if (!b) return false;
    let k = frameBuffer.length - 1;
    while (k > 0 && b.t - frameBuffer[k].t < 1500) k--;
    const a = frameBuffer[k];
    const dt = (b.t - a.t) / 1000;
    if (!a || dt < 0.5) return false;
    let cars = 0;
    let moving = 0;
    for (const [n, [x, y]] of Object.entries(b.c)) {
      const p = a.c[n];
      if (!p) continue;
      cars++;
      // Position units are decimetres.
      if ((Math.hypot(x - p[0], y - p[1]) / 10 / dt) * 3.6 > 30) moving++;
    }
    return cars >= 10 && moving * 2 >= cars;
  }

  /** Latest Race Control message suspending or aborting the START (before lights out), epoch ms.
   *  Sepang 2026: "STARTING PROCEDURE SUSPENDED" mid-formation lap, with a red flag. */
  function startSuspendedAt(): number | null {
    let at: number | null = null;
    for (const m of Object.values(raceControl)) {
      if (!/STARTING PROCEDURE SUSPENDED|START(?:ING PROCEDURE)? ABORTED/i.test(m.Message ?? "") || !m.Utc) continue;
      const t = Date.parse(m.Utc + "Z");
      if (Number.isFinite(t) && (at == null || t > at)) at = t;
    }
    return at;
  }

  /** Race Control's own word that the start is late, before it happens: "DELAYED START",
   *  "START OF SESSION WILL BE DELAYED", or a new time ("FORMATION LAP WILL START AT 14:10",
   *  "SESSION WILL START AT 12:50"). Wording from every 2026 session's messages. Only read while
   *  the session hasn't started, so Q2/Q3 notices never count. */
  function startDelayAnnounced(): boolean {
    return Object.values(raceControl).some((m) => START_DELAY_WORDS.test(m.Message ?? ""));
  }

  /** The race's scheduled start, epoch ms, or null if F1 hasn't published it. */
  function scheduledStartMs(): number | null {
    if (!sessionInfo?.StartDate) return null;
    const ms = Date.parse(sessionInfo.StartDate + "Z") - offsetMs(sessionInfo.GmtOffset);
    return Number.isFinite(ms) ? ms : null;
  }

  function restartFormationLap(): boolean {
    if ((sessionStatus?.Status ?? "") !== "Started") return false;

    // Only messages AFTER a suspension count — that is what makes it a RESTART. F1 emits
    // "STANDING START" at the normal start as well (2026 Dutch GP: 13:01:10 lap 1, then
    // 13:33:47 lap 3 for the real restart), so matching it unconditionally flagged the opening
    // laps of the race as a formation lap and withheld the lap counter until the red flag
    // cleared it by accident.
    let suspendedAt = -Infinity;
    for (const h of statusHistory) if (h.status === "Aborted" && h.ts > suspendedAt) suspendedAt = h.ts;
    if (suspendedAt === -Infinity) return false;

    // Object.values(raceControl) is keyed by message id, NOT chronological, so both ends have
    // to come from an explicit sort rather than iteration order.
    const notices: { ts: number; lap: number }[] = [];
    for (const m of Object.values(raceControl)) {
      if (!/EXTRA FORMATION LAP|STANDING START/i.test(m.Message ?? "")) continue;
      const ts = m.Utc ? Date.parse(m.Utc + "Z") : NaN;
      const lap = Number(m.Lap ?? 0) || 0;
      if (!Number.isFinite(ts) || ts < suspendedAt || lap <= 0) continue;
      notices.push({ ts, lap });
    }
    if (!notices.length) return false;
    notices.sort((a, b) => a.ts - b.ts);
    // Formation runs to max(firstAnnouncedLap + 1, newestAnnouncedLap).
    //
    // The two message types do not mean the same thing, which is why one constant could never
    // fit both. "STANDING START" is the procedure notice, issued a lap BEFORE the field forms
    // up; "EXTRA FORMATION LAP" names the lap it applies to and pushes the restart back. So the
    // first notice sets the floor and any later message can only extend it.
    //
    // Checked against both 2026 restarts, and both windows inside them:
    //   Italy      SS lap 4, EFL lap 5, SS lap 5 -> max(5, 5) = 5; formation 4-5, racing 6
    //   Zandvoort  SS lap 3, EFL lap 4           -> max(4, 4) = 4; formation 3-4, racing 5
    // Lap times confirm it: Monza lap 5 took 200 s, lap 6 took 166 s (grid wait, then racing),
    // against ~85 s for a green lap.
    //
    // Both simpler rules were wrong in one direction: `<= newest + 1` held the board in
    // formation through a whole racing lap, and `<= newest` called the gap between the two
    // notices racing.
    const lastForming = Math.max(notices[0].lap + 1, notices[notices.length - 1].lap);
    return Number(lapCount?.CurrentLap ?? 0) <= lastForming;
  }

  /**
   * Race Control as of `asOfMs` on the map's clock (the playback instant the client is drawing,
   * ~20 s behind the feed). Without it, a flag or an incident was listed before the cars on the
   * map had reached it — the board and the map were already rewound; this drawer was not.
   */
  async function getRaceControl(asOfMs?: number, aheadMs = 0): Promise<{
    available: boolean;
    trackStatus?: { Status?: string; Message?: string } | null;
    statusAhead?: { t: number; status: string | null }[];
    messages?: RcMessage[];
  }> {
    if (!(await ensureConnection())) return { available: false };
    await refreshIfStale();
    if (!sessionInfo || !liveOrGrace()) return { available: false };
    const all = Object.values(raceControl).filter((m) => m.Message);
    if (!all.length) return { available: false };
    const issuedAt = (m: RcMessage) => (m.Utc ? Date.parse(m.Utc.endsWith("Z") ? m.Utc : `${m.Utc}Z`) : NaN);
    // Everything due in the next few seconds comes too: the feed is ~20 s ahead of the map, so
    // it's already known, and the page reveals each as the map reaches it rather than on the
    // next poll.
    const messages = all
      .filter((m) => !asOfMs || !(issuedAt(m) > asOfMs + aheadMs))
      .map((m) => ({ ...m, t: issuedAt(m) }))
      .sort((a, b) => (b.Utc ?? "").localeCompare(a.Utc ?? ""))
      .slice(0, 150);
    let status = trackStatus;
    if (asOfMs && trackStatusLog.length) {
      // Newest change at or before the instant; if the log doesn't reach back that far (fresh
      // connection), its oldest entry is the closest honest answer.
      let pick = trackStatusLog[0];
      for (const e of trackStatusLog) if (e.t <= asOfMs) pick = e;
      status = pick.status === trackStatus?.Status ? trackStatus : { Status: pick.status ?? undefined };
    }
    const statusAhead = asOfMs ? trackStatusLog.filter((e) => e.t > asOfMs && e.t <= asOfMs + aheadMs) : [];
    return { available: true, trackStatus: status, statusAhead, messages };
  }

  /** Lightweight "is a session live and which one" — for the hero + schedule. */
  async function getLiveStatus(): Promise<{
    live: boolean;
    name?: string;
    type?: string;
    endedAt?: number; // epoch ms the current session ended (drives the hero flip)
    round?: number; // meeting/round number of the current session
    /** A start time Race Control has announced for this session, before it has started. */
    announcedStart?: { label: string; ms: number };
    /** The feed's session ("Qualifying"…) while it hasn't started — a later official start
     *  from another source (FIA timetable, liveConfig) can then hold off "live". */
    notStarted?: string;
  }> {
    if (!(await ensureConnection())) return { live: false };
    await refreshIfStale();
    if (!sessionInfo) return { live: false };
    const live = liveNow(); // also maintains endedAt
    const announced = sessionStartedTs == null ? restartAtMs() : null;
    return {
      live,
      name: sessionName(),
      type: sessionInfo.Type,
      endedAt: endedAt ?? undefined,
      round: sessionInfo.Meeting?.Number,
      ...(announced != null && sessionInfo.Name ? { announcedStart: { label: sessionInfo.Name, ms: announced } } : {}),
      ...(sessionStartedTs == null && sessionInfo.Name ? { notStarted: sessionInfo.Name } : {}),
    };
  }

  /**
   * The just-ended RACE weekend (main Grand Prix only), once it's over — so the hero can
   * flip to the next round 5 min after the flag. Null until then / without a token.
   */
  async function getEndedWeekend(): Promise<{ round: number; flipReady: boolean } | null> {
    if (!(await ensureConnection())) return null;
    await refreshIfStale();
    if (!sessionInfo) return null;
    liveNow(); // maintain endedAt
    // The doc above says "main Grand Prix only" — enforce it. A SPRINT arrives with
    // Type "Race" (Name "Sprint"), so a type check alone treats Saturday's sprint as the
    // Grand Prix and flips the hero to the NEXT round while qualifying and the actual race
    // are still to come that weekend. Confirmed against the feed: Zandvoort's sprint reported
    // Name "Sprint", Type "Race", Meeting "Dutch Grand Prix".
    const name = (sessionInfo.Name ?? "").toLowerCase();
    const isGrandPrixRace = (sessionInfo.Type ?? "").toLowerCase() === "race" && !name.includes("sprint");
    if (!isGrandPrixRace || endedAt == null) return null;
    return { round: Number(sessionInfo.Meeting?.Number ?? 0), flipReady: Date.now() >= endedAt + WEEKEND_FLIP_MS };
  }

  async function socketResults(): Promise<SessionResult | null> {
    if (!(await ensureConnection())) return null;
    await refreshIfStale();
    if (!sessionInfo) return null;
    // A session that hasn't started has no result, whatever its feed carries. The evening before
    // the Mexico City race, F1 ran an exercise under that race's session (Race Control: "MEDICAL
    // INTERVENTION EXERCISE") with a full classification and a finished status. It was served as
    // "Mexico City Grand Prix · Race · RESULT" a day early, stored, and — stamped with the
    // race's own end time, tomorrow — held the hero ticker until then.
    const startMs = sessionInfo.StartDate ? Date.parse(sessionInfo.StartDate + "Z") - offsetMs(sessionInfo.GmtOffset) : NaN;
    if (Number.isFinite(startMs) && Date.now() < startMs - PRE_START_LIVE_MS) return null;
    const { nums, mode, rows, order } = classify();
    if (!nums.length) return null;
    const runningNow = liveNow();
    // Complete means the SESSION is over — not a segment. F1 sends SessionStatus "Finished" at
    // the end of Q1 and Q2 as well as Q3, so reading it directly marked the Q2 standings as the
    // final result at the Q2->Q3 break. That got captured to the store, and with nobody
    // watching the end of Q3 it was served as the qualifying result long after it was wrong.
    // liveNow() already knows a qualifying session is still running between segments.
    const complete = !runningNow && (sessionInfo.ArchiveStatus?.Status === "Complete" || ENDED.has((sessionStatus?.Status ?? "").toLowerCase()));
    // F1's hub switches to the next session well before it starts, so pre-race this held the
    // RACE with a full grid but no lap times — the hero ticker showed "Race · RESULT" listing
    // positions nobody had earned yet. Neither running nor finished means there is no result
    // here to show: return null and let the caller fall back to the last session that
    // actually finished (qualifying), which is what belongs on the ticker until lights out.
    if (!runningNow && !complete) return null;
    const off = offsetMs(sessionInfo.GmtOffset);
    const endedAtMs = sessionInfo.EndDate
      ? Date.parse(sessionInfo.EndDate + "Z") - off
      : complete && sessionFinishedTs != null
        ? sessionFinishedTs // no scheduled end (a relabelled session): F1's own flag time
        : sessionInfo.StartDate
          ? Date.parse(sessionInfo.StartDate + "Z") - off + 9_000_000 // ~2.5h after start if no EndDate
          : undefined;
    // A classification is only a result once every car in it has a name. On a fresh
    // connection — every cold serverless request — TimingData can land before DriverList,
    // and falling back to the car number put "12", "1", "4" on the hero ticker for a poll
    // until the names arrived. Step aside instead: the snapshot or archive tier below has
    // names, and a warm connection answers correctly on the next poll.
    if (order.some((n) => !drivers[n]?.Tla)) return null;
    return {
      session_name: sessionName(),
      mode,
      complete,
      live: runningNow,
      endedAtMs,
      top: order.map((n) => ({ pos: rows[n].position, tla: drivers[n]!.Tla!, team_colour: drivers[n]?.TeamColour ?? "", best: rows[n].best, gap: rows[n].gap_to_leader })),
    };
  }

  return {
    ensureConnection,
    connectAndCollect,
    disconnect,
    socketState,
    getChampionship,
    getRaceControl,
    getLiveStatus,
    getEndedWeekend,
    socketResults,
  };
}

/* --------------------------- the site's persistent singleton --------------------------- */
// One shared connection for the lifetime of the server process. Uses the site's own
// F1_TV_TOKEN when it's set (full data, unchanged), and falls back to an ANONYMOUS
// connection when it isn't — which still serves timing/tyres/race control/results in real
// time, instead of the hours-late static archive the tokenless deploy used to be stuck with.
const ownerSession = createLiveSocketSession({ allowAnonymous: true });

/* ---------------------------------- LIVE · socket ---------------------------------------- */
/** Timing board, tyres, sectors, and — with a token — car positions and telemetry. */
export const liveSocketState = ownerSession.socketState;
/** Projected championship points. Almost certainly token-gated — see the evidence note on
 *  /api/championship. Tokenless deployments compute points from the classification instead. */
export const liveSocketChampionship = ownerSession.getChampionship;
/** Flags, investigations, restart announcements. Works tokenless. */
export const liveSocketRaceControl = ownerSession.getRaceControl;
/** live · name · type · endedAt · round for the current session. Works tokenless. */
export const liveSocketStatus = ownerSession.getLiveStatus;
/** The just-ended Grand Prix weekend, for the hero flip. Works tokenless. */
export const liveSocketEndedWeekend = ownerSession.getEndedWeekend;
/** Classification of the current or most recently finished session. Works tokenless. */
export const liveSocketResults = ownerSession.socketResults;

/* ------------------------------ LIVE · token vs tokenless -------------------------------- */
/**
 * There is no separate "tokenless" entry point, and there cannot be a useful one: the socket
 * above is ONE connection per process, and whether it authenticated was decided at connect
 * time (`anonymous = !token`). Every caller shares it, so two functions over it would return
 * identical data by construction.
 *
 * What the token actually changes is narrow and measured: exactly two topics, Position.z and
 * CarData.z — the car positions and telemetry. Everything else the app shows (timing board,
 * tyres, sectors, race control, session status, results) is byte-for-byte identical with or
 * without one. So the difference is "is there a map", not "is there a different feed", and it
 * is reported per response as `mapAvailable`.
 *
 * To RUN the app as a tokenless deployment while holding a token, mask the two gated topics
 * rather than opening a second unauthenticated socket — see `maskTokenGated` in liveConfig.
 */

/** True when the site has a token configured. `mapAvailable` on a response is the better
 *  signal for "did we actually get the map", since a present token can still be expired. */
export function liveSocketHasToken(): boolean {
  return !!process.env.F1_TV_TOKEN?.trim();
}

/* --------------------------- per-visitor, bring-your-own-token --------------------------- */
/**
 * A visitor's own F1 TV token gets a session of its own — the same machinery as the owner's,
 * kept open between that visitor's polls. It used to be opened fresh for every poll, collect
 * 2.5 s and close: every request paid a connect, and with no history to rewind into, the
 * visitor's board, flags and lap times ran ~20 s ahead of their own map (the owner's feed is
 * served at the map's instant, `asOf`). Kept open, it builds that history.
 *
 * Still isolated and bounded: sessions are keyed by a hash of the token (never the token
 * itself), so no two tokens share one and none touches the owner's; each is bound to its own
 * token for its whole life (see ensureConnection); and each closes VISITOR_IDLE_MS after its
 * last poll, when its token expires, or the moment it fails. The token is held only by that
 * open connection — never logged, written anywhere, or put in a URL.
 */
const VISITOR_IDLE_MS = 60_000;
type VisitorEntry = { session: ReturnType<typeof createLiveSocketSession>; idle: ReturnType<typeof setTimeout> | null; ready: Promise<boolean> };
const visitorSessions = new Map<string, VisitorEntry>();

function closeVisitorSession(key: string) {
  const v = visitorSessions.get(key);
  if (!v) return;
  visitorSessions.delete(key);
  if (v.idle) clearTimeout(v.idle);
  void v.session.disconnect();
}

export async function liveSocketStateForVisitor(token: string, asOfMs?: number): Promise<VisitorSocketResult> {
  if (!looksLikeJwt(token)) return { status: "invalid_token" };
  const exp = decodeTokenExpiry(token);
  if (exp.expired) return { status: "invalid_token" };
  const expiresAt = exp.expiresAt ? Date.parse(exp.expiresAt) : null;

  // Outside the window around a scheduled session F1's feed has nothing to connect to. That is
  // not the token's fault — reporting it as "invalid" told visitors between race weekends that a
  // perfectly good token had been rejected.
  if (!(await feedWindowOpen())) return { status: "no_session" };

  const key = createHash("sha256").update(token).digest("hex");
  let v = visitorSessions.get(key);
  if (!v) {
    if (visitorSessions.size >= MAX_CONCURRENT_VISITOR_CONNECTIONS) return { status: "too_many" };
    const session = createLiveSocketSession({ token });
    // First poll: connect, and wait a moment so a few updates land beyond the snapshot.
    v = { session, idle: null, ready: session.connectAndCollect(token, VISITOR_COLLECT_MS).catch(() => false) };
    visitorSessions.set(key, v);
  }
  if (v.idle) clearTimeout(v.idle);
  v.idle = setTimeout(() => closeVisitorSession(key), Math.min(VISITOR_IDLE_MS, expiresAt != null ? Math.max(0, expiresAt - Date.now()) : VISITOR_IDLE_MS));
  try {
    if (!(await v.ready)) {
      closeVisitorSession(key);
      return { status: "invalid_token" };
    }
    const state = await v.session.socketState(asOfMs);
    return state ? { status: "ok", state } : { status: "no_session" };
  } catch {
    closeVisitorSession(key);
    return { status: "invalid_token" };
  }
}
