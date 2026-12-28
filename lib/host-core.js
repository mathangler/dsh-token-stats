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
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
      turn = toCount(event.data === undefined ? 0 : event.data.turn);
      step = 0;
      activeAttempts.clear();
      currentTurn = String(turn);
      const at = Number.isFinite(event.time) ? event.time : 0;
      turnSeen.set(currentTurn, { day: dayKey(at), at, closed: false, ended: false, firstStepDay: null });
      continue;
    }
    if (type === 'turn/end') {
      const key = String(toCount(event.data === undefined ? 0 : event.data.turn));
      const seen = turnSeen.get(key);
      if (seen !== undefined) seen.ended = true;
      continue;
    }
    if (type === 'step/start') {
      step = toCount(event.data === undefined ? 0 : event.data.step);
      activeAttempts.clear();
      stepStarts.set(turn + ':' + step, {
        at: Number.isFinite(event.time) ? event.time : 0,
        day: dayKey(Number.isFinite(event.time) ? event.time : 0),
      });
      continue;
    }
    if (type === 'step/end') {
      const at = Number.isFinite(event.time) ? event.time : 0;
      const day = dayKey(at);
      statsFor(day).steps += 1;
      const key = String(toCount(event.data === undefined ? 0 : event.data.turn) || turn);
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
  if (authoritative !== null && slots.size > 0 && folded.some((value) => value > 0)) {
    const target = authoritative.map(toCount);
    const drift = target.map((value, i) => value - folded[i]);
    if (drift.some((delta) => delta !== 0)) {
      for (const day of Object.keys(days)) {
        for (const model of Object.keys(days[day])) {
          const buckets = days[day][model];
          for (let i = 0; i < 4; i += 1) {
            if (drift[i] === 0 || folded[i] === 0) continue;
            buckets[i] = Math.max(0, Math.round((buckets[i] * target[i]) / folded[i]));
          }
        }
      }
      // Rounding leaves a few tokens behind, and a bucket the fold never saw is
      // still short by its whole value. The newest day's busiest model absorbs
      // the residual, so the session total is exact rather than approximately
      // right while every other cell keeps its proportion.
      const newest = Object.keys(days).sort().pop();
      const models = newest === undefined ? undefined : days[newest];
      const anchor = models === undefined ? undefined : busiestModel(models);
      if (anchor !== undefined) {
        const residual = target.map((value, i) => value - totalOf(days)[i]);
        for (let i = 0; i < 4; i += 1) models[anchor][i] = Math.max(0, models[anchor][i] + residual[i]);
      }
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
 * Make a placement account for the platform total it is stamped with.
 *
 * An entry can legitimately be stored with a placement that sums to less than the
 * platform total it records: a scan that was out of budget kept the previous days while
 * adopting the current row. The panel sums placements, so that amount is invisible until
 * the session is read — and if the row does not move again, forever. The difference is
 * parked on the newest placed day under the unknown-model key, which keeps every total
 * exact and leaves the real history untouched.
 *
 * @param days - the placement to check.
 * @param known - the platform total the placement was stamped with.
 * @param options - fold options.
 * @param createdAt - the session's creation time.
 * @returns a healed day table, or undefined when the placement already covers the total.
 */
function parkShortfall(days, known, options, createdAt) {
  if (known === undefined || !Array.isArray(known.buckets)) return undefined;
  const placed = totalOf(days);
  const shortfall = known.buckets.map((value, index) => toCount(value) - placed[index]);
  if (!shortfall.some((value) => value > 0)) return undefined;
  const healed = copyDayTable(days);
  absorbDayTable(healed, {
    [parkingDay(days, options, createdAt)]: {
      [UNKNOWN_MODEL_KEY]: shortfall.map((value) => Math.max(0, value)),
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
    try { client.res.end(); } catch (e) { /* already gone */ }
  }

  /**
   * Attach one response as an event stream.
   * @param req - the incoming request, for close notifications.
   * @param res - the response the stream owns.
   * @returns the client record.
   */
  function add(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      // Proxies must not buffer a stream into uselessness.
      'x-accel-buffering': 'no',
    });
    // Tell the browser how long to wait before reconnecting, then flush the headers.
    res.write('retry: ' + retryMs + '\n\n');
    const client = { res, timer: null };
    // A comment frame keeps idle connections alive through intermediaries without
    // waking the panel: the browser ignores anything that is not `event:`/`data:`.
    client.timer = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { remove(client); }
    }, heartbeatMs);
    if (client.timer !== null && typeof client.timer.unref === 'function') client.timer.unref();
    clients.add(client);
    const close = () => remove(client);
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
export function markerOf(meta) {
  const list = Array.isArray(meta) ? meta : [];
  let last = -1;
  for (const record of list) {
    const seq = record === null || typeof record !== 'object' ? -1 : Number(record.seq);
    if (Number.isFinite(seq) && seq > last) last = seq;
  }
  return list.length + ':' + last;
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
  state.cache.clear();
  state.graves = emptyGraves();
  state.aggregate = null;
  state.aggregateAt = 0;
  state.scanEndedAt = 0;
  state.names = null;
  state.namesAt = 0;
  state.storeIds = undefined;
  state.backfillAt = 0;
  state.backfillDue = false;
  state.pendingStoreIds.clear();
  state.archivedQueue.clear();
  state.firstListing = null;
  state.folders.clear();
  state.liveUsage.clear();
  state.savedSignature = undefined;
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
async function foldLiveObservation(state, id, observation, options, known) {
  const inherited = toCount(observation.inheritedEventCount);
  const cursor = typeof observation.cursor === 'number' && Number.isFinite(observation.cursor) ? observation.cursor : -1;
  if (state.folders === undefined) state.folders = new Map();
  const data = observation.data;
  const previous = state.folders.get(id);
  if (previous !== undefined && previous.inherited === inherited && previous.cursor <= cursor) {
    const from = Math.max(previous.cursor + 1, inherited);
    const fresh = from <= cursor ? await data.readEvents(from) : [];
    previous.folder.add(Array.isArray(fresh) ? fresh : []);
    previous.cursor = cursor;
    return previous.folder.finish(known);
  }
  const own = cursor < inherited ? [] : await data.readEvents(inherited);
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
async function inspectSession(query, persistence, record) {
  const id = String(record.header.id);
  if (record.live !== true) {
    if (persistence !== undefined && persistence !== null && typeof persistence.stat === 'function') {
      let snapshot;
      try {
        snapshot = await persistence.stat(id);
      } catch (e) {
        snapshot = undefined;
      }
      if (snapshot !== undefined && snapshot !== null) {
        const hasStableIdentity = persistenceIdentity(persistence) !== undefined;
        const revision = typeof snapshot.revision === 'string' && snapshot.revision.length > 0
          ? snapshot.revision
          : undefined;
        // Alpha.2 makes the revision comparable across instances and restarts of
        // one persistenceId. With that identity available it is the canonical
        // marker: it covers the whole stored representation, not just a count.
        if (hasStableIdentity && revision !== undefined) {
          return { marker: 'rev:' + revision };
        }
        if (typeof snapshot.eventCount === 'number') {
          return { marker: 'ev:' + snapshot.eventCount };
        }
        if (typeof snapshot.sizeBytes === 'number') {
          return { marker: 'sz:' + snapshot.sizeBytes };
        }
        if (revision !== undefined) {
          // Without persistenceId a revision is only comparable within this
          // backend instance. The process tag makes the saved marker unusable
          // after a restart instead of silently trusting an unrelated log.
          return { marker: 'rev@' + revisionScope(persistence) + ':' + revision };
        }
      }
    }
    return { marker: markerOf(await query.listEvents(id)) };
  }
  if (typeof query.observeSession === 'function') {
    const observation = await query.observeSession(id, { projectionMode: 'none' });
    const data = observation !== null && observation !== undefined ? observation.data : undefined;
    if (data !== null && data !== undefined && typeof data.readEvents === 'function') {
      // `cursor` is the log's last seq, so it advances on every append; the
      // inherited prefix length identifies which cut the marker describes.
      const cursor = typeof observation.cursor === 'number' && Number.isFinite(observation.cursor) ? observation.cursor : -1;
      return { marker: 'obs:' + cursor + ':' + toCount(observation.inheritedEventCount), observation };
    }
    // Older observations only exposed the deprecated events array. Release it
    // and let the caller take the whole-log readSession path rather than touch
    // that deprecated surface.
    if (observation !== undefined && observation !== null) releaseObservation(observation);
  }
  return { marker: markerOf(await query.listEvents(id)) };
}

/** Default durable rollup location: the system temp directory, never DSH home. */
export function defaultCachePath() {
  return join(tmpdir(), 'dsh-token-stats', 'rollup-v1.json');
}

/** Read the durable rollup, if it exists and is fresh enough to trust. */
async function loadDurable(state, options) {
  if (state.loaded) return;
  state.loaded = true;
  const path = options.cachePath === undefined ? defaultCachePath() : options.cachePath;
  state.cachePath = path;
  if (path === null) return;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return;
    // A version this module does not know is discarded — but only because it cannot
    // be interpreted, never because it is old. See `DURABLE_VERSION_READ`.
    if (typeof parsed.version !== 'number' || !DURABLE_VERSIONS_READ.has(parsed.version)) return;
    // Alpha.2 publishes a stable persistenceId. Old rollups have no store field
    // and stay readable; the field is adopted on the next save so a later switch
    // to a different store cannot reuse this store's splits.
    state.storeKey = typeof parsed.store === 'string' && parsed.store.length > 0 ? parsed.store : undefined;
    const foldCurrent = parsed.fold === ROLLUP_FOLD_VERSION;
    const sessions = parsed.sessions;
    if (sessions === null || typeof sessions !== 'object') return;
    for (const id of Object.keys(sessions)) {
      const entry = sessions[id];
      if (entry === null || typeof entry !== 'object') continue;
      if (typeof entry.marker !== 'string') continue;
      if (entry.days === null || typeof entry.days !== 'object') continue;
      state.cache.set(id, {
        // Splits and counters are trusted only from a rollup this accounting fold
        // wrote. Earlier rollups carried missing/wrong counters or (before 0.11.0)
        // missed attempt-only usage, and neither can be told apart from good data by
        // looking at the row. Stamping such an entry with the previous cache version
        // makes `collect` treat it as unplaced and read the log again.
        version: foldCurrent && entry.fold === ROLLUP_FOLD_VERSION
          && parsed.version >= DURABLE_VERSION && entry.stats !== null && typeof entry.stats === 'object'
          ? CACHE_VERSION
          : CACHE_VERSION - 1,
        marker: entry.marker,
        days: entry.days,
        // Absent in a rollup written before daily efficiency existed; the entry then
        // reports no counters and is re-read on the next scan, because a version
        // mismatch in `collect` treats it as a placeholder rather than a placed split.
        stats: entry.stats !== null && typeof entry.stats === 'object' ? entry.stats : undefined,
        error: typeof entry.error === 'string' ? entry.error : undefined,
        cachedBuckets: Array.isArray(entry.cachedBuckets) && entry.cachedBuckets.length === 4 ? entry.cachedBuckets : undefined,
        cachedSeq: typeof entry.cachedSeq === 'number' ? entry.cachedSeq : undefined,
        // Whether the days are a real split or a placeholder parked on the total.
        // Written explicitly by this version; for an older rollup it is inferred,
        // because 0.1.12 parked sessions on their platform total without recording
        // that it had done so. Such an entry looks placed, so it would never be
        // revisited and the heatmap would stay permanently short of the days and
        // models it never got to derive. A parked placement puts everything under
        // the unattributed key — see `foldCachedOnly` — which is what makes it
        // recognisable after the fact.
          placed: entry.placed === false ? false
            : (entry.placed === true ? true : !onlyUnattributed(entry.days)),
          // Set while the session is confirmed absent from both the listing and the
          // store; it has to survive a restart or the 24h grace would restart every boot.
          missingSince: typeof entry.missingSince === 'number' ? entry.missingSince : undefined,
        });
      }
      // The deleted-sessions aggregate (v5+). A v4 file has none: nothing is lost, the
      // entries it would have held are still ordinary rows.
      state.graves = gravesFromDurable(parsed.deleted);
      // The last aggregate is restored as well, so a freshly booted host can
    // answer a panel open immediately instead of blocking on a full rescan.
    const aggregate = parsed.aggregate;
    if (aggregate !== null && typeof aggregate === 'object' && Array.isArray(aggregate.days) && typeof parsed.aggregateAt === 'number') {
      state.aggregate = aggregate;
      state.aggregateAt = parsed.aggregateAt;
    }
  } catch (e) {
    // A missing, unreadable, or corrupt rollup only costs a re-derivation.
  }
}

/** Persist the rollup. Best effort: a failure here must never fail a request. */
async function saveDurable(state, options) {
  if (state.cachePath === null || state.cachePath === undefined) return;
  const sessions = {};
  for (const [id, entry] of state.cache) {
    if (typeof entry.error === 'string') {
      sessions[id] = { marker: entry.marker, days: {}, error: entry.error };
      if (entry.version === CACHE_VERSION) sessions[id].fold = ROLLUP_FOLD_VERSION;
      continue;
    }
    const row = { marker: entry.marker, days: entry.days };
    if (entry.stats !== undefined && entry.stats !== null && typeof entry.stats === 'object') row.stats = entry.stats;
    // Per-entry proof that this split was actually re-derived under the current
    // accounting fold. A partial catch-up save must not promote untouched legacy
    // rows just because the file now carries the current header metadata.
    if (entry.version === CACHE_VERSION) row.fold = ROLLUP_FOLD_VERSION;
    // The platform total this split was reconciled against travels with it, so a
    // restarted host can take the same cheap exit instead of recomputing a marker
    // for every session (see the cheap exit in `collect`).
    if (Array.isArray(entry.cachedBuckets) && typeof entry.cachedSeq === 'number') {
      row.cachedBuckets = entry.cachedBuckets;
      row.cachedSeq = entry.cachedSeq;
    }
      // Whether the days are a real split or a placeholder parked on the total. Only
      // written when false, so the common row stays as small as it was.
      if (entry.placed === false) row.placed = false;
      if (typeof entry.missingSince === 'number') row.missingSince = entry.missingSince;
      sessions[id] = row;
  }
    // Most scans change nothing, and rewriting the whole rollup costs 8–14ms on a
    // 325-row file. The signature leaves out `savedAt` (it changes on every call but is
    // not data), so an unchanged snapshot skips the write entirely.
    // The aggregate's own `generatedAt`/`durationMs`/`timings` change on every scan and
    // are not data; the day rows, the models and the range are. Compare on those.
    const aggregate = state.aggregate === null || state.aggregate === undefined
      ? null
      : { days: state.aggregate.days, models: state.aggregate.models, range: state.aggregate.range };
    const store = typeof state.storeKey === 'string' ? state.storeKey : undefined;
    const snapshot = JSON.stringify({ sessions, aggregate, deleted: state.graves, store });
    if (state.savedSignature === snapshot) return;
    const body = JSON.stringify({
      version: DURABLE_VERSION,
      fold: ROLLUP_FOLD_VERSION,
      ...(store === undefined ? {} : { store }),
      savedAt: Date.now(),
      sessions,
      deleted: state.graves,
      aggregate: state.aggregate,
      aggregateAt: state.aggregateAt,
    });
  const temporary = state.cachePath + '.' + process.pid + '.tmp';
  try {
      await mkdir(dirname(state.cachePath), { recursive: true });
      await writeFile(temporary, body, 'utf8');
      await rename(temporary, state.cachePath);
      state.savedSignature = snapshot;
  } catch (e) {
    // Ignored on purpose: the cache is an optimisation, not a source of truth.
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
  return { days: {}, stats: {}, tombs: {} };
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
  const days = entry.days !== null && typeof entry.days === 'object' ? entry.days : {};
  for (const day of Object.keys(days)) {
    const models = days[day];
    if (models === null || typeof models !== 'object') continue;
    const target = graves.days[day] === undefined ? (graves.days[day] = {}) : graves.days[day];
    for (const model of Object.keys(models)) {
      const buckets = models[model];
      const slot = target[model] === undefined ? (target[model] = [0, 0, 0, 0]) : target[model];
      for (let i = 0; i < 4; i += 1) slot[i] += toCount(buckets[i]);
    }
  }
  if (entry.stats !== null && typeof entry.stats === 'object') {
    for (const day of Object.keys(entry.stats)) {
      const counter = entry.stats[day];
      if (counter === null || typeof counter !== 'object') continue;
      const slot = graves.stats[day] === undefined
        ? (graves.stats[day] = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 })
        : graves.stats[day];
      slot.turns += toCount(counter.turns);
      slot.steps += toCount(counter.steps);
      slot.toolMs += toCount(counter.toolMs);
      slot.llmMs += toCount(counter.llmMs);
      slot.open += toCount(counter.open);
    }
  }
  graves.tombs[id] = totalOf(days);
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
  const days = graves.days;
  const had = totalOf(days);
  const target = old.map((value, i) => Math.max(0, had[i] - toCount(value)));
  for (const day of Object.keys(days)) {
    for (const model of Object.keys(days[day])) {
      const buckets = days[day][model];
      for (let i = 0; i < 4; i += 1) {
        if (had[i] === 0) { buckets[i] = 0; continue; }
        buckets[i] = Math.max(0, Math.round((buckets[i] * target[i]) / had[i]));
      }
    }
  }
  // Rounding leaves a few tokens behind: the newest day's busiest model absorbs them.
  const newest = Object.keys(days).sort().pop();
  const models = newest === undefined ? undefined : days[newest];
  const anchor = models === undefined ? undefined : busiestModel(models);
  if (anchor !== undefined) {
    const now = totalOf(days);
    for (let i = 0; i < 4; i += 1) models[anchor][i] = Math.max(0, models[anchor][i] + target[i] - now[i]);
  }
  // Drop cells, models and days that are empty now, so a fully returned aggregate
  // leaves the payload exactly as if it had never been merged.
  for (const day of Object.keys(days)) {
    for (const model of Object.keys(days[day])) {
      const buckets = days[day][model];
      if (buckets.every((value) => value === 0)) delete days[day][model];
    }
    if (Object.keys(days[day]).length === 0) delete days[day];
  }
}

/**
 * The deleted-sessions aggregate carried by a durable rollup, trusted to the same
 * degree as the rest: every number is a non-negative count, everything else is ignored.
 *
 * @param value - the `deleted` section of the parsed file, if any.
 * @returns a fresh aggregate, empty when the section is absent or unusable.
 */
function gravesFromDurable(value) {
  const graves = emptyGraves();
  if (value === null || value === undefined || typeof value !== 'object') return graves;
  const days = value.days;
  if (days !== null && typeof days === 'object') {
    for (const day of Object.keys(days)) {
      const models = days[day];
      if (models === null || typeof models !== 'object') continue;
      for (const model of Object.keys(models)) {
        const buckets = models[model];
        if (!Array.isArray(buckets) || buckets.length !== 4) continue;
        (graves.days[day] === undefined ? (graves.days[day] = {}) : graves.days[day])[model] = buckets.map(toCount);
      }
    }
  }
  const stats = value.stats;
  if (stats !== null && typeof stats === 'object') {
    for (const day of Object.keys(stats)) {
      const counter = stats[day];
      if (counter === null || typeof counter !== 'object') continue;
      graves.stats[day] = {
        turns: toCount(counter.turns),
        steps: toCount(counter.steps),
        toolMs: toCount(counter.toolMs),
        llmMs: toCount(counter.llmMs),
        open: toCount(counter.open),
      };
    }
  }
  const tombs = value.tombs;
  if (tombs !== null && typeof tombs === 'object') {
    for (const id of Object.keys(tombs)) {
      const total = tombs[id];
      if (!Array.isArray(total) || total.length !== 4) continue;
      graves.tombs[id] = total.map(toCount);
    }
  }
  return graves;
}


/**
 * Await a promise but give up after `ms`, reported as a failure rather than hung.
 *
 * The underlying work is not cancellable — no service in this composition accepts
 * an AbortSignal — so this bounds only how long the caller waits. For the one call
 * that uses it (`listSessions`) that is the difference between a scan that fails
 * and is reported and one that never returns at all.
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
  const kept = ranked.slice(0, Math.max(1, maxModels));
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
  await loadDurable(state, options);
  adoptStoreIdentity(state, persistence);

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
    const listed = await withTimeout(
      query.listSessions(),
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
  for (const record of records) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header !== null && header !== undefined) {
      const id = String(header.id);
      listedIds.add(id);
      live.add(id);
    }
  }
  // An archived session that became visible again is handled by the ordinary
  // listing queue; it must not also be read from the archived-work backlog.
  for (const id of [...state.archivedQueue.keys()]) {
    if (listedIds.has(id)) state.archivedQueue.delete(id);
  }
  // A session that was folded into the deleted aggregate and now shows up in the listing
  // again (restored from a backup) must not be counted twice: take its old total back
  // out of the aggregate before the ordinary path reads it fresh. Its tombstone is
  // dropped here; an archived restore is handled where the store listing is read.
  if (state.graves !== undefined && state.graves !== null && state.graves.tombs !== undefined) {
    for (const record of records) {
      const header = record === null || typeof record !== 'object' ? null : record.header;
      if (header === null || header === undefined) continue;
      const id = String(header.id);
      if (state.graves.tombs[id] !== undefined) removeFromGraves(state.graves, id);
    }
  }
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
    const carry = known !== undefined
      && previous !== undefined
      && previous.version === CACHE_VERSION
      // A session parked on its platform total has an entry, but a *placeholder*
      // one: its usage sits under the unattributed key on a guessed day. Treating
      // that as a finished split is what made a cold start permanent — the heatmap
      // kept only the few days it happened to fold, and no later scan ever revisited
      // them, because every scan reported them as reused.
      && previous.placed !== false
        && Array.isArray(previous.cachedBuckets)
        && previous.cachedSeq === known.seq
        && typeof previous.error !== 'string'
        && header.isSeeded !== true
        // An empty day table already stamped with a non-zero platform total is not a
        // finished split: it was folded before the first usage sample and a deferred
        // scan moved the stamp forward. Trusting it would hide the whole total for good.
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
      && previous.placed === true
      && Array.isArray(previous.cachedBuckets)
      && previous.cachedSeq === known.seq
      && typeof previous.error !== 'string'
      && !emptyPlacement(previous.days, known.buckets);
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
  const decodesAllowed = maintenanceMode && !explicitDecodes && counterOnly > 0
    ? Math.max(maxDecodes, MAX_DECODES_DURING_CATCH_UP)
    : maxDecodes;
  const budget = typeof options.splitBudgetMs === 'number'
    ? options.splitBudgetMs
    : (maintenanceMode && counterOnly > 0 ? CATCH_UP_BUDGET_MS : SPLIT_BUDGET_MS);
  const splitStarted = Date.now();
  const deferred = [];
  /** Deferred sessions with no platform total either; these cannot be reported at all. */
  const deferred_no_total = [];

  // Work the sessions whose panel entry is still a placeholder before those that
  // merely need confirmation, and among each group the smallest logs first: the
  // budget is time-based, so reaching more sessions for the same seconds means
  // fewer placeholders on screen after one refresh.
  const selectedSplits = maintenanceMode ? maintenanceSplits : needsSplit;
  const queue = records
    .filter((record) => {
      const header = record === null || typeof record !== 'object' ? null : record.header;
      return header !== null && header !== undefined && selectedSplits.has(String(header.id));
    })
    .map((record) => {
      const header = record.header;
      const id = String(header.id);
      const known = cachedUsage.get(id);
      return { record, id, unplaced: unplaced.has(id) ? 0 : 1, size: known === undefined ? 0 : known.seq };
    })
    .sort((left, right) => (left.unplaced - right.unplaced) || (left.size - right.size));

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

    // The platform's authoritative total for this session, when the projection
    // cache had one. It both reconciles the fold below and lets a session whose
    // log cannot be read at all still be counted.
    const known = cachedUsage.get(id);

    // Second cheap exit: a session parked on its platform total by an earlier
    // scan. The placement recorded then was reconciled against exactly this
    // platform row, so it is still right and needs no read — and testing it here,
    // before the budget, is what stops a starved scan from re-parking the same
    // sessions forever when the budget is small.
    const previous = state.cache.get(id);
    if (
      known !== undefined
      && previous !== undefined
      && previous.version === CACHE_VERSION
      && previous.placed !== false
        && Array.isArray(previous.cachedBuckets)
        && previous.cachedSeq === known.seq
        && typeof previous.error !== 'string'
        // Same guard as the first cheap exit: empty days against a non-zero platform
        // total is an unfinished split, not a placement worth trusting.
        && !emptyPlacement(previous.days, known.buckets)
      ) {
        state.cache.set(id, { ...previous, marker: previous.marker, savedAt: Date.now() });
      scope.cached += 1;
      scope.reused += 1;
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

    const elapsedOver = Date.now() - splitStarted > budget;
    const overBudget = elapsedOver || decodes >= decodesAllowed;
    // Never spend a round doing no read at all: before yielding, allow the first
    // eligible decode even if preceding work already consumed the wall budget.
    // Otherwise a starved host yielded, crossed the budget, deferred every task,
    // then rescheduled every 150ms and stayed starved forever.
    const mustStart = decodes === 0 && decodesAllowed > 0;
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
    if (known !== undefined) scope.cached += 1;

    let seen;
    try {
      seen = await inspectSession(query, persistence, record);
    } catch (e) {
      // No marker at all: even the session's metadata is unreachable. A cached
      // total is still a real fact about this session, so it is kept rather than
      // dropped — a "lifetime" figure that quietly loses a session the platform
      // can still account for would be the worse failure.
      if (known !== undefined) {
        const rescued = foldCachedOnly(known.buckets, { ...options, createdAt: header.createdAt });
        state.cache.set(id, {
          version: CACHE_VERSION,
          marker: 'cache:' + known.seq,
          days: rescued,
          cachedBuckets: known.buckets,
          cachedSeq: known.seq,
          savedAt: Date.now(),
        });
        scope.read += 1;
        continue;
      }
    scope.failed += 1;
      scope.failedSessions.push({ id, error: describeError(e) });
      state.cache.delete(id);
      continue;
    }
    const hit = state.cache.get(id);
    // Marker equality alone is not enough while a live projection total is newer
    // than the checkpoint the previous split was stamped against: the marker can
    // already include events the scan could not reconcile (snapshot taken mid-scan),
    // while cachedSeq still names the previous total. In that case fall through and
    // re-finish the folder against the newer known total instead of reusing.
    const stampedCurrent = known === undefined
      || (hit !== undefined && hit.cachedSeq === known.seq && Array.isArray(hit.cachedBuckets));
    if (hit !== undefined && hit.version === CACHE_VERSION && hit.marker === seen.marker && hit.placed !== false && stampedCurrent) {
      // A failing session is remembered together with the marker it failed at,
      // so it is retried only once its log actually changes. Without this, every
      // scan re-read and re-rejected the same unreadable logs at full cost.
      releaseObservation(seen.observation);
      if (typeof hit.error === 'string') {
        scope.failed += 1;
        scope.failedSessions.push({ id, error: hit.error });
        continue;
      }
      scope.reused += 1;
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
      known !== undefined
      && hit !== undefined
      && hit.version === CACHE_VERSION
      && hit.placed !== false
      && Array.isArray(hit.cachedBuckets)
      && hit.cachedSeq === known.seq
      && typeof hit.error !== 'string'
    ) {
      releaseObservation(seen.observation);
      state.cache.set(id, {
        version: CACHE_VERSION,
        marker: seen.marker,
        days: hit.days,
        cachedBuckets: known.buckets,
        cachedSeq: known.seq,
        placed: true,
        savedAt: Date.now(),
      });
      scope.reused += 1;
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
      const stored = await readStoredSession(persistence, id);
      if (stored === null) {
        try {
          own = ownEvents(await query.readSession(id));
        } catch (e) {
          // The log is unreadable by every path this composition offers. A cached
          // platform total is still a real fact about the session, so it is kept
          // whole rather than dropped: a "lifetime" figure that quietly loses a
          // session the rest of the harness can account for would be the worse
          // failure. Only the placement on the calendar is a guess.
          if (known !== undefined) {
            const rescued = foldCachedOnly(known.buckets, { ...options, createdAt: header.createdAt });
            state.cache.set(id, {
              version: CACHE_VERSION, marker: 'cache:' + known.seq, days: rescued, savedAt: Date.now(),
              cachedBuckets: known.buckets, cachedSeq: known.seq,
              // Both read paths refused this log, so the total is the best this
              // session can get and retrying it every scan would only cost decodes.
              placed: true,
            });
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
          continue;
        }
      } else {
        const inherited = stored.inheritedEventCount;
        own = inherited > 0 && inherited < stored.events.length ? stored.events.slice(inherited) : stored.events;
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
      liveFolded = await foldLiveObservation(state, id, seen.observation, options, known);
    }
    releaseObservation(seen.observation);
    const folded = liveFolded !== undefined ? liveFolded : foldSession(own, { ...options, total: known });
    // `cachedBuckets`/`cachedSeq` record which platform total this split was
    // reconciled against, so the next scan can skip the marker entirely when the
    // platform's row has not moved (see the cheap exit above).
    state.cache.set(id, {
      version: CACHE_VERSION,
      marker: seen.marker,
      days: folded.days,
      // Per-day turn/step/timing counters from the same read; absent on a session whose
      // split was parked rather than read, which the panel renders as "—".
      stats: folded.stats,
      cachedBuckets: known === undefined ? undefined : known.buckets,
      cachedSeq: known === undefined ? undefined : known.seq,
      // The split is real: its days and models came from the log itself.
      placed: true,
      savedAt: Date.now(),
    });
    scope.read += 1;
  }

  // Sessions whose split the budget did not reach.
  //
  // They are not dropped and their numbers are not lost: the platform's total for
  // each one is exact, so it is reported now under the unknown-model key on the
  // session's creation day, and the split replaced it on the scan that reads the
  // log. What the panel shows is therefore always the platform's own total for
  // every session — only the calendar placement of a not-yet-divided session is a
  // placeholder, and the next scan fixes it.
  for (const record of deferred) {
    const header = record === null || typeof record !== 'object' ? null : record.header;
    if (header === null || header === undefined) continue;
    const id = String(header.id);
    live.add(id);
    const known = cachedUsage.get(id);
    const previous = state.cache.get(id);
    if (known === undefined) {
      // Nothing to report for it yet; the next scan reads its log.
      deferred_no_total.push(id);
      continue;
    }
    scope.cached += 1;
      const carried = previous !== undefined
        && previous.version === CACHE_VERSION
        && typeof previous.error !== 'string'
        && previous.days !== null
        && typeof previous.days === 'object'
        // An empty placement that is already stamped with a non-zero platform total is
        // not something a deferral may keep: carrying it forward would stamp the new
        // row onto zero days and let the cheap exit skip the read on every later scan.
        // Falling through to `foldCachedOnly` parks the total on the creation day as a
        // placeholder (placed: false), so it is visible now and still due for a read.
        && !emptyPlacement(previous.days, known.buckets);
    // What the platform has recorded since this entry's placement is where the total
    // comes from. This scan cannot derive that placement (that is why the session is
    // here), so the difference is parked on the creation day under the unknown-model
    // key: the placement history stays where it is and the amount stops being invisible.
    //
    // Keeping the old placement alone was wrong in two ways. The panel sums placements,
    // so a deferred session's growth was unseen for as long as it stayed deferred — and
    // the old placement was then stamped with the platform's NEW `seq` and kept
    // `placed: true`, which made the cheap exit trust it on every later scan. The gap
    // then became permanent until the platform row happened to move again; measured on
    // a real profile, seven sessions carried 21.3M tokens the panel never showed.
    const days = carried
      ? previous.days
      : foldCachedOnly(known.buckets, { ...options, createdAt: header.createdAt });
    // `cachedBuckets`/`cachedSeq` record the platform row this placement was
    // reconciled against — and a placement built from the platform total IS
    // reconciled against it, so the pair is simply that row's. Recording
    // `undefined` here (because the entry being replaced had none) is what made a
    // deferred session re-enter the queue on every scan: it could never satisfy the
    // carry-over test, so it was re-read forever, which is 5 of 25 sessions and
    // most of a 3s refresh on the corpus this was measured against.
    state.cache.set(id, {
      version: CACHE_VERSION,
      marker: previous === undefined ? 'cache:' + known.seq : previous.marker,
      days,
      // A parked session keeps the counters of the read it already had. There is no
      // new read here, and inventing turns from the platform total is impossible: it
      // reports tokens, not work. Absent, not empty: an empty object would claim the day
      // was known to have zero turns, which also stops the catch-up from revisiting it.
      stats: carried && previous.stats !== undefined && previous.stats !== null ? previous.stats : undefined,
      cachedBuckets: known.buckets,
      cachedSeq: known.seq,
      // Parked, not placed: the total is exact (see the reconciliation pass) but the
      // day/model placement is a placeholder until the session is read.
      placed: carried && previous.placed === true,
      savedAt: Date.now(),
    });
    scope.deferred += 1;
  }
  scope.pending = deferred_no_total.length;
  if (deferred_no_total.length > 0) {
    // A session with neither a split nor a platform total is the one case where a
    // skipped session would silently shrink every total, so it is reported the way
    // an unreadable one is.
    for (const id of deferred_no_total) {
      scope.failed += 1;
      scope.failedSessions.push({ id, error: 'not read yet: the scan budget ended before this session was reached' });
    }
  }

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
  for (const entry of state.cache.values()) {
    if (!Array.isArray(entry.cachedBuckets) || entry.days === null || typeof entry.days !== 'object') continue;
    if (Object.keys(entry.days).length === 0) continue;
    const healed = parkShortfall(entry.days, { buckets: entry.cachedBuckets }, options, undefined);
    if (healed !== undefined) entry.days = healed;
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
    if (targeted !== null) {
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
      const queued = new Set(state.pendingStoreIds);
      state.pendingStoreIds.clear();
      state.backfillAt = Date.now();
      state.backfillDue = false;
      try {
        snapshots = await withTimeout(
          persistence.list(),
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
    // What the store holds right now. `null` means "we do not know this round": a failed
    // listing must never be read as "everything is gone" — only a listing that answered
    // is evidence of absence, and neither a deletion countdown nor a merge may start
    // without it.
    if (snapshots === null || !Array.isArray(snapshots)) state.storeIds = null;
    else if (targeted === null || !(state.storeIds instanceof Set)) state.storeIds = new Set();
    if (targeted === null && snapshots !== null && Array.isArray(snapshots) && state.storeIds instanceof Set) {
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
      state.storeIds.add(id);
      // A tombstoned session that is back in the store (restored from a backup while it
      // was archived) is about to be recovered below; its old total must leave the
      // deleted aggregate first so it is counted once.
      if (state.graves.tombs !== undefined && state.graves.tombs[id] !== undefined) removeFromGraves(state.graves, id);
      if (listed.has(id)) continue;
      const known = cachedTotalsModern(projections, header);
      if (known === undefined) continue;
      const existing = state.cache.get(id);
      const days = existing === undefined || existing.days === null || typeof existing.days !== 'object'
        ? foldCachedOnly(known.buckets, { ...options, createdAt: header.createdAt })
        : parkShortfall(existing.days, known, options, header.createdAt) ?? existing.days;
      const terminalError = existing !== undefined && existing.version === CACHE_VERSION
        && typeof existing.error === 'string';
      const alreadyDerived = existing !== undefined && existing.version === CACHE_VERSION
        && existing.placed === true && typeof existing.error !== 'string';
      state.cache.set(id, {
        // Only a split actually derived under the current fold earns CACHE_VERSION.
        // A parked fallback from the platform total is visible immediately but stays
        // marked pending until its archived log has been read.
        version: terminalError || alreadyDerived ? CACHE_VERSION : CACHE_VERSION - 1,
        marker: existing === undefined ? 'cache:' + known.seq : existing.marker,
        days,
        stats: existing !== undefined && existing.stats !== null && typeof existing.stats === 'object'
          ? existing.stats
          : undefined,
        cachedBuckets: known.buckets,
        cachedSeq: known.seq,
        error: terminalError ? existing.error : undefined,
        // Never claim a parked placement as a derived split.
        placed: existing === undefined ? false : existing.placed === true,
        savedAt: Date.now(),
      });
      if (!terminalError && !alreadyDerived) {
        state.archivedQueue.set(id, { id, header, known });
      } else {
        state.archivedQueue.delete(id);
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
    const fallback = state.cache.get(task.id);
    if (fallback === undefined || state.archivedQueue.get(task.id) !== task) {
      state.archivedQueue.delete(task.id);
      continue;
    }
    const known = cachedTotalsModern(projections, task.header) ?? task.known;
    if (known === undefined) {
      state.archivedQueue.delete(task.id);
      continue;
    }
    const elapsedOver = Date.now() - splitStarted > budget;
    const overBudget = decodes >= decodesAllowed || elapsedOver;
    const mustStart = decodes === 0 && decodesAllowed > 0;
    if (Date.now() > deadline || (overBudget && !mustStart)) break;
    await yieldToLoop();
    if (decodes > 0 && Date.now() - splitStarted > budget) break;
    decodes += 1;
    try {
      const stored = await readStoredSession(persistence, task.id);
      let own;
      if (stored === null) {
        own = ownEvents(await query.readSession(task.id));
      } else {
        const inherited = stored.inheritedEventCount;
        own = inherited > 0 && inherited < stored.events.length ? stored.events.slice(inherited) : stored.events;
      }
      const folded = foldSession(own, { ...options, total: known });
      state.cache.set(task.id, {
        version: CACHE_VERSION,
        marker: fallback.marker,
        days: folded.days,
        stats: folded.stats,
        cachedBuckets: known.buckets,
        cachedSeq: known.seq,
        placed: true,
        savedAt: Date.now(),
      });
      state.archivedQueue.delete(task.id);
      scope.archivedRead += 1;
    } catch (e) {
      // Keep the recovered total/placement, and remember the failure at the current
      // fold so an unreadable archived log cannot keep the catch-up loop alive forever.
      state.cache.set(task.id, {
        version: CACHE_VERSION,
        marker: fallback.marker,
        days: fallback.days,
        stats: fallback.stats,
        cachedBuckets: known.buckets,
        cachedSeq: known.seq,
        placed: fallback.placed === true,
        error: describeError(e),
        savedAt: Date.now(),
      });
      state.archivedQueue.delete(task.id);
      scope.archivedFailed += 1;
    }
  }
  scope.archivedPending = state.archivedQueue.size;
  // Work is reported by ownership so the client can end a click's feedback once
  // the foreground refresh has published, while background maintenance remains
  // visible as a separate, non-blocking status.
  scope.foregroundPending = maintenanceMode ? needsSplit.size : deferred.length;
  scope.maintenancePending = maintenanceMode
    ? deferred.length + state.archivedQueue.size
    : maintenanceSplits.size + state.archivedQueue.size;
  scope.pending = deferred_no_total.length + state.archivedQueue.size;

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
        continue;
      }
      if (storeIds === undefined || storeIds === null) { kept += 1; continue; }
      if (storeIds.has(id)) {
        // Archived: reversible, so it stays a row of its own.
        if (typeof entry.missingSince === 'number') entry.missingSince = undefined;
        kept += 1;
        continue;
      }
      // Deleted: neither listed nor stored.
      if (typeof entry.missingSince !== 'number') {
        entry.missingSince = Date.now();
        kept += 1;
        continue;
      }
      if (Date.now() - entry.missingSince < deletedGraceMs) { kept += 1; continue; }
      addToGraves(state.graves, id, entry);
      state.cache.delete(id);
    }
    // The footnote still says how many sessions are counted but no longer listed: the
    // ones kept as rows plus the ones now inside the aggregate.
    scope.retired = kept + Object.keys(state.graves.tombs).length;
  }

  const namesStarted = Date.now();
  const names = await resolveModelNames(ctx, modelKeys(state.cache, state.graves), state, options);
  timings.names = Date.now() - namesStarted;
  const payload = buildPayload(state.cache, names, options.maxModels, state.graves);

  const value = {
    generatedAt: Date.now(),
    durationMs: Date.now() - startedAt,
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
    maxModels: typeof options.maxModels === 'number' ? options.maxModels : MAX_MODELS,
    aggregateTtlMs: typeof options.aggregateTtlMs === 'number' ? options.aggregateTtlMs : AGGREGATE_TTL_MS,
    splitBudgetMs: typeof options.splitBudgetMs === 'number' ? options.splitBudgetMs : undefined,
    maxDecodesPerScan: typeof options.maxDecodesPerScan === 'number' ? options.maxDecodesPerScan : undefined,
    listTimeoutMs: typeof options.listTimeoutMs === 'number' ? options.listTimeoutMs : undefined,
    scanDeadlineMs: typeof options.scanDeadlineMs === 'number' ? options.scanDeadlineMs : undefined,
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
    dayKey: options.dayKey,
  };
  const state = {
    cache: new Map(),
    loaded: false,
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
      return state.inFlight;
    }
    const scanRevision = state.changeRevision;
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
        state.aggregateRevision = scanRevision;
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
      state.catchUpRounds = 0;
      return;
    }

    // A queued click is already chained after the current maintenance pass; do not
    // arm a second timer for the same foreground run.
    if (kind === 'maintenance' && state.foregroundWaiting && desired === 'foreground') return;

    // A completed foreground pass supersedes a previously armed maintenance delay
    // (including a 30s rest) so upkeep resumes promptly, not on a stale timer.
    if (kind === 'foreground' && desired === 'maintenance'
      && state.catchUpTimer !== null && state.catchUpKind === 'maintenance') {
      clearTimeout(state.catchUpTimer);
      state.catchUpTimer = null;
      state.catchUpKind = null;
      state.catchUpRounds = 0;
    }

    if (state.catchUpTimer !== null) {
      if (state.catchUpKind === desired) return;
      if (desired === 'foreground') {
        // A click cancels a queued maintenance delay (including the 30s rest).
        clearTimeout(state.catchUpTimer);
        state.catchUpTimer = null;
        state.catchUpKind = null;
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
    state.catchUpTimer = setTimeout(() => {
      state.catchUpTimer = null;
      const nextKind = state.catchUpKind;
      state.catchUpKind = null;
      if (resting) state.catchUpRounds = 0;
      const needsForeground = state.changeRevision > state.aggregateRevision
        || state.foregroundWaiting || state.foregroundOutstanding;
      refreshBehind(nextKind === 'maintenance' && needsForeground ? 'foreground' : nextKind);
    }, delay);
    if (typeof state.catchUpTimer.unref === 'function') state.catchUpTimer.unref();
  }

  /** Stop any queued catch-up round. */
  function stop() {
    if (state.catchUpTimer !== null) {
      clearTimeout(state.catchUpTimer);
      state.catchUpTimer = null;
    }
    state.catchUpKind = null;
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
  const warmingPayload = (state) => ({
    generatedAt: Date.now(),
    durationMs: 0,
    warming: true,
    timings: {},
    scope: {
      sessions: state.cache.size, read: 0, reused: 0, failed: 0, seeded: 0,
      failedSessions: [], cached: 0, deferred: 0, retired: 0, pending: 0,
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
    await loadDurable(state, resolved);
    if (state.aggregate === null) {
      // Nothing to serve yet. Start the scan and answer at once rather than blocking
      // the request for its whole duration.
      if (!coolingDown()) refreshBehind('foreground');
      const flags = workFlags();
      return answer(warmingPayload(state), true, scanningNow(), state.scanError, false, {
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
    if (!cooling && (force || expired || dirty || state.foregroundWaiting)) {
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

  return {
    summary,
    refresh: (args) => summary(Object.assign({}, args === null || typeof args !== 'object' ? {} : args, { force: true })),
    noteUsage,
    noteDurableChange,
    stop,
  };
}
