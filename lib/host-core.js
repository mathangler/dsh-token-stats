/**
 * dsh-token-stats — host core.
 *
 * Transport-free: this module never touches `req`/`res` and never registers a
 * route, so the whole statistics pipeline is unit-testable in plain Node
 * (`lib/index.js` is the only adapter that knows about HTTP).
 *
 * ## Where the numbers come from
 *
 * The harness records billed usage on assistant settlements. An
 * `assistant/message` carries the final sample in `data.usage`, and the
 * provider/model that produced it on `data.message.source`. Either settlement
 * kind (`assistant/message` or `assistant/attempt`) can also carry the final
 * sample as a raw `usage` chunk in `data.stream`. An `assistant/attempt` has no
 * route of its own, so when it follows a routed message the fold attributes it
 * to that most recent route (or the unknown-model bucket when none is known).
 * That makes the fold richer than the platform's turn-level helper:
 *
 * - the platform's own `deriveTurnTokenUsage()` is turn-level and collapses its
 *   `routes` to a list without per-route numbers, so it cannot answer
 *   "which model spent this?" — and it returns `undefined` for any turn that
 *   contains a compaction. Measured on this machine: it accounts for 294.7M
 *   tokens where the message-level fold accounts for 340.2M, i.e. it silently
 *   loses ~13% of real usage. It is therefore used only as a cross-check in the
 *   test suite, never as the primary source.
 * - On every turn where the deriver does produce a value, the fold below must
 *   reproduce all reported buckets; `test/host-core.test.mjs` checks that against
 *   the real logs on this machine.
 *
 * ## The replacement rule
 *
 * A single billed attempt can emit more than one usage sample (a streaming
 * attempt sample and then its final message, for example). The platform's
 * `tokenUsage` projection keeps one replaceable slot per `(turn, step)`: a new
 * sample for that pair replaces the previous one's buckets. `llm/retry-started`,
 * or a billed `assistant/attempt` whose stream reached its `finish` chunk,
 * closes that slot so the next sample is added as another attempt instead.
 * `assistant/attempt` with usage and no message is therefore real billed usage,
 * not a separator; an attempt without a usage sample changes nothing.
 *
 * ## Forked sessions
 *
 * A seeded (forked) session's durable log *contains* its parent's events as a
 * leading prefix. `inheritedEventCount` is that prefix length, and the fold
 * skips it — otherwise every fork would be counted twice.
 *
 * ## Why a live session is observed rather than read
 *
 * The session being written right now is both the largest log on the machine and
 * the only one that changes between two scans, so it decides the cost of a
 * refresh. Reading it through `readSession` hands back a deep copy of the whole
 * event graph (every event is `structuredClone`d) and validating it replays the
 * log — ~4.9s for the 4.9k-event / ~31MB session measured here, on the host's
 * only thread. `observeSession` publishes the same log as a lazy snapshot plus
 * an O(1) last-seq cursor, and the fold only needs to read it, so a refresh now
 * costs tens of milliseconds instead of seconds.
 *
 * @module dsh-token-stats/host-core
 */
import { copyFile, mkdir, open, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Durable rollup layout version; an unknown version is discarded. */
/**
 * Bumped to 3 when the per-day efficiency counters joined the entry.
 *
 * The counters cannot be derived from a total, so an entry written before them has to
 * be read again rather than trusted: `loadDurable` stamps a stats-less row with the
 * previous version, which makes `collect` treat it as a placeholder and re-read it on
 * the next scan. That is one bounded catch-up round after the upgrade, not a permanent
 * gap.
 */
export const CACHE_VERSION = 4;

/**
 * Version of the token/attempt fold that produced an entry's day split.
 *
 * 0.11.0 aligns the replacement slot with the platform's `tokenUsage` fold and
 * counts usage carried only by `assistant/attempt`. Entries written before that
 * can be missing real tokens or have selected the wrong sample, so they must be
 * derived once more. The durable layout itself only gains optional top-level
 * fields, so this is tracked separately and older readers keep working.
 */
const ROLLUP_FOLD_VERSION = 2;

/**
 * Rollup versions this module can still read.
 *
 * Version 1 is read because discarding it is not free: it holds the per-day and
 * per-model contribution of every session the user has ever had, including the
 * ones whose logs are already deleted. Those contributions are the "lifetime"
 * figure, and they cannot be re-derived from anything — the logs are gone. A
 * version bump that simply threw the file away would therefore make the lifetime
 * total *shrink*, which is the one thing this module must never do. Reading v1
 * costs nothing: it needs no field this loader does not already accept.
 */
/**
 * The on-disk rollup's own version, separate from {@link CACHE_VERSION}.
 *
 * The two used to be the same number, which meant a cache reshape silently changed the
 * file format and an older reader discarded the whole rollup — a cold start that looks
 * like data loss. The file only gained optional fields (`stats` per session row, `s`
 * per day, and top-level `fold` / `store`), so older readers ignore them and this
 * reader accepts every shape it has ever written.
 */
const DURABLE_VERSION = 5;
const DURABLE_VERSIONS_READ = new Set([1, 2, 3, 4, 5]);

/**
 * How long a session must be missing from both the listing and the session store before
 * it is treated as deleted and folded into the deleted-sessions aggregate.
 *
 * Deleting is permanent in DSH (dsh-archived-session-delete removes the files; there is
 * no trash), so this is not a grace period for the deletion itself but a guard against
 * misreading the store: a store listing that silently came back short, a workspace
 * mount that was not there for one scan, a backup restored a few hours later. An entry
 * that comes back inside the window simply clears its mark and stays an ordinary row.
 */
const DELETED_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * How long a computed aggregate is served without rescanning.
 *
 * The browser half paints the previous answer immediately and revalidates
 * behind it, so this only decides how much CPU a burst of panel opens costs;
 * an explicit refresh always rescans.
 */
export const AGGREGATE_TTL_MS = 60 * 1000;

/** How long resolved model display names are reused before asking again. */
const NAMES_TTL_MS = 10 * 60 * 1000;

/**
 * How long resolving display names may hold a scan.
 *
 * One `llm.listModels` call took 538ms on this machine and an adapter may go to the
 * network; a scan that waited on it would turn a bad provider into a slow panel. Names
 * only decorate model rows — a timeout leaves the raw id in place.
 */
const NAMES_TIMEOUT_MS = 1500;

/** Beyond this many models the tail is folded into one "other" slice. */
export const MAX_MODELS = 8;

/**
 * How long one scan may spend deriving day/model splits from logs.
 *
 * A split is the only part of a session's numbers the platform does not record,
 * and deriving it means *decoding* that session's log. Measured on the corpus this
 * was tuned against: `persistence.open()` (the zstd decode) costs 1062ms for a 14MB
 * log and 435–715ms for 4–5MB ones, while reading the events out of a decoded log
 * costs 11–16ms and folding 18151 of them costs 10ms. So the entire cost of this
 * module's log work is the decode, and this budget is what bounds how many decodes
 * one scan may pay for.
 *
 * It is deliberately about a second: the panel must never wait on this work (it is
 * answered from maintained state), and the sessions not reached are picked up by
 * the scan after it.
 */
const SPLIT_BUDGET_MS = 1000;

/**
 * How many log decodes one scan may pay for, regardless of the time budget.
 *
 * The time budget alone is not a bound: it is checked *before* a decode, so a
 * single cold decode of a 14MB log (1062ms) blows straight through a 1s budget and
 * a scan that reads four sessions can cost 7.4s — which is exactly what was
 * measured in production. Counting decodes bounds the worst case directly.
 */
const MAX_DECODES_PER_SCAN = 2;

/**
 * The wider decode allowance while the efficiency counters are catching up.
 *
 * 0.4.0 added per-day turn and timing counters, which cannot be derived from anything
 * older than themselves: every session that was already placed has to be read once more.
 * At the steady-state allowance of two decodes per scan that is 119 sessions and an hour
 * of mostly "—" in the panel. The allowance is raised only while such sessions exist, and
 * the shorter budget below keeps each catch-up round from blocking the host for long: the
 * budget is the real bound, so this mainly lets many *small* logs through in one round.
 */
const MAX_DECODES_DURING_CATCH_UP = 8;

/** The shorter per-round budget used while catching the counters up. */
const CATCH_UP_BUDGET_MS = 600;

/**
 * How long one scan may run before it stops taking on new work.
 *
 * The per-decode budget cannot help if a service call never returns, and the only
 * call in a scan that can hang is `listSessions`. This is the cooperative ceiling:
 * the scan stops and publishes what it has rather than holding the host.
 */
const SCAN_DEADLINE_MS = 20 * 1000;

/**
 * How long to wait for one `listSessions` before giving up on that round.
 *
 * A hang guard, not a performance budget: a listing costs 70–112ms when this process
 * gets the CPU, and the only realistic way to exceed a minute is for the host to be
 * starved or genuinely stuck. Exceeding it skips the round rather than failing the
 * scan — the numbers this module reports are held in memory and stay valid either
 * way (see the degraded path in `collect`).
 */
const LIST_TIMEOUT_MS = 60 * 1000;

/**
 * How long one session-level metadata/log call may hold a scan.
 *
 * `scanDeadlineMs` is checked between sessions; it cannot rescue a scan from a single
 * `stat`/`open`/`observeSession`/`readEvents` promise that never settles. Each of those
 * calls is bounded individually now, so one stuck session fails alone instead of
 * leaving `inFlight` set forever and stopping every later refresh.
 */
const IO_TIMEOUT_MS = 30 * 1000;

/**
 * How often a scan enumerates the whole session store to recover archived sessions.
 *
 * Archiving or restoring happens a few times a day at most, so this trades a metadata
 * pass over the session directory for a stale total on sessions the listing dropped.
 * The first scan after boot always runs it, so what the panel shows after a restart is
 * already complete.
 */
const BACKFILL_INTERVAL_MS = 5 * 60 * 1000;

/**
 * How long to wait before retrying a round that could not list its sessions.
 *
 * Long enough that a starved host is not hammered, short enough that a momentary
 * stall does not leave the panel showing numbers it can no longer re-verify.
 */
const DEGRADED_RETRY_MS = 3000;

/**
 * How long a failed scan suppresses the next attempt.
 *
 * A scan that throws used to leave `stale` true forever, so the panel polled for
 * two minutes and then gave up — reported as "the refresh fails". The fix is to
 * report the failure and stop claiming the numbers are pending, but that would let
 * every follow-up request start another doomed scan. The cooldown stops the retry
 * storm while still recovering on its own.
 */
const FAILED_SCAN_COOLDOWN_MS = 15 * 1000;

/**
 * How long a scan waits before starting the round that finishes what it could not.
 *
 * The gap is only there to keep the host's single thread responsive: each round is
 * bounded, and the panel is answered from maintained state throughout, so this is
 * purely about not sitting in back-to-back decodes.
 */
const CATCHUP_DELAY_MS = 150;

/** Gap between ordinary background maintenance rounds (legacy/archived derivation). */
const MAINTENANCE_DELAY_MS = 500;

/**
 * How many catch-up rounds one run of unfinished work may chain.
 *
 * A guard, not a target: a round only chains while the previous one still reports
 * unfinished sessions, so a corpus that can be placed finishes in a few rounds.
 * After the cap, unfinished work continues on the slower rest interval below.
 */
const CATCHUP_MAX_ROUNDS = 40;

/**
 * How long to rest after the fast catch-up chain reached its round cap.
 *
 * The cap keeps a starved host responsive, but must not silently abandon work:
 * archived legacy sessions can need more rounds than the burst allowance. A slow
 * continuation keeps `pending`/`stale` truthful and resumes once the host is idle.
 */
const CATCHUP_REST_DELAY_MS = 30 * 1000;

/**
 * How long an explicit Refresh press waits for the scan it started.
 *
 * A press that answered instantly with the previous numbers and then relied on the
 * panel polling took 1.5-5s to show anything new, measured on a warm corpus where the
 * scan itself finishes in 150-600ms: the panel's first follow-up was 1.5s away, and a
 * scan spanning two follow-ups took 3.0s. Waiting this long for the scan that this
 * very press started turns the common case into one round trip that returns finished
 * numbers, while a slow scan still gets out of the way — the press then answers stale
 * and the panel keeps polling as before.
 *
 * Deliberately small: this is a courtesy wait on the request that asked for the work,
 * never on a request that merely reads state. A press is the one moment a user is
 * watching, and it is also the one moment where a bounded wait is cheaper than
 * making the browser ask again.
 */
const DEFAULT_PRESS_WAIT_MS = 500;

/** Model key used for messages whose route is missing or not a model route. */
export const UNKNOWN_MODEL_KEY = '__unknown__';

/** Model key for the folded tail beyond {@link MAX_MODELS}. */
export const OTHER_MODEL_KEY = '__other__';

/** Bucket order used by every array in this module and on the wire. */
export const BUCKET_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];

/** A business failure the route reports as HTTP 200 with a failure envelope. */
export class StatsError extends Error {
  /**
   * @param code - stable machine-readable code.
   * @param message - human-readable reason.
   */
  constructor(code, message) {
    super(message);
    this.name = 'StatsError';
    this.code = code;
  }
}

/**
 * Yield one macrotask, so work that is already waiting — an HTTP request whose
 * answer is sitting in the aggregate cache — runs between the synchronous parts
 * of a scan instead of after all of them.
 * @returns a promise resolved on the next turn of the event loop.
 */
const yieldToLoop = typeof setImmediate === 'function'
  ? () => new Promise((resolve) => { setImmediate(resolve); })
  : () => new Promise((resolve) => { setTimeout(resolve, 0); });

/**
 * Coerce one reported count to a non-negative safe integer.
 * @param value - candidate count from a durable usage sample.
 * @returns the count, or 0 when it is not a usable number.
 */
export function toCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Local calendar day for one event timestamp.
 *
 * Day boundaries follow the machine's local timezone, so "today" in the panel
 * matches the user's own clock; the stored key is the local calendar date.
 * @param ms - Unix epoch milliseconds.
 * @returns `YYYY-MM-DD` in local time.
 */
export function localDayKey(ms) {
  const d = new Date(ms);
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

/**
 * The host's current local calendar day, in the same coordinate system as the stored
 * day keys. The browser uses this instead of its own clock, so "today" and the preset
 * ranges stay aligned with the host that bucketed the data even when the client is in
 * another timezone.
 * @param options - resolved options (`dayKey` test seam).
 * @returns `YYYY-MM-DD`.
 */
function currentDayKey(options) {
  return typeof options.dayKey === 'function' ? options.dayKey(Date.now()) : localDayKey(Date.now());
}

/**
 * Fold one session's own events into a day × model bucket table.
 *
 * The buckets this produces are the panel's own per-day/per-model split. They are
 * reconciled against the platform's authoritative total for the same session
 * when one is available (see `options.total`), because the platform's
 * `tokenUsage` projection is the number every other surface reports and the two
 * must not disagree on screen.
 *
 * @param events - the session's events, with any forked prefix already removed.
 * @param options - `dayKey(ms)` override for tests, and `total` — the platform's
 *   four buckets for this session, when the projection cache had them.
 * @returns `{ days, samples, unpriced, total }` where `days[day][modelKey]` is a
 *   four-element bucket array, `samples` is how many usage samples were read, and
 *   `total` is the reconciled session total.
 */
export function createFolder(options = {}) {
  const dayKey = typeof options.dayKey === 'function' ? options.dayKey : localDayKey;
  /** One slot per billed attempt sample; the platform replacement rule updates it in place. */
  const slots = new Map();
  let slotSeq = 0;
  /** `turn:step` -> the slot still open to replacement by the same attempt's next sample. */
  const activeAttempts = new Map();
  /** Most recent routed model, used only when an attempt carries usage but no route. */
  let lastRoute;
  let turn = 0;
  let step = 0;
  let unpriced = 0;

  // Per-day efficiency counters, folded in the same pass as the tokens.
  //
  // Counting here rather than from a separate source is what makes a *daily*
  // efficiency figure possible at all: the platform's `sessionStats` unit is
  // whole-log, so it can answer "this session took 40 minutes" but never "last
  // Tuesday took 40 minutes". These events already pass through this loop, so the
  // counts cost one branch each.
  //
  // Attribution follows the panel's contract: a turn counts on the day it
  // *started* (its duration then covers the midnight it crossed), while steps and
  // tokens count on the day their event landed.
  /** @type {Map<string, { day: string, at: number, closed: boolean, ended: boolean, firstStepDay: string | null }>} */
  const turnSeen = new Map();
  let currentTurn = null;
  /** @type {Map<string, { at: number, day: string }>} */
  const stepStarts = new Map();
  /** @type {Map<string, { at: number, day: string }>} */
  const toolCalls = new Map();
  const countedMessages = new Set();
  /** @type {Record<string, { turns: number, steps: number, toolMs: number, llmMs: number, open: number }>} */
  const daily = {};
  const statsFor = (day) => {
    if (daily[day] === undefined) daily[day] = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 };
    return daily[day];
  };
  /**
   * The call id a tool event belongs to.
   *
   * A `tool/call` names it at `data.callId`, while a `tool/result` keeps it one level
   * down in the assembled message (`data.message.source.callId`, with a flat
   * `data.toolCallId` on some events). Reading only one shape silently paired nothing
   * and reported zero tool time.
   */
  const callIdOf = (data) => {
    if (data === null || typeof data !== 'object') return undefined;
    if (typeof data.callId === 'string') return data.callId;
    if (typeof data.toolCallId === 'string') return data.toolCallId;
    const message = data.message;
    const source = message === null || message === undefined ? undefined : message.source;
    if (source !== undefined && source !== null && typeof source === 'object' && typeof source.callId === 'string') {
      return source.callId;
    }
    return undefined;
  };

  /** The last raw chunk of one type in an assistant stream (platform record shape). */
  const lastStreamChunk = (stream, type) => {
    if (!Array.isArray(stream)) return undefined;
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const record = stream[index];
      if (record === null || typeof record !== 'object') continue;
      if (record.type === 'chunk' && record.chunk !== null && typeof record.chunk === 'object'
        && record.chunk.type === type) return record.chunk;
    }
    return undefined;
  };

  /** Usage carried by a settlement: explicit `data.usage` first, then its stream's last sample. */
  const usageOfSettlement = (data, allowExplicit) => {
    if (allowExplicit && data.usage !== null && typeof data.usage === 'object') return data.usage;
    const chunk = lastStreamChunk(data.stream, 'usage');
    return chunk !== undefined && chunk.usage !== null && typeof chunk.usage === 'object'
      ? chunk.usage
      : undefined;
  };

  /**
   * Add or replace one billed attempt sample, following the projection's `last` slot.
   *
   * @param atTurn - durable turn number.
   * @param atStep - durable step number.
   * @param eventTime - settlement time, for day placement.
   * @param sample - provider usage.
   * @param model - routed model key or the unknown bucket.
   * @param closes - whether a finished attempt closes the replacement slot.
   */
  const recordAttempt = (atTurn, atStep, eventTime, sample, model, closes) => {
    const key = String(atTurn) + ':' + String(atStep);
    const day = dayKey(Number.isFinite(eventTime) ? eventTime : 0);
    const buckets = [
      toCount(sample.inputTokens),
      toCount(sample.outputTokens),
      toCount(sample.cacheReadTokens),
      toCount(sample.cacheWriteTokens),
    ];
    const activeKey = activeAttempts.get(key);
    if (activeKey !== undefined && slots.has(activeKey)) {
      slots.set(activeKey, { day, model, buckets });
    } else {
      const slotKey = String(slotSeq);
      slotSeq += 1;
      slots.set(slotKey, { day, model, buckets });
      activeAttempts.set(key, slotKey);
    }
    if (closes) activeAttempts.delete(key);
  };

  /**
   * Fold the next slice of events into this folder's state.
   *
   * The state is cumulative: a session that keeps appending only ever hands over the
   * events it has not seen yet, and the totals are rebuilt from the accumulated slots.
   * Calling it once with the whole log is the same as calling it in several slices.
   *
   * @param events - events in log order, after the inherited prefix.
   */
  function add(events) {
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const type = event.type;
    if (type === 'turn/start') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
      turn = toCount(data.turn);
      step = 0;
      activeAttempts.clear();
      currentTurn = String(turn);
      const at = Number.isFinite(event.time) ? event.time : 0;
      turnSeen.set(currentTurn, { day: dayKey(at), at, closed: false, ended: false, firstStepDay: null });
      continue;
    }
    if (type === 'turn/end') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
      const key = String(toCount(data.turn));
      const seen = turnSeen.get(key);
      if (seen !== undefined) seen.ended = true;
      continue;
    }
    if (type === 'step/start') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
      step = toCount(data.step);
      activeAttempts.clear();
      stepStarts.set(turn + ':' + step, {
        at: Number.isFinite(event.time) ? event.time : 0,
        day: dayKey(Number.isFinite(event.time) ? event.time : 0),
      });
      continue;
    }
    if (type === 'step/end') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
      const at = Number.isFinite(event.time) ? event.time : 0;
      const day = dayKey(at);
      statsFor(day).steps += 1;
      const key = String(toCount(data.turn) || turn);
      const seen = turnSeen.get(key);
      if (seen !== undefined) {
        seen.closed = true;
        if (seen.firstStepDay === null) seen.firstStepDay = day;
      }
      continue;
    }
    if (type === 'tool/call') {
      const data = event.data === undefined || event.data === null ? {} : event.data;
      const callId = callIdOf(data);
      if (callId !== undefined) {
        const at = Number.isFinite(event.time) ? event.time : 0;
        toolCalls.set(callId, { at, day: dayKey(at) });
      }
      continue;
    }
    if (type === 'tool/result') {
      const data = event.data === undefined || event.data === null ? {} : event.data;
      const callId = callIdOf(data);
      const started = callId === undefined ? undefined : toolCalls.get(callId);
      if (started !== undefined) {
        const at = Number.isFinite(event.time) ? event.time : started.at;
        statsFor(started.day).toolMs += Math.max(0, at - started.at);
        toolCalls.delete(callId);
      }
      continue;
    }
    if (type === 'request/header') {
      const header = event.data === undefined || event.data === null ? undefined : event.data.header;
      const config = header === undefined || header === null ? undefined : header.config;
      if (config !== undefined && config !== null
        && typeof config.provider === 'string' && config.provider.length > 0
        && typeof config.model === 'string' && config.model.length > 0) {
        lastRoute = config.provider + '/' + config.model;
      }
      continue;
    }
    if (type === 'llm/retry-started') {
      const data = event.data === undefined || event.data === null ? {} : event.data;
      const atTurn = Number.isSafeInteger(data.turn) && data.turn >= 0 ? data.turn : turn;
      const atStep = Number.isSafeInteger(data.step) && data.step >= 0 ? data.step : step;
      activeAttempts.delete(String(atTurn) + ':' + String(atStep));
      continue;
    }
    if (type === 'assistant/attempt') {
      const data = event.data === undefined || event.data === null ? {} : event.data;
      const usage = usageOfSettlement(data, false);
      // An attempt without a usage sample is not a billable settlement and does
      // not close or split the previous attempt's replacement slot.
      if (usage === undefined) continue;
      const atTurn = Number.isSafeInteger(data.turn) && data.turn >= 0 ? data.turn : turn;
      const atStep = Number.isSafeInteger(data.step) && data.step >= 0 ? data.step : step;
      const activeKey = activeAttempts.get(String(atTurn) + ':' + String(atStep));
      const active = activeKey === undefined ? undefined : slots.get(activeKey);
      const model = active !== undefined && active.model !== UNKNOWN_MODEL_KEY
        ? active.model
        : (lastRoute !== undefined ? lastRoute : UNKNOWN_MODEL_KEY);
      // The projection closes the slot only after a billed finished attempt.
      const closes = lastStreamChunk(data.stream, 'finish') !== undefined;
      recordAttempt(atTurn, atStep, event.time, usage, model, closes);
      continue;
    }
    if (type !== 'assistant/message') continue;

    const data = event.data === undefined || event.data === null ? {} : event.data;
    const usage = usageOfSettlement(data, true);
    if (usage === undefined) {
      unpriced += 1;
      continue;
    }
    const source = data.message === undefined || data.message === null ? {} : data.message.source;
    const routed = source !== null
      && typeof source === 'object'
      && source.kind === 'model'
      && typeof source.provider === 'string' && source.provider.length > 0
      && typeof source.model === 'string' && source.model.length > 0;
    // Prefer the message's own turn/step: the durable message carries them, and
    // trusting them keeps the attempt slot stable even when a lifecycle event is
    // missing from the window being folded.
    const atTurn = Number.isSafeInteger(data.turn) && data.turn >= 0 ? data.turn : turn;
    const atStep = Number.isSafeInteger(data.step) && data.step >= 0 ? data.step : step;
    // Model wall time for this step: its start until the message that closed it.
    // One message closes one step, so a retried step is timed once; retries arrive
    // as attempts, not as extra messages.
    const slotKey = String(atTurn) + ':' + String(atStep);
    const started = stepStarts.get(slotKey);
    if (started !== undefined && !countedMessages.has(slotKey) && Number.isFinite(event.time)) {
      countedMessages.add(slotKey);
      statsFor(started.day).llmMs += Math.max(0, event.time - started.at);
    }
    const model = routed ? source.provider + '/' + source.model : UNKNOWN_MODEL_KEY;
    if (routed) lastRoute = model;
    recordAttempt(atTurn, atStep, event.time, usage, model, false);
  }

  }

  /**
   * The fold's current answer.
   *
   * Rebuilt from the accumulated state on every call: slots already hold the
   * "a later sample replaces the earlier one" outcome, and the per-day counters only
   * gain their turn counts here, so calling it after each `add` never double counts.
   *
   * @param total - the platform's four buckets for this session, when known.
   * @returns `{ days, samples, unpriced, stats }`.
   */
  function finish(total) {
  /** @type {Record<string, Record<string, number[]>>} */
  const days = {};
  const folded = [0, 0, 0, 0];
  for (const slot of slots.values()) {
    const day = days[slot.day] === undefined ? (days[slot.day] = {}) : days[slot.day];
    const buckets = day[slot.model] === undefined ? (day[slot.model] = [0, 0, 0, 0]) : day[slot.model];
    for (let i = 0; i < 4; i += 1) {
      buckets[i] += slot.buckets[i];
      folded[i] += slot.buckets[i];
    }
  }

  // Reconcile with the platform's own total for this session when it has one.
  //
  // The two folds read the same events but not at the same cut, and they apply
  // the replacement rule with different scopes, so they can disagree on a retry
  // or on a session whose log grew between the cache write and this read. The
  // platform's `tokenUsage` is what every other surface and the model itself
  // reports, so it wins the session total; the difference is then distributed
  // over the days and models folded here in proportion, keeping the shape of the
  // data while making the sums agree with the rest of the harness.
  const authoritative = total === undefined || total === null ? null : total.buckets;
  if (authoritative !== null && slots.size > 0) {
    const target = authoritative.map(toCount);
    if (!bucketsEqual(folded, target)) {
      const exact = ensureExactDays(days, target, {}, undefined);
      for (const day of Object.keys(days)) delete days[day];
      for (const day of Object.keys(exact)) days[day] = exact[day];
    }
  }
  // A turn counts where it started, and a turn that closed a step but never ended is
  // still in flight — its tokens are already counted, so today's "per turn" runs high
  // until it ends. Reporting how many such turns there are lets the panel say so
  // instead of silently overstating the day.
  //
  // Built fresh on every finish, from the accumulated `daily` and the turn table: a
  // folder can be finished once per scan, and accumulating these onto `daily` would
  // count the same turn again every time.
  const stats = {};
  for (const key of Object.keys(daily)) {
    stats[key] = { turns: 0, steps: daily[key].steps, toolMs: daily[key].toolMs, llmMs: daily[key].llmMs, open: 0 };
  }
  for (const seen of turnSeen.values()) {
    if (!seen.closed) continue;
    if (stats[seen.day] === undefined) stats[seen.day] = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 };
    stats[seen.day].turns += 1;
    if (!seen.ended) stats[seen.day].open += 1;
  }
  return { days, samples: slots.size, unpriced, stats };
  }

  return { add, finish };
}

/**
 * Fold one session's whole event array in a single pass.
 *
 * A convenience wrapper around {@link createFolder} for the cold path, where the
 * events arrive all at once. The live path keeps a folder per session and feeds it
 * only the events it has not seen yet.
 *
 * @param events - the session's events, with any forked prefix already removed.
 * @param options - `dayKey(ms)` override for tests, and `total` — the platform's
 *   four buckets for this session, when the projection cache had them.
 * @returns `{ days, samples, unpriced, stats }`.
 */
export function foldSession(events, options = {}) {
  const folder = createFolder(options);
  folder.add(events);
  return folder.finish(options.total);
}

/** Sum one day × model table into four buckets. */
function totalOf(days) {
  const total = [0, 0, 0, 0];
  for (const day of Object.keys(days)) {
    for (const model of Object.keys(days[day])) {
      const buckets = days[day][model];
      for (let i = 0; i < 4; i += 1) total[i] += toCount(buckets[i]);
    }
  }
  return total;
}

/**
 * Whether two four-bucket totals are the same number in every bucket.
 * @param left - first bucket array, possibly undefined.
 * @param right - second bucket array, possibly undefined.
 * @returns true when both carry the same four non-negative counts.
 */
function bucketsEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  for (let i = 0; i < 4; i += 1) {
    if (toCount(left[i]) !== toCount(right[i])) return false;
  }
  return true;
}

/**
 * Split an integer total across weighted cells without losing or inventing a token.
 *
 * Rounding each share independently is what made a reconciliation sum to one token
 * more or less than the platform total. Largest remainders keep the sum exact; ties
 * follow the caller's deterministic cell order.
 *
 * @param total - non-negative integer to split.
 * @param weights - non-negative weights, one per cell.
 * @returns one integer per cell summing to `total`, or all zeros when no weight exists.
 */
function allocateExact(total, weights) {
  const count = weights.length;
  const shares = new Array(count).fill(0);
  const target = toCount(total);
  if (count === 0 || target === 0) return shares;
  let weightSum = 0;
  for (const weight of weights) weightSum += toCount(weight);
  if (weightSum === 0) return shares;
  const fractions = [];
  let assigned = 0;
  for (let i = 0; i < count; i += 1) {
    const exact = (target * toCount(weights[i])) / weightSum;
    const base = Math.floor(exact);
    shares[i] = base;
    assigned += base;
    fractions.push({ index: i, remainder: exact - base });
  }
  fractions.sort((left, right) => (right.remainder - left.remainder) || (left.index - right.index));
  let left = target - assigned;
  for (let k = 0; left > 0; k += 1) {
    shares[fractions[k % count].index] += 1;
    left -= 1;
  }
  return shares;
}

/**
 * The cell that receives a bucket when the fold saw none of it.
 *
 * The newest day's busiest model is the same anchor the previous residual logic
 * used, chosen deterministically for a stable placement.
 * @param days - a non-empty day × model table.
 * @returns `{ day, model }`.
 */
function anchorCell(days) {
  const day = Object.keys(days).sort().pop();
  const models = days[day];
  return { day, model: busiestModel(models) };
}

/**
 * Make a day × model table sum to the exact four buckets of an authoritative total.
 *
 * Each bucket is distributed independently across the cells that already carry it,
 * using largest remainders; a bucket the fold never saw goes to the newest day's
 * busiest model. No cell becomes negative and every bucket sums exactly to the target,
 * so the invariant "placements sum to the platform total" holds by construction.
 *
 * @param days - the table to reconcile.
 * @param target - the authoritative four buckets.
 * @param options - fold options (`dayKey`).
 * @param createdAt - the session's creation time, used when the table is empty.
 * @returns a reconciled table (a fresh object is safe: callers replace their own copy).
 */
function ensureExactDays(days, target, options, createdAt) {
  const wanted = target.map(toCount);
  if (bucketsEqual(totalOf(days), wanted)) return days;
  const work = copyDayTable(days);
  const cells = [];
  for (const day of Object.keys(work).sort()) {
    for (const model of Object.keys(work[day]).sort()) cells.push({ day, model });
  }
  if (cells.length === 0) {
    const day = parkingDay({}, options === undefined ? {} : options, createdAt);
    return { [day]: { [UNKNOWN_MODEL_KEY]: wanted.slice() } };
  }
  const anchor = anchorCell(work);
  for (let bucket = 0; bucket < 4; bucket += 1) {
    const weights = cells.map((cell) => toCount(work[cell.day][cell.model][bucket]));
    const weightSum = weights.reduce((sum, value) => sum + value, 0);
    if (weightSum === 0) {
      work[anchor.day][anchor.model][bucket] = wanted[bucket];
      continue;
    }
    const shares = allocateExact(wanted[bucket], weights);
    for (let i = 0; i < cells.length; i += 1) {
      work[cells[i].day][cells[i].model][bucket] = shares[i];
    }
  }
  return work;
}

/**
 * Copy a day × model table, deep enough to be added into.
 *
 * The deferred path adds a delta to an entry that already holds real history, and it
 * must not mutate the map it was handed: the same object can still be referenced by the
 * durable snapshot of the previous aggregate.
 *
 * @param days - the table to copy.
 * @returns an independent table with four-bucket arrays.
 */
function copyDayTable(days) {
  const copy = {};
  for (const day of Object.keys(days)) {
    const models = {};
    for (const model of Object.keys(days[day])) models[model] = days[day][model].slice(0, 4);
    copy[day] = models;
  }
  return copy;
}

/**
 * Add one day × model table into another, in place.
 *
 * @param into - the table that receives the amounts.
 * @param from - the table whose amounts are added.
 */
function absorbDayTable(into, from) {
  for (const day of Object.keys(from)) {
    if (into[day] === undefined) into[day] = {};
    for (const model of Object.keys(from[day])) {
      if (into[day][model] === undefined) into[day][model] = [0, 0, 0, 0];
      const target = into[day][model];
      const source = from[day][model];
      for (let i = 0; i < 4; i += 1) target[i] += toCount(source[i]);
    }
  }
}

/**
 * The day an amount with no known date is parked on.
 *
 * A session's newest placed day is a far better guess than its creation day: the amount
 * being parked is growth recorded since the last placement, so it belongs near the end
 * of what was already placed. Falls back to the creation day when nothing is placed.
 *
 * @param days - the placement the amount will be added to.
 * @param options - fold options; `dayKey(createdAt)` supplies the fallback.
 * @param createdAt - the session's creation time.
 * @returns an ISO day key.
 */
function parkingDay(days, options, createdAt) {
  const keys = Object.keys(days);
  if (keys.length > 0) return keys.sort()[keys.length - 1];
  const dayKey = typeof options.dayKey === 'function' ? options.dayKey : localDayKey;
  return dayKey(typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : 0);
}

/**
 * Whether a stored split is a complete, current placement for a known platform row.
 *
 * The platform row's `seq` can move without changing a single token. What must match
 * is the content: the days must sum to the four buckets the platform reports, and the
 * entry must actually be a derived placement rather than a parked placeholder. This
 * is the invariant the old `cachedSeq`-only checks lacked: a stale split stamped with
 * a new row was trusted forever.
 *
 * @param entry - a cache row.
 * @param known - the platform total, or undefined when none is cached.
 * @returns true when the placement can be carried without another read.
 */
function placementCurrent(entry, known) {
  if (entry === undefined || entry === null) return false;
  if (typeof entry.error === 'string') return false;
  if (entry.placed !== true) return false;
  if (known === undefined || known === null) return true;
  if (!Array.isArray(entry.cachedBuckets)) return false;
  if (!bucketsEqual(entry.cachedBuckets, known.buckets)) return false;
  return bucketsEqual(totalOf(entry.days === null || typeof entry.days !== 'object' ? {} : entry.days), known.buckets);
}

/**
 * Reconcile a placement that cannot be re-derived right now against a newer total.
 *
 * Three outcomes, in order of how much attribution can be preserved:
 *
 * 1. The days already sum to the target -> unchanged, only the stamp moves forward.
 * 2. Every bucket only grew -> keep the old placement, park the growth under the
 *    unknown-model key on its newest day.
 * 3. Any bucket shrank or changed shape (a retry replaced uncached input with cache
 *    read, for example) -> the old distribution cannot be adjusted safely. The whole
 *    total becomes a placeholder on the creation day until the log is read again.
 *
 * In cases 2 and 3 the caller marks the entry `placed: false`, so a later maintenance
 * round re-derives the real split. Never again does a deferred scan stamp a new row
 * onto old days and leave `placed` true.
 *
 * @param days - the previous placement, or undefined.
 * @param known - the authoritative platform row (`{ buckets }`).
 * @param options - fold options.
 * @param createdAt - the session's creation time.
 * @returns a day table whose four sums equal `known.buckets`.
 */
function reconcileUnread(days, known, options, createdAt) {
  const target = known.buckets.map(toCount);
  const source = days !== null && typeof days === 'object' ? days : {};
  const had = totalOf(source);
  if (bucketsEqual(had, target)) return copyDayTable(source);
  const grows = target.every((value, index) => value >= had[index]);
  if (!grows) {
    // Shrink or bucket-shape change. The old attribution cannot be adjusted safely;
    // park the whole exact total on the creation day (or, when the creation time is
    // unknown, on the newest day the old table carried).
    const dayKey = typeof options.dayKey === 'function' ? options.dayKey : localDayKey;
    const day = typeof createdAt === 'number' && Number.isFinite(createdAt)
      ? dayKey(createdAt)
      : parkingDay(source, options, undefined);
    return { [day]: { [UNKNOWN_MODEL_KEY]: target } };
  }
  const healed = copyDayTable(source);
  absorbDayTable(healed, {
    [parkingDay(source, options, createdAt)]: {
      [UNKNOWN_MODEL_KEY]: target.map((value, index) => value - had[index]),
    },
  });
  return healed;
}

/**
 * Read one stored log through the persistence handle, without replay validation.
 *
 * `sessionQuery.readSession` returns a *validated* snapshot: it replays the log
 * to prove it is well-formed, which is right for resuming a session and far too
 * much for counting usage. Measured on this machine, the 13.5MB session costs
 * **11293ms** through `readSession` and **1355ms** through the handle.
 *
 * The events and the inherited cut come back together because they both need the
 * same handle, and opening one costs a full zstd decode (1062ms for a 14MB log):
 * asking twice would pay it twice, and the second open is only cheap because the
 * backend memoizes the decoded log, which is exactly the memo an idle period
 * evicts.
 *
 * @param persistence - the `sessionPersistence` service, if mounted.
 * @param id - the session to read.
 * @returns `{ events, inheritedEventCount }`, or null when the path is unavailable.
 */
async function readStoredSession(persistence, id) {
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') return null;
  let handle;
  try {
    handle = await persistence.open(id, 'read');
  } catch (e) {
    return null;
  }
  try {
    const inherited = toCount(handle.inheritedEventCount);
    const stored = await handle.read(0, Number.MAX_SAFE_INTEGER);
    if (!Array.isArray(stored.events)) return null;
    return { events: stored.events, inheritedEventCount: inherited };
  } catch (e) {
    return null;
  } finally {
    try {
      await handle.close();
    } catch (e) {
      // A handle that refuses to close must not fail a scan.
    }
  }
}

/** The model key carrying the most tokens on one day, for residual absorption. */
function busiestModel(models) {
  let best;
  let bestValue = -1;
  for (const key of Object.keys(models)) {
    const buckets = models[key];
    const value = buckets[0] + buckets[1] + buckets[2] + buckets[3];
    if (value > bestValue) {
      bestValue = value;
      best = key;
    }
  }
  return best;
}

/**
 * Fold a session the platform can account for but whose log cannot be read.
 *
 * The projection cache's total carries no date, and the log that would date it is
 * exactly what is missing, so the amount is parked on the day the session was
 * created — the log's own header carries that — under the unknown-model key. The
 * session's *total* is therefore right, which is what a lifetime figure has to
 * be; only its placement on the calendar is a guess, and it is a documented one
 * rather than a silent disappearance.
 *
 * @param buckets - the four cached buckets.
 * @param options - fold options; `createdAt(header)` supplies the parking day.
 * @returns a day × model table holding the whole amount.
 */
function foldCachedOnly(buckets, options) {
  const dayKey = typeof options.dayKey === 'function' ? options.dayKey : localDayKey;
  const created = typeof options.createdAt === 'number' && Number.isFinite(options.createdAt) ? options.createdAt : 0;
  const day = dayKey(created);
  return { [day]: { [UNKNOWN_MODEL_KEY]: buckets.map(toCount) } };
}

/**
 * The lifecycle identity a projection-cache record is bound to.
 *
 * `dsh-session-projection-cache` keys every durable record by the session's
 * lifecycle — format generation, creation time, working directory, and whether
 * the log is a seeded fork — so a recreated id or a swapped store can never
 * seed state folded from an unrelated log. A listed header (from
 * `sessionPersistence.list()` or `sessionQuery.listSessions()`) carries exactly
 * these fields, which is what makes a zero-I/O read possible at all: the
 * identity is checkable without opening, reading, or even stat-ing the log.
 *
 * @param header - one session header.
 * @returns the identity object the cache compares against.
 */
/**
 * The panel's push channel: a small Server-Sent-Events hub.
 *
 * The panel used to learn about new usage only by asking — every 30 seconds, or when the
 * user pressed Refresh. `sessionProjections.onChanged` tells the host the moment the
 * platform records a settlement, so the same information can be pushed instead: one scan
 * runs on the host, and every open panel hears about it. That is the difference between
 * "the numbers changed but the panel still shows the old ones" and the panel simply
 * updating.
 *
 * Each client owns one response. Closing the request or the response removes it, so a
 * panel that is closed, reloaded, or navigated away cannot leak a socket or a timer.
 *
 * @param options - `heartbeatMs` between comment frames (default 20s); `retryMs` the
 *   reconnect delay advertised to the browser (default 5s).
 * @returns `{ add, broadcast, close, size }`.
 */
export function createEventHub(options = {}) {
  const heartbeatMs = typeof options.heartbeatMs === 'number' ? options.heartbeatMs : 20000;
  const retryMs = typeof options.retryMs === 'number' ? options.retryMs : 5000;
  const clients = new Set();

  /** Drop one client exactly once: clear its timer, end its response, forget it. */
  function remove(client) {
    if (!clients.delete(client)) return;
    if (typeof clearInterval === 'function') clearInterval(client.timer);
    if (client.signal !== null && client.onAbort !== null) {
      try { client.signal.removeEventListener('abort', client.onAbort); } catch (e) { /* already gone */ }
    }
    try { client.res.end(); } catch (e) { /* already gone */ }
  }

  /**
   * Attach one response as an event stream.
   * @param req - the incoming request, for close notifications.
   * @param res - the response the stream owns.
   * @param signal - optional abort signal from the request peer's lifetime.
   * @returns the client record.
   */
  function add(req, res, signal) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      // Proxies must not buffer a stream into uselessness.
      'x-accel-buffering': 'no',
    });
    // Tell the browser how long to wait before reconnecting, then flush the headers.
    res.write('retry: ' + retryMs + '\n\n');
    const client = { res, timer: null, signal: null, onAbort: null };
    // A comment frame keeps idle connections alive through intermediaries without
    // waking the panel: the browser ignores anything that is not `event:`/`data:`.
    client.timer = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { remove(client); }
    }, heartbeatMs);
    if (client.timer !== null && typeof client.timer.unref === 'function') client.timer.unref();
    clients.add(client);
    const close = () => remove(client);
    if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
      client.signal = signal;
      client.onAbort = close;
      signal.addEventListener('abort', close, { once: true });
      if (signal.aborted === true) {
        close();
        return client;
      }
    }
    if (typeof req.on === 'function') req.on('close', close);
    if (typeof res.on === 'function') res.on('close', close);
    return client;
  }

  /**
   * Tell every open panel that a scan produced new numbers.
   * @param event - the SSE event name the panel listens for.
   * @returns how many clients the frame reached.
   */
  function broadcast(event = 'changed') {
    const frame = 'event: ' + event + '\ndata: {}\n\n';
    for (const client of [...clients]) {
      try {
        client.res.write(frame);
      } catch (e) {
        remove(client);
      }
    }
    return clients.size;
  }

  return {
    add,
    broadcast,
    size: () => clients.size,
    close: () => { for (const client of [...clients]) remove(client); },
  };
}

export function lifecycleIdentity(header) {
  return {
    formatVersion: header.version,
    createdAt: header.createdAt,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    isSeeded: header.isSeeded === true,
    inheritedEventCount: 0,
  };
}

/**
 * Read the platform's own token totals for a set of sessions without a log read.
 *
 * This is the fast path that makes a refresh cheap. `dsh-token-meter` registers
 * a `tokenUsage` projection unit; `dsh-session-projection-cache` checkpoints it
 * durably on every turn boundary, so the harness has already folded and stored
 * every session's provider-reported totals. Reading them back is a Map lookup
 * and a schema check per session — measured on this machine: 10 of 14 sessions
 * answered from cache in 2ms, where re-deriving the same numbers from the logs
 * through `sessionQuery.readSession` cost 11.1s.
 *
 * The rows are only a *total*, per session, with no day or model breakdown —
 * the projection's own contract is one whole value — so this complements
 * {@link foldSession} rather than replacing it: the panel keeps its own
 * per-day/per-model fold for everything the platform does not record.
 *
 * Only the registry's public zero-information read is used. A host without it
 * simply has no fast path here; the caller still folds the logs, so old
 * compositions keep working without touching private cache storage.
 *
 * @param projections - optional `sessionProjections` registry (public cache read).
 * @param heads - session headers to answer for.
 * @returns a map from session id to `{ uncachedInput, output, cacheRead, cacheWrite, asOfSeq }`.
 */
export function readCachedUsage(projections, heads) {
  const usage = new Map();
  if (projections === undefined || projections === null) return usage;
  if (typeof projections.getProjectionsFromCache !== 'function') return usage;
  for (const header of heads) {
    const id = String(header.id);
    const found = cachedTotalsModern(projections, header);
    if (found !== undefined) usage.set(id, found);
  }
  return usage;
}

/**
 * The platform's token totals through the registry's supported zero-I/O read.
 *
 * `sessionProjections.getProjectionsFromCache(header, keys, { acceptLowerFormatVersion })`
 * decodes the stored rows for the header's lifecycle, runs each unit's `view`, and
 * returns the client-visible value. `tokenUsage` declares that wire view, so this
 * returns its four totals in their published shape through the public contract and
 * never reads the cache's private storage. An older harness that lacks this method
 * simply returns no cached totals; the calling scan still folds the log normally.
 *
 * Forked sessions stay on the log. A seeded session's platform row folds the inherited
 * prefix too, so using it would count a parent session's tokens a second time; this
 * module reports each session's own usage (a settled accounting decision, see the
 * README), and `lifecycleIdentity` already pins `inheritedEventCount: 0` for the same
 * reason.
 *
 * @param projections - the `sessionProjections` registry.
 * @param header - the session header to answer for.
 * @returns `{ buckets, seq, generation, migrated }`, or undefined when unavailable.
 */
function cachedTotalsModern(projections, header) {
  if (typeof projections.getProjectionsFromCache !== 'function') return undefined;
  if (header.isSeeded === true) return undefined;
  let snapshot;
  try {
    snapshot = projections.getProjectionsFromCache(header, ['tokenUsage'], { acceptLowerFormatVersion: true });
  } catch (e) {
    return undefined;
  }
  if (snapshot === undefined || snapshot === null) return undefined;
  const totals = snapshot.values === undefined || snapshot.values === null ? undefined : snapshot.values.tokenUsage;
  if (totals === null || typeof totals !== 'object' || typeof totals.uncachedInputTokens !== 'number') return undefined;
  return {
    buckets: [
      toCount(totals.uncachedInputTokens),
      toCount(totals.outputTokens),
      toCount(totals.cacheReadTokens),
      toCount(totals.cacheWriteTokens),
    ],
    // The row's own position: a stable change marker for the sessions this scan reuses.
    seq: typeof snapshot.asOfSeq === 'number' ? snapshot.asOfSeq : -1,
    generation: typeof header.version === 'number' ? header.version : 0,
    migrated: false,
  };
}

/**
 * Cheap change marker for one session's durable log.
 * @param meta - records returned by `sessionQuery.listEvents`.
 * @returns a marker that changes whenever the log grows.
 */
function tailSeqOfEvents(events) {
  const list = Array.isArray(events) ? events : [];
  let last = -1;
  for (const record of list) {
    const seq = record === null || typeof record !== 'object' ? -1 : Number(record.seq);
    if (Number.isFinite(seq) && seq > last) last = seq;
  }
  return last;
}

/** The last logical event implied by a persistence snapshot, when it carries a count. */
function tailSeqOfSnapshot(snapshot) {
  if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return undefined;
  const count = snapshot.eventCount;
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return undefined;
  return Math.floor(count) - 1;
}

/**
 * Whether a platform total covers the whole log, not just an older checkpoint.
 *
 * The projection cache is deliberately allowed to trail the log (its own
 * contract says a crash may leave a row stale, never ahead). Reconciling a
 * fresh log fold down to such a row, then stamping that row's seq as current,
 * hides the missing usage forever until the cache happens to advance.
 * Unknown tail sequences keep the old optimistic behaviour for backends that
 * cannot cheaply report an event count.
 */
function cachedTotalCoversLog(known, tailSeq) {
  if (known === undefined || known === null || typeof tailSeq !== 'number' || !Number.isFinite(tailSeq)) return false;
  const seq = typeof known.seq === 'number' && Number.isFinite(known.seq) ? known.seq : -1;
  return seq >= tailSeq;
}

/** Remember that the persisted rollup view changed and must be re-evaluated. */
function markDurableChanged(state) {
  state.saveRevision = (state.saveRevision === undefined ? 0 : state.saveRevision) + 1;
}

export function markerOf(meta) {
  const list = Array.isArray(meta) ? meta : [];
  return list.length + ':' + tailSeqOfEvents(list);
}

/**
 * Sum the four buckets of one sample into the metric the panel selected.
 *
 * `all` is the provider's own accounting: over 95 real turns the provider's
 * `data.usage.totalTokens` always equalled these four buckets added together
 * (uncached input + output + cache read + cache write). `total` is the narrower
 * "new tokens" figure, excluding cache reads — on this machine cache reads
 * outnumber new tokens roughly 60:1 and would swamp any trend, so the two are
 * offered side by side rather than blended.
 *
 * @param buckets - four-element bucket array.
 * @param metric - `all` | `total` | `input` | `output` | `cacheRead` | `cacheWrite`.
 * @returns the selected metric's token count.
 */
export function metricValue(buckets, metric) {
  if (metric === 'input') return buckets[0];
  if (metric === 'output') return buckets[1];
  if (metric === 'cacheRead') return buckets[2];
  if (metric === 'cacheWrite') return buckets[3];
  if (metric === 'all') return buckets[0] + buckets[1] + buckets[2] + buckets[3];
  return buckets[0] + buckets[1];
}

/** `Symbol.dispose` on this runtime (Node >= 20), used to release an observation. */
const DISPOSE = typeof Symbol.dispose === 'symbol' ? Symbol.dispose : undefined;

/**
 * Process-local scope for a backend that exposes a revision but no stable store
 * identity. Its revisions may only be compared inside this service instance, so
 * the tag keeps a restarted process from trusting a saved `rev@...` marker.
 */
const REVISION_INSTANCE_TAG = process.pid.toString(36) + '-' + Date.now().toString(36) + '-'
  + Math.random().toString(36).slice(2, 8);
/** One tag per backend object, so a replaced no-identity service cannot collide. */
const revisionTags = new WeakMap();
let revisionTagSeq = 0;

/**
 * Scope an instance-local revision to the exact backend object that issued it.
 *
 * @param persistence - the mounted backend object.
 * @returns a tag that changes across service replacements and process restarts.
 */
function revisionScope(persistence) {
  if (persistence === null || (typeof persistence !== 'object' && typeof persistence !== 'function')) {
    return REVISION_INSTANCE_TAG;
  }
  let tag = revisionTags.get(persistence);
  if (tag === undefined) {
    revisionTagSeq += 1;
    tag = REVISION_INSTANCE_TAG + '-' + revisionTagSeq.toString(36);
    revisionTags.set(persistence, tag);
  }
  return tag;
}

/**
 * Stable identity of the mounted persistence store, when the backend publishes one.
 *
 * Alpha.2+ backends expose `persistenceId`, stable across instances and restarts
 * of one logical store. Older backends have no such field and keep the previous
 * `eventCount` / `sizeBytes` change tokens.
 *
 * @param persistence - optional sessionPersistence service.
 * @returns the identity, or undefined on a backend that does not publish one.
 */
function persistenceIdentity(persistence) {
  if (persistence === undefined || persistence === null) return undefined;
  try {
    const id = persistence.persistenceId;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch (e) {
    return undefined;
  }
}

/**
 * Bind the handler cache to the current persistence store.
 *
 * A missing field on an older rollup is adopted on first sight so the upgrade
 * keeps its counters/graves. Once a store identity is recorded, a different one
 * means these splits belong to another store and must not be mixed into this
 * store's statistics; re-derive them instead.
 *
 * @param state - handler state.
 * @param persistence - optional sessionPersistence service.
 */
function adoptStoreIdentity(state, persistence) {
  const key = persistenceIdentity(persistence);
  if (key === undefined) return;
  if (state.storeKey === key) return;
  const changed = state.storeKey !== undefined;
  state.storeKey = key;
  if (!changed) return;
  // A deliberate switch to another store must replace a shared rollup rather than
  // merge the previous store's rows into it. Per-store files do not normally hit
  // this, but an explicit cachePath (or an identity-less backend) can.
  state.storeReplaced = true;
  resetStoreData(state);
}

/**
 * Drop every per-store in-memory structure and pending timer.
 *
 * Used when the active persistence store changes (or when a store identity appears
 * after a first load that could only use the identity-less default path). Timers are
 * cleared so an old-store catch-up round cannot run against the new store; the
 * per-scan `inFlight` slot is left alone because this can run inside the scan that is
 * performing the switch.
 *
 * @param state - handler state.
 */
function resetStoreData(state) {
  if (state.catchUpTimer !== null) {
    clearTimeout(state.catchUpTimer);
    state.catchUpTimer = null;
  }
  state.catchUpKind = null;
  state.catchUpResting = false;
  state.catchUpRounds = 0;
  state.foregroundWaiting = false;
  state.foregroundOutstanding = false;
  state.maintenanceOutstanding = false;
  state.cache.clear();
  state.graves = emptyGraves();
  state.aggregate = null;
  state.aggregateAt = 0;
  state.scanEndedAt = 0;
  state.names = null;
  state.namesAt = 0;
  state.storeIds = undefined;
  state.storeEpoch += 1;
  state.backfillAt = 0;
  state.backfillDue = false;
  state.pendingStoreIds.clear();
  state.archivedQueue.clear();
  state.firstListing = null;
  state.folders.clear();
  state.liveUsage.clear();
  state.changeRevision = 0;
  state.aggregateRevision = 0;
  state.savedSignature = undefined;
  state.saveRevision = 0;
  state.savedRevision = -1;
  state.savedStoreKey = '';
}

/**
 * The part of one session's log the fold must count.
 *
 * A forked session's log carries its parent's events as a leading prefix; that
 * prefix is `inheritedEventCount` long and is skipped here, or every fork would
 * be counted twice.
 *
 * @param source - `{ events, inheritedEventCount }` from `sessionQuery.readSession`.
 * @returns the session's own events.
 */
function ownEvents(source) {
  const published = source.events;
  const events = Array.isArray(published) ? published : [];
  const inherited = toCount(source.inheritedEventCount);
  if (inherited <= 0) return events;
  return inherited >= events.length ? [] : events.slice(inherited);
}

/**
 * Fold one live observation, reusing the previous fold when the log only grew.
 *
 * The supported live read is `data.readEvents(fromSeq, toSeqExclusive)`, which is
 * what makes an incremental fold possible: a live session that settled one more
 * message only needs the events after the last folded seq. `observation.events` is
 * deprecated and never read: a composition whose observation has no `data.readEvents`
 * is treated as having no usable observation and read through the ordinary
 * `readSession` fallback instead.
 *
 * A folder is reused only when it was built for the same inherited cut and the cursor
 * has not moved backwards; anything else (a fork that changed its cut, a log that was
 * rewritten) starts over from the whole own slice. The folder lives in the handler
 * state, so it survives between scans but not between processes — which is right,
 * because after a restart the first read has to be a full one anyway.
 *
 * @param state - the handler state holding the per-session folders.
 * @param id - the session id.
 * @param observation - the live `SessionObservation`.
 * @param options - the fold options.
 * @param known - the platform total, when cached.
 * @returns the folded `{ days, samples, unpriced, stats }`.
 */
async function foldLiveObservation(state, id, observation, options, known, token) {
  const inherited = toCount(observation.inheritedEventCount);
  const cursor = typeof observation.cursor === 'number' && Number.isFinite(observation.cursor) ? observation.cursor : -1;
  if (state.folders === undefined) state.folders = new Map();
  const data = observation.data;
  const previous = state.folders.get(id);
  if (previous !== undefined && previous.inherited === inherited && previous.cursor <= cursor) {
    const from = Math.max(previous.cursor + 1, inherited);
    const fresh = from <= cursor ? await data.readEvents(from) : [];
    // A timed-out caller cancels its token. The late-arriving read must not mutate a
    // shared folder that a later scan may already be reusing.
    if (token !== undefined && token.cancelled === true) return undefined;
    previous.folder.add(Array.isArray(fresh) ? fresh : []);
    previous.cursor = cursor;
    return previous.folder.finish(known);
  }
  const own = cursor < inherited ? [] : await data.readEvents(inherited);
  if (token !== undefined && token.cancelled === true) return undefined;
  const folder = createFolder(options);
  folder.add(Array.isArray(own) ? own : []);
  rememberFolder(state, id, { folder, cursor, inherited });
  return folder.finish(known);
}

/**
 * Remember (or replace) one session's live fold, bounding the table.
 * @param state - the handler state.
 * @param id - the session id.
 * @param entry - `{ folder, cursor, inherited }`.
 */
function rememberFolder(state, id, entry) {
  state.folders.set(id, entry);
  // Only sessions this process observed live get a folder, but a long-running host
  // would still accumulate one per session it ever saw: drop the oldest past the cap.
  while (state.folders.size > 256) {
    const oldest = state.folders.keys().next().value;
    if (oldest === undefined) break;
    state.folders.delete(oldest);
  }
}

/**
 * Release one point observation.
 *
 * An observation holds a lease on an exact cut of a log: for a cold session that
 * lease pins the restored log in the query service's bounded cache, so leaving
 * it open would evict somebody else's entry for good. The events this module
 * keeps are its own slice, so they stay valid after the release, and a lease
 * that refuses disposal must never fail a scan.
 *
 * @param observation - the observation returned by {@link inspectSession}, if any.
 */
function releaseObservation(observation) {
  if (observation === undefined || observation === null || DISPOSE === undefined) return;
  const dispose = observation[DISPOSE];
  if (typeof dispose !== 'function') return;
  try {
    dispose.call(observation);
  } catch (e) {
    // Only cost: one cache slot in the query service until the next read.
  }
}

/**
 * Decide whether one session's cached buckets are still valid, as cheaply as
 * the query service allows.
 *
 * Two sources, in increasing cost:
 *
 * - A persisted session that is not live answers from stored metadata alone.
 *   The load-bearing field is `eventCount` — a finished log is append-only, so
 *   its event count changes exactly when its content does. `sizeBytes` is only
 *   consulted when there is no count, because the byte size also moves when the
 *   store re-compresses an unchanged log, and keying on it made every refresh
 *   re-read every large session for nothing.
 * - A live session has no trustworthy durable size — its newest events may not
 *   have reached disk — so it is *observed*. `query.observeSession` answers a
 *   live session's last seq in O(1) and publishes its events as a lazy snapshot
 *   that copies nothing until it is read.
 *
 * A composition whose `sessionQuery` predates `observeSession` keeps the old
 * path, so the panel still works against an older harness.
 *
 * @param query - the session query service.
 * @param persistence - optional `sessionPersistence` service.
 * @param record - one `SessionRecord`.
 * @returns `{ marker, observation }`; `observation` is present only when one was
 *   taken, and its holder must fold it and then release it.
 */
function markerFromSnapshot(persistence, snapshot) {
  if (snapshot === undefined || snapshot === null || typeof snapshot !== 'object') return undefined;
  const hasStableIdentity = persistenceIdentity(persistence) !== undefined;
  const revision = typeof snapshot.revision === 'string' && snapshot.revision.length > 0
    ? snapshot.revision
    : undefined;
  // Alpha.2 makes the revision comparable across instances and restarts of one
  // persistenceId. With that identity available it is the canonical marker.
  if (hasStableIdentity && revision !== undefined) return 'rev:' + revision;
  if (typeof snapshot.eventCount === 'number') return 'ev:' + snapshot.eventCount;
  if (typeof snapshot.sizeBytes === 'number') return 'sz:' + snapshot.sizeBytes;
  if (revision !== undefined) {
    // Without persistenceId a revision is only comparable within this backend
    // instance, so tag it with the process scope.
    return 'rev@' + revisionScope(persistence) + ':' + revision;
  }
  return undefined;
}

async function inspectSession(query, persistence, record, storedSnapshot, ioTimeoutMs) {
  const id = String(record.header.id);
  const timeoutMs = typeof ioTimeoutMs === 'number' ? ioTimeoutMs : IO_TIMEOUT_MS;
  if (record.live !== true) {
    // A non-live session's marker is read from the store listing this scan already
    // fetched, when it answered. That costs no I/O and replaces a per-session `stat`
    // (which re-walks the project directories and re-decodes the header every time).
    if (storedSnapshot !== undefined && storedSnapshot !== null) {
      const marker = markerFromSnapshot(persistence, storedSnapshot);
      if (marker !== undefined) return { marker, tailSeq: tailSeqOfSnapshot(storedSnapshot) };
    }
    if (persistence !== undefined && persistence !== null && typeof persistence.stat === 'function') {
      let snapshot;
      try {
        snapshot = await withTimeout(persistence.stat(id), timeoutMs, 'checking session metadata timed out');
      } catch (e) {
        snapshot = undefined;
      }
      if (snapshot !== undefined && snapshot !== null) {
        const marker = markerFromSnapshot(persistence, snapshot);
        if (marker !== undefined) return { marker, tailSeq: tailSeqOfSnapshot(snapshot) };
      }
    }
    const meta = await withTimeout(query.listEvents(id), timeoutMs, 'listing session events timed out');
    return { marker: markerOf(meta), tailSeq: tailSeqOfEvents(meta) };
  }
  if (typeof query.observeSession === 'function') {
    const observation = await withBoundedAbort(
      (signal) => (signal === undefined
        ? query.observeSession(id, { projectionMode: 'none' })
        : query.observeSession(id, { projectionMode: 'none', signal })),
      timeoutMs,
      'observing the live session timed out',
    );
    const data = observation !== null && observation !== undefined ? observation.data : undefined;
    if (data !== null && data !== undefined && typeof data.readEvents === 'function') {
      // `cursor` is the log's last seq, so it advances on every append; the
      // inherited prefix length identifies which cut the marker describes.
      const cursor = typeof observation.cursor === 'number' && Number.isFinite(observation.cursor) ? observation.cursor : -1;
      return { marker: 'obs:' + cursor + ':' + toCount(observation.inheritedEventCount), tailSeq: cursor, observation };
    }
    // Older observations only exposed the deprecated events array. Release it
    // and let the caller take the whole-log readSession path rather than touch
    // that deprecated surface.
    if (observation !== undefined && observation !== null) releaseObservation(observation);
  }
  const meta = await withTimeout(query.listEvents(id), timeoutMs, 'listing session events timed out');
  return { marker: markerOf(meta), tailSeq: tailSeqOfEvents(meta) };
}

/**
 * Directory holding the durable rollup: DSH's own data area rather than the OS temp
 * directory. Deleted-session history exists nowhere else, so it must not live where a
 * disk-cleanup policy or a changed TMPDIR can silently erase it.
 * @returns absolute directory path.
 */
function durableDataDir() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  const home = fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh');
  return join(home, 'data', 'dsh-token-stats');
}

/**
 * Default durable rollup path for one persistence store.
 *
 * One file per store identity: two profiles (or a Web and a CLI process) pointing at
 * different session stores no longer clear or overwrite each other's history. Older
 * backends without a `persistenceId` share the `rollup-default.json` name.
 *
 * @param storeKey - stable persistence identity, when known.
 * @returns absolute file path.
 */
export function defaultCachePath(storeKey) {
  return cacheFileIn(durableDataDir(), storeKey);
}

/**
 * One store's rollup file inside a chosen directory.
 * @param dir - directory holding rollups.
 * @param storeKey - stable persistence identity, when known.
 * @returns absolute file path.
 */
function cacheFileIn(dir, storeKey) {
  if (typeof storeKey === 'string' && storeKey.length > 0) {
    const tag = createHash('sha256').update(storeKey).digest('hex').slice(0, 16);
    return join(dir, 'rollup-' + tag + '.json');
  }
  return join(dir, 'rollup-default.json');
}

/** Where versions before 0.12 kept their single shared rollup (under OS temp). */
function legacyCachePath() {
  return join(tmpdir(), 'dsh-token-stats', 'rollup-v1.json');
}

/**
 * Pick the rollup path for this handler.
 * @param state - handler state (for a store key already adopted).
 * @param options - resolved options; an explicit `cachePath` wins, `null` disables.
 * @param persistence - optional persistence service.
 * @returns the path, or null when persistence is disabled.
 */
function resolveCachePath(state, options, persistence) {
  if (options.cachePath !== undefined) return options.cachePath;
  const activeKey = persistenceIdentity(persistence) ?? state.storeKey;
  if (typeof options.dataDir === 'string' && options.dataDir.length > 0) {
    return cacheFileIn(options.dataDir, activeKey);
  }
  return defaultCachePath(activeKey);
}

/** Pause between attempts to acquire a busy file lock. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const LOCK_TIMEOUT_MS = 4000;
const LOCK_STALE_MS = 30_000;
const LOCK_HEARTBEAT_MS = 5000;

/** The owner pid recorded at the start of a lock token, when readable. */
function lockOwnerPid(text) {
  const match = /^(\d+):/.exec(String(text).trim());
  if (match === null) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** Whether a lock owner process still exists on this machine. */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e === null || e === undefined || e.code !== 'ESRCH';
  }
}

/** Read one lock file together with its mtime, or null when it is gone/unreadable. */
async function inspectLockFile(lockPath) {
  let handle;
  try {
    handle = await open(lockPath, 'r');
  } catch (e) {
    return null;
  }
  try {
    const info = await handle.stat();
    const text = await handle.readFile('utf8');
    return { text: text.trim(), mtimeMs: info.mtimeMs, pid: lockOwnerPid(text) };
  } catch (e) {
    return null;
  } finally {
    try { await handle.close(); } catch (e) { /* ignore */ }
  }
}

/**
 * Whether a lock is old enough to reclaim and its owner is no longer alive.
 * A live process whose heartbeat is merely slow is never stolen from: the old
 * mtime-only rule let a resumed writer race the process that had replaced it.
 */
function isStaleLock(snapshot, staleMs) {
  if (snapshot === null) return false;
  if (Date.now() - snapshot.mtimeMs <= staleMs) return false;
  if (snapshot.pid !== null && processAlive(snapshot.pid)) return false;
  return true;
}

/** Create the lock exclusively and write its token; returns the open contract. */
async function createLockFile(lockPath, token) {
  let handle;
  try {
    handle = await open(lockPath, 'wx');
  } catch (e) {
    return e !== null && e !== undefined && e.code === 'EEXIST' ? 'exists' : 'error';
  }
  try {
    await handle.writeFile(token + '\n');
    await handle.close();
    return 'ok';
  } catch (e) {
    try { await handle.close(); } catch (closeError) { /* ignore */ }
    try { await unlink(lockPath); } catch (unlinkError) { /* ignore */ }
    return 'error';
  }
}

/** Remove an owner token from a path only when it is still ours. */
async function removeOwnedFile(path, token) {
  try {
    const current = await readFile(path, 'utf8');
    if (current.trim() !== token) return false;
  } catch (e) {
    return false;
  }
  try {
    await unlink(path);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Reclaim one dead owner's stale lock through a tiny guard file.
 *
 * Without the guard two waiters could both unlink the old file: the second
 * unlink could remove the first waiter's brand-new lock and both would enter
 * the write section. The guard serializes the check-and-unlink; the lock file
 * itself is still created with the platform-atomic exclusive open.
 */
async function reclaimStaleLock(lockPath, staleMs) {
  const guardPath = lockPath + '.reclaim';
  const guardToken = String(process.pid) + ':' + String(Date.now()) + ':' + Math.random().toString(36).slice(2);
  let guard;
  try {
    guard = await open(guardPath, 'wx');
  } catch (e) {
    if (e !== null && e !== undefined && e.code === 'EEXIST') {
      const staleGuard = await inspectLockFile(guardPath);
      if (staleGuard !== null && isStaleLock(staleGuard, staleMs)) {
        try { await unlink(guardPath); } catch (unlinkError) { /* someone else cleaned it */ }
      }
    }
    return false;
  }
  try {
    await guard.writeFile(guardToken + '\n');
  } catch (e) {
    try { await guard.close(); } catch (closeError) { /* ignore */ }
    try { await unlink(guardPath); } catch (unlinkError) { /* ignore */ }
    return false;
  }
  try { await guard.close(); } catch (closeError) { /* ignore */ }
  try {
    const snapshot = await inspectLockFile(lockPath);
    if (snapshot === null || !isStaleLock(snapshot, staleMs)) return false;
    try {
      await unlink(lockPath);
      return true;
    } catch (e) {
      return false;
    }
  } finally {
    await removeOwnedFile(guardPath, guardToken);
  }
}

/**
 * Take a short-lived advisory lock beside the rollup.
 *
 * The owner token is verified before heartbeat touches and again before release.
 * A lock is only reclaimed when it is older than the stale window and its owner
 * pid is gone; the reclaim guard prevents two waiters from unlinking each other's
 * newly created lock. Failure to acquire returns null; callers skip the write
 * rather than risk corrupting history.
 *
 * @param lockPath - lock file path.
 * @param options - optional timeout/stale/heartbeat overrides (tests).
 * @returns a release function with `verify()`, or null when the lock could not be taken.
 */
async function acquireFileLock(lockPath, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : LOCK_TIMEOUT_MS;
  const staleMs = typeof options.staleMs === 'number' ? options.staleMs : LOCK_STALE_MS;
  const heartbeatMs = typeof options.heartbeatMs === 'number' ? options.heartbeatMs : LOCK_HEARTBEAT_MS;
  const started = Date.now();
  const token = String(process.pid) + ':' + String(Date.now()) + ':' + Math.random().toString(36).slice(2);
  for (;;) {
    const created = await createLockFile(lockPath, token);
    if (created === 'ok') {
      let lost = false;
      let released = false;
      let touching = false;
      const heartbeat = setInterval(async () => {
        if (lost || released || touching) return;
        touching = true;
        try {
          const current = await readFile(lockPath, 'utf8');
          if (current.trim() !== token) {
            lost = true;
            clearInterval(heartbeat);
            return;
          }
          await utimes(lockPath, new Date(), new Date());
        } catch (e) {
          lost = true;
          clearInterval(heartbeat);
        } finally {
          touching = false;
        }
      }, heartbeatMs);
      if (heartbeat !== null && typeof heartbeat.unref === 'function') heartbeat.unref();
      const hasOwnership = async () => {
        if (released || lost) return false;
        try {
          const current = await readFile(lockPath, 'utf8');
          if (current.trim() !== token) lost = true;
        } catch (e) {
          lost = true;
        }
        return !lost;
      };
      const release = async () => {
        if (released) return;
        released = true;
        if (typeof clearInterval === 'function') clearInterval(heartbeat);
        await removeOwnedFile(lockPath, token);
      };
      release.verify = hasOwnership;
      return release;
    }
    if (created === 'error') return null;
    const snapshot = await inspectLockFile(lockPath);
    if (snapshot === null) continue;
    if (isStaleLock(snapshot, staleMs)) {
      const reclaimed = await reclaimStaleLock(lockPath, staleMs);
      if (reclaimed) continue;
    }
    if (Date.now() - started > timeoutMs) return null;
    await sleep(15 + (Date.now() % 15));
  }
}

/**
 * Report one persistence-layer problem without ever failing a request.
 * @param options - resolved options carrying the optional host logger.
 * @param level - `'warn'`, `'error'` or `'info'`.
 * @param message - static description; never includes session content.
 * @param error - optional thrown value.
 */
function reportDurableIssue(options, level, message, error) {
  if (options === null || options === undefined || typeof options.log !== 'function') return;
  try {
    options.log(level, error === undefined ? message : message + ': ' + describeError(error));
  } catch (e) {
    // Logging must never break persistence or a request.
  }
}

/**
 * Parse one rollup document into handler-shaped state without touching global state.
 *
 * Shared by the boot loader and the cross-process read-merge-write path. Returns null
 * for a document whose version or outer shape this build cannot interpret; nested
 * malformed cells are repaired per entry (or the entry is dropped so it is re-read).
 *
 * @param parsed - parsed JSON value.
 * @returns `{ store, cache, graves, aggregate, aggregateAt }`, or null.
 */
function parseDurableDocument(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.version !== 'number' || !DURABLE_VERSIONS_READ.has(parsed.version)) return null;
  const sessions = parsed.sessions;
  if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) return null;
  const foldCurrent = parsed.fold === ROLLUP_FOLD_VERSION;
  const cache = new Map();
  for (const id of Object.keys(sessions)) {
    const entry = sessions[id];
    if (entry === null || typeof entry !== 'object') continue;
    if (typeof entry.marker !== 'string') continue;
    // Shape-check every nested cell. One malformed day used to escape as a TypeError
    // from every later scan, permanently breaking the panel until the file was deleted
    // by hand. A damaged row is dropped instead, so the session is read again.
    const parsedDays = readDaysTable(entry.days);
    if (!parsedDays.ok) continue;
    const parsedStats = readStatsTable(entry.stats);
    const stats = parsedStats.ok ? parsedStats.stats : undefined;
    const cachedBuckets = readBuckets(entry.cachedBuckets);
    cache.set(id, {
      // Splits and counters are trusted only from a rollup this accounting fold
      // wrote. Earlier rollups carried missing/wrong counters or (before 0.11.0)
      // missed attempt-only usage, and neither can be told apart from good data by
      // looking at the row. Stamping such an entry with the previous cache version
      // makes `collect` treat it as unplaced and read the log again.
      version: foldCurrent && entry.fold === ROLLUP_FOLD_VERSION
        && parsed.version >= DURABLE_VERSION && stats !== undefined
        ? CACHE_VERSION
        : CACHE_VERSION - 1,
      marker: entry.marker,
      days: parsedDays.days,
      // Absent in a rollup written before daily efficiency existed; the entry then
      // reports no counters and is re-read on the next scan.
      stats,
      error: typeof entry.error === 'string' ? entry.error : undefined,
      cachedBuckets,
      cachedSeq: typeof entry.cachedSeq === 'number' ? entry.cachedSeq : undefined,
      // Whether the days are a real split or a placeholder parked on the total.
      // Older rollups are inferred from the unattributed-only shape.
      placed: entry.placed === false ? false
        : (entry.placed === true ? true : !onlyUnattributed(parsedDays.days)),
      // Set while the session is confirmed absent from both the listing and the store;
      // it has to survive a restart or the 24h grace would restart every boot.
      missingSince: typeof entry.missingSince === 'number' ? entry.missingSince : undefined,
      savedAt: typeof entry.savedAt === 'number' && Number.isFinite(entry.savedAt) ? entry.savedAt : 0,
    });
  }
  // The deleted-sessions aggregate (v5+). A v4 file has none: nothing is lost, the
  // entries it would have held are still ordinary rows.
  const graves = gravesFromDurable(parsed.deleted);
  // The last aggregate is restored as well, so a freshly booted host can answer a
  // panel open immediately instead of blocking on a full rescan.
  const aggregateValue = parsed.aggregate;
  const aggregate = aggregateValue !== null && aggregateValue !== undefined
    && typeof aggregateValue === 'object' && Array.isArray(aggregateValue.days)
    && typeof parsed.aggregateAt === 'number'
    ? aggregateValue
    : null;
  return {
    store: typeof parsed.store === 'string' && parsed.store.length > 0 ? parsed.store : undefined,
    cache,
    graves,
    aggregate,
    aggregateAt: aggregate === null ? 0 : parsed.aggregateAt,
  };
}

/** Read the durable rollup, migrating the old TEMP file once when it belongs to this store. */
async function loadDurableOnce(state, options, persistence) {
  const path = resolveCachePath(state, options, persistence);
  state.cachePath = path;
  if (path === null) return;
  const apply = (doc) => {
    if (doc.store !== undefined) state.storeKey = doc.store;
    for (const [id, entry] of doc.cache) state.cache.set(id, entry);
    state.graves = doc.graves;
    if (doc.aggregate !== null) {
      state.aggregate = doc.aggregate;
      state.aggregateAt = doc.aggregateAt;
    }
  };
  let doc = null;
  let text;
  try {
    // The read is a seam for deterministic concurrency tests; production
    // always calls the real filesystem reader.
    text = typeof options.readDurableText === 'function'
      ? await options.readDurableText(path)
      : await readFile(path, 'utf8');
  } catch (e) {
    if (e === null || e === undefined || e.code !== 'ENOENT') {
      // A transient read failure is not "no file". Keep serving from memory, but do
      // not let a later save replace a history we could not read.
      state.loadFailed = true;
      reportDurableIssue(options, 'error', 'token-stats rollup could not be read; persistence is disabled for this process to protect it', e);
      return;
    }
    text = undefined;
  }
  if (text !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      // Valid-looking path, unusable content. Keep a copy under a dated name before a
      // new rollup may replace it; if that cannot be done, never overwrite it.
      const backup = path + '.corrupt-' + String(Date.now());
      try {
        await rename(path, backup);
        reportDurableIssue(options, 'warn', 'token-stats rollup was not valid JSON; preserved as ' + backup, e);
      } catch (renameError) {
        state.loadFailed = true;
        reportDurableIssue(options, 'error', 'token-stats rollup is corrupt and could not be preserved; persistence is disabled for this process', renameError);
        return;
      }
    }
    if (parsed !== undefined) {
      doc = parseDurableDocument(parsed);
      if (doc === null) {
        // Unknown/newer version or an unusable outer shape: do not silently replace it.
        state.loadFailed = true;
        reportDurableIssue(options, 'error', 'token-stats rollup has an unsupported version or outer shape; persistence is disabled to avoid overwriting it');
        return;
      }
    }
  }
  if (doc === null && options.cachePath === undefined) {
    // One-time import of the old shared TEMP rollup. Only a file with no store tag or
    // one that matches the current store may be adopted.
    const legacyPath = typeof options.legacyCachePath === 'string' && options.legacyCachePath.length > 0
      ? options.legacyCachePath
      : legacyCachePath();
    let legacyText;
    try {
      legacyText = await readFile(legacyPath, 'utf8');
    } catch (e) {
      legacyText = undefined;
      if (e !== null && e !== undefined && e.code !== 'ENOENT') {
        reportDurableIssue(options, 'warn', 'token-stats legacy TEMP rollup could not be read; it was ignored', e);
      }
    }
    if (legacyText !== undefined) {
      let legacyParsed;
      try {
        legacyParsed = JSON.parse(legacyText);
      } catch (e) {
        reportDurableIssue(options, 'warn', 'token-stats legacy TEMP rollup was not valid JSON; it was ignored', e);
      }
      const legacyDoc = legacyParsed === undefined ? null : parseDurableDocument(legacyParsed);
      if (legacyDoc !== null) {
        const activeKey = persistenceIdentity(persistence);
        if (legacyDoc.store === undefined || (activeKey !== undefined && legacyDoc.store === activeKey)) {
          doc = legacyDoc;
          reportDurableIssue(options, 'info', 'token-stats imported the legacy TEMP rollup; it will be written under the DSH data directory from now on');
        }
      }
    }
  }
  if (doc !== null) {
    apply(doc);
    // With strict retention the durable aggregate may include archived or
    // deleted sessions that the current listing no longer accounts for. Do not
    // serve that snapshot before one scan has rebuilt it from the live rows.
    if (options.retainSessions === false) {
      state.aggregate = null;
      state.aggregateAt = 0;
    }
  }
}

/**
 * Load the rollup once, letting every concurrent caller await the same read.
 *
 * `state.loaded` is set only after the file has been read and applied. Marking
 * it before the await made a second caller skip the load, see an empty cache,
 * and start a scan whose result the still-running first load could overwrite
 * with the older aggregate from disk.
 */
function loadDurable(state, options, persistence) {
  if (state.loaded) return Promise.resolve();
  if (state.loadPromise !== null && state.loadPromise !== undefined) return state.loadPromise;
  const pending = loadDurableOnce(state, options, persistence).then(() => {
    state.loaded = true;
  }).finally(() => {
    if (state.loadPromise === pending) state.loadPromise = null;
  });
  state.loadPromise = pending;
  return pending;
}

/**
 * Serialize one in-memory cache entry in the rollup's compatible row shape.
 * @param entry - cache row.
 * @param includeSavedAt - false for the unchanged-snapshot signature, which must not
 *   change merely because a cache-hit scan refreshed its in-memory timestamps.
 */
function serializeCacheRow(entry, includeSavedAt = true) {
  // An error row can still carry the contribution last derived before the
  // failed re-read. Writing it as an empty row discarded that fallback on the
  // next boot, turning a transient read failure into permanent data loss.
  const row = {
    marker: entry.marker,
    days: entry.days !== null && typeof entry.days === 'object' ? entry.days : {},
  };
  if (typeof entry.error === 'string') row.error = entry.error;
  if (entry.stats !== undefined && entry.stats !== null && typeof entry.stats === 'object') row.stats = entry.stats;
  // Per-entry proof that this split was actually re-derived under the current
  // accounting fold. A partial catch-up save must not promote untouched legacy rows
  // just because the file now carries the current header metadata.
  if (entry.version === CACHE_VERSION) row.fold = ROLLUP_FOLD_VERSION;
  // The platform total this split was reconciled against travels with it, so a
  // restarted host can take the same cheap exit.
  if (Array.isArray(entry.cachedBuckets) && typeof entry.cachedSeq === 'number') {
    row.cachedBuckets = entry.cachedBuckets;
    row.cachedSeq = entry.cachedSeq;
  }
  // Whether the days are a real split or a placeholder parked on the total. Only
  // written when false, so the common row stays as small as it was.
  if (entry.placed === false) row.placed = false;
  if (typeof entry.missingSince === 'number') row.missingSince = entry.missingSince;
  // Merge order between two writers needs to know which row is newer.
  if (includeSavedAt && typeof entry.savedAt === 'number') row.savedAt = entry.savedAt;
  return row;
}

/**
 * Merge this process's rows and tombs with what another writer left on disk.
 *
 * Rows/tombs sharing an id take the newer `savedAt`. If one side has an active row
 * and the other a tombstone for the same id, the newer timestamp decides whether that
 * session was restored after deletion or deleted after its last row update. The deleted
 * aggregate is then rebuilt from the surviving itemized tombstones, so a cross-process
 * merge can never leave the aggregate out of step with its tombstones.
 *
 * @param cache - this handler's cache map.
 * @param graves - this handler's deleted history.
 * @param diskDoc - parsed rows/tombs from disk, or null.
 * @returns `{ rows: Map, graves, diverged }`.
 */
function mergeDurableRows(cache, graves, diskDoc) {
  const rows = new Map(cache);
  let diverged = false;
  if (diskDoc !== null) {
    for (const [id, entry] of diskDoc.cache) {
      const existing = rows.get(id);
      if (existing === undefined) {
        rows.set(id, entry);
        diverged = true;
      } else if ((entry.savedAt ?? 0) > (existing.savedAt ?? 0)) {
        rows.set(id, entry);
        diverged = true;
      }
    }
  }
  const tombs = new Map();
  const addTombs = (source, fromDisk) => {
    const items = source.items === undefined || source.items === null ? {} : source.items;
    for (const id of Object.keys(items)) {
      const item = items[id];
      const existing = tombs.get(id);
      if (existing === undefined) {
        tombs.set(id, item);
        if (fromDisk) diverged = true;
      } else if ((item.savedAt ?? 0) > (existing.savedAt ?? 0)) {
        tombs.set(id, item);
        diverged = true;
      }
    }
  };
  addTombs(graves, false);
  if (diskDoc !== null) addTombs(diskDoc.graves, true);
  for (const [id, item] of [...tombs]) {
    const row = rows.get(id);
    if (row === undefined) continue;
    // A failed/empty error row must never displace a tombstone that still owns the
    // session's detailed history. This can coexist in memory after a failed restoration
    // and is persisted as an error-only row; on merge the tombstone always wins.
    if (typeof row.error === 'string' && !entryHasContribution(row)) {
      rows.delete(id);
      diverged = true;
      continue;
    }
    const rowSaved = typeof row.savedAt === 'number' ? row.savedAt : 0;
    const tombSaved = typeof item.savedAt === 'number' ? item.savedAt : 0;
    if (rowSaved >= tombSaved) tombs.delete(id);
    else rows.delete(id);
    diverged = true;
  }
  const mergedGraves = emptyGraves();
  for (const id of [...tombs.keys()].sort()) {
    const item = tombs.get(id);
    mergedGraves.items[id] = item;
    mergedGraves.tombs[id] = totalOf(item.days);
    absorbDayTable(mergedGraves.days, item.days);
    absorbStatsTable(mergedGraves.stats, item.stats);
  }
  return { rows, graves: mergedGraves, diverged };
}

/**
 * Persist the rollup.
 *
 * Writer failures are logged, never thrown into a request. Under a short inter-process
 * lock the current on-disk rows are merged with ours before the atomic rename, so a
 * second DSH process cannot be overwritten by this one's narrower view. A disk read
 * failure or an unrecognized file version skips the write and keeps the old file; a
 * corrupt JSON file is preserved aside first.
 */
async function saveDurable(state, options) {
  if (state.cachePath === null || state.cachePath === undefined) return;
  if (state.loadFailed === true) return;
  if (state.stopped === true) return;
  const store = typeof state.storeKey === 'string' ? state.storeKey : undefined;
  const storeKey = store === undefined ? '' : store;
  const capturedRevision = state.saveRevision;
  // An untouched view has nothing to compare or write. The old path serialized
  // every session and tombstone just to rediscover that the snapshot still
  // matched the last write; on a 1.5 MB rollup that dominated a steady refresh.
  if (state.savedSignature !== undefined
    && state.savedRevision === capturedRevision
    && state.savedStoreKey === storeKey) return;
  const sessions = {};
  for (const [id, entry] of state.cache) sessions[id] = serializeCacheRow(entry, false);
  // Most scans change nothing. The signature leaves out scan timestamps (generatedAt,
  // durationMs, timings, savedAt), so an unchanged snapshot skips the write entirely.
  const aggregateSnapshot = state.aggregate === null || state.aggregate === undefined
    ? null
    : { days: state.aggregate.days, models: state.aggregate.models, range: state.aggregate.range };
  if (options.onSaveSnapshot !== undefined) options.onSaveSnapshot();
  const ownSnapshot = JSON.stringify({ sessions, aggregate: aggregateSnapshot, deleted: state.graves, store });
  if (state.savedSignature === ownSnapshot) {
    state.savedRevision = capturedRevision;
    state.savedStoreKey = storeKey;
    return;
  }
  try {
    await mkdir(dirname(state.cachePath), { recursive: true });
  } catch (e) {
    reportDurableIssue(options, 'error', 'token-stats data directory could not be created; the scan was not persisted', e);
    return;
  }
  const release = await acquireFileLock(state.cachePath + '.lock', {
    timeoutMs: options.lockTimeoutMs,
    staleMs: options.lockStaleMs,
    heartbeatMs: options.lockHeartbeatMs,
  });
  if (release === null) {
    reportDurableIssue(options, 'warn', 'token-stats rollup lock is busy; this scan was not persisted');
    return;
  }
  try {
    let diskDoc = null;
    let diskText;
    try {
      diskText = await readFile(state.cachePath, 'utf8');
    } catch (e) {
      if (e !== null && e !== undefined && e.code !== 'ENOENT') {
        reportDurableIssue(options, 'error', 'token-stats rollup could not be read before saving; write skipped', e);
        return;
      }
    }
    if (diskText !== undefined) {
      let parsed;
      try {
        parsed = JSON.parse(diskText);
      } catch (e) {
        const backup = state.cachePath + '.corrupt-' + String(Date.now());
        try {
          await rename(state.cachePath, backup);
          reportDurableIssue(options, 'warn', 'token-stats rollup on disk was not valid JSON; preserved as ' + backup, e);
        } catch (renameError) {
          reportDurableIssue(options, 'error', 'token-stats rollup on disk is corrupt and could not be preserved; write skipped', renameError);
          return;
        }
        parsed = undefined;
      }
      if (parsed !== undefined) {
        diskDoc = parseDurableDocument(parsed);
        if (diskDoc === null) {
          reportDurableIssue(options, 'error', 'token-stats rollup on disk has an unsupported version or outer shape; write skipped to avoid overwriting it');
          return;
        }
        if (diskDoc.store !== undefined && store !== undefined && diskDoc.store !== store) {
          if (state.storeReplaced === true) {
            // This handler already cleared its cache on purpose when the active store
            // changed; the file still carries the previous store, so replace it.
            diskDoc = null;
          } else {
            reportDurableIssue(options, 'error', 'token-stats rollup on disk belongs to a different persistence store; write skipped');
            return;
          }
        }
      }
    }
    const merged = mergeDurableRows(state.cache, state.graves, diskDoc);
    const mergedSessions = {};
    for (const [id, entry] of merged.rows) mergedSessions[id] = serializeCacheRow(entry);
    const mergedStore = store ?? (diskDoc === null ? undefined : diskDoc.store);
    const diverged = merged.diverged
      || (diskDoc !== null && diskDoc.store !== undefined && store === undefined);
    const body = JSON.stringify({
      version: DURABLE_VERSION,
      fold: ROLLUP_FOLD_VERSION,
      ...(mergedStore === undefined ? {} : { store: mergedStore }),
      savedAt: Date.now(),
      sessions: mergedSessions,
      deleted: merged.graves,
      // A merged file with rows/tombs this process does not know about must not paint
      // a partial aggregate after the next boot; the first scan rebuilds it instead.
      aggregate: diverged ? null : state.aggregate,
      aggregateAt: diverged ? 0 : state.aggregateAt,
    });
    const temporary = state.cachePath + '.' + process.pid + '.tmp';
    try {
      await writeFile(temporary, body, 'utf8');
      // A long read/merge can outlive the lease. Never publish a commit after
      // ownership moved to another process; the lock's own heartbeat also stops
      // touching the file as soon as its token no longer matches.
      if (typeof release.verify === 'function' && !(await release.verify())) {
        try { await unlink(temporary); } catch (cleanupError) { /* ignore */ }
        reportDurableIssue(options, 'warn', 'token-stats rollup lock ownership was lost before commit; write skipped');
        return;
      }
      await rename(temporary, state.cachePath);
      state.savedSignature = ownSnapshot;
      state.savedRevision = capturedRevision;
      state.savedStoreKey = storeKey;
    } catch (e) {
      try { await unlink(temporary); } catch (cleanupError) { /* ignore */ }
      reportDurableIssue(options, 'error', 'token-stats rollup could not be written; it will be retried on a later scan', e);
    }
  } finally {
    await release();
  }
}

/**
 * Whether a day map holds nothing but unattributed usage.
 *
 * `foldCachedOnly` parks a session's platform total under `UNKNOWN_MODEL_KEY` on a
 * guessed day, so a map that has no model key other than that one is a placeholder
 * rather than a derived split — the only way to tell the two apart for a rollup
 * written before the `placed` flag existed.
 *
 * @param days - one session's day map.
 * @returns true when every entry is unattributed (or the map is empty).
 */
function onlyUnattributed(days) {
  if (days === null || days === undefined) return true;
  for (const day of Object.keys(days)) {
    const models = days[day];
    if (models === null || models === undefined) continue;
    for (const key of Object.keys(models)) {
      if (key !== UNKNOWN_MODEL_KEY) return false;
    }
  }
  return true;
}

/**
 * An entry that claims to be a finished split while its day table is empty and the
 * platform total it is stamped against is not.
 *
 * A fold taken at a live cut before the session's first usage sample legitimately has
 * no days yet. The trouble starts when a later scan — one the budget had to defer —
 * keeps those empty days and adopts the newer platform row (cachedBuckets/cachedSeq)
 * on top of them: the seq then matches, so the cheap exit trusts the entry forever
 * and its whole total stays invisible. Measured on a real profile: one subagent
 * session carried 10.7M tokens that way. Never treat that state as a finished split
 * and never carry it forward: it is a session to read, not a split to trust.
 *
 * @param days - the entry's day table.
 * @param buckets - the platform total the entry is stamped with.
 * @returns true when the placement is empty but claims a non-zero total.
 */
function emptyPlacement(days, buckets) {
  if (days === null || typeof days !== 'object') return false;
  if (Object.keys(days).length > 0) return false;
  return Array.isArray(buckets) && buckets.some((value) => toCount(value) > 0);
}

/**
 * Every day map that contributes to the payload.
 *
 * That is every session entry — archived ones included, kept per session because
 * archiving is reversible — plus the aggregate of sessions that were deleted and have
 * been gone from both the listing and the store for the grace period. The aggregate is
 * only ever cell-wise sums of those sessions' own `days`, so a day or model it holds
 * is exactly what the entries it replaced held.
 *
 * @param cache - session id to `{ days }`.
 * @param graves - the deleted-sessions aggregate, when one exists.
 * @returns an iterable of day maps.
 */
function* dayMaps(cache, graves) {
  for (const entry of cache.values()) yield entry.days;
  if (graves !== undefined && graves !== null && graves.days !== null && typeof graves.days === 'object') yield graves.days;
}

/**
 * The empty deleted-sessions aggregate.
 *
 * `days` and `stats` are the merged contribution — day × model buckets and per-day
 * efficiency counters, added cell by cell. `tombs` keeps each merged session's id and
 * its four totals: without per-session rows it is the only way to recognise a session
 * that comes back (a restore from backup) and to take its old total back out.
 *
 * @returns `{ days: {}, stats: {}, tombs: {} }`.
 */
function emptyGraves() {
  // `days` and `stats` are the sums of every item. `tombs` keeps each deleted
  // session's four totals (the historical on-disk shape) and `items` keeps the full
  // per-session day table and counters, so a restoration subtracts exactly what that
  // session contributed instead of scaling the whole aggregate by a ratio. The
  // aggregate fields remain present for older readers of the rollup.
  return { days: {}, stats: {}, tombs: {}, items: {} };
}

/** The synthetic tombstone that holds aggregate amounts with no recoverable session. */
const LEGACY_GRAVE_ID = '__dsh_token_stats_legacy__';

/** Counter names carried in a `stats` day entry. */
const COUNTER_KEYS = ['turns', 'steps', 'toolMs', 'llmMs', 'open'];

/**
 * Read four token buckets, rejecting anything that is not four non-negative ints.
 * @param value - candidate array.
 * @returns a fresh array, or undefined when malformed.
 */
function readBuckets(value) {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0) return undefined;
    out.push(entry);
  }
  return out;
}

/**
 * Normalize a day × model table without trusting any nested shape.
 *
 * One malformed cell used to make `Object.keys(days[day])` throw from a later scan,
 * turning a single bad byte in the rollup into a permanently failing plugin. Invalid
 * cells are dropped here and `ok` says whether the source was clean, so a session row
 * can be discarded and re-read while an aggregate keeps every valid contribution.
 *
 * @param value - candidate day table.
 * @returns `{ days, ok }`.
 */
function readDaysTable(value) {
  const days = {};
  if (value === undefined || value === null) return { days, ok: true };
  if (typeof value !== 'object' || Array.isArray(value)) return { days, ok: false };
  let ok = true;
  for (const day of Object.keys(value)) {
    const models = value[day];
    if (models === null || typeof models !== 'object' || Array.isArray(models)) { ok = false; continue; }
    for (const model of Object.keys(models)) {
      const buckets = readBuckets(models[model]);
      if (buckets === undefined) { ok = false; continue; }
      if (days[day] === undefined) days[day] = {};
      days[day][model] = buckets;
    }
  }
  return { days, ok };
}

/**
 * Normalize a per-day efficiency counter table.
 * @param value - candidate stats table.
 * @returns `{ stats, ok }`.
 */
function readStatsTable(value) {
  const stats = {};
  if (value === undefined || value === null) return { stats, ok: true };
  if (typeof value !== 'object' || Array.isArray(value)) return { stats, ok: false };
  let ok = true;
  for (const day of Object.keys(value)) {
    const counter = value[day];
    if (counter === null || typeof counter !== 'object' || Array.isArray(counter)) { ok = false; continue; }
    const slot = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 };
    for (const key of COUNTER_KEYS) {
      const amount = counter[key];
      if (amount === undefined) continue;
      if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) { ok = false; continue; }
      slot[key] = amount;
    }
    stats[day] = slot;
  }
  return { stats, ok };
}

/** Copy a stats table, keeping only the five known counters. */
function copyStatsTable(stats) {
  const copy = {};
  if (stats === null || typeof stats !== 'object') return copy;
  for (const day of Object.keys(stats)) {
    const counter = stats[day];
    if (counter === null || typeof counter !== 'object') continue;
    copy[day] = {
      turns: toCount(counter.turns),
      steps: toCount(counter.steps),
      toolMs: toCount(counter.toolMs),
      llmMs: toCount(counter.llmMs),
      open: toCount(counter.open),
    };
  }
  return copy;
}

/** Add one stats table into another in place. */
function absorbStatsTable(into, from) {
  for (const day of Object.keys(from)) {
    const counter = from[day];
    const slot = into[day] === undefined ? (into[day] = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 }) : into[day];
    for (const key of COUNTER_KEYS) slot[key] += toCount(counter[key]);
  }
}

/** Remove empty cells, models and days from a day × model table. */
function pruneDaysTable(days) {
  for (const day of Object.keys(days)) {
    for (const model of Object.keys(days[day])) {
      const buckets = days[day][model];
      if (buckets.every((value) => value === 0)) delete days[day][model];
    }
    if (Object.keys(days[day]).length === 0) delete days[day];
  }
  return days;
}

/** Remove days whose counters are all zero. */
function pruneStatsTable(stats) {
  for (const day of Object.keys(stats)) {
    if (COUNTER_KEYS.every((key) => toCount(stats[day][key]) === 0)) delete stats[day];
  }
  return stats;
}

/** Subtract one day table from another in place, dropping empty cells. */
function subtractDaysTable(into, from) {
  for (const day of Object.keys(from)) {
    const models = into[day];
    if (models === undefined) continue;
    for (const model of Object.keys(from[day])) {
      const buckets = models[model];
      if (buckets === undefined) continue;
      for (let i = 0; i < 4; i += 1) buckets[i] = Math.max(0, buckets[i] - toCount(from[day][model][i]));
      if (buckets.every((value) => value === 0)) delete models[model];
    }
    if (Object.keys(models).length === 0) delete into[day];
  }
}

/** Subtract one stats table from another in place. */
function subtractStatsTable(into, from) {
  for (const day of Object.keys(from)) {
    const target = into[day];
    if (target === undefined) continue;
    for (const key of COUNTER_KEYS) target[key] = Math.max(0, target[key] - toCount(from[day][key]));
    if (COUNTER_KEYS.every((key) => target[key] === 0)) delete into[day];
  }
}

/**
 * Turn an old aggregate-only deleted section into per-session items.
 *
 * Older rollups kept only the merged day table and each tombstone's four totals. That
 * is enough to split the aggregate back across the tombstone ids deterministically:
 * every cell/bucket and every daily counter is apportioned by the tombstone totals
 * with largest remainders, so the sum of the reconstructed items equals the old
 * aggregate to the token. It cannot recover which session really owned which cell —
 * that information was never stored — but it preserves every historical total and
 * makes later removals and multi-process merges exact with respect to what is shown.
 *
 * @param aggregateDays - the old merged day table.
 * @param aggregateStats - the old merged counters.
 * @param tombs - old tombstone id -> total buckets.
 * @returns a complete graves record with one item per tombstone.
 */
function itemizeLegacyGraves(aggregateDays, aggregateStats, tombs) {
  const ids = Object.keys(tombs);
  const totals = ids.map((id) => readBuckets(tombs[id]) ?? [0, 0, 0, 0]);
  if (ids.length === 0) {
    if (totalOf(aggregateDays).every((value) => value === 0) && Object.keys(aggregateStats).length === 0) {
      return emptyGraves();
    }
    ids.push(LEGACY_GRAVE_ID);
    totals.push(totalOf(aggregateDays));
  }
  const perIdDays = ids.map(() => ({}));
  const perIdStats = ids.map(() => ({}));
  const fallbackWeights = totals.map((buckets) => buckets[0] + buckets[1] + buckets[2] + buckets[3]);
  for (const day of Object.keys(aggregateDays)) {
    for (const model of Object.keys(aggregateDays[day])) {
      for (let bucket = 0; bucket < 4; bucket += 1) {
        const value = toCount(aggregateDays[day][model][bucket]);
        if (value === 0) continue;
        let weights = totals.map((buckets) => buckets[bucket]);
        if (weights.reduce((sum, amount) => sum + amount, 0) === 0) weights = fallbackWeights;
        if (weights.reduce((sum, amount) => sum + amount, 0) === 0) weights = ids.map(() => 1);
        const shares = allocateExact(value, weights);
        for (let i = 0; i < ids.length; i += 1) {
          if (shares[i] === 0) continue;
          if (perIdDays[i][day] === undefined) perIdDays[i][day] = {};
          if (perIdDays[i][day][model] === undefined) perIdDays[i][day][model] = [0, 0, 0, 0];
          perIdDays[i][day][model][bucket] += shares[i];
        }
      }
    }
  }
  for (const day of Object.keys(aggregateStats)) {
    const counter = aggregateStats[day];
    let weights = ids.map((id, i) => {
      let sum = 0;
      const models = perIdDays[i][day];
      if (models !== undefined) {
        for (const model of Object.keys(models)) {
          for (const amount of models[model]) sum += amount;
        }
      }
      return sum;
    });
    if (weights.reduce((sum, amount) => sum + amount, 0) === 0) weights = fallbackWeights;
    if (weights.reduce((sum, amount) => sum + amount, 0) === 0) weights = ids.map(() => 1);
    for (const key of COUNTER_KEYS) {
      const total = toCount(counter[key]);
      if (total === 0) continue;
      const shares = allocateExact(total, weights);
      for (let i = 0; i < ids.length; i += 1) {
        if (shares[i] === 0) continue;
        if (perIdStats[i][day] === undefined) perIdStats[i][day] = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 };
        perIdStats[i][day][key] += shares[i];
      }
    }
  }
  const graves = emptyGraves();
  for (let i = 0; i < ids.length; i += 1) {
    const item = {
      days: pruneDaysTable(perIdDays[i]),
      stats: pruneStatsTable(perIdStats[i]),
      savedAt: 0,
    };
    graves.items[ids[i]] = item;
    graves.tombs[ids[i]] = totalOf(item.days);
    absorbDayTable(graves.days, item.days);
    absorbStatsTable(graves.stats, item.stats);
  }
  return graves;
}

/**
 * Fold one deleted session's row into the deleted-sessions aggregate.
 *
 * The merge is arithmetic only: each day × model bucket is added, each counter is
 * added. Nothing is dropped, re-attributed or rounded, so the sums the panel shows do
 * not move by a single token.
 *
 * @param graves - the aggregate to add into.
 * @param id - the deleted session's id.
 * @param entry - its cache row (`days`, optional `stats`).
 */
function addToGraves(graves, id, entry) {
  // Re-deleting an id that already has a tombstone must not stack a second copy
  // into the aggregate. The caller normally keeps the existing tombstone when the
  // cache row is an empty failure placeholder; if a real row replaces it, remove the
  // old item first so the aggregate stays the exact sum of its items.
  if (graves.items !== undefined && graves.items !== null && graves.items[id] !== undefined) {
    removeFromGraves(graves, id);
  }
  const item = {
    days: readDaysTable(entry.days).days,
    stats: readStatsTable(entry.stats).stats,
    savedAt: Date.now(),
  };
  graves.items[id] = item;
  graves.tombs[id] = totalOf(item.days);
  absorbDayTable(graves.days, item.days);
  absorbStatsTable(graves.stats, item.stats);
}

/**
 * Whether a cache row carries any token or efficiency contribution.
 * @param entry - cache row.
 * @returns true when at least one token bucket or counter is non-zero.
 */
function entryHasContribution(entry) {
  if (entry === null || entry === undefined) return false;
  if (totalOf(entry.days === null || typeof entry.days !== 'object' ? {} : entry.days).some((value) => value > 0)) return true;
  const stats = entry.stats;
  if (stats === null || stats === undefined || typeof stats !== 'object') return false;
  for (const day of Object.keys(stats)) {
    const counter = stats[day];
    if (counter === null || typeof counter !== 'object') continue;
    for (const key of COUNTER_KEYS) {
      if (toCount(counter[key]) > 0) return true;
    }
  }
  return false;
}

/**
 * Take a returning session's old total back out of the deleted-sessions aggregate.
 *
 * A tombstoned id that shows up again (restored from a backup; an archive restore) is
 * about to be read fresh and counted as an ordinary session. It is already inside the
 * aggregate with its whole previous total, so that total must leave first or the
 * session is counted twice. The aggregate has no per-session rows left to subtract
 * exactly, so its cells are reduced by the same proportion the total shrinks — the
 * same way a fold is reconciled against a platform total — and the residual rounding
 * is put on the newest day's busiest model so the four sums stay exact.
 *
 * @param graves - the aggregate.
 * @param id - the id whose tombstone matched.
 */
function removeFromGraves(graves, id) {
  const old = graves.tombs[id];
  if (!Array.isArray(old)) return;
  delete graves.tombs[id];
  const item = graves.items === undefined ? undefined : graves.items[id];
  if (item !== undefined) {
    delete graves.items[id];
    // Exact removal: this item is exactly what was added to the aggregate when the
    // session was deleted. Proportional scaling is only the fallback for a malformed
    // or partially migrated tombstone that has no item.
    subtractDaysTable(graves.days, item.days);
    subtractStatsTable(graves.stats, item.stats);
    return true;
  }
  const days = graves.days;
  const had = totalOf(days);
  const target = old.map((value, i) => Math.max(0, had[i] - toCount(value)));
  const cells = [];
  for (const day of Object.keys(days).sort()) {
    for (const model of Object.keys(days[day]).sort()) cells.push({ day, model, buckets: days[day][model] });
  }
  for (let bucketIndex = 0; bucketIndex < 4; bucketIndex += 1) {
    const weights = cells.map((cell) => toCount(cell.buckets[bucketIndex]));
    const shares = allocateExact(target[bucketIndex], weights);
    for (let i = 0; i < cells.length; i += 1) cells[i].buckets[bucketIndex] = shares[i];
  }
  pruneDaysTable(days);
  return true;
}

/**
 * Drop a tombstone only after a cache row that replaces it has been written.
 *
 * Every caller invokes this immediately after storing an entry that accounts for the
 * session's full total (a derived split or an exact platform-total placeholder). A
 * deferred or failed read with nothing to account for the session leaves the tombstone
 * untouched, so the historical total cannot disappear.
 *
 * @param state - handler state holding `graves`.
 * @param id - the restored session id.
 */
function settleTombstone(state, id) {
  if (state.graves === undefined || state.graves === null) return;
  if (state.graves.tombs === undefined || state.graves.tombs[id] === undefined) return;
  if (removeFromGraves(state.graves, id)) markDurableChanged(state);
}

/**
 * The itemized tombstone for an id, when the deleted aggregate has one.
 * @param state - handler state.
 * @param id - session id.
 * @returns `{ days, stats, savedAt }`, or undefined.
 */
function tombItemFor(state, id) {
  if (state.graves === undefined || state.graves === null) return undefined;
  const items = state.graves.items;
  if (items === undefined || items === null) return undefined;
  return items[id];
}

/**
 * The deleted-sessions aggregate carried by a durable rollup, trusted to the same
 * degree as the rest: every number is a non-negative count, everything else is ignored.
 *
 * @param value - the `deleted` section of the parsed file, if any.
 * @returns a fresh aggregate, empty when the section is absent or unusable.
 */
function gravesFromDurable(value) {
  if (value === null || value === undefined || typeof value !== 'object') return emptyGraves();
  const parsedDays = readDaysTable(value.days);
  const parsedStats = readStatsTable(value.stats);
  const tombs = {};
  if (value.tombs !== null && value.tombs !== undefined && typeof value.tombs === 'object') {
    for (const id of Object.keys(value.tombs)) {
      const total = readBuckets(value.tombs[id]);
      if (total !== undefined) tombs[id] = total;
    }
  }
  let itemsComplete = value.items !== null && value.items !== undefined && typeof value.items === 'object';
  const items = {};
  if (itemsComplete) {
    for (const id of Object.keys(tombs)) {
      const raw = value.items[id];
      if (raw === null || raw === undefined || typeof raw !== 'object') { itemsComplete = false; break; }
      const itemDays = readDaysTable(raw.days);
      const itemStats = readStatsTable(raw.stats);
      if (!itemDays.ok || !itemStats.ok) { itemsComplete = false; break; }
      items[id] = {
        days: itemDays.days,
        stats: itemStats.stats,
        savedAt: typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) ? raw.savedAt : 0,
      };
    }
  }
  if (itemsComplete) {
    const itemTotals = [0, 0, 0, 0];
    for (const id of Object.keys(items)) {
      const total = totalOf(items[id].days);
      for (let i = 0; i < 4; i += 1) itemTotals[i] += total[i];
    }
    if (bucketsEqual(itemTotals, totalOf(parsedDays.days))) {
      const graves = emptyGraves();
      for (const id of Object.keys(items)) {
        graves.items[id] = items[id];
        graves.tombs[id] = totalOf(items[id].days);
        absorbDayTable(graves.days, items[id].days);
        absorbStatsTable(graves.stats, items[id].stats);
      }
      return graves;
    }
  }
  // Older rollups (and damaged ones) have no trustworthy per-session items. Rebuild
  // them deterministically from the aggregate and tombstone totals; every displayed
  // number is preserved.
  return itemizeLegacyGraves(parsedDays.days, parsedStats.stats, tombs);
}


/**
 * Await a promise but give up after `ms`, reported as a failure rather than hung.
 *
 * Used for calls that take no signal (a persistence handle read, `stat`, `listEvents`,
 * model-name lookup). It bounds only how long this scan waits for them; cooperative
 * services use {@link withBoundedAbort} instead and are really cancelled. Either way a
 * single hung call can no longer leave the scan in flight forever.
 *
 * @param promise - the work to bound.
 * @param ms - how long to wait.
 * @param message - the failure's message if the deadline passes.
 * @returns the promise's value.
 * @throws {StatsError} when the deadline passes first.
 */
function withTimeout(promise, ms, message) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new StatsError('token-stats/timeout', message)), ms);
    // A pending timer alone must not hold the process open.
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * Bound one call and pass it an AbortSignal so a cooperative service can really stop.
 *
 * Services such as `query.listSessions(signal)` and `query.observeSession(id, { signal })`
 * accept cancellation and release the underlying work when the signal fires. The
 * promise still rejects at the deadline even if an older implementation ignores the
 * signal, so a scan can never hang on it either way.
 *
 * @param invoke - receives the signal (or undefined when AbortController is absent).
 * @param ms - how long to wait.
 * @param message - failure message at the deadline.
 * @returns the call's result.
 */
function withBoundedAbort(invoke, ms, message) {
  let controller = null;
  try {
    if (typeof AbortController === 'function') controller = new AbortController();
  } catch (e) {
    controller = null;
  }
  let timer = null;
  const work = Promise.resolve().then(() => invoke(controller === null ? undefined : controller.signal));
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try { if (controller !== null) controller.abort(); } catch (e) { /* ignore */ }
      reject(new StatsError('token-stats/timeout', message));
    }, ms);
    if (timer !== null && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([work, limit]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Short description of a per-session read failure.
 *
 * A skipped session silently shrinks a "lifetime" total, so the reason is
 * carried to the panel instead of being logged and forgotten.
 * @param error - whatever the read path threw.
 * @returns a one-line reason.
 */
function describeError(error) {
  if (error === null || error === undefined) return 'unknown error';
  const name = typeof error.name === 'string' && error.name.length > 0 ? error.name + ': ' : '';
  const message = typeof error.message === 'string' && error.message.length > 0 ? error.message : String(error);
  return (name + message).slice(0, 300);
}

/**
 * Resolve human-readable model names for the routes present in the data.
 *
 * The `llm` service is optional: when it is absent, or a route is no longer
 * mounted, the raw id is used instead. Names are advisory decoration only, and
 * resolving them can be slow — an adapter may interrogate its provider — so the
 * answer is cached rather than recomputed for every scan.
 *
 * @param ctx - host context.
 * @param keys - model keys (`provider/model`) to name.
 * @param state - handler state carrying the name cache.
 * @param options - resolved options.
 * @returns a map from model key to display name.
 */
async function resolveModelNames(ctx, keys, state, options) {
  const ttl = typeof options.namesTtlMs === 'number' ? options.namesTtlMs : NAMES_TTL_MS;
  if (state.names !== null && Date.now() - state.namesAt < ttl) return state.names;
  const names = new Map();
  const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm');
  if (llm === undefined || llm === null || typeof llm.listModels !== 'function') {
    state.names = names;
    state.namesAt = Date.now();
    markDurableChanged(state);
    return names;
  }
  const providers = new Set();
  for (const key of keys) {
    const slash = key.indexOf('/');
    if (slash > 0) providers.add(key.slice(0, slash));
  }
  // Names are decoration; the numbers must not wait for them. An adapter that hangs
  // (measured: one `listModels` took 538ms, and a provider may talk to the network)
  // would otherwise hold the whole scan. A provider that does not answer in time keeps
  // its raw ids until the next TTL.
  const nameTimeoutMs = typeof options.namesTimeoutMs === 'number' ? options.namesTimeoutMs : NAMES_TIMEOUT_MS;
  for (const provider of providers) {
    try {
      const models = await withTimeout(llm.listModels(provider), nameTimeoutMs, 'listing models timed out');
      if (!Array.isArray(models)) continue;
      for (const model of models) {
        if (model === null || typeof model !== 'object') continue;
        if (typeof model.id !== 'string' || model.id.length === 0) continue;
        const label = typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id;
        names.set(provider + '/' + model.id, label);
      }
    } catch (e) {
      // An unmounted or failing provider leaves its routes on their raw ids.
    }
  }
  state.names = names;
  state.namesAt = Date.now();
  markDurableChanged(state);
  return names;
}

/**
 * Turn the per-session rollups into the wire payload.
 *
 * Ranking uses the default metric (uncached input + output) so that the model
 * slices stay stable while the user switches metrics; the tail beyond
 * {@link MAX_MODELS} is merged into one slice rather than dropped.
 *
 * @param cache - session id to `{ marker, days }`.
 * @param names - model key to display name.
 * @param maxModels - how many models keep their own slice.
 * @param graves - the deleted-sessions aggregate, when one exists.
 * @returns the payload value.
 */
export function buildPayload(cache, names, maxModels, graves) {
  const maps = [...dayMaps(cache, graves)];
  // Daily efficiency counters, summed across every session that has been read.
  // A day can carry counters without tokens (a turn that closed a step but whose
  // message was not billed yet) and vice versa (a session the platform totals but
  // whose log was never read), so the two day sets are unioned below.
  const statsByDay = new Map();
  const holders = [...cache.values()];
  if (graves !== undefined && graves !== null && graves.stats !== null && typeof graves.stats === 'object') holders.push(graves);
  for (const entry of holders) {
    const stats = entry === null || entry === undefined ? undefined : entry.stats;
    if (stats === undefined || stats === null || typeof stats !== 'object') continue;
    for (const day of Object.keys(stats)) {
      const counter = stats[day];
      if (counter === null || typeof counter !== 'object') continue;
      const acc = statsByDay.get(day) === undefined
        ? { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 }
        : statsByDay.get(day);
      acc.turns += toCount(counter.turns);
      acc.steps += toCount(counter.steps);
      acc.toolMs += toCount(counter.toolMs);
      acc.llmMs += toCount(counter.llmMs);
      acc.open += toCount(counter.open);
      statsByDay.set(day, acc);
    }
  }
  const perModel = new Map();
  for (const dayMap of maps) {
    for (const day of Object.keys(dayMap)) {
      const models = dayMap[day];
      for (const key of Object.keys(models)) {
        const buckets = models[key];
        const running = perModel.get(key) === undefined ? [0, 0, 0, 0] : perModel.get(key);
        for (let i = 0; i < 4; i += 1) running[i] += toCount(buckets[i]);
        perModel.set(key, running);
      }
    }
  }

  const ranked = [...perModel.keys()].sort((a, b) => {
    const left = perModel.get(a);
    const right = perModel.get(b);
    const byMetric = (right[0] + right[1]) - (left[0] + left[1]);
    return byMetric !== 0 ? byMetric : a.localeCompare(b);
  });
  const keepCount = Number.isFinite(maxModels) ? Math.min(MAX_MODELS, Math.max(1, Math.trunc(maxModels))) : MAX_MODELS;
  const kept = ranked.slice(0, keepCount);
  const overflow = ranked.length > kept.length;
  const index = new Map();
  kept.forEach((key, i) => index.set(key, i));
  const otherIndex = kept.length;

  const models = kept.map((key) => {
    const slash = key.indexOf('/');
    const provider = key === UNKNOWN_MODEL_KEY ? '' : key.slice(0, slash);
    const model = key === UNKNOWN_MODEL_KEY ? '' : key.slice(slash + 1);
    return {
      key,
      provider,
      model,
      name: names.get(key) === undefined ? model : names.get(key),
      buckets: perModel.get(key),
    };
  });
  if (overflow) {
    models.push({ key: OTHER_MODEL_KEY, provider: '', model: '', name: '', buckets: [0, 0, 0, 0] });
  }

  /** @type {Map<string, { b: number[], m: Map<number, number[]> }>} */
  const days = new Map();
  for (const dayMap of maps) {
    for (const day of Object.keys(dayMap)) {
      const bucket = days.get(day) === undefined ? { b: [0, 0, 0, 0], m: new Map() } : days.get(day);
      const modelsForDay = dayMap[day];
      for (const key of Object.keys(modelsForDay)) {
        const source = modelsForDay[key];
        const target = index.has(key) ? index.get(key) : otherIndex;
        const slot = bucket.m.get(target) === undefined ? [0, 0, 0, 0] : bucket.m.get(target);
        for (let i = 0; i < 4; i += 1) {
          const value = toCount(source[i]);
          slot[i] += value;
          bucket.b[i] += value;
        }
        bucket.m.set(target, slot);
        if (target === otherIndex && overflow) {
          for (let i = 0; i < 4; i += 1) models[otherIndex].buckets[i] += toCount(source[i]);
        }
      }
      days.set(day, bucket);
    }
  }

  // A day with counters but no tokens (or tokens but no counters) still belongs on the
  // calendar: the heatmap shows what it has, the efficiency row says what it does not.
  const ordered = [...new Set([...days.keys(), ...statsByDay.keys()])].sort();
  return {
    models,
    days: ordered.map((day) => {
      const bucket = days.get(day);
      const entry = {
        d: day,
        b: bucket === undefined ? [0, 0, 0, 0] : bucket.b,
        m: bucket === undefined
          ? []
          : [...bucket.m.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([target, buckets]) => [target, buckets[0], buckets[1], buckets[2], buckets[3]]),
      };
      const stats = statsByDay.get(day);
      // Omitted when nothing is known for the day: the panel renders that as "—",
      // which is the truth. A day whose counters are genuinely zero carries them, so
      // "zero" and "unknown" never collapse into the same rendering.
      if (stats !== undefined) entry.s = stats;
      return entry;
    }),
    range: { first: ordered.length === 0 ? null : ordered[0], last: ordered.length === 0 ? null : ordered[ordered.length - 1] },
  };
}

/**
 * Resolve the session query service, or explain why this composition cannot
 * work at all.
 *
 * Checked before any cache is consulted: a host with no sessionQuery can neither
 * scan nor refresh, so serving whatever a previous, working host left in the
 * durable rollup would show numbers the panel can never update or explain.
 *
 * @param ctx - host context.
 * @param options - resolved options.
 * @returns the session query service.
 * @throws {StatsError} when the service is not mounted or does not fit the shape.
 */
function requireQuery(ctx, options) {
  const query = options.sessionQuery !== undefined ? options.sessionQuery : ctx.get('sessionQuery');
  if (query === undefined || query === null) {
    throw new StatsError(
      'token-stats/no-session-query',
      'the sessionQuery service is not mounted in this composition, so session logs cannot be read',
    );
  }
  if (typeof query.listSessions !== 'function' || typeof query.readSession !== 'function') {
    throw new StatsError('token-stats/no-session-query', 'the sessionQuery service is missing listSessions/readSession');
  }
  return query;
}

/**
 * Scan every session, reusing the rollup for logs that have not grown.
 *
 * @param ctx - host context.
 * @param state - handler state.
 * @param options - resolved options.
 * @returns the wire payload value.
 * @throws {StatsError} when the session query service is not mounted.
 */
async function collect(ctx, state, options, snapshot) {
  const query = requireQuery(ctx, options);
  // Optional fast path for change detection; without it every scan falls back
  // to parsing each log through listEvents.
  const persistence = options.sessionPersistence !== undefined ? options.sessionPersistence : ctx.get('sessionPersistence');
  // Optional, and the reason a refresh is cheap: the platform's own token totals
  // for every session, already folded and checkpointed by token-meter. Read
  // through the registry's public cache API only. See {@link readCachedUsage}.
  const projections = options.sessionProjections !== undefined ? options.sessionProjections : ctx.get('sessionProjections');

  const startedAt = Date.now();
  const deadline = startedAt + (typeof options.scanDeadlineMs === 'number' ? options.scanDeadlineMs : SCAN_DEADLINE_MS);
  const timings = {};
  /** Accumulated milliseconds spent in per-session inspection, log reads and folding. */
  const phase = { inspect: 0, read: 0, fold: 0 };
  const ioTimeoutMs = typeof options.ioTimeoutMs === 'number' ? options.ioTimeoutMs : IO_TIMEOUT_MS;
  // If the store identity changed since load (or persistence mounted only after an
  // earlier default-path load), switch to the right per-store file and reload. Never
  // keep writing the new store's data into the previous store's rollup.
  const desiredCachePath = resolveCachePath(state, options, persistence);
  if (options.cachePath === undefined && state.cachePath !== undefined && state.cachePath !== desiredCachePath) {
    resetStoreData(state);
    state.cachePath = desiredCachePath;
    state.loaded = false;
    state.loadFailed = false;
    state.storeReplaced = false;
    state.storeKey = undefined;
  }
  await loadDurable(state, options, persistence);
  adoptStoreIdentity(state, persistence);
  // The first scan with nothing published yet may take a bounded slice of the
  // backlog so the first paint is not empty. Every later foreground pass leaves
  // closed-log derivation to maintenance; that is what keeps a click quick.
  const initialFill = state.aggregate === null || state.aggregate === undefined;

  const listStarted = Date.now();
  // The one call in a scan that can hang, so it is bounded — but a listing that is
  // merely *slow* must not become a visible failure.
  //
  // Everything this module reports comes from state it already holds, so a listing
  // that fails or times out says nothing about the numbers: it only means this round
  // cannot check which sessions changed. Treating that as a failed scan is what
  // turned a busy host into a red "listing sessions timed out" error while the
  // numbers were perfectly fine — the process was simply starved of CPU (measured
  // event-loop lag on a loaded host: 1850ms, against a listing that costs 70–112ms
  // when it gets the CPU). It is now a *skipped round*: the held numbers are
  // re-published with a note, and the round is retried on its own.
  const listTimeoutMs = typeof options.listTimeoutMs === 'number' ? options.listTimeoutMs : LIST_TIMEOUT_MS;
  let degraded = '';
  let records = [];
  try {
    const listed = await withBoundedAbort(
      (signal) => (signal === undefined ? query.listSessions() : query.listSessions(signal)),
      listTimeoutMs,
      'listing sessions timed out after ' + listTimeoutMs + 'ms',
    );
    if (!Array.isArray(listed)) {
      throw new StatsError('token-stats/list-failed', 'the session query returned no session list');
    }
    records = listed;
  } catch (e) {
    degraded = describeError(e);
  }
  timings.list = Date.now() - listStarted;
  const scope = {
    sessions: degraded === '' ? records.length : state.cache.size,
    read: 0, reused: 0, failed: 0, seeded: 0, failedSessions: [], cached: 0, deferred: 0, retired: 0,
    // Sessions the listing no longer mentions but the store still holds (archived ones).
    // Their totals are recovered from the platform's projection cache.
    archived: 0,
    // Archived sessions actually re-derived from their logs under the current fold,
    // those whose one-time recovery failed, and how many still wait for budget.
    archivedRead: 0, archivedFailed: 0, archivedPending: 0,
    // Work still owed to the next foreground refresh versus background maintenance.
    foregroundPending: 0,
    maintenancePending: 0,
    // Sessions folded without regard to the decode budget, because this host had never
    // seen them. See the `exempt` rule below.
    eager: 0,
    // A non-empty `warning` means the numbers below are the previous round's, not
    // wrong — just not re-verified this time. `failed`/`failedSessions` stay for
    // sessions that could not be accounted for at all.
    warning: degraded,
  };
  // One store listing per scan. Its snapshots carry each session's revision,
  // event count and byte size, which lets the classification below and the read loop
  // check whether a closed log changed without one `persistence.stat()` per session
  // (each stat re-walks the project directories and re-decodes the log header — 137
  // of them measured about 1 second on a real corpus, the dominant cost of a refresh).
  const storeListingStarted = Date.now();
  let storeSnapshotList = null;
  let storeSnapshots = null;
  /** The top-level store listing already failed this round; do not repeat it in backfill. */
  let storeListingFailed = false;
  if (degraded === '' && persistence !== undefined && persistence !== null && typeof persistence.list === 'function') {
    try {
      const listedStore = await withBoundedAbort(
        (signal) => (signal === undefined ? persistence.list() : persistence.list({ signal })),
        listTimeoutMs,
        'listing the session store timed out after ' + listTimeoutMs + 'ms',
      );
      if (Array.isArray(listedStore)) {
        storeSnapshotList = listedStore;
        storeSnapshots = new Map();
        for (const snapshot of listedStore) {
          const snapshotHeader = snapshot === null || typeof snapshot !== 'object' ? null : snapshot.header;
          if (snapshotHeader === null || snapshotHeader === undefined) continue;
          storeSnapshots.set(String(snapshotHeader.id), snapshot);
        }
      } else {
        storeListingFailed = true;
      }
    } catch (e) {
      // The per-session `stat`/`listSessions` fallbacks still work; this listing is
      // an optimization, except that its archive rows are also useful for backfill.
      storeSnapshots = null;
      storeListingFailed = true;
    }
  }
  timings.store = Date.now() - storeListingStarted;
  // Whether this scan started from nothing. Read before the loop, because the loop
  // itself populates the cache.
  //
  // The set of sessions in this process's FIRST listing is what separates "backlog"
  // from "new": a session in it already existed when this host started looking, so it
  // is work the budget may spread out, while one that appears later is genuinely new
  // and is folded at once. Keying this on an empty cache instead would be wrong — a
  // round that placed nothing (a small budget, or every log deferred) leaves the cache
  // empty and would make every following round look like a cold start.
  if (degraded === '' && state.firstListing === null) {
    state.firstListing = new Set(records.map((record) => String(record.header.id)));
  }
  const coldStart = state.firstListing === null;
  const live = new Set();
  const listedIds = new Set();
  /** Creation times from this listing, for parking a total whose day is unknown. */
  const createdAtById = new Map();
  for (const record of records) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header !== null && header !== undefined) {
      const id = String(header.id);
      listedIds.add(id);
      live.add(id);
      if (typeof header.createdAt === 'number' && Number.isFinite(header.createdAt)) {
        createdAtById.set(id, header.createdAt);
      }
    }
  }
  // An archived session that became visible again is handled by the ordinary
  // listing queue; it must not also be read from the archived-work backlog.
  for (const id of [...state.archivedQueue.keys()]) {
    if (listedIds.has(id)) state.archivedQueue.delete(id);
  }
  // A tombstoned id that appears in the listing again is being restored. Its tombstone
  // is removed only when a replacement cache row for it is actually written below
  // (see `settleTombstone`). Removing it here — before the session has been read or
  // parked on a platform total — lost the session entirely whenever the read was
  // deferred or the platform projection cache had no row for it (seeded forks always
  // lack one). Until a replacement exists, the tombstone keeps counting.
  const deletedGraceMs = typeof options.deletedGraceMs === 'number' ? options.deletedGraceMs : DELETED_GRACE_MS;
  // How many log decodes this scan has paid for. The time budget cannot bound this
  // (it is checked before a decode, and one cold decode is longer than the budget),
  // so it is counted explicitly — see MAX_DECODES_PER_SCAN.
  let decodes = 0;
  const maxDecodes = typeof options.maxDecodesPerScan === 'number' ? options.maxDecodesPerScan : MAX_DECODES_PER_SCAN;

  // The platform's totals come from the cache in one pass, before any log is
  // touched. On the corpus measured here this answers most sessions outright.
  const cacheStarted = Date.now();
  const heads = [];
  for (const record of records) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header !== null && header !== undefined) heads.push(header);
  }
  const cachedUsage = readCachedUsage(projections, heads);
  // Live projection changes are newer than the write-behind checkpoint the cache
  // read above came from. For every session whose tokenUsage listener reported a
  // change, the real-time totals travel with the event; apply them over the stale
  // cached row so the scan folds the delta instead of taking the cheap exit. Only
  // non-seeded sessions are reconciled this way (a seeded row includes its
  // inherited prefix). A checkpoint that is genuinely ahead of the event still wins.
  const liveUsage = snapshot !== null && snapshot !== undefined && snapshot.liveUsage instanceof Map
    ? snapshot.liveUsage
    : null;
  if (liveUsage !== null) {
    for (const record of records) {
      const header = record === null || typeof record !== 'object' ? null : record.header;
      if (header === null || header === undefined || header.isSeeded === true) continue;
      const id = String(header.id);
      const live = liveUsage.get(id);
      if (live === undefined) continue;
      const cached = cachedUsage.get(id);
      if (cached !== undefined && cached.seq > live.seq) continue;
      cachedUsage.set(id, {
        buckets: live.buckets.slice(),
        seq: live.seq,
        generation: typeof header.version === 'number' ? header.version : 0,
        migrated: false,
      });
    }
  }
  timings.cached = Date.now() - cacheStarted;

  // Which sessions still need a log read to place their usage on the calendar.
  //
  // A session needs one only when its day/model split is unknown or stale. When
  // the platform's own total is cached AND this scan already published a split
  // reconciled against that same platform row, the split is proven current
  // without touching the log. Everything else — a session the cache has never
  // seen, a fork, a log that grew — needs the read, and the read is what a cold
  // start pays for.
  const needsSplit = new Set();
  /** Listed sessions whose only remaining work is background re-derivation, not fresh data. */
  const maintenanceSplits = new Set();
  /** Splits the next foreground pass must attempt itself: live sessions and newly seen ones. */
  const urgent = new Set();
  /** Sessions whose log can only be checked by reading metadata when no store listing exists. */
  const verify = new Set();
  const maintenanceMode = snapshot !== null && snapshot !== undefined && snapshot.mode === 'maintenance';
  /** Sessions whose day/model split was never derived, so the panel is showing a placeholder for them. */
  const unplaced = new Set();
  /** Sessions whose split is known but whose efficiency counters are still missing. */
  let counterOnly = 0;
  for (const record of records) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header === null || header === undefined) continue;
    const id = String(header.id);
    const known = cachedUsage.get(id);
    const previous = state.cache.get(id);
    // A closed session whose store revision is unchanged since the last derivation
    // needs no read even when the platform cache has no row for it (seeded forks and
    // sessions still cached at an older tokenUsage stateVersion). Without this check
    // such a session would look like backlog on every scan and keep the background
    // "catching up" state alive forever merely because it could not be verified.
    const storeSnapshot = record.live === true || storeSnapshots === null || storeSnapshots === undefined
      ? undefined
      : storeSnapshots.get(id);
    const storeMarker = storeSnapshot === undefined ? undefined : markerFromSnapshot(persistence, storeSnapshot);
    // A platform total that does not cover the log we are reusing is not proof
    // that the cached split is current. The projection cache may trail the log
    // after a crash; only a seq at or past the store's last event can be trusted.
    const storeTailSeq = tailSeqOfSnapshot(storeSnapshot);
    // Distrust only a total we can prove is behind the log. Without an event
    // count the old optimistic path stays in place for compatibility and speed;
    // live sessions are still observed because their in-memory log can lead the
    // write-behind projection checkpoint.
    const knownUnproven = known !== undefined && storeTailSeq !== undefined
      && !cachedTotalCoversLog(known, storeTailSeq);
    const markerCarry = storeMarker !== undefined
      && previous !== undefined
      && previous.version === CACHE_VERSION
      && previous.stats !== undefined
      && previous.marker === storeMarker
      && !knownUnproven
      && placementCurrent(previous, known);
    if (markerCarry) {
      if (known !== undefined) {
        const cachedChanged = previous.cachedSeq !== known.seq
          || !bucketsEqual(previous.cachedBuckets, known.buckets);
        state.cache.set(id, {
          ...previous,
          cachedBuckets: known.buckets,
          cachedSeq: known.seq,
          savedAt: Date.now(),
        });
        if (cachedChanged) markDurableChanged(state);
        scope.cached += 1;
      }
      scope.reused += 1;
      live.add(id);
      continue;
    }
    const carry = known !== undefined
      && previous !== undefined
      && previous.version === CACHE_VERSION
      && previous.stats !== undefined
      && !knownUnproven
      && record.live !== true
      // A session parked on its platform total has an entry, but a *placeholder*
      // one: its usage sits under the unattributed key on a guessed day. Treating
      // that as a finished split is what made a cold start permanent — the heatmap
      // kept only the few days it happened to fold, and no later scan ever revisited
      // them, because every scan reported them as reused.
      && previous.cachedSeq === known.seq
      && header.isSeeded !== true
      // Content, not just the row's position, must match. A split whose days no
      // longer sum to the platform total is never carried, however current its seq.
      && placementCurrent(previous, known)
      && !emptyPlacement(previous.days, known.buckets);
    if (known !== undefined && carry) {
      state.cache.set(id, { ...previous, savedAt: Date.now() });
      scope.cached += 1;
      scope.reused += 1;
      live.add(id);
      continue;
    }
    // A previously derived split whose platform row is unchanged is already accurate
    // for the displayed numbers. Only its accounting fold or efficiency counters may
    // be from an older release: that is background maintenance and must not hold up
    // a foreground refresh or a click's completion. Seeded sessions are not put on
    // this shortcut because their platform row includes inherited usage.
    const samePlatformRow = known !== undefined
      && previous !== undefined
      && !knownUnproven
      && record.live !== true
      && previous.cachedSeq === known.seq
      && placementCurrent(previous, known);
    const maintenanceOnly = header.isSeeded !== true && samePlatformRow
      && (previous.version !== CACHE_VERSION || previous.stats === undefined);
    if (maintenanceOnly) {
      maintenanceSplits.add(id);
      counterOnly += 1;
      // A foreground pass leaves these for maintenance; they still contribute their
      // already-correct numbers from cache, so report them as reused, not missing.
      if (!maintenanceMode) {
        scope.cached += 1;
        scope.reused += 1;
        live.add(id);
      }
      continue;
    }
    needsSplit.add(id);
    // Live sessions are folded from their in-memory observation (no decode), and a
    // session that appeared after this process's first listing is folded at once so
    // its days cannot be lost to a quick deletion. Everything else is backlog that
    // maintenance derives in the background.
    if (record.live === true || knownUnproven
      || (previous === undefined && !coldStart && !state.firstListing.has(id))) {
      urgent.add(id);
    }
    // Without a store listing to compare revisions, a session with no platform total
    // can only be verified by metadata (stat/observe). Let the foreground pass check
    // such a session's marker cheaply; if the log did change, the read itself is left
    // to maintenance like any other backlog decode.
    const previousFailure = previous !== undefined && previous.version === CACHE_VERSION
      && typeof previous.error === 'string';
    if (known === undefined && previous !== undefined && previous.version === CACHE_VERSION
      && (storeMarker === undefined || previousFailure)
      && (previousFailure || (previous.placed === true && previous.stats !== undefined))) {
      verify.add(id);
    }
    // A session that still has to be read and has never had a split derived is
    // the one whose panel entry is a placeholder, so it goes first: the budget is
    // small, and spending it on a session that already has a real split while a
    // placeholder waits would keep the panel's least exact number on screen.
    if (previous === undefined || previous.version !== CACHE_VERSION || !Array.isArray(previous.cachedBuckets)) {
      unplaced.add(id);
    }
  }

  // Every session whose split is already known is now answered; only the rest are
  // read. `splitBudgetMs` bounds how long a single scan may spend deriving splits:
  // a cold start on a large corpus can want tens of seconds of log reading, and
  // holding a refresh for all of it is exactly the slowness this module exists to
  // avoid. Whatever is left over keeps the previous split (or the platform total
  // alone) and is picked up by the scan that follows.
  // The one-time counter catch-up gets a wider decode allowance and a shorter budget:
  // many small logs fit in one round, while the round itself still cannot block the
  // host for long. An explicit option always wins, so tests keep their own bounds.
  const explicitDecodes = typeof options.maxDecodesPerScan === 'number';
  const catchUpWide = maintenanceMode && (counterOnly > 0 || needsSplit.size > 0);
  const decodesAllowed = catchUpWide && !explicitDecodes
    ? Math.max(maxDecodes, MAX_DECODES_DURING_CATCH_UP)
    : maxDecodes;
  const budget = typeof options.splitBudgetMs === 'number'
    ? options.splitBudgetMs
    : (catchUpWide ? CATCH_UP_BUDGET_MS : SPLIT_BUDGET_MS);
  const splitStarted = Date.now();
  const deferred = [];
  /** Every listed split task not yet resolved; pending counters are derived from it. */
  const unresolved = new Set([...needsSplit, ...maintenanceSplits]);

  // Which split tasks this scan attempts?
  //
  // A foreground scan is what an explicit click waits for. It reads live sessions
  // (from their in-memory observation, no log decode) and sessions that appeared
  // after this process's first listing (eager: their days must not be lost to a
  // quick deletion). All other log derivation is maintenance backlog. The first
  // ever scan may take a bounded slice of that backlog so the first paint is not
  // empty; after it, no click ever queues behind dozens of cold decodes.
  // Maintenance rounds derive everything, with the wider catch-up allowance.
  //
  // Backlog a foreground pass skips is still parked on its platform total below, so
  // its displayed total stays current while its day/model split waits.
  const eligible = new Set();
  for (const id of needsSplit) {
    if (maintenanceMode || initialFill || urgent.has(id) || verify.has(id)) eligible.add(id);
  }
  if (maintenanceMode) {
    for (const id of maintenanceSplits) eligible.add(id);
  }
  const foregroundSkipped = [];
  for (const record of records) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header === null || header === undefined) continue;
    const id = String(header.id);
    if (needsSplit.has(id) && !eligible.has(id)) foregroundSkipped.push(record);
  }

  // Work the sessions whose panel entry is still a placeholder before those that
  // merely need confirmation, and among each group the smallest logs first: the
  // budget is time-based, so reaching more sessions for the same seconds means
  // fewer placeholders on screen after one refresh.
  const queue = records
    .filter((record) => {
      const header = record === null || typeof record !== 'object' ? null : record.header;
      return header !== null && header !== undefined && eligible.has(String(header.id));
    })
    .map((record) => {
      const header = record.header;
      const id = String(header.id);
      const known = cachedUsage.get(id);
      const snapshot = record.live === true || storeSnapshots === null || storeSnapshots === undefined
        ? undefined
        : storeSnapshots.get(id);
      const sizeBytes = snapshot !== undefined && typeof snapshot.sizeBytes === 'number'
        ? snapshot.sizeBytes
        : (known === undefined ? 0 : known.seq);
      return {
        record,
        id,
        urgent: urgent.has(id) ? 0 : 1,
        live: record.live === true ? 0 : 1,
        verify: verify.has(id) ? 0 : 1,
        unplaced: unplaced.has(id) ? 0 : 1,
        size: sizeBytes,
      };
    })
    .sort((left, right) => (left.urgent - right.urgent) || (left.live - right.live)
      || (left.verify - right.verify) || (left.unplaced - right.unplaced) || (left.size - right.size));

  for (const item of queue) {
    // Parsing and folding a changed session runs synchronously on the host's
    // only thread, and the live session's log is tens of megabytes, so a scan
    // used to hold the loop for its whole duration: a panel request arriving
    // mid-scan waited 0.5–3.9s behind it even though its answer was already in
    // the cache. One macrotask per session lets that answer out between them.
    const record = item.record;
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header === null || header === undefined) continue;
    const id = item.id;
    live.add(id);
    if (header.isSeeded === true) scope.seeded += 1;
    // A click has priority over background upkeep. Between sessions (never inside a
    // decode) a waiting foreground pass stops this maintenance round early, so the
    // click is answered from the next foreground scan after at most one bounded step.
    if (maintenanceMode && state.foregroundWaiting) {
      deferred.push(record);
      continue;
    }

    // The platform's authoritative total for this session, when the projection
    // cache had one. It both reconciles the fold below and lets a session whose
    // log cannot be read at all still be counted.
    const known = cachedUsage.get(id);
    const storeSnapshot = record.live === true || storeSnapshots === null || storeSnapshots === undefined
      ? undefined
      : storeSnapshots.get(id);
    const queueTailSeq = tailSeqOfSnapshot(storeSnapshot);
    // Live sessions skip the carry-only path: their in-memory log may already be
    // ahead of the checkpoint, so observe them and compare tails after inspection.
    const knownBeforeTrusted = known !== undefined && record.live !== true
      && (queueTailSeq === undefined || cachedTotalCoversLog(known, queueTailSeq));

    // Second cheap exit: a session parked on its platform total by an earlier
    // scan. The placement recorded then was reconciled against exactly this
    // platform row, so it is still right and needs no read — and testing it here,
    // before the budget, is what stops a starved scan from re-parking the same
    // sessions forever when the budget is small.
    const previous = state.cache.get(id);
    if (
      known !== undefined
      && knownBeforeTrusted
      && previous !== undefined
      && previous.version === CACHE_VERSION
      && previous.cachedSeq === known.seq
      && previous.stats !== undefined
      // Content, not only the row's position, must prove the split current.
      && placementCurrent(previous, known)
      // Same guard as the first cheap exit: empty days against a non-zero platform
      // total is an unfinished split, not a placement worth trusting.
      && !emptyPlacement(previous.days, known.buckets)
      ) {
        state.cache.set(id, { ...previous, marker: previous.marker, savedAt: Date.now() });
      scope.cached += 1;
      scope.reused += 1;
      unresolved.delete(id);
      continue;
    }

    // A session this host has never seen is folded whatever the budget says.
    //
    // The day dimension is the one thing that cannot be recovered later: once a
    // session's log is gone, nothing can tell us which days its tokens were spent on.
    // A budget that parks a *newly appeared* session therefore risks losing that
    // session's days for good if it is deleted before the next round reaches it — and
    // a newly appeared session is exactly the cheap case to fold, because its log is
    // still tiny. On the first scan of a cold process every session is "new", so the
    // budget applies there as usual; after that, anything unseen is genuinely new work
    // rather than a backlog. The deadline still bounds the round either way.
    const neverSeen = previous === undefined;
    const exempt = neverSeen && !coldStart && !state.firstListing.has(id);
    if (exempt) scope.eager += 1;

    // Metadata-only verification is cheap and safe even late in a round; it decides
    // whether a decode is needed at all. A changed log is then handed to maintenance.
    const verifyOnly = item.verify === 1 && !maintenanceMode && !initialFill && !urgent.has(id) && known === undefined;
    const elapsedOver = Date.now() - splitStarted > budget;
    const overBudget = elapsedOver || decodes >= decodesAllowed;
    // Never spend a round doing no read at all: before yielding, allow the first
    // eligible decode even if preceding work already consumed the wall budget.
    // Otherwise a starved host yielded, crossed the budget, deferred every task,
    // then rescheduled every 150ms and stayed starved forever.
    const mustStart = decodes === 0 && decodesAllowed > 0;
    if (verifyOnly) {
      if (Date.now() > deadline) {
        deferred.push(record);
        continue;
      }
      await yieldToLoop();
    } else {
      if (Date.now() > deadline || (overBudget && !exempt && !mustStart)) {
        deferred.push(record);
        continue;
      }
      await yieldToLoop();
      // For later tasks the yield can consume the remaining budget; re-check before
      // paying for another decode. The first task above is deliberately guaranteed.
      if (decodes > 0 && Date.now() - splitStarted > budget && !exempt) {
        deferred.push(record);
        continue;
      }
    }
    if (known !== undefined) scope.cached += 1;

    let seen;
    const inspectStartedAt = Date.now();
    try {
      const storedSnapshot = record.live === true || storeSnapshots === null || storeSnapshots === undefined
        ? undefined
        : storeSnapshots.get(id);
      seen = await inspectSession(query, persistence, record, storedSnapshot, ioTimeoutMs);
      phase.inspect += Date.now() - inspectStartedAt;
    } catch (e) {
      phase.inspect += Date.now() - inspectStartedAt;
      // No marker at all: even the session's metadata is unreachable. A cached
      // total is still a real fact about this session, so it is kept rather than
      // dropped — a "lifetime" figure that quietly loses a session the platform
      // can still account for would be the worse failure.
      if (known !== undefined) {
        // A tombstoned session already has its full historical contribution counted.
        // Do not replace that detailed tombstone with a creation-day placeholder on a
        // metadata failure; leave it in place and wait for a real read.
        if (tombItemFor(state, id) === undefined) {
          const previous = state.cache.get(id);
          const rescued = reconcileUnread(previous === undefined ? undefined : previous.days, known, options, header.createdAt);
          state.cache.set(id, {
            version: CACHE_VERSION,
            marker: previous === undefined ? 'cache:' + known.seq : previous.marker,
            days: rescued,
            stats: previous !== undefined && previous.stats !== undefined && previous.stats !== null
              ? previous.stats
              : undefined,
            cachedBuckets: known.buckets,
            cachedSeq: known.seq,
            // A metadata failure is transient and says nothing about the log's split.
            // Never stamp it `placed: true`: that is what made a single failure pin the
            // whole session to the unknown-model placeholder for the rest of the process.
            placed: false,
            savedAt: Date.now(),
          });
          markDurableChanged(state);
        }
        // The platform total is accounted for (by the placeholder or the tombstone).
        // Retrying this metadata call happens on the next ordinary scan, not through a
        // tight pending loop — otherwise a live session whose metadata keeps failing
        // self-triggers a foreground scan every 150 ms forever.
        unresolved.delete(id);
      } else {
        scope.failed += 1;
        scope.failedSessions.push({ id, error: describeError(e) });
        // A transient metadata failure with no platform total is retried by the next
        // ordinary scan, not by a tight maintenance loop, so it is not left pending.
        unresolved.delete(id);
      }
      continue;
    }
    const hit = state.cache.get(id);
    // Only a platform total that covers this log may replace the log-derived
    // split. A stale checkpoint still proves its own seq, not the current log.
    const inspectedTail = seen.tailSeq !== undefined ? seen.tailSeq : tailSeqOfSnapshot(storeSnapshot);
    let effectiveKnown = known;
    if (known !== undefined && inspectedTail !== undefined) {
      effectiveKnown = cachedTotalCoversLog(known, inspectedTail) ? known : undefined;
    }
    // A previously failed read is retried only once the log actually moves. The
    // marker still identifies the failed version; without this branch the tightened
    // placement check below would re-decode the same broken log on every scan.
    if (hit !== undefined && hit.version === CACHE_VERSION && hit.marker === seen.marker
      && typeof hit.error === 'string') {
      releaseObservation(seen.observation);
      scope.failed += 1;
      scope.failedSessions.push({ id, error: hit.error });
      unresolved.delete(id);
      continue;
    }
    // Marker equality alone is not enough while a live projection total is newer
    // than the checkpoint the previous split was stamped against: the marker can
    // already include events the scan could not reconcile (snapshot taken mid-scan),
    // while cachedSeq still names the previous total. In that case fall through and
    // re-finish the folder against the newer known total instead of reusing.
    const stampedCurrent = effectiveKnown === undefined
      ? hit !== undefined && hit.cachedSeq === undefined && placementCurrent(hit, undefined)
      : hit !== undefined && hit.cachedSeq === effectiveKnown.seq && placementCurrent(hit, effectiveKnown);
    if (hit !== undefined && hit.version === CACHE_VERSION && hit.marker === seen.marker && stampedCurrent) {
      // A failing session is remembered together with the marker it failed at,
      // so it is retried only once its log actually changes. Without this, every
      // scan re-read and re-rejected the same unreadable logs at full cost.
      releaseObservation(seen.observation);
      if (typeof hit.error === 'string') {
        scope.failed += 1;
        scope.failedSessions.push({ id, error: hit.error });
        unresolved.delete(id);
        continue;
      }
      scope.reused += 1;
      unresolved.delete(id);
      continue;
    }

    // The log needs re-reading, or the split was never derived. When the platform
    // HAS a total for this session and its row has not moved since the last split
    // was derived, the split that was derived then is still correct: the log's
    // usage content is exactly what produced that platform total. Adopting the
    // previous split under the new marker is what turns a cold start from a
    // full-corpus re-read into a marker pass.
    //
    // `placed` gates this too: adopting a *placeholder* would both keep the wrong
    // days and clear the flag that marks it as unfinished, so the split could never
    // be derived at all. That is the bug this guard fixes.
    if (
      effectiveKnown !== undefined
      && hit !== undefined
      && hit.version === CACHE_VERSION
      && hit.cachedSeq === effectiveKnown.seq
      && placementCurrent(hit, effectiveKnown)
    ) {
      releaseObservation(seen.observation);
      state.cache.set(id, {
        version: CACHE_VERSION,
        marker: seen.marker,
        days: hit.days,
        stats: hit.stats,
        cachedBuckets: effectiveKnown.buckets,
        cachedSeq: effectiveKnown.seq,
        placed: true,
        savedAt: Date.now(),
      });
      markDurableChanged(state);
      scope.reused += 1;
      unresolved.delete(id);
      continue;
    }

    // The marker moved: this session really needs a decode. A foreground pass only
    // decodes live/new sessions (and the initial fill); everything else is left to
    // maintenance so a click never waits behind a closed-log decode.
    if (verifyOnly) {
      deferred.push(record);
      continue;
    }

    let own;
    /** Set instead of `own` when the live path already folded the slice. */
    let liveFolded;
    if (seen.observation === undefined) {
      // A closed session is read through the persistence handle first. The query
      // service's `readSession` is a *validated* read: it replays the whole log to
      // prove it is well-formed, which is right before resuming a session and far
      // too much for counting usage. Measured on this machine: 11293ms through
      // `readSession` against 1355ms through the handle for the same 13.5MB log,
      // with identical totals. The query read stays as the fallback for a
      // composition whose persistence service is not mounted.
      //
      // One open yields both the events and the inherited cut, so a forked session's
      // prefix can be skipped without paying for a second decode. This is the decode
      // the scan's budget is really about, so it is counted.
      decodes += 1;
      const readStartedAt = Date.now();
      let stored = null;
      try {
        stored = await withTimeout(readStoredSession(persistence, id), ioTimeoutMs, 'reading the session log timed out');
      } catch (readError) {
        stored = null;
      }
      phase.read += Date.now() - readStartedAt;
      if (stored === null) {
        try {
          const fallbackReadStarted = Date.now();
          own = ownEvents(await withTimeout(query.readSession(id), ioTimeoutMs, 'reading the session log timed out'));
          phase.read += Date.now() - fallbackReadStarted;
        } catch (e) {
          // The log is unreadable by every path this composition offers. A cached
          // platform total is still a real fact about the session, so it is kept
          // whole rather than dropped: a "lifetime" figure that quietly loses a
          // session the rest of the harness can account for would be the worse
          // failure. Only the placement on the calendar is a guess.
          if (effectiveKnown !== undefined) {
            if (tombItemFor(state, id) === undefined) {
              const previousEntry = state.cache.get(id);
              const rescued = reconcileUnread(previousEntry === undefined ? undefined : previousEntry.days, effectiveKnown, options, header.createdAt);
              state.cache.set(id, {
                version: CACHE_VERSION, marker: 'cache:' + effectiveKnown.seq, days: rescued, savedAt: Date.now(),
                stats: previousEntry !== undefined && previousEntry.stats !== undefined && previousEntry.stats !== null
                  ? previousEntry.stats
                  : undefined,
                cachedBuckets: effectiveKnown.buckets, cachedSeq: effectiveKnown.seq,
                // Both read paths refused this log, so the total is the best this
                // session can get and retrying it every scan would only cost decodes.
                placed: true,
              });
              markDurableChanged(state);
            } else {
              // The tombstone still owns this session's detailed history. Keep it, and
              // record a zero-contribution failure at the current marker so the same
              // unreadable log is not decoded again until it changes.
              state.cache.set(id, {
                version: CACHE_VERSION,
                marker: seen.marker,
                error: describeError(e),
                days: {},
                stats: undefined,
                placed: false,
                savedAt: Date.now(),
              });
              markDurableChanged(state);
            }
            unresolved.delete(id);
            scope.read += 1;
            continue;
          }
          const error = describeError(e);
          scope.failed += 1;
          scope.failedSessions.push({ id, error });
          // Keep whatever this session was last known to have contributed.
          //
          // A failed re-read says nothing about the session's usage — the log is still
          // there and the numbers were already folded once. Blanking the entry here
          // made the lifetime figure *shrink* every time a re-read failed, which is the
          // one thing this module must never do. The failure is recorded alongside the
          // last good days instead, and the entry keeps its marker so the next scan
          // retries only when the log actually moves.
          const lastKnown = state.cache.get(id);
          const keptDays = lastKnown !== undefined && lastKnown.version === CACHE_VERSION && typeof lastKnown.days === 'object'
            ? lastKnown.days
            : {};
          const keptStats = lastKnown !== undefined && lastKnown.version === CACHE_VERSION && lastKnown.stats !== undefined
            ? lastKnown.stats
            : undefined;
          state.cache.set(id, { version: CACHE_VERSION, marker: seen.marker, error, days: keptDays, stats: keptStats });
          markDurableChanged(state);
          unresolved.delete(id);
          continue;
        }
      } else {
        own = ownEvents(stored);
      }
      // Raw stored events carry their own seq. When metadata had no event count,
      // this read still tells us whether the cached platform row reaches the end.
      const ownTail = tailSeqOfEvents(own);
      const readTail = ownTail >= 0
        ? (inspectedTail === undefined ? ownTail : Math.max(inspectedTail, ownTail))
        : inspectedTail;
      if (known !== undefined && readTail !== undefined) {
        effectiveKnown = cachedTotalCoversLog(known, readTail) ? known : undefined;
      }
    } else {
      // A live session is folded from the very observation its marker came from —
      // an in-memory snapshot, so no decoding at all. That is the whole point: the
      // live session is the one that changes constantly, and it is the only one
      // whose split has to be re-derived regularly.
      //
      // Only the events that arrived since the last fold are handed over: a running
      // turn settles one message at a time, and re-folding the whole log for each of
      // them was the scan's main cost. The per-session folder keeps the fold's state
      // between scans; a first read, a fork cut that moved, or a log that rewound
      // starts a fresh folder over the whole own slice.
      const liveFoldStartedAt = Date.now();
      const liveToken = { cancelled: false };
      try {
        liveFolded = await withTimeout(
          foldLiveObservation(state, id, seen.observation, options, effectiveKnown, liveToken),
          ioTimeoutMs,
          'reading the live session events timed out',
        );
        phase.fold += Date.now() - liveFoldStartedAt;
      } catch (e) {
        liveToken.cancelled = true;
        // A timed-out read may still resolve later. Drop the shared incremental folder
        // so that late result can only mutate an orphan, never the next scan's state.
        state.folders.delete(id);
        phase.fold += Date.now() - liveFoldStartedAt;
        // One live observation that refuses to yield its increment (an expired lease
        // mid-read, for example) must fail only this session. Letting the rejection
        // escape aborted the whole scan — no aggregate was published, healthy sessions
        // were lost with it, and the observation lease was never released so the
        // failure repeated forever. Keep the previous row; the next round retries.
        releaseObservation(seen.observation);
        scope.failed += 1;
        scope.failedSessions.push({ id, error: describeError(e) });
        // Live work is retried by the next usage-triggered scan; do not pin a
        // background spinner on a session whose observation keeps failing.
        unresolved.delete(id);
        continue;
      }
    }
    releaseObservation(seen.observation);
    let folded;
    try {
      if (liveFolded !== undefined) {
        folded = liveFolded;
      } else {
        const foldStartedAt = Date.now();
        folded = foldSession(own, { ...options, total: effectiveKnown, createdAt: header.createdAt });
        phase.fold += Date.now() - foldStartedAt;
      }
    } catch (e) {
      // A malformed event array is likewise a per-session failure, not the end of the
      // scan. Nothing is written, so the last known contribution is kept.
      scope.failed += 1;
      scope.failedSessions.push({ id, error: describeError(e) });
      unresolved.delete(id);
      continue;
    }
    // Every read must leave a day table whose four sums equal the platform row it is
    // stamped with. When the log has no usage sample but the platform still records a
    // total (a truncated/restored log, or a projection ahead of the log), the empty
    // fold is not silently shown as zero: the total is parked on the creation day under
    // the unknown-model key. The old code skipped reconciliation for an empty fold,
    // wrote `placed: true`, and the empty table was then reused forever.
    const daysForEntry = effectiveKnown === undefined
      ? folded.days
      : ensureExactDays(folded.days, effectiveKnown.buckets, options, header.createdAt);
    // `cachedBuckets`/`cachedSeq` record which platform total this split was
    // reconciled against, so the next scan can skip the marker entirely when the
    // platform's row has not moved (see the cheap exit above).
    state.cache.set(id, {
      version: CACHE_VERSION,
      marker: seen.marker,
      days: daysForEntry,
      // Per-day turn/step/timing counters from the same read; absent on a session whose
      // split was parked rather than read, which the panel renders as "—".
      stats: folded.stats,
      cachedBuckets: effectiveKnown === undefined ? undefined : effectiveKnown.buckets,
      cachedSeq: effectiveKnown === undefined ? undefined : effectiveKnown.seq,
      // The split is real: its days and models came from the log itself.
      placed: true,
      savedAt: Date.now(),
    });
    markDurableChanged(state);
    // A restored session now has a real row of its own; only now may its tombstone go.
    settleTombstone(state, id);
    scope.read += 1;
    unresolved.delete(id);
  }

  // Sessions whose split the budget did not reach.
  //
  // They are not dropped and their numbers are not lost: the platform's total for
  // each one is exact, so it is reported now under the unknown-model key on the
  // session's creation day, and the split replaced it on the scan that reads the
  // log. What the panel shows is therefore always the platform's own total for
  // every session — only the calendar placement of a not-yet-divided session is a
  // placeholder, and the next scan fixes it.
  for (const record of [...deferred, ...foregroundSkipped]) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header === null || header === undefined) continue;
    const id = String(header.id);
    live.add(id);
    const known = cachedUsage.get(id);
    const previous = state.cache.get(id);
    if (tombItemFor(state, id) !== undefined) {
      // A restored tombstoned session already has its exact historical contribution
      // counted. Parking it on a new platform total here would replace that detailed
      // history with a creation-day placeholder (and lose its counters) before the log
      // is even read. Leave the tombstone in place; a real read replaces it.
      continue;
    }
    if (known === undefined) {
      // Nothing can be parked without a platform total; it stays pending for a later
      // read and any previous row remains untouched.
      continue;
    }
    const deferredSnapshot = record.live === true || storeSnapshots === null || storeSnapshots === undefined
      ? undefined
      : storeSnapshots.get(id);
    const deferredTail = record.live === true ? undefined : tailSeqOfSnapshot(deferredSnapshot);
    const previousLogDerived = previous !== undefined
      && previous.version === CACHE_VERSION && previous.placed === true && previous.cachedSeq === undefined;
    // Never overwrite a log-derived split with a platform row that is known to
    // end before the log (or that conflicts with a log-derived split whose tail
    // we cannot measure). The work stays deferred; parking the stale total here
    // is what made the old shortfall permanent.
    if (previous !== undefined && (
      (deferredTail !== undefined && !cachedTotalCoversLog(known, deferredTail))
      || (deferredTail === undefined && previousLogDerived
        && !bucketsEqual(totalOf(previous.days !== null && typeof previous.days === 'object' ? previous.days : {}), known.buckets))
    )) continue;
    scope.cached += 1;
    // What the platform has recorded since this entry's placement is where the total
    // comes from. This scan cannot derive a placement (that is why the session is
    // here), so the total is made exact now and the entry is left as a placeholder
    // for a later read:
    //
    //  * growth-only: old day/model attribution is kept and only the delta is parked
    //    under the unknown-model key;
    //  * shrink or bucket-shape change: the old distribution cannot be adjusted
    //    safely and the whole platform total becomes a creation-day placeholder.
    //
    // Either way `placed` is false. The old code kept `placed: true` here and stamped
    // the new `seq` on days that were one row behind, so the cheap exit trusted the
    // wrong total forever — measured on a real profile, seven sessions carried 21.3M
    // tokens the panel never showed, and a later shrink stayed permanently high.
    const days = reconcileUnread(previous === undefined ? undefined : previous.days, known, options, header.createdAt);
    const stats = previous !== undefined && previous.stats !== undefined && previous.stats !== null
      ? previous.stats
      : undefined;
    const alreadyParked = previous !== undefined
      && previous.version === CACHE_VERSION
      && previous.placed === false
      && previous.cachedSeq === known.seq
      && bucketsEqual(previous.cachedBuckets, known.buckets)
      && bucketsEqual(totalOf(previous.days === null || typeof previous.days !== 'object' ? {} : previous.days), known.buckets)
      && previous.stats === stats;
    if (!alreadyParked) {
      state.cache.set(id, {
        version: CACHE_VERSION,
        marker: previous === undefined ? 'cache:' + known.seq : previous.marker,
        days,
        // A parked session keeps the counters of the read it already had. There is no
        // new read here, and inventing turns from the platform total is impossible: it
        // reports tokens, not work. Absent, not empty: an empty object would claim the day
        // was known to have zero turns, which also stops the catch-up from revisiting it.
        stats,
        cachedBuckets: known.buckets,
        cachedSeq: known.seq,
        // Parked, not placed: the total is exact, the day/model placement is a
        // placeholder until a later round reads the log.
        placed: false,
        savedAt: Date.now(),
      });
      markDurableChanged(state);
    }
    // A platform-total placeholder accounts for the session's whole current total, so
    // it can replace a tombstone even though its day/model split is not derived yet.
    settleTombstone(state, id);
  }
  // A budget-deferred session is unfinished work, not a failure. It is counted in
  // the pending fields below; reporting it in `failedSessions` made a cold start look
  // broken while it was merely filling in.

  // Reconcile every placement with the platform total it is stamped with.
  //
  // The panel sums placements, so an entry whose days hold less than its own recorded
  // platform total hides that amount. Two ways to get there: a scan that ran out of
  // budget kept the previous days while adopting the current row (and then looked
  // current to every later scan, because the seq matched), or a session was deleted
  // before its placement caught up, which freezes the shortfall for good. Measured on a
  // real profile: 12 entries, 55.7M tokens the panel never showed.
  //
  // The repair needs no log read: the difference is parked on the entry's newest placed
  // day under the unknown-model key, so history stays where it is and every total becomes
  // exact. A session the scan *can* read still replaces this with the real split as soon
  // as its platform row moves.
  for (const [id, entry] of state.cache) {
    if (!Array.isArray(entry.cachedBuckets) || entry.days === null || typeof entry.days !== 'object') continue;
    const target = entry.cachedBuckets.map(toCount);
    if (bucketsEqual(totalOf(entry.days), target)) continue;
    if (Object.keys(entry.days).length === 0) {
      const createdAt = createdAtById.get(id);
      if (createdAt === undefined) continue;
      entry.days = foldCachedOnly(target, { ...options, createdAt });
    } else {
      entry.days = reconcileUnread(entry.days, { buckets: target }, options, createdAtById.get(id));
    }
    // The stored days did not sum to the row they were stamped with. Repair the
    // totals now, but never claim this as a proven split: a maintenance round reads
    // the log and re-derives the attribution.
    entry.placed = false;
    markDurableChanged(state);
  }

  // Sessions the listing no longer mentions but the store still holds.
  //
  // An archived session keeps its files and leaves `listSessions`, so a scan stops
  // seeing it: its entry freezes at the last fold, and whatever the platform recorded
  // after that becomes invisible for good. Measured on a real profile: one archived
  // session was 35.4M tokens short. The store still lists it, and the projection cache
  // still holds its row, so the amount is recoverable without opening a single log.
  //
  // Enumerating the store costs one metadata pass over the session directory, so the
  // periodic check runs only every few minutes rather than on every refresh. Alpha.2's
  // coalesced `session-persistence/flush` names the changed durable sessions; a
  // non-live id is checked with point `stat`, so a deletion or restored archive does
  // not wait five minutes for the periodic full listing.
  const backfillStartedAt = Date.now();
  const backfillInterval = typeof options.backfillIntervalMs === 'number' ? options.backfillIntervalMs : BACKFILL_INTERVAL_MS;
  const targeted = state.backfillDue !== true && state.pendingStoreIds.size > 0
    && state.storeIds instanceof Set
    && persistence !== undefined && persistence !== null && typeof persistence.stat === 'function'
    ? [...state.pendingStoreIds]
    : null;
  const forcedFull = state.backfillDue === true || (state.pendingStoreIds.size > 0 && targeted === null);
  if (
    degraded === ''
    && options.retainSessions !== false
    && persistence !== undefined
    && persistence !== null
    && typeof persistence.list === 'function'
    && (forcedFull || targeted !== null || Date.now() - state.backfillAt >= backfillInterval)
  ) {
    const requestedIds = new Set(targeted === null ? [] : targeted);
    for (const id of requestedIds) state.pendingStoreIds.delete(id);
    let snapshots = null;
    let fullListing = targeted === null;
    if (storeSnapshotList !== null) {
      // The scan already holds one full store listing. It includes every stored id
      // and its revision, so it answers the periodic backfill and flush-named ids
      // alike without another directory walk or per-id `stat`.
      snapshots = storeSnapshotList;
      fullListing = true;
      state.backfillAt = Date.now();
      state.backfillDue = false;
      state.pendingStoreIds.clear();
    } else if (targeted !== null) {
      try {
        const checked = [];
        for (const id of targeted) {
          const snapshot = await withTimeout(
            persistence.stat(id),
            listTimeoutMs,
            'checking a changed session store entry timed out after ' + listTimeoutMs + 'ms',
          );
          if (snapshot === undefined || snapshot === null) {
            state.storeIds.delete(id);
            state.archivedQueue.delete(id);
          } else if (typeof snapshot === 'object') {
            checked.push(snapshot);
          }
        }
        snapshots = checked;
      } catch (e) {
        // A point check that cannot answer gives no evidence of absence; fall back
        // to the authoritative listing below rather than treating it as removed.
        snapshots = null;
      }
    }
    if (snapshots === null) {
      fullListing = true;
      if (storeListingFailed === true) {
        // Do not spend a second full listing timeout in the same scan when the
        // revision-map listing already failed. The queued ids stay for the next round.
        state.backfillAt = 0;
        state.backfillDue = true;
        for (const id of requestedIds) state.pendingStoreIds.add(id);
      } else {
        const queued = new Set(state.pendingStoreIds);
        state.pendingStoreIds.clear();
        state.backfillAt = Date.now();
        state.backfillDue = false;
        try {
          snapshots = await withBoundedAbort(
            (signal) => (signal === undefined ? persistence.list() : persistence.list({ signal })),
            listTimeoutMs,
            'listing the session store timed out after ' + listTimeoutMs + 'ms',
          );
        } catch (e) {
          // A store that cannot list must not turn a good round into a failed one: the
          // numbers already gathered are exact, only this extra recovery is skipped.
          snapshots = null;
          state.backfillAt = 0;
          state.backfillDue = true;
          for (const id of queued) state.pendingStoreIds.add(id);
          for (const id of requestedIds) state.pendingStoreIds.add(id);
        }
      }
    }
    // What the store holds right now. `null` means "we do not know this round": a failed
    // listing must never be read as "everything is gone" — only a listing that answered
    // is evidence of absence, and neither a deletion countdown nor a merge may start
    // without it.
    const listingComplete = snapshots === null || !Array.isArray(snapshots)
      ? false
      : !fullListing || snapshots.every((snapshot) => snapshot !== null && typeof snapshot === 'object'
        && snapshot.header !== null && snapshot.header !== undefined && typeof snapshot.header === 'object'
        && typeof snapshot.header.id === 'string');
    if (snapshots === null || !Array.isArray(snapshots)) state.storeIds = null;
    else if (fullListing && !listingComplete) state.storeIds = null;
    else if (fullListing || !(state.storeIds instanceof Set)) state.storeIds = new Set();
    if (fullListing && listingComplete && snapshots !== null && Array.isArray(snapshots) && state.storeIds instanceof Set) {
      for (const id of [...state.archivedQueue.keys()]) {
        if (!state.storeIds.has(id)) state.archivedQueue.delete(id);
      }
    }
    const listed = new Set();
    for (const record of records) {
      const header = record === null || typeof record !== 'object' ? null : record.header;
      if (header !== null && header !== undefined) listed.add(String(header.id));
    }
    for (const snapshot of snapshots === null || !Array.isArray(snapshots) ? [] : snapshots) {
      const header = snapshot === null || typeof snapshot !== 'object' ? null : snapshot.header;
      if (header === null || header === undefined) continue;
      const id = String(header.id);
      if (state.storeIds instanceof Set) state.storeIds.add(id);
      // A restored session that the listing already reports is handled by the listing
      // path; leave its tombstone for the row that path writes to replace.
      if (listed.has(id)) continue;
      const cachedKnown = cachedTotalsModern(projections, header);
      const snapshotTailSeq = tailSeqOfSnapshot(snapshot);
      const cachedKnownStale = cachedKnown !== undefined && snapshotTailSeq !== undefined
        && !cachedTotalCoversLog(cachedKnown, snapshotTailSeq);
      const known = cachedKnownStale ? undefined : cachedKnown;
      const existing = state.cache.get(id);
      const snapshotMarker = markerFromSnapshot(persistence, snapshot);
      const tombstoned = state.graves.tombs !== undefined && state.graves.tombs[id] !== undefined;
      const terminalError = existing !== undefined && existing.version === CACHE_VERSION
        && typeof existing.error === 'string';
      const sameRow = existing !== undefined && existing.version === CACHE_VERSION
        && existing.placed === true && existing.stats !== undefined && typeof existing.error !== 'string'
        && (cachedKnownStale
          ? existing.cachedSeq === undefined && placementCurrent(existing, undefined)
          : placementCurrent(existing, known));
      const markerCurrent = cachedKnownStale
        ? existing !== undefined && existing.cachedSeq === undefined
          && (snapshotMarker === undefined || existing.marker === snapshotMarker)
        : known === undefined
          ? snapshotMarker === undefined || (existing !== undefined && existing.marker === snapshotMarker)
          : existing !== undefined && existing.cachedSeq === known.seq;
      if (sameRow && markerCurrent) {
        // Already current. A tombstone that coexists with a complete row is stale and
        // the row already accounts for the session.
        if (tombstoned) settleTombstone(state, id);
        state.archivedQueue.delete(id);
        continue;
      }
      if (terminalError && (!tombstoned || (snapshotMarker !== undefined && existing.marker === snapshotMarker))) {
        // A known-failed unchanged log: keep the error (and any tombstone) and do not
        // queue another decode until the store revision moves.
        state.archivedQueue.delete(id);
        continue;
      }
      if (known !== undefined) {
        const marker = snapshotMarker === undefined ? (existing === undefined ? undefined : existing.marker) : snapshotMarker;
        if (!tombstoned) {
          // Without a tombstone there is nothing detailed to protect; a placeholder
          // makes the platform total visible until the archived log is read.
          const days = existing === undefined || existing.days === null || typeof existing.days !== 'object'
            ? foldCachedOnly(known.buckets, { ...options, createdAt: header.createdAt })
            : reconcileUnread(existing.days, known, options, header.createdAt);
          state.cache.set(id, {
            version: CACHE_VERSION - 1,
            marker: existing === undefined ? 'cache:' + known.seq : existing.marker,
            days,
            stats: existing !== undefined && existing.stats !== null && typeof existing.stats === 'object'
              ? existing.stats
              : undefined,
            cachedBuckets: known.buckets,
            cachedSeq: known.seq,
            // Pending until its archived log is read under the current fold.
            placed: false,
            savedAt: Date.now(),
          });
          markDurableChanged(state);
        }
        // A tombstoned session keeps its exact historical item until its log is read;
        // replacing it with a creation-day placeholder would discard its attribution
        // and counters even though the platform total is already known.
        state.archivedQueue.set(id, {
          id,
          header,
          known,
          tailSeq: snapshotTailSeq,
          marker,
        });
      } else {
        // No usable platform total (seeded forks always lack one; some projection rows
        // are still at an older stateVersion). Only the session's own log can account
        // for it. A tombstone stays in the deleted aggregate until that read succeeds.
        state.archivedQueue.set(id, {
          id,
          header,
          known: undefined,
          tailSeq: snapshotTailSeq,
          marker: snapshotMarker === undefined ? (existing === undefined ? undefined : existing.marker) : snapshotMarker,
        });
      }
      scope.archived += 1;
    }
  }

  // Archived sessions whose split is still parked on the platform total. Reading
  // their logs is one-time work (the fold version records success), bounded by the
  // same clock/decode budget as listed sessions and resumed by catch-up rounds.
  if (options.retainSessions === false) state.archivedQueue.clear();
  const archivedTasks = [...state.archivedQueue.values()]
    .sort((left, right) => toCount(left.known === undefined ? 0 : left.known.seq) - toCount(right.known === undefined ? 0 : right.known.seq));
  if (maintenanceMode) for (const task of archivedTasks) {
    if (state.foregroundWaiting) break;
    const fallback = state.cache.get(task.id);
    if (state.archivedQueue.get(task.id) !== task) continue;
    let known = task.known;
    const elapsedOver = Date.now() - splitStarted > budget;
    const overBudget = decodes >= decodesAllowed || elapsedOver;
    const mustStart = decodes === 0 && decodesAllowed > 0;
    if (Date.now() > deadline || (overBudget && !mustStart)) break;
    await yieldToLoop();
    if (decodes > 0 && Date.now() - splitStarted > budget) break;
    decodes += 1;
    try {
      const stored = await withTimeout(
        readStoredSession(persistence, task.id),
        ioTimeoutMs,
        'reading the archived session log timed out',
      );
      let own;
      if (stored === null) {
        own = ownEvents(await withTimeout(
          query.readSession(task.id),
          ioTimeoutMs,
          'reading the archived session log timed out',
        ));
      } else {
        own = ownEvents(stored);
      }
      // Re-check the live cache, but only adopt a total that reaches this log's
      // last event. A row written before the task was queued may itself be stale.
      const fresh = cachedTotalsModern(projections, task.header);
      const ownTail = tailSeqOfEvents(own);
      const readTail = ownTail >= 0
        ? (task.tailSeq === undefined ? ownTail : Math.max(task.tailSeq, ownTail))
        : task.tailSeq;
      if (fresh !== undefined && (readTail === undefined || cachedTotalCoversLog(fresh, readTail))) known = fresh;
      const folded = foldSession(own, { ...options, total: known, createdAt: task.header.createdAt });
      const days = known === undefined
        ? folded.days
        : ensureExactDays(folded.days, known.buckets, options, task.header.createdAt);
      const marker = task.marker !== undefined
        ? task.marker
        : (fallback === undefined ? 'archive:unknown' : fallback.marker);
      state.cache.set(task.id, {
        version: CACHE_VERSION,
        marker,
        days,
        stats: folded.stats,
        cachedBuckets: known === undefined ? undefined : known.buckets,
        cachedSeq: known === undefined ? undefined : known.seq,
        placed: true,
        savedAt: Date.now(),
      });
      markDurableChanged(state);
      // A real row accounts for the session now. Only now may its tombstone go.
      settleTombstone(state, task.id);
      state.archivedQueue.delete(task.id);
      scope.archivedRead += 1;
    } catch (e) {
      const error = describeError(e);
      const tombstoned = state.graves.tombs !== undefined && state.graves.tombs[task.id] !== undefined;
      const marker = task.marker !== undefined
        ? task.marker
        : (fallback === undefined ? 'archive:unknown' : fallback.marker);
      if (tombstoned) {
        // Keep the tombstone (it is the only remaining history) and record the failed
        // log at its current marker with no contribution of its own, so the unchanged
        // corrupt log is not decoded on every round.
        state.cache.set(task.id, {
          version: CACHE_VERSION,
          marker,
          days: {},
          error,
          placed: false,
          savedAt: Date.now(),
        });
        markDurableChanged(state);
      } else {
        // Keep the recovered total/placement, and remember the failure at the current
        // fold so an unreadable archived log cannot keep the catch-up loop alive forever.
        state.cache.set(task.id, {
          version: CACHE_VERSION,
          marker,
          days: fallback === undefined ? {} : fallback.days,
          stats: fallback === undefined ? undefined : fallback.stats,
          cachedBuckets: known === undefined ? undefined : known.buckets,
          cachedSeq: known === undefined ? undefined : known.seq,
          placed: fallback !== undefined && fallback.placed === true,
          error,
          savedAt: Date.now(),
        });
        markDurableChanged(state);
      }
      state.archivedQueue.delete(task.id);
      scope.archivedFailed += 1;
    }
  }
  scope.archivedPending = state.archivedQueue.size;
  timings.backfill = Date.now() - backfillStartedAt;
  // Work is reported by ownership so the client can end a click's feedback once
  // the foreground refresh has published, while background maintenance remains
  // visible as a separate, non-blocking status.
  let foregroundPending = 0;
  let maintenancePending = 0;
  let unresolvedNeeds = 0;
  for (const id of unresolved) {
    if (needsSplit.has(id)) unresolvedNeeds += 1;
    if (urgent.has(id)) foregroundPending += 1;
    else maintenancePending += 1;
  }
  maintenancePending += state.archivedQueue.size;
  scope.deferred = unresolvedNeeds;
  scope.foregroundPending = foregroundPending;
  scope.maintenancePending = maintenancePending;
  scope.pending = foregroundPending + maintenancePending;

  // Sessions the listing no longer mentions.
  //
  // Skipped entirely on a degraded round: with no listing there is no way to tell a
  // deleted session from an unlisted one, and guessing would retire (or, with
  // `retainSessions: false`, delete) every session at once.
  //
  // Two very different things hide here. A session the store still holds is merely
  // archived (or a subagent the listing does not show): archiving is reversible, so it
  // keeps its ordinary per-session row exactly as before. A session the store does not
  // hold any more is deleted — permanently, in DSH — and that is the only kind that may
  // be folded into the shared aggregate. Doing so keeps every day and model bucket it
  // contributed (the merge is arithmetic), while its per-session row and its marker go
  // away. Dropping the contribution instead would shrink the "lifetime" figure, which
  // is the one thing this module must never do; `retainSessions: false` remains the
  // explicit opt-in for "live logs only".
  //
  // "Not in the store" is only believed when a `persistence.list()` answered in this
  // process: `storeIds` is undefined before the first such answer and null after a
  // failed one, and in both cases nothing is compressed and no countdown starts. The
  // countdown itself (`missingSince`) lives on the row and in the durable file, and the
  // merge needs it to be older than the grace period — see DELETED_GRACE_MS.
  if (degraded === '') {
    const storeIds = state.storeIds;
    let kept = 0;
    for (const id of [...state.cache.keys()]) {
      const entry = state.cache.get(id);
      if (live.has(id)) continue;
      if (options.retainSessions === false) {
        state.cache.delete(id);
        markDurableChanged(state);
        continue;
      }
      if (storeIds === undefined || storeIds === null) { kept += 1; continue; }
      if (storeIds.has(id)) {
        // Archived: reversible, so it stays a row of its own.
        if (typeof entry.missingSince === 'number') {
          entry.missingSince = undefined;
          markDurableChanged(state);
        }
        kept += 1;
        continue;
      }
      // Deleted: neither listed nor stored.
      if (typeof entry.missingSince !== 'number') {
        entry.missingSince = Date.now();
        markDurableChanged(state);
        kept += 1;
        continue;
      }
      if (Date.now() - entry.missingSince < deletedGraceMs) { kept += 1; continue; }
      if (tombItemFor(state, id) !== undefined && !entryHasContribution(entry)) {
        // A restored tombstoned session failed to read and left an error-only row.
        // Deleting that row again must leave the existing detailed tombstone intact.
        state.cache.delete(id);
        markDurableChanged(state);
        continue;
      }
      addToGraves(state.graves, id, entry);
      state.cache.delete(id);
      markDurableChanged(state);
    }
    // The footnote still says how many sessions are counted but no longer listed: the
    // ones kept as rows plus the ones now inside the aggregate.
    scope.retired = options.retainSessions === false ? 0 : kept + Object.keys(state.graves.tombs).length;
  }

  // Strict retention means "only sessions in the current listing": tombstones
  // stay on disk for a possible later re-enable, but they must not contribute to
  // this payload, its model names or its counters.
  const countedGraves = options.retainSessions === false ? emptyGraves() : state.graves;
  const namesStarted = Date.now();
  const names = await resolveModelNames(ctx, modelKeys(state.cache, countedGraves), state, options);
  timings.names = Date.now() - namesStarted;
  const payloadStartedAt = Date.now();
  const payload = buildPayload(state.cache, names, options.maxModels, countedGraves);
  timings.payload = Date.now() - payloadStartedAt;
  timings.inspect = phase.inspect;
  timings.read = phase.read;
  timings.fold = phase.fold;

  const value = {
    generatedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    // The host's local day: the browser anchors "today" and preset ranges to this so a
    // client in another timezone does not disagree with the stored buckets by one day.
    today: currentDayKey(options),
    timings,
    scope,
    // Carried at the top level too, so a client can show it without reaching into
    // `scope`. Empty on a normal round.
    warning: degraded,
    models: payload.models,
    days: payload.days,
    range: payload.range,
    // True when this host can push a change the moment the platform records one. The
    // panel uses it to decide whether opening a stream is worth a connection at all.
    push: typeof options.push === 'function' ? options.push() === true : false,
    streams: typeof options.streams === 'function' ? options.streams() : 0,
  };
  // Publish before persisting, so the durable copy carries this aggregate rather
  // than the previous one.
  state.aggregate = value;
  state.aggregateAt = Date.now();
  // Update the work split with the publication itself, before any HTTP summary
  // can observe the new aggregate but before refresh().then() schedules the timer.
  state.foregroundOutstanding = toCount(scope.foregroundPending) > 0;
  state.maintenanceOutstanding = toCount(scope.maintenancePending) > 0;
  const saveStarted = Date.now();
  await saveDurable(state, options);
  timings.save = Date.now() - saveStarted;

  return value;
}

  /** Every model key present in the rollup — including models only the deleted aggregate still carries. */
  function modelKeys(cache, graves) {
    const keys = new Set();
    for (const dayMap of dayMaps(cache, graves)) {
    for (const day of Object.keys(dayMap)) {
      for (const key of Object.keys(dayMap[day])) keys.add(key);
    }
  }
  return keys;
}

/**
 * Build the handler map the host route dispatches on.
 *
 * @param ctx - host Cordis context.
 * @param options - test seams and overrides: `sessionQuery`,
 *   `sessionPersistence`, `sessionProjections`, `retainSessions`, `cachePath`,
 *   `maxModels`, `aggregateTtlMs`, `dayKey`,
 *   `splitBudgetMs`, `maxDecodesPerScan`, `listTimeoutMs`, `scanDeadlineMs`,
 *   `pressWaitMs`.
 * @returns `{ summary, refresh }` — both answering the same payload.
 */
export function createHandlers(ctx, options = {}) {
  const resolved = {
    sessionQuery: options.sessionQuery,
    sessionPersistence: options.sessionPersistence,
    sessionProjections: options.sessionProjections,
    retainSessions: options.retainSessions,
    cachePath: options.cachePath,
    dataDir: typeof options.dataDir === 'string' && options.dataDir.length > 0 ? options.dataDir : undefined,
    legacyCachePath: typeof options.legacyCachePath === 'string' && options.legacyCachePath.length > 0
      ? options.legacyCachePath
      : undefined,
    maxModels: typeof options.maxModels === 'number' ? options.maxModels : MAX_MODELS,
    aggregateTtlMs: typeof options.aggregateTtlMs === 'number' ? options.aggregateTtlMs : AGGREGATE_TTL_MS,
    splitBudgetMs: typeof options.splitBudgetMs === 'number' ? options.splitBudgetMs : undefined,
    maxDecodesPerScan: typeof options.maxDecodesPerScan === 'number' ? options.maxDecodesPerScan : undefined,
    listTimeoutMs: typeof options.listTimeoutMs === 'number' ? options.listTimeoutMs : undefined,
    scanDeadlineMs: typeof options.scanDeadlineMs === 'number' ? options.scanDeadlineMs : undefined,
    ioTimeoutMs: typeof options.ioTimeoutMs === 'number' ? options.ioTimeoutMs : undefined,
    // A press waits this long for its own scan before answering with the previous
    // numbers plus `stale`. Zero disables the wait, which is what a caller that wants
      // a purely non-blocking answer asks for.
      pressWaitMs: typeof options.pressWaitMs === 'number' ? options.pressWaitMs : DEFAULT_PRESS_WAIT_MS,
      // How long a session must be missing from both the listing and the store before
      // it is merged into the deleted aggregate (tests shorten it).
      deletedGraceMs: typeof options.deletedGraceMs === 'number' ? options.deletedGraceMs : undefined,
      // How often the store is enumerated for archived sessions; a test seam.
    backfillIntervalMs: typeof options.backfillIntervalMs === 'number' ? options.backfillIntervalMs : undefined,
      // Catch-up pacing and its slow continuation after the fast-round cap (test seams).
      catchUpDelayMs: typeof options.catchUpDelayMs === 'number' ? options.catchUpDelayMs : undefined,
      catchUpMaxRounds: typeof options.catchUpMaxRounds === 'number' ? options.catchUpMaxRounds : undefined,
      catchUpRestDelayMs: typeof options.catchUpRestDelayMs === 'number' ? options.catchUpRestDelayMs : undefined,
      maintenanceDelayMs: typeof options.maintenanceDelayMs === 'number' ? options.maintenanceDelayMs : undefined,
      degradedRetryMs: typeof options.degradedRetryMs === 'number' ? options.degradedRetryMs : undefined,
    // How long resolving model display names may hold a scan (tests shorten it).
    namesTimeoutMs: typeof options.namesTimeoutMs === 'number' ? options.namesTimeoutMs : undefined,
    // Optional deterministic read seam for the cold-load concurrency tests.
    readDurableText: typeof options.readDurableText === 'function' ? options.readDurableText : undefined,
    // Optional count hook for proving unchanged scans do not serialize the rollup.
    onSaveSnapshot: typeof options.onSaveSnapshot === 'function' ? options.onSaveSnapshot : undefined,
    // Lock timing seams (tests shorten these; production uses the defaults).
    lockTimeoutMs: typeof options.lockTimeoutMs === 'number' ? options.lockTimeoutMs : undefined,
    lockStaleMs: typeof options.lockStaleMs === 'number' ? options.lockStaleMs : undefined,
    lockHeartbeatMs: typeof options.lockHeartbeatMs === 'number' ? options.lockHeartbeatMs : undefined,
      // Whether a push channel is listening on this host. The panel opens a stream only
    // when told it exists, so a harness without the projection change feed never opens
    // one and never spins on failed reconnects.
    push: typeof options.push === 'function' ? options.push : () => false,
    // How many panels are attached to the push channel right now. Reported so the
    // channel can be observed from outside without a debug endpoint — a panel that
    // failed to open its stream shows up as zero here.
    streams: typeof options.streams === 'function' ? options.streams : () => 0,
    // Called after every successful scan has published its aggregate (including
    // background catch-up rounds), so the push channel can tell open panels.
    onPublished: typeof options.onPublished === 'function' ? options.onPublished : undefined,
    // Optional host logger; the plugin only reports persistence-level failures, never
    // session content. The index half wires this to ctx.logger with rate limiting.
    log: typeof options.log === 'function' ? options.log : undefined,
    dayKey: options.dayKey,
  };
  const state = {
    cache: new Map(),
    loaded: false,
    loadPromise: null,
    loadFailed: false,
    storeReplaced: false,
    stopped: false,
    saveRevision: 0,
    savedRevision: -1,
    savedStoreKey: '',
    savedSignature: undefined,
    cachePath: undefined,
    aggregate: null,
    aggregateAt: 0,
    scanStartedAt: 0,
    inFlight: null,
    inFlightKind: null,
    foregroundWaiting: false,
    names: null,
    namesAt: 0,
    // When the last completed scan finished, and whether anything has happened
    // since that could have changed a number. A press landing inside
    // `REFRESH_FLOOR_MS` of that moment is answered from the scan that just ran.
    scanEndedAt: 0,
    // Why the most recent scan attempt failed, and when. Reported instead of a
    // permanent `stale`, so the panel stops polling and says what went wrong.
    scanError: '',
    scanFailedAt: 0,
    // Real-time token totals reported by the platform's projection listener:
    // session id -> { buckets, seq }. Newer than the write-behind projection cache
    // until its checkpoint catches up, so scan reconciliation prefers them.
    liveUsage: new Map(),
    // Monotonic tokenUsage change count, and the revision the published aggregate
    // has caught up to. A change arriving during a scan leaves changeRevision ahead
    // of aggregateRevision, so the answer is still stale and another scan is due.
    changeRevision: 0,
    aggregateRevision: 0,
    // The background chain that finishes sessions a scan had to leave behind.
    catchUpTimer: null,
    catchUpRounds: 0,
    catchUpKind: null,
    catchUpResting: false,
    foregroundOutstanding: false,
    maintenanceOutstanding: false,
    // The session ids present in this process's first listing. A session outside it
    // appeared after this host started looking, and is folded at once so its days can
    // never be lost to a deletion. Per-process on purpose: it describes what this
    // process has already had a chance to examine.
    firstListing: null,
    // When the store was last enumerated for sessions the listing no longer mentions.
    backfillAt: 0,
    // One incremental fold per live session: { folder, cursor, inherited }. The cursor
    // is the last event seq already folded, so the next scan hands the folder only what
    // arrived since — a running turn stops costing a full re-fold per settled message.
    folders: new Map(),
    // Sessions confirmed deleted (in neither the listing nor the store for longer than
    // the grace period) folded cell-wise into one aggregate: their daily history stays
    // exact, their per-session rows go away. `tombs` keeps each id and its totals so a
    // session restored from a backup can be taken back out exactly.
    graves: emptyGraves(),
    // The ids the session store still holds, from the last `persistence.list()` that
    // succeeded. `undefined` before the first attempt; `null` when the last attempt
    // failed. Both mean "unknown", which never compresses anything.
    storeIds: undefined,
    // Alpha.2's `session-persistence/flush` names changed durable sessions.
    // Non-live ids are checked by point `stat` instead of a full-store listing;
    // an event without ids (or a failed point check) sets the full-list flag.
    pendingStoreIds: new Set(),
    backfillDue: false,
    // Archived sessions whose cached total was recovered but whose day/model split
    // still has to be derived under the current fold. Persisted here (not only in a
    // throwaway list) so catch-up rounds continue even when no backfill runs again.
    archivedQueue: new Map(),
    // Stable persistenceId this cache belongs to (alpha.2+); undefined on older
    // backends and on a legacy rollup until its first scan adopts the identity.
    storeKey: undefined,
    // Bumped whenever resetStoreData() clears one store's rows and revisions for
    // another store. An in-flight scan captured the previous epoch and must not
    // write its old revision watermark after the reset.
    storeEpoch: 0,
  };
  /**
   * Run one scan, coalescing concurrent callers onto a single pass.
   *
   * A rejection clears the in-flight slot (through `settle`) and is recorded rather
   * than discarded: a swallowed failure is what left `stale` true forever and made
   * the panel poll for two minutes over a scan that had already died.
   *
   * @returns the fresh payload value.
   */
  async function runScan(kind) {
    const scanKind = kind === 'maintenance' ? 'maintenance' : 'foreground';
    if (state.stopped === true) return state.inFlight !== null ? state.inFlight : Promise.resolve(null);
    if (scanKind === 'maintenance' && state.inFlight === null
      && (state.changeRevision > state.aggregateRevision || state.foregroundWaiting || state.foregroundOutstanding)) {
      return runScan('foreground');
    }
    if (state.inFlight !== null) {
      if (scanKind === 'foreground' && state.inFlightKind === 'maintenance') {
        // A click must not join a background maintenance pass. Let its one bounded
        // step finish, then run the foreground refresh before any further upkeep.
        state.foregroundWaiting = true;
        const before = state.inFlight;
        const after = () => {
          state.foregroundWaiting = false;
          return runScan('foreground');
        };
        return before.then(after, after);
      }
      if (scanKind === 'maintenance' && state.inFlightKind === 'foreground') {
        // The maintenance timer fired while a foreground scan was in flight. Joining
        // that scan would silently drop the maintenance round (and if a client keeps
        // polling an expired aggregate, every timer would miss the same way). Queue one
        // maintenance pass behind the foreground scan instead.
        const before = state.inFlight;
        const after = () => {
          if (state.changeRevision > state.aggregateRevision || state.foregroundWaiting || state.foregroundOutstanding) return null;
          if (state.catchUpTimer !== null && state.catchUpKind === 'foreground') return null;
          if (!state.maintenanceOutstanding) return null;
          if (state.catchUpTimer !== null && state.catchUpKind === 'maintenance') {
            clearTimeout(state.catchUpTimer);
            state.catchUpTimer = null;
            state.catchUpKind = null;
            state.catchUpResting = false;
          }
          return runScan('maintenance');
        };
        return before.then(after, after);
      }
      return state.inFlight;
    }
    const scanRevision = state.changeRevision;
    const scanEpoch = state.storeEpoch;
    const liveUsage = new Map(state.liveUsage);
    state.scanStartedAt = Date.now();
    state.inFlightKind = scanKind;
    if (scanKind === 'foreground') {
      state.foregroundWaiting = false;
      if (state.catchUpTimer !== null && state.catchUpKind === 'foreground') {
        clearTimeout(state.catchUpTimer);
        state.catchUpTimer = null;
        state.catchUpKind = null;
      }
    }
    const pending = collect(ctx, state, resolved, { revision: scanRevision, liveUsage, mode: scanKind }).then(
      (value) => {
        state.scanEndedAt = Date.now();
        state.scanError = '';
        // A store switch during this scan cleared both counters; restoring the
        // pre-reset scanRevision would make every new change look already seen
        // until the TTL expired. Leave the reset baseline in place instead.
        if (state.storeEpoch === scanEpoch) state.aggregateRevision = scanRevision;
        if (state.stopped === true) return value;
        scheduleNextWork(value, scanKind);
        if (resolved.onPublished !== undefined) {
          try { resolved.onPublished(value); } catch (e) { /* a listener must not fail a scan */ }
        }
        return value;
      },
      (error) => {
        state.scanError = describeError(error);
        state.scanFailedAt = Date.now();
        // A failed scan must not keep its catch-up chain alive: whatever broke is
        // not going to fix itself within the next few hundred milliseconds.
        state.catchUpRounds = 0;
        throw error;
      },
    );
    state.inFlight = pending;
    const settle = () => {
      if (state.inFlight === pending) {
        state.inFlight = null;
        state.inFlightKind = null;
      }
    };
    pending.then(settle, settle);
    return pending;
  }

  /**
   * Keep working through sessions a scan had to leave unfinished.
   *
   * One scan deliberately bounds how many logs it decodes, because one cold decode
   * is ~1s and a scan that paid for all of them is the slowness this module exists to
   * remove. But bounding alone is not enough: the residue would then only advance
   * when something asked for a scan, and nothing does while the panel sits open and
   * its aggregate is inside its TTL — measured, a cold start stayed at 8 of 15 days
   * and 1 of 9 models indefinitely. So a scan that left work behind queues the next
   * one itself, on a short timer, until the corpus is fully placed.
   *
   * Each round is still bounded, nothing here touches a request, and the chain stops
   * on its own once no unfinished sessions remain. `CATCHUP_MAX_ROUNDS` caps the fast
   * burst; a slow continuation keeps pending/stale truthful and resumes later.
   *
   * Foreground work runs first on the short cadence. Maintenance waits for it and
   * uses a slower cadence after the burst cap. A foreground request cancels an
   * armed maintenance rest timer instead of waiting behind it.
   *
   * @param value - the value the scan just produced.
   * @param kind - which queue the completed scan just served.
   */
  function scheduleNextWork(value, kind) {
    const scope = value === null || typeof value !== 'object' ? null : value.scope;
    const warning = value === null || typeof value !== 'object' ? '' : value.warning;
    const skipped = typeof warning === 'string' && warning !== '';
    state.foregroundOutstanding = toCount(scope === null || scope === undefined ? 0 : scope.foregroundPending) > 0;
    state.maintenanceOutstanding = toCount(scope === null || scope === undefined ? 0 : scope.maintenancePending) > 0;
    let desired = null;
    if (state.changeRevision > state.aggregateRevision || state.foregroundOutstanding || state.foregroundWaiting) desired = 'foreground';
    else if (state.maintenanceOutstanding) desired = 'maintenance';
    else if (skipped) desired = kind === 'maintenance' ? 'maintenance' : 'foreground';

    if (desired === null) {
      if (state.catchUpTimer !== null) {
        clearTimeout(state.catchUpTimer);
        state.catchUpTimer = null;
        state.catchUpKind = null;
      }
      state.catchUpResting = false;
      state.catchUpRounds = 0;
      return;
    }

    // A queued click is already chained after the current maintenance pass; do not
    // arm a second timer for the same foreground run.
    if (kind === 'maintenance' && state.foregroundWaiting && desired === 'foreground') return;

    // A completed foreground pass supersedes a previously armed maintenance rest so
    // upkeep resumes promptly, not on a stale 30s timer. A normal (non-rest) maintenance
    // delay is left alone: repeatedly re-arming it after every TTL-expired foreground
    // pass starved maintenance entirely while a client polled at a zero TTL.
    if (kind === 'foreground' && desired === 'maintenance'
      && state.catchUpTimer !== null && state.catchUpKind === 'maintenance' && state.catchUpResting === true) {
      clearTimeout(state.catchUpTimer);
      state.catchUpTimer = null;
      state.catchUpKind = null;
      state.catchUpResting = false;
      state.catchUpRounds = 0;
    }

    if (state.catchUpTimer !== null) {
      if (state.catchUpKind === desired) return;
      if (desired === 'foreground') {
        // A click cancels a queued maintenance delay (including the 30s rest).
        clearTimeout(state.catchUpTimer);
        state.catchUpTimer = null;
        state.catchUpKind = null;
        state.catchUpResting = false;
        state.catchUpRounds = 0;
      } else {
        return;
      }
    }

    const maxRounds = typeof resolved.catchUpMaxRounds === 'number' ? resolved.catchUpMaxRounds : CATCHUP_MAX_ROUNDS;
    const degradedDelay = typeof resolved.degradedRetryMs === 'number' ? resolved.degradedRetryMs : DEGRADED_RETRY_MS;
    let resting = false;
    let delay;
    if (desired === 'foreground') {
      state.catchUpRounds = 0;
      delay = skipped ? degradedDelay
        : (typeof resolved.catchUpDelayMs === 'number' ? resolved.catchUpDelayMs : CATCHUP_DELAY_MS);
    } else {
      // Background upkeep gets its own slower cadence. After the fast burst cap it
      // rests; the timer is still reported as maintenance only, never as a click wait.
      resting = !skipped && state.catchUpRounds >= maxRounds;
      if (!skipped && !resting) state.catchUpRounds += 1;
      const fastMaintenance = typeof resolved.maintenanceDelayMs === 'number'
        ? resolved.maintenanceDelayMs
        : (typeof resolved.catchUpDelayMs === 'number' ? resolved.catchUpDelayMs : MAINTENANCE_DELAY_MS);
      delay = skipped ? degradedDelay
        : resting
          ? (typeof resolved.catchUpRestDelayMs === 'number' ? resolved.catchUpRestDelayMs : CATCHUP_REST_DELAY_MS)
          : fastMaintenance;
    }
    state.catchUpKind = desired;
    state.catchUpResting = desired === 'maintenance' && resting === true;
    state.catchUpTimer = setTimeout(() => {
      state.catchUpTimer = null;
      const nextKind = state.catchUpKind;
      state.catchUpKind = null;
      const wasResting = state.catchUpResting;
      state.catchUpResting = false;
      if (resting) state.catchUpRounds = 0;
      if (wasResting) state.catchUpRounds = 0;
      const needsForeground = state.changeRevision > state.aggregateRevision
        || state.foregroundWaiting || state.foregroundOutstanding;
      refreshBehind(nextKind === 'maintenance' && needsForeground ? 'foreground' : nextKind);
    }, delay);
    if (typeof state.catchUpTimer.unref === 'function') state.catchUpTimer.unref();
  }

  /** Stop any queued catch-up round. */
  function stop() {
    state.stopped = true;
    if (state.catchUpTimer !== null) {
      clearTimeout(state.catchUpTimer);
      state.catchUpTimer = null;
    }
    state.catchUpKind = null;
    state.catchUpResting = false;
    state.catchUpRounds = 0;
    state.foregroundWaiting = false;
  }

  /**
   * Start a scan without waiting for it, discarding only the rejection.
   *
   * The failure is already recorded by {@link refresh}, so swallowing it here is how
   * a background scan reports itself. Every caller that cannot wait uses this.
   */
  function refreshBehind(kind) {
    return runScan(kind === 'maintenance' ? 'maintenance' : 'foreground').catch(() => {});
  }

  /**
   * Whether the last scan attempt failed and is still in its retry cooldown.
   * @returns true when a new attempt should be suppressed.
   */
  function coolingDown() {
    return state.scanError !== ''
      && state.inFlight === null
      && Date.now() - state.scanFailedAt < FAILED_SCAN_COOLDOWN_MS;
  }

  /**
   * Wait for the given scan, giving up after the press budget.
   *
   * Used only by an explicit press: it just started (or joined) this scan, so waiting
   * a moment for it is what turns "click, then watch the panel poll" into "click and
   * the numbers arrive". A slow scan is not failed here — the wait simply expires and
   * the answer says `stale`/`scanning`, which is the signal the panel already polls on.
   *
   * @param pending - the scan's promise, or null when nothing is running.
   * @param budgetMs - how long to wait at most; 0 disables the wait.
   * @returns a promise that settles when the scan does or the budget expires.
   */
  async function waitForPress(pending, budgetMs) {
    if (pending === null || budgetMs <= 0) return;
    let timer = null;
    const expiry = new Promise((resolve) => {
      timer = setTimeout(resolve, budgetMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      // The scan's own rejection is already recorded by `refresh`; here it only ends
      // the wait, so a failed scan must not reject the press.
      await Promise.race([pending.then(() => {}, () => {}), expiry]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Whether a scan is running whose output has not been published yet.
   *
   * `state.inFlight` alone is a poor signal: a settled promise stays stored until its
   * microtask runs, so for that instant it claims a scan that has already produced its
   * answer. That made a press report `scanning: true` over nothing, and the panel then
   * polled for a follow-up that could never differ. The aggregate is published inside
   * the scan before it resolves, so comparing the two timestamps answers the real
   * question: is there work whose result the panel does not have yet?
   *
   * @returns true when the current aggregate predates a scan that is still running.
   */
  function scanningNow() {
    return state.inFlight !== null && state.scanStartedAt > state.aggregateAt;
  }

  /** Whether a scan of one kind is in flight and has not published yet. */
  function scanningKindNow(kind) {
    return state.inFlight !== null && state.inFlightKind === kind && state.scanStartedAt > state.aggregateAt;
  }

  /**
   * Split pending work into foreground freshness and background maintenance.
   *
   * `stale`/`pending`/`scanning` remain the aggregate view for older clients; new
   * clients use these flags so a click's spinner ends with its foreground refresh
   * while background upkeep is shown only as a non-blocking status.
   */
  function workFlags() {
    const foregroundScanning = scanningKindNow('foreground');
    const maintenanceScanning = scanningKindNow('maintenance');
    const foregroundPending = state.changeRevision > state.aggregateRevision
      || state.foregroundOutstanding === true
      || state.foregroundWaiting === true
      || (state.catchUpTimer !== null && state.catchUpKind === 'foreground');
    const maintenancePending = state.maintenanceOutstanding === true
      || maintenanceScanning
      || (state.catchUpTimer !== null && state.catchUpKind === 'maintenance')
      || state.archivedQueue.size > 0;
    return {
      foregroundPending,
      foregroundScanning,
      maintenancePending,
      maintenanceScanning,
      scanKind: state.inFlightKind === null || state.inFlightKind === undefined ? null : state.inFlightKind,
    };
  }

  /**
   * Tag one answer with its own freshness.
   *
   * `stale` means "this is not the output of the latest completed scan", so the
   * panel keeps asking until it is false. `scanning` means a scan is running right
   * now — the panel uses it to wait longer between follow-ups and to keep its one
   * visible "refreshing" marker up for as long as the work really lasts. `error` is
   * non-empty only when the most recent attempt failed, and it comes with
   * `stale: false` so the panel reports it instead of polling for a scan that has
   * already died.
   *
   * @param value - payload to answer with.
   * @param stale - whether a newer scan result is still pending.
   * @param scanning - whether a scan is in flight.
   * @param error - why the last attempt failed, if it did.
   * @param pending - whether a follow-up scan or catch-up round is still queued.
   * @returns the payload plus these flags.
   */
  const answer = (value, stale, scanning, error = '', pending = false, flags = {}) => Object.assign(
    {},
    value,
    {
      stale,
      scanning,
      pending: pending === true,
      foregroundPending: false,
      foregroundScanning: false,
      maintenancePending: false,
      maintenanceScanning: false,
      scanKind: null,
      error: typeof error === 'string' ? error : '',
    },
    flags,
  );

  /**
   * The answer for a host that has nothing to serve yet.
   *
   * It has the full payload shape with no data, so the panel can render it, and it
   * is flagged stale so the client keeps asking until the first scan lands. The
   * alternative — waiting for the scan — blocked the request for seconds.
   *
   * @returns an empty payload value.
   */
  const warmingPayload = (state, options) => ({
    generatedAt: Date.now(),
    durationMs: 0,
    warming: true,
    today: currentDayKey(options === undefined || options === null ? {} : options),
    timings: {},
    scope: {
      sessions: state.cache.size, read: 0, reused: 0, failed: 0, seeded: 0,
      failedSessions: [], cached: 0, deferred: 0, retired: 0, pending: 0,
      foregroundPending: 0, maintenancePending: 0,
    },
    models: [],
    days: [],
    range: { first: '', last: '' },
  });

  /**
   * Serve one aggregate, never waiting on a scan.
   *
   * Every answer comes from maintained state. A scan is not a fixed cost — one cold
   * log decode alone is 1062ms for a 14MB log, and the first scan after a boot used
   * to cost 7.4s — so a request that waited for one held the panel's spinner for the
   * whole duration without being able to say why. The answer carries `stale` and
   * `scanning` so the panel can tell "your numbers are current" from "a scan is
   * running and they will change".
   *
   * There is no longer any request that waits for a scan, not even the first one: a
   * host with nothing to serve yet answers "warming up" at once and lets the panel
   * poll. Making the first request wait was measured at 4014ms with a 4s listing and
   * 9014ms with a 9s one, and that path is reached exactly when the durable copy is
   * missing or unreadable — the moment a user is most likely to be staring at it.
   *
   * @param args - `{ force?: boolean }`.
   * @returns the payload value.
   */
  async function summary(args) {
    const force = args !== null && typeof args !== 'object' ? false : args.force === true;
    // Before any cache: a composition that cannot scan must say so, not serve
    // numbers from a durable rollup it can never refresh.
    requireQuery(ctx, resolved);
    // Load before deciding: the durable copy carries the last aggregate, which is
    // what lets a freshly booted host answer a panel open without scanning.
    // Cheap after the first call.
    let summaryPersistence;
    try {
      summaryPersistence = resolved.sessionPersistence !== undefined
        ? resolved.sessionPersistence
        : ctx.get('sessionPersistence');
    } catch (e) {
      summaryPersistence = undefined;
    }
    await loadDurable(state, resolved, summaryPersistence);
    if (state.aggregate === null) {
      // Nothing to serve yet. Start the scan and answer at once rather than blocking
      // the request for its whole duration.
      if (!coolingDown()) refreshBehind('foreground');
      const flags = workFlags();
      return answer(warmingPayload(state, resolved), true, scanningNow(), state.scanError, false, {
        ...flags,
        foregroundPending: flags.foregroundPending || flags.foregroundScanning,
      });
    }
    const expired = Date.now() - state.aggregateAt >= resolved.aggregateTtlMs;
    // A recorded tokenUsage change that is newer than the published aggregate is
    // just as much a reason to scan as an expired TTL: the checkpoint may still be
    // behind, and a push that arrived with no panel attached must not be lost.
    const dirty = state.changeRevision > state.aggregateRevision;
    const cooling = coolingDown();
    let foregroundScan = null;
    // A TTL expiry alone is not a reason to preempt an in-flight maintenance round:
    // that would make background upkeep stop making progress whenever a client polls
    // an expired aggregate. A click, a fresh usage revision or already-pending
    // foreground work still jumps the queue.
    const foregroundPriority = force || dirty || state.foregroundOutstanding || state.foregroundWaiting;
    const maintenanceBusy = state.inFlight !== null && state.inFlightKind === 'maintenance';
    if (!cooling && (force || expired || dirty || state.foregroundWaiting)
      && !(maintenanceBusy && !foregroundPriority)) {
      foregroundScan = refreshBehind('foreground');
    }
    // A press is the one request that asked for the work, so it waits a bounded moment
    // for the scan it just started instead of handing back the numbers it was already
    // showing. Every press therefore either answers with the scan's own result or says
    // `stale`/`scanning` so the panel polls — it can never be a silent no-op, which is
    // what the old refresh floor produced: a press inside it returned the finished
    // scan with `stale: false, scanning: false`, so the panel showed no spinner, asked
    // again for nothing, and the click looked broken.
    if (force && !cooling) await waitForPress(foregroundScan === null ? state.inFlight : foregroundScan, resolved.pressWaitMs);
    const scanning = scanningNow();
    const flags = workFlags();
    // The wait may have ended on a failure: the press asked for that scan, so it is the
    // one answer that must say the attempt died. Without this it reported neither work
    // in flight nor an error, which reads as "refreshed successfully" over stale
    // numbers — the worst of the three outcomes.
    const failed = coolingDown();
    // An aggregate published before the running scan started describes numbers
    // that are about to change, so it is stale even while it is still inside
    // its TTL: that is what makes a client keep asking until the scan lands.
    const superseded = scanning && state.scanStartedAt > state.aggregateAt;
    // A press is stale only while the scan it asked for is still running. Once that
    // scan has landed, the answer it is holding IS the scan's own output — reporting
    // it stale would make the panel poll for an answer it already has.
    const pressPending = force && (flags.foregroundPending || flags.foregroundScanning);
    const pendingWork = flags.foregroundPending || flags.maintenancePending;
    // Re-read expiry after a press waited: a scan that landed inside the wait has
    // renewed the TTL, and the answer it is holding must not be marked stale just
    // because the pre-wait aggregate was expired.
    const expiredNow = Date.now() - state.aggregateAt >= resolved.aggregateTtlMs;
    // A failed attempt is reported, not hidden behind a `stale` that would keep the
    // panel polling for an answer that is never coming. `stale` is false so the
    // client stops; `error` says why, and the cooldown retries on its own.
    const stale = failed ? false : (pressPending || expiredNow || superseded || pendingWork);
    return answer(state.aggregate, stale, scanning, failed ? state.scanError : '', pendingWork, flags);
  }

  /**
   * Record one real-time `tokenUsage` projection change.
   *
   * The event's `value` is the same wire view the persisted checkpoint cache
   * stores, but it arrives per settled assistant message; the checkpoint itself is
   * written behind (5s / 200 events by default). Remembering the latest totals per
   * session lets {@link collect} reconcile live work against it immediately rather
   * than trusting a cached `seq` that has not moved yet. Every actual bucket change
   * bumps the revision used by `summary` to tell a fresh aggregate from a dirty one.
   *
   * @param sessionId - the changed session's id.
   * @param totals - the `tokenUsage` wire totals object.
   * @param seq - the triggering event's seq (the watermark totals reflect through).
   * @returns true when this call advanced the recorded live total/revision.
   */
  function noteUsage(sessionId, totals, seq) {
    if (sessionId === undefined || sessionId === null) return false;
    const id = String(sessionId);
    if (id === '' || totals === null || typeof totals !== 'object') return false;
    if (
      typeof totals.uncachedInputTokens !== 'number'
      || typeof totals.outputTokens !== 'number'
      || typeof totals.cacheReadTokens !== 'number'
      || typeof totals.cacheWriteTokens !== 'number'
    ) return false;
    const buckets = [
      toCount(totals.uncachedInputTokens),
      toCount(totals.outputTokens),
      toCount(totals.cacheReadTokens),
      toCount(totals.cacheWriteTokens),
    ];
    const at = typeof seq === 'number' && Number.isFinite(seq) ? seq : -1;
    const previous = state.liveUsage.get(id);
    if (previous !== undefined && previous.seq > at) return false;
    // A new settled message can produce an equal wire total (for example an
    // aborted turn with no usage): nothing to reconcile and no scan is due.
    if (previous !== undefined && previous.buckets.every((value, index) => value === buckets[index])) return false;
    if (previous === undefined && state.liveUsage.size >= 512) {
      const oldest = state.liveUsage.keys().next().value;
      if (oldest !== undefined) state.liveUsage.delete(oldest);
    }
    state.liveUsage.delete(id);
    state.liveUsage.set(id, { buckets, seq: at });
    state.changeRevision += 1;
    return true;
  }

  /**
   * Record durable session-store changes announced by `session-persistence/flush`.
   *
   * The plugin's own `tokenUsage` feed covers live billing. This signal closes the
   * gaps outside it: deletion, cold-archive restoration, migration or an external
   * durable write. Named ids are checked later by point `stat`; an event without
   * usable ids asks for one full listing. The change revision marks the aggregate
   * stale even when no panel is attached, so the next open reconciles instead of
   * waiting for the periodic backfill interval.
   *
   * @param sessionIds - changed persisted session identities.
   * @returns true when a reconciliation scan is now due.
   */
  function noteDurableChange(sessionIds) {
    if (!Array.isArray(sessionIds)) {
      state.backfillDue = true;
    } else {
      for (const raw of sessionIds) {
        if (raw === undefined || raw === null) continue;
        const id = String(raw);
        if (id.length > 0) state.pendingStoreIds.add(id);
      }
      if (state.pendingStoreIds.size > 2048) {
        state.pendingStoreIds.clear();
        state.backfillDue = true;
      }
    }
    if (!state.backfillDue && state.pendingStoreIds.size === 0) return false;
    state.changeRevision += 1;
    return true;
  }

  /**
   * Drop the cached model display names so the next payload rebuilds them.
   *
   * A provider can rename or retire a model without changing any session log.
   * Resolution is one all-or-nothing cache (and may be empty after a failed
   * provider), so any catalog change clears the whole small map rather than
   * guessing which provider has entries. The revision bump marks the aggregate
   * dirty even when the refresh is slow or no panel is open, so the next
   * summary re-resolves names instead of waiting for the TTL; the session
   * tokens themselves are untouched and are not re-read.
   *
   * @param provider - provider whose catalog changed (informational).
   * @returns true when a name cache existed and was invalidated.
   */
  function invalidateModelNames(provider) {
    if (state.names === null) return false;
    state.names = null;
    state.namesAt = 0;
    state.changeRevision += 1;
    return true;
  }

  return {
    summary,
    refresh: (args) => summary(Object.assign({}, args === null || typeof args !== 'object' ? {} : args, { force: true })),
    noteUsage,
    noteDurableChange,
    invalidateModelNames,
    stop,
  };
}
