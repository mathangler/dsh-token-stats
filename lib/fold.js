/**
 * dsh-token-stats — session usage folding.
 *
 * Pure accounting: turns the raw event log into per-day, per-model token
 * buckets and per-day efficiency counters. No I/O, persistence or HTTP lives
 * here; host-core re-exports the public helpers for compatibility.
 *
 * @module dsh-token-stats/fold
 */
/** Model key used for messages whose route is missing or not a model route. */
export const UNKNOWN_MODEL_KEY = '__unknown__';

/** Model key for the folded tail beyond {@link MAX_MODELS}. */
export const OTHER_MODEL_KEY = '__other__';

/** Bucket order used by every array in this module and on the wire. */
export const BUCKET_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];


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

/** Internal helpers shared with the durable aggregate and scan modules. */
export {
  currentDayKey, totalOf, bucketsEqual, allocateExact, anchorCell, ensureExactDays,
  copyDayTable, absorbDayTable, parkingDay, placementCurrent, reconcileUnread, busiestModel, foldCachedOnly,
};
