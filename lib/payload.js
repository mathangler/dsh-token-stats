/**
 * dsh-token-stats — wire payload builder.
 *
 * Turns per-session rows and deleted-session aggregates into the model list and
 * per-day arrays the browser consumes. Pure and transport-free.
 *
 * @module dsh-token-stats/payload
 */
import { toCount, UNKNOWN_MODEL_KEY, OTHER_MODEL_KEY } from './fold.js';

/** Beyond this many models the tail is folded into one "other" slice. */
export const MAX_MODELS = 8;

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
export function* dayMaps(cache, graves) {
  for (const entry of cache.values()) yield entry.days;
  if (graves !== undefined && graves !== null && graves.days !== null && typeof graves.days === 'object') yield graves.days;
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
