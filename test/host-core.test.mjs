/**
 * Core-layer tests: the token fold, the payload builder, the incremental scan,
 * and a cross-check of the whole thing against the platform's own deriver on
 * whatever real session logs this machine happens to have.
 *
 * @module dsh-token-stats/test/host-core
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createHandlers,
  createFolder,
  foldSession,
  buildPayload,
  metricValue,
  markerOf,
  localDayKey,
  readCachedUsage,
  lifecycleIdentity,
  createEventHub,
  defaultCachePath,
  toCount,
  OTHER_MODEL_KEY,
  UNKNOWN_MODEL_KEY,
} from '../lib/host-core.js';
import { decodeSessionLog, turnsOf } from './decode-session.mjs';

const usage = (input, output, cacheRead, cacheWrite) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadTokens: cacheRead,
  cacheWriteTokens: cacheWrite,
});

/** One durable assistant message carrying usage plus its route. */
const assistant = (time, turn, step, provider, model, buckets) => ({
  type: 'assistant/message',
  time,
  data: {
    turn,
    step,
    usage: buckets,
    message: { source: { kind: 'model', provider, model } },
  },
});

/** A durable assistant settlement whose usage lives only in its raw stream. */
const attempt = (time, turn, step, buckets, finished) => ({
  type: 'assistant/attempt',
  time,
  data: {
    turn,
    step,
    stream: [
      { type: 'chunk', chunk: { type: 'usage', usage: buckets } },
      ...(finished === true ? [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }] : []),
    ],
  },
});

/** A fixed local-time day for a UTC millisecond stamp, so tests are timezone-proof. */
const DAY = '2026-09-10';

test('one assistant message becomes one day × model bucket set', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1789000000000, data: { turn: 1 } },
    { type: 'step/start', time: 1789000000000, data: { step: 1 } },
    assistant(1789000000000, 1, 1, 'prov', 'mod', usage(10, 4, 1, 0)),
    { type: 'turn/end', time: 1789000000001, data: { turn: 1 } },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [10, 4, 1, 0]);
  assert.equal(folded.samples, 1);
  assert.equal(folded.unpriced, 0);
});

/**
 * Daily efficiency counters, folded from the same pass as the tokens.
 *
 * The platform's `sessionStats` unit is whole-log, so this is the only way a *daily*
 * per-turn figure can exist. The rules the panel promises: a turn counts on the day it
 * started, steps count on the day they landed, model time is one step's start to its
 * message, and tool time is one call to its result.
 */
test('a fold counts turns, steps and wall time on their days', () => {
  const at = 1789000000000;
  const folded = foldSession([
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    assistant(at + 1000, 1, 1, 'prov', 'mod', usage(10, 4, 0, 0)),
    { type: 'tool/call', time: at + 1500, data: { callId: 'c1', name: 'bash' } },
    { type: 'tool/result', time: at + 3500, data: { callId: 'c1' } },
    { type: 'step/end', time: at + 4000, data: { turn: 1, step: 1 } },
    { type: 'turn/end', time: at + 4000, data: { turn: 1 } },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.stats[DAY], { turns: 1, steps: 1, toolMs: 2000, llmMs: 1000, open: 0 });
});

/**
 * A folder fed in slices answers exactly like one pass over the whole log, and finishing
 * it twice gives the same answer: a live session is finished after every scan, so the
 * turn counts must be rebuilt from the accumulated state, never added twice.
 */
test('a folder fed in slices matches one pass, and finishing twice is stable', () => {
  const at = 1789000000000;
  const events = [
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    assistant(at + 1000, 1, 1, 'prov', 'mod', usage(10, 4, 0, 0)),
    { type: 'tool/call', time: at + 1100, data: { callId: 'c1' } },
    { type: 'tool/result', time: at + 2100, data: { callId: 'c1' } },
    { type: 'step/end', time: at + 2200, data: { turn: 1, step: 1 } },
    { type: 'turn/end', time: at + 2200, data: { turn: 1 } },
  ];
  const onePass = foldSession(events, { dayKey: () => DAY });
  const folder = createFolder({ dayKey: () => DAY });
  folder.add(events.slice(0, 3));
  folder.add(events.slice(3));
  const sliced = folder.finish(undefined);
  assert.deepEqual(sliced, onePass, 'two slices equal one pass');
  assert.deepEqual(folder.finish(undefined), onePass, 'finishing again double counts nothing');
});

/**
 * The result event names its call one level down, inside the assembled message.
 *
 * Reading only the flat shape paired nothing and reported zero tool time on every day —
 * a silent zero, which is worse than a missing figure because it looks like an answer.
 */
test('a tool result is paired through the message source', () => {
  const at = 1789000000000;
  const folded = foldSession([
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    { type: 'tool/call', time: at, data: { turn: 1, step: 1, callId: 'call_00_abc|uuid', name: 'glob' } },
    {
      type: 'tool/result',
      time: at + 2500,
      data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'call_00_abc|uuid' } }, toolCallId: 'call_00_abc|uuid' },
    },
    { type: 'step/end', time: at + 2600, data: { turn: 1, step: 1 } },
    { type: 'turn/end', time: at + 2600, data: { turn: 1 } },
  ], { dayKey: () => DAY });
  assert.equal(folded.stats[DAY].toolMs, 2500, 'the pair is matched through the nested id');
});

test('a turn still in flight is counted, and reported as open', () => {
  // Its tokens are already billed to today, so today's "per turn" runs high until it
  // ends. Saying how many turns are open is what lets the panel explain that instead of
  // quietly overstating the day.
  const at = 1789000000000;
  const folded = foldSession([
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    assistant(at + 500, 1, 1, 'prov', 'mod', usage(10, 4, 0, 0)),
    { type: 'step/end', time: at + 900, data: { turn: 1, step: 1 } },
  ], { dayKey: () => DAY });
  assert.equal(folded.stats[DAY].turns, 1, 'a turn that closed a step counts');
  assert.equal(folded.stats[DAY].open, 1, 'and it is flagged as still running');
});

test('a turn that crossed midnight counts where it started, its steps where they landed', () => {
  const at = 1789000000000;
  const dayKey = (time) => (time < at + 5000 ? 'd1' : 'd2');
  const folded = foldSession([
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    assistant(at + 1000, 1, 1, 'prov', 'mod', usage(10, 4, 0, 0)),
    { type: 'step/end', time: at + 6000, data: { turn: 1, step: 1 } },
    { type: 'turn/end', time: at + 6000, data: { turn: 1 } },
  ], { dayKey });
  assert.equal(folded.stats.d1.turns, 1, 'the turn belongs to the day it began');
  assert.equal(folded.stats.d1.steps, 0, 'but its step landed on the next day');
  assert.equal(folded.stats.d2.steps, 1);
  assert.equal(folded.stats.d1.llmMs, 1000, 'model time is attributed to the step it timed');
});

test('a step with no message costs steps but no model time', () => {
  const at = 1789000000000;
  const folded = foldSession([
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    { type: 'step/end', time: at + 3000, data: { turn: 1, step: 1 } },
    { type: 'turn/end', time: at + 3000, data: { turn: 1 } },
  ], { dayKey: () => DAY });
  assert.equal(folded.stats[DAY].steps, 1);
  assert.equal(folded.stats[DAY].llmMs, 0, 'a failed step produced no message to time');
});

test('the payload carries the counters, and only where they are known', () => {
  const at = 1789000000000;
  const folded = foldSession([
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    assistant(at + 1000, 1, 1, 'prov', 'mod', usage(10, 4, 0, 0)),
    { type: 'tool/call', time: at + 1100, data: { callId: 'c1' } },
    { type: 'tool/result', time: at + 2100, data: { callId: 'c1' } },
    { type: 'step/end', time: at + 2200, data: { turn: 1, step: 1 } },
    { type: 'turn/end', time: at + 2200, data: { turn: 1 } },
  ], { dayKey: () => DAY });
  const known = buildPayload(new Map([['s1', { version: 3, marker: 'm', days: folded.days, stats: folded.stats, placed: true }]]), new Map(), 16);
  assert.deepEqual(known.days.find((entry) => entry.d === DAY).s, { turns: 1, steps: 1, toolMs: 1000, llmMs: 1000, open: 0 });

  // A session whose split came from the platform total alone has tokens but no
  // counters; the day must say "unknown" rather than "zero", because the panel renders
  // those two differently.
  const unknown = buildPayload(new Map([['s1', { version: 3, marker: 'm', days: { [DAY]: { 'prov/mod': [1, 1, 0, 0] } }, placed: true }]]), new Map(), 16);
  assert.equal(unknown.days[0].s, undefined, 'an unread session reports no counters');
});

test('a rollup written before the counters existed is re-read, not trusted', async () => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const query = stubQuery([session]);
    // Shaped exactly like a 0.3.x rollup: the file is readable, the row's split is
    // placed, but there is no `stats` and therefore no turn counts anywhere.
    await writeFile(cachePath, JSON.stringify({
      version: 2,
      savedAt: Date.now(),
      sessions: { s1: { marker: 'stale', days: { [DAY]: { 'prov/m': [4, 2, 0, 0] } } } },
      aggregate: null,
    }));
    const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 0 });
    const payload = await settled(handlers);
    assert.deepEqual(query.reads, ['s1'], 'the log is read once to derive the counters');
    assert.ok(payload.days.some((entry) => entry.d === DAY && entry.s !== undefined), 'and the counters appear');
    handlers.stop();
    // The write is debounced and best-effort, so it is polled rather than assumed.
    let written = {};
    for (let i = 0; i < 80; i += 1) {
      written = JSON.parse(await readFile(cachePath, 'utf8'));
      if (written.version === 5 && written.sessions !== undefined && written.sessions.s1 !== undefined && written.sessions.s1.stats !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(written.version, 5, 'the rollup is rewritten at the current format version');
    assert.ok(written.sessions.s1.stats !== undefined, 'with its counters');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a later sample of the same attempt replaces the earlier one', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 3 } },
    { type: 'step/start', time: 1, data: { step: 2 } },
    assistant(1, 3, 2, 'prov', 'mod', usage(1, 1, 0, 0)),
    assistant(2, 3, 2, 'prov', 'mod', usage(90, 9, 3, 1)),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [90, 9, 3, 1], 'only the final sample of an attempt is billed');
});

test('a retry is billed as its own attempt', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    assistant(1, 1, 1, 'prov', 'mod', usage(5, 1, 0, 0)),
    { type: 'llm/retry-started', time: 2, data: { turn: 1, step: 1 } },
    assistant(2, 1, 1, 'prov', 'mod', usage(7, 2, 0, 0)),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [12, 3, 0, 0], 'llm/retry-started ends the replacement scope');
});

test('an assistant attempt without usage does not split its step', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    assistant(1, 1, 1, 'prov', 'mod', usage(5, 1, 0, 0)),
    { type: 'assistant/attempt', time: 2, data: { turn: 1, step: 1, stream: [] } },
    assistant(2, 1, 1, 'prov', 'mod', usage(7, 2, 0, 0)),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [7, 2, 0, 0], 'an empty attempt is not billed or a separator');
});

test('a billed assistant attempt without a message is counted under the latest route', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    assistant(1, 1, 1, 'prov', 'mod', usage(5, 1, 0, 0)),
    { type: 'step/end', time: 2, data: { turn: 1, step: 1 } },
    { type: 'step/start', time: 3, data: { step: 2 } },
    attempt(4, 1, 2, usage(7, 2, 3, 1), true),
    { type: 'step/end', time: 5, data: { turn: 1, step: 2 } },
    { type: 'turn/end', time: 5, data: { turn: 1 } },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [12, 3, 3, 1], 'the attempt-only step is real billed usage');
  assert.equal(folded.samples, 2);
  assert.equal(folded.unpriced, 0);
});

test('a billed assistant attempt with no known route goes to the unknown-model bucket', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    attempt(2, 1, 1, usage(8, 3, 4, 0), true),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY][UNKNOWN_MODEL_KEY], [8, 3, 4, 0]);
});

test('an unfinished attempt sample is replaced by the final message of the same attempt', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    attempt(2, 1, 1, usage(5, 1, 0, 0), false),
    assistant(3, 1, 1, 'prov', 'mod', usage(7, 2, 0, 0)),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [7, 2, 0, 0], 'only the final sample of the attempt remains');
  assert.equal(folded.samples, 1);
});

test('a finished billed attempt closes the slot so the next attempt adds', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    { type: 'request/header', time: 2, data: { header: { config: { provider: 'prov', model: 'mod' } } } },
    attempt(3, 1, 1, usage(5, 1, 0, 0), true),
    attempt(4, 1, 1, usage(7, 2, 0, 0), true),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [12, 3, 0, 0], 'a finished attempt is billed and closed');
});

test('message usage falls back to the last raw stream usage chunk', () => {
  const message = assistant(1, 1, 1, 'prov', 'mod', usage(1, 1, 0, 0));
  delete message.data.usage;
  message.data.stream = [
    { type: 'chunk', chunk: { type: 'usage', usage: usage(9, 4, 2, 0) } },
    { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } },
  ];
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    message,
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [9, 4, 2, 0]);
});

test('the same step number in a different turn does not collide', () => {
  const folded = foldSession([
    { type: 'turn/start', time: 1, data: { turn: 1 } },
    { type: 'step/start', time: 1, data: { step: 1 } },
    assistant(1, 1, 1, 'prov', 'mod', usage(5, 1, 0, 0)),
    { type: 'turn/end', time: 1, data: { turn: 1 } },
    { type: 'turn/start', time: 2, data: { turn: 2 } },
    { type: 'step/start', time: 2, data: { step: 1 } },
    assistant(2, 2, 1, 'prov', 'mod', usage(7, 2, 0, 0)),
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/mod'], [12, 3, 0, 0]);
});

test('messages with no usage are counted, not invented', () => {
  const folded = foldSession([
    { type: 'assistant/message', time: 1, data: { turn: 1, step: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' } } } },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days, {});
  assert.equal(folded.unpriced, 1);
});

test('a message with no model route lands in the unattributed slice', () => {
  const folded = foldSession([
    { type: 'assistant/message', time: 1, data: { turn: 1, step: 1, usage: usage(3, 1, 0, 0), message: { source: { kind: 'plugin', plugin: 'x' } } } },
    { type: 'assistant/message', time: 1, data: { turn: 1, step: 2, usage: usage(3, 1, 0, 0) } },
    { type: 'assistant/message', time: 1, data: { turn: 1, step: 3, usage: usage(3, 1, 0, 0), message: { source: { kind: 'model', provider: '', model: 'm' } } } },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY][UNKNOWN_MODEL_KEY], [9, 3, 0, 0]);
});

test('non-integer and negative counts are refused rather than summed', () => {
  assert.equal(toCount(5), 5);
  assert.equal(toCount(-1), 0);
  assert.equal(toCount(1.5), 0);
  assert.equal(toCount(Number.MAX_SAFE_INTEGER + 2), 0);
  assert.equal(toCount('12'), 0);
  assert.equal(toCount(undefined), 0);
  const folded = foldSession([
    { type: 'assistant/message', time: 1, data: { turn: 1, step: 1, usage: { inputTokens: -4, outputTokens: 2 }, message: { source: { kind: 'model', provider: 'p', model: 'm' } } } },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['p/m'], [0, 2, 0, 0]);
});

test('the day comes from the event timestamp in local time', () => {
  const stamp = new Date(2026, 8, 10, 23, 30, 0).getTime();
  const folded = foldSession([
    { type: 'assistant/message', time: stamp, data: { turn: 1, step: 1, usage: usage(1, 1, 0, 0), message: { source: { kind: 'model', provider: 'p', model: 'm' } } } },
  ]);
  assert.deepEqual(Object.keys(folded.days), ['2026-09-10']);
  assert.equal(localDayKey(stamp), '2026-09-10');
});

test('metricValue sums the buckets the panel offers', () => {
  const buckets = [10, 2, 5, 1];
  assert.equal(metricValue(buckets, 'all'), 18, 'the provider total counts every bucket');
  assert.equal(metricValue(buckets, 'total'), 12);
  assert.equal(metricValue(buckets, 'input'), 10);
  assert.equal(metricValue(buckets, 'output'), 2);
  assert.equal(metricValue(buckets, 'cacheRead'), 5);
  assert.equal(metricValue(buckets, 'cacheWrite'), 1);
  assert.equal(metricValue(buckets, 'nonsense'), 12, 'an unknown metric falls back to total');
});

test('a closed session is freshness-checked from metadata without parsing its log', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  let parses = 0;
  const list = query.listEvents;
  query.listEvents = async (id) => { parses += 1; return list(id); };
  const stats = [];
  const persistence = {
    stat: async (id) => { stats.push(id); return { header: { id }, revision: 'rev-1', eventCount: 4, sizeBytes: 512 }; },
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, sessionPersistence: persistence, cachePath: null, aggregateTtlMs: 60000 });
  const first = await settled(handlers);
  assert.deepEqual(first.models[0].buckets, [4, 2, 0, 0]);
  assert.equal(stats.length, 1, 'the cheap metadata path must be consulted');
  assert.equal(parses, 0, 'a closed session must not be parsed just to detect change');

  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.reused, 1);
  assert.equal(parses, 0, 'the second scan must stay off the parse path too');
});

test('a live session is still parsed so unflushed events are counted', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  let parses = 0;
  const list = query.listEvents;
  query.listEvents = async (id) => { parses += 1; return list(id); };
  const persistence = { stat: async (id) => ({ header: { id }, revision: 'rev-1', eventCount: 99, sizeBytes: 999 }) };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, sessionPersistence: persistence, cachePath: null, aggregateTtlMs: 60000 });
  await settled(handlers);
  assert.equal(parses, 1, 'a live session\u2019s file metadata can lag its in-memory events');
});

/**
 * The live session is the one log that changes between two scans, so it decides
 * what a refresh costs. Reading it through `readSession` deep-copies every event
 * and replays the log (~4.9s for the ~31MB session measured on this machine, on
 * the host's only thread); observing it is O(1) for the change marker and hands
 * the fold the same events without copying them.
 */
test('a live session is observed once instead of listed and then read', async () => {
  const query = incrementalQuery([{ header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  const first = await settled(handlers);
  assert.deepEqual(first.models[0].buckets, [4, 2, 0, 0]);
  assert.equal(query.counts.observations, 1, 'the live session is observed once per scan');
  assert.equal(query.counts.reads, 1, 'and its events are read through data.readEvents exactly once');
  assert.deepEqual(query.reads, [], 'observing replaces the whole-log read');
  assert.deepEqual(query.listings, [], 'and the one-record-per-event listing before it');
  assert.equal(query.counts.released, query.counts.observations, 'every observation is handed back');
});

test('a live session that has not grown is never materialized again', async () => {
  const session = { header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = incrementalQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  await settled(handlers);
  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.reused, 1);
  assert.equal(second.scope.read, 0);
  assert.equal(query.counts.reads, 1, 'the second scan must not read the log at all');
  assert.equal(query.counts.released, query.counts.observations, 'reusing still hands the observation back');
  assert.deepEqual(query.reads, []);
});

test('a grown live log replaces its own buckets through the observation', async () => {
  const session = { header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = incrementalQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  await settled(handlers);
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000001000, data: { step: 1 } },
    assistant(1789000001000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  const grown = await settled(handlers, { force: true });
  assert.equal(grown.scope.read, 1);
  assert.deepEqual(grown.models[0].buckets, [10, 5, 0, 0], 'the delta grows the previous fold');
  assert.equal(query.counts.reads, 2, 'a grown log is read once more');
  assert.deepEqual(query.calls[1], [4, null], 'only events after the last folded seq are read');
  assert.deepEqual(query.reads, [], 'still no whole-log read through readSession');
});

test('a live session that cannot be observed fails like any other unreadable log', async () => {
  const query = incrementalQuery([
    { header: { id: 'ok', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) },
    { header: { id: 'gone', isSeeded: false }, live: true, inheritedEventCount: 0, events: [] },
  ]);
  const observe = query.observeSession;
  query.observeSession = async (id) => {
    if (id === 'gone') throw new Error('session "' + id + '" not found');
    return observe(id);
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  const payload = await settled(handlers);
  assert.equal(payload.scope.failed, 1);
  assert.equal(payload.scope.failedSessions[0].id, 'gone');
  assert.equal(payload.scope.failedSessions[0].error, 'Error: session "gone" not found');
  assert.deepEqual(payload.models[0].buckets, [4, 2, 0, 0], 'one unobservable session must not lose the rest');
  assert.equal(query.counts.released, query.counts.observations);
});

test('an observation without data.readEvents falls back to readSession, never the deprecated events array', async () => {
  const session = { header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  let materialized = 0;
  let released = 0;
  query.observeSession = async () => ({
    source: 'live',
    header: session.header,
    inheritedEventCount: 0,
    cursor: session.events.length - 1,
    get events() { materialized += 1; return session.events; },
    [Symbol.dispose]() { released += 1; },
  });
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  const payload = await settled(handlers);
  assert.deepEqual(payload.models[0].buckets, [4, 2, 0, 0], 'the ordinary readSession path still counts the log');
  assert.equal(materialized, 0, 'the deprecated observation.events array must not be touched');
  assert.equal(released, 1, 'the unusable observation is released');
  assert.deepEqual(query.reads, ['s1'], 'the fallback is the whole-log readSession path');
  handlers.stop();
});

test('a press waits briefly for its own scan; a plain read never waits', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });

  // A host with nothing to serve yet used to block the request for the whole scan —
  // measured at 4014ms with a 4s listing and 9014ms with a 9s one, on exactly the
  // path a user hits when the durable copy is missing or unreadable. It now answers
  // "warming up" at once and lets the panel poll.
  const started = Date.now();
  const cold = await handlers.summary({});
  assert.ok(Date.now() - started < 50, 'the first answer must not wait for the scan');
  assert.equal(cold.warming, true, 'and it says it has no numbers yet');
  assert.equal(cold.stale, true, 'flagged stale so the client keeps asking');
  assert.deepEqual(cold.models, []);

  const ready = await settled(handlers);
  assert.equal(ready.warming, undefined, 'the follow-up carries the scan\u2019s output');
  assert.equal(ready.stale, false);
  assert.equal(ready.scanning, false);
  assert.deepEqual(ready.models[0].buckets, [4, 2, 0, 0]);

  // A press with an answer in hand waits for the scan it started, so the common case
  // is one round trip that returns finished numbers instead of a stale answer plus a
  // chain of polls (measured: 1.5-5s before this).
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000001000, data: { step: 1 } },
    assistant(1789000001000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  const forced = await handlers.refresh({});
  assert.deepEqual(forced.models[0].buckets, [10, 5, 0, 0], 'the press returns the scan\u2019s own output');
  assert.equal(forced.stale, false, 'so it is not reported stale: there is nothing left to poll for');
  assert.equal(forced.scanning, false);

  // The wait is bounded: a slow scan must not hold the request. With a 40ms budget and
  // a 300ms listing, the press answers in about the budget and says what is running.
  const slow = stubQuery([session]);
  slow.listSessions = () => new Promise((resolve) => setTimeout(() => resolve([{ header: session.header, live: false, persisted: true }]), 300));
  const patient = createHandlers({ get: () => undefined }, { sessionQuery: slow, cachePath: null, aggregateTtlMs: 60000, pressWaitMs: 40 });
  await settled(patient);
  // Quiesce first: a catch-up round may still be running, and this test is about the
  // scan the press itself starts.
  for (let i = 0; i < 200; i += 1) {
    const probe = await patient.summary({});
    if (probe.scanning === false) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pressStarted = Date.now();
  const early = await patient.refresh({});
  const pressMs = Date.now() - pressStarted;
  assert.ok(pressMs >= 35 && pressMs < 250, 'a press gives up waiting once its budget expires, saw ' + pressMs + 'ms');
  assert.equal(early.stale, true, 'and says the scan it asked for is still running');
  assert.equal(early.scanning, true);
  await settled(patient);
});

/**
 * The projection fast path.
 *
 * The harness already folds every session's provider-reported totals into a
 * `tokenUsage` projection and checkpoints them durably. Reading those back is a
 * Map lookup, where re-deriving the same numbers from the logs cost 11.1s for one
 * 12MB session — so this path is the reason a refresh is fast, and it must keep
 * working when the services are absent, stale, or shaped differently.
 */
test('cached platform totals are read without touching a log', () => {
  const header = { version: 4, id: 's1', createdAt: 1789000000000, cwd: 'C:/w', isSeeded: false };
  const asked = [];
  const projections = {
    getProjectionsFromCache: (given, keys, options) => {
      asked.push({ given, keys, options });
      return {
        asOfSeq: 17222,
        values: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 4, cacheReadTokens: 300, cacheWriteTokens: 1 } },
        meta: {},
      };
    },
  };

  const usage = readCachedUsage(projections, [header]);
  assert.deepEqual([...usage.keys()], ['s1']);
  assert.deepEqual(usage.get('s1').buckets, [10, 4, 300, 1], 'the platform\u2019s four buckets come back in the panel\u2019s order');
  assert.equal(usage.get('s1').seq, 17222, 'the row watermark travels with the value so a caller can judge staleness');
  assert.equal(asked[0].given, header, 'the listed header is passed straight to the public cache read');
  assert.deepEqual(asked[0].keys, ['tokenUsage']);
  assert.deepEqual(asked[0].options, { acceptLowerFormatVersion: true });
});

/**
 * 0.3.0 replaced the cache's record lookup with the registry's own zero-I/O read.
 *
 * The `tokenUsage` unit now declares a wire view, so the registry hands back the four
 * totals in their published shape instead of a storage row a caller has to interpret.
 * This path must work with no `sessionProjectionCache` at all — requiring that service
 * would silently disable the supported read on a harness that dropped it.
 */
test('the registry zero-I/O read answers the totals on its own', () => {
  const header = { version: 4, id: 's1', createdAt: 1789000000000, cwd: 'C:/w', isSeeded: false };
  const asked = [];
  const projections = {
    getProjectionsFromCache: (given, keys, options) => {
      asked.push({ given, keys, options });
      return {
        asOfSeq: 4242,
        values: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 4, cacheReadTokens: 300, cacheWriteTokens: 1 } },
        meta: {},
      };
    },
  };

  const usage = readCachedUsage(projections, [header]);
  assert.deepEqual([...usage.keys()], ['s1'], 'no cache service is needed for this read');
  assert.deepEqual(usage.get('s1').buckets, [10, 4, 300, 1]);
  assert.equal(usage.get('s1').seq, 4242, 'the row position travels as the change marker');
  assert.deepEqual(asked[0].keys, ['tokenUsage'], 'only the unit this module reads is selected');
  assert.deepEqual(asked[0].options, { acceptLowerFormatVersion: true }, 'a row from the previous format generation is still usable');
});

test('a forked session keeps its own usage instead of the inherited prefix', () => {
  // A seeded session's platform row folds the inherited fork prefix, so using it would
  // count a parent session's tokens a second time. The read is deliberately skipped and
  // the caller falls back to the log's own events — the accounting decision recorded in
  // the README, not an oversight.
  const header = { version: 4, id: 'fork', createdAt: 1789000000000, isSeeded: true };
  let calls = 0;
  const projections = {
    getProjectionsFromCache: () => {
      calls += 1;
      return { asOfSeq: 9, values: { tokenUsage: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 0 } }, meta: {} };
    },
  };
  assert.equal(readCachedUsage(projections, [header]).size, 0, 'a seeded session is not answered from its platform row');
  assert.equal(calls, 0, 'and the read is not even attempted');
});

/**
 * The panel only opens a stream when the host says it has one.
 *
 * A host without the projection change feed answers `push: false`, so the browser never
 * opens a connection that will never deliver anything (and never spins on reconnects).
 */
test('the payload advertises the push channel only when the host has one', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const without = createHandlers({ get: () => undefined }, { sessionQuery: stubQuery([session]), cachePath: null, aggregateTtlMs: 60_000 });
  assert.equal((await settled(without)).push, false, 'no feed, no stream');
  without.stop();

  const withFeed = createHandlers(
    { get: () => undefined },
    { sessionQuery: stubQuery([session]), cachePath: null, aggregateTtlMs: 60_000, push: () => true },
  );
  assert.equal((await settled(withFeed)).push, true, 'the panel is told the stream exists');
  withFeed.stop();
});

/**
 * The push channel. Each panel owns one long-lived response; closing either side must
 * release the socket and its heartbeat, and a broadcast must reach exactly the clients
 * that are still attached.
 */
test('the event hub streams frames and forgets closed panels', () => {
  const hub = createEventHub({ heartbeatMs: 60_000, retryMs: 1234 });
  const makeResponse = () => ({
    status: 0,
    headers: {},
    frames: [],
    ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    write(frame) { this.frames.push(frame); },
    end() { this.ended = true; },
  });
  const makeRequest = () => {
    const listeners = {};
    return { listeners, on: (event, listener) => { listeners[event] = listener; } };
  };

  const first = makeResponse();
  const firstRequest = makeRequest();
  hub.add(firstRequest, first);
  assert.equal(first.status, 200, 'a stream is opened with 200, not a body envelope');
  assert.match(first.headers['content-type'], /text\/event-stream/, 'and declares itself a stream');
  assert.equal(first.headers['cache-control'], 'no-store', 'a proxy must not cache it');
  assert.ok(first.frames[0].includes('retry: 1234'), 'the browser is told how long to wait before reconnecting');

  const second = makeResponse();
  hub.add(makeRequest(), second);
  assert.equal(hub.size(), 2);
  assert.equal(hub.broadcast(), 2);
  assert.ok(first.frames.some((frame) => frame.startsWith('event: changed')), 'an open panel is told about new numbers');
  assert.ok(second.frames.some((frame) => frame.startsWith('event: changed')));

  // Closing the request is how a panel that went away leaves: no socket, no timer, and
  // no further frames.
  firstRequest.listeners.close();
  assert.equal(hub.size(), 1);
  assert.equal(first.ended, true, 'the abandoned response is ended');
  hub.broadcast();
  const framesAfterClose = first.frames.length;
  hub.broadcast();
  assert.equal(first.frames.length, framesAfterClose, 'a closed panel receives nothing more');

  hub.close();
  assert.equal(hub.size(), 0);
  assert.equal(second.ended, true, 'unloading the plugin ends every stream');
});

test('the cached path degrades to nothing rather than failing a scan', () => {
  const header = { version: 4, id: 's1', createdAt: 1, isSeeded: false };
  // No services at all: an older composition simply has no fast path.
  assert.equal(readCachedUsage(undefined, [header]).size, 0);
  assert.equal(readCachedUsage(null, [header]).size, 0);
  // A service shaped differently, a throwing read, a missing value or a null
  // snapshot: every one of them means "fall back to the log".
  assert.equal(readCachedUsage({}, [header]).size, 0);
  assert.equal(readCachedUsage({ getProjectionsFromCache: () => { throw new Error('boom'); } }, [header]).size, 0);
  assert.equal(readCachedUsage({ getProjectionsFromCache: () => null }, [header]).size, 0);
  assert.equal(readCachedUsage({ getProjectionsFromCache: () => ({ asOfSeq: 1, values: {} }) }, [header]).size, 0);
  assert.equal(readCachedUsage({ getProjectionsFromCache: () => ({ asOfSeq: 1, values: { tokenUsage: {} } }) }, [header]).size, 0);
});

test('a cached total reconciles the fold, so the panel agrees with the platform', () => {
  // The log yields 6 input tokens; the platform says 10 (a retry it scoped
  // differently). The platform wins the total, and the shape of the folded data
  // survives the correction.
  const events = [
    { type: 'turn/start', time: 1789000000000, data: { turn: 1 } },
    { type: 'step/start', time: 1789000000000, data: { step: 1 } },
    assistant(1789000000000, 1, 1, 'prov', 'mod', usage(4, 2, 0, 0)),
    { type: 'turn/start', time: 1789000100000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000100000, data: { step: 1 } },
    assistant(1789000100000, 2, 1, 'prov', 'mod', usage(0, 0, 0, 0)),
  ];
  const folded = foldSession(events, { dayKey: () => DAY, total: { buckets: [10, 6, 0, 0], seq: 99 } });
  const total = totalOfDays(folded.days);
  assert.deepEqual(total, [10, 6, 0, 0], 'the session total is exactly what the platform reported');
  assert.deepEqual(folded.days[DAY]['prov/mod'], [10, 6, 0, 0], 'and it lands on the day and model that were folded');

  // With no platform total the fold is left exactly as it was.
  const plain = foldSession(events, { dayKey: () => DAY });
  assert.deepEqual(totalOfDays(plain.days), [4, 2, 0, 0]);
});

test('a cached total rescues a session whose log cannot be read', async () => {
  const session = { header: { id: 's1', isSeeded: false }, unreadable: true, inheritedEventCount: 0, events: [] };
  const query = stubQuery([session]);
  const projections = {
    getProjectionsFromCache: () => ({
      asOfSeq: 42,
      values: { tokenUsage: { uncachedInputTokens: 5, outputTokens: 3, cacheReadTokens: 700, cacheWriteTokens: 0 } },
      meta: {},
    }),
  };
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 0 },
  );
  const payload = await settled(handlers);
  // The query service refuses this log, but the platform can still account for
  // the session: its total is kept, parked on the session's creation day.
  assert.equal(payload.scope.failed, 0, 'a session the platform can account for is not a failure');
  assert.equal(payload.scope.cached, 1);
  assert.equal(totalOfWireDays(payload.days)[2], 700, 'the cached total is not lost');
  assert.equal(payload.models[payload.models.length - 1].key, UNKNOWN_MODEL_KEY, 'undated usage is attributed to no model');
});

/**
 * A scan that runs out of its budget parks a session on the platform's own total:
 * the total is exact, so nothing the panel shows is wrong, but the day/model
 * placement is a placeholder and MUST be revisited.
 *
 * An earlier fix recorded the parked placement as if it were a finished split, so
 * every later scan reported it as reused and the split was never derived at all. On
 * a real cold start that left the heatmap holding only the few days that happened
 * to be folded (measured: 8 days and 1 model instead of 15 and 9) with no path back.
 * The total was right the whole time, which is why it went unnoticed.
 */
test('a session parked on its platform total is re-visited, and its total is right meanwhile', async () => {
  const sessions = [
    { header: { id: 'big', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(1000, 200, 5000, 0), 1789000000000) },
    { header: { id: 'small', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 30, 0), 1789000000000) },
  ];
  const query = stubQuery(sessions);
  const totals = {
    big: { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 },
    small: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 },
  };
  const projections = {
    getProjectionsFromCache: (header) => (totals[header.id] === undefined
      ? undefined
      : { asOfSeq: 99, values: { tokenUsage: totals[header.id] }, meta: {} }),
  };

  // One decode per scan, so the first scan places one session and parks the other.
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000, maxDecodesPerScan: 1 },
  );
  const first = await settled(handlers);
  assert.equal(first.scope.read, 1, 'the decode budget admits one session');
  assert.equal(first.scope.deferred, 1, 'the other is parked on its platform total');
  // The totals are the platform's, so the lifetime figure is already exact.
  const parkedTotal = totalOfWireDays(first.days);
  assert.deepEqual(parkedTotal, [1010, 202, 5030, 0], 'a parked total is the platform total');

  // The parked session must be revisited, not treated as though its split were done.
  // That re-derivation is background maintenance now; the test waits for the round
  // that actually reads it rather than expecting the next foreground press to pay.
  const second = await waitForAggregate(handlers, (value) => value.scope.deferred === 0
    && value.scope.read === 1 && value.models.every((entry) => entry.key === 'prov/m'));
  assert.equal(second.scope.read, 1, 'the parked session is read by the maintenance round');
  assert.equal(second.scope.deferred, 0, 'and nothing is parked any more');
  assert.equal(second.scope.reused, 1, 'while the placed one carries over');
  assert.deepEqual(totalOfWireDays(second.days), parkedTotal, 'the total is exact throughout');
  assert.deepEqual(
    second.models.map((entry) => entry.key).sort(),
    ['prov/m'],
    'both sessions end up properly attributed, not parked under the unknown key',
  );
  assert.deepEqual(second.models[0].buckets, [1010, 202, 5030, 0]);

  // And with everything placed, a further scan reads nothing at all.
  const third = await settled(handlers, { force: true });
  assert.equal(third.scope.read, 0, 'a fully placed corpus costs no decodes');
  assert.equal(third.scope.reused, 2);
});

/**
 * A session that was placed, then deferred again, must not lose the tokens recorded
 * since its placement.
 *
 * The deferred path keeps the previous day placement — rightly, it is real history —
 * but it stamped the platform's *new* `seq` on it and kept `placed: true`. The entry
 * then claimed to be reconciled against the current platform row while its days were
 * one row behind, so the cheap exit trusted it on every later scan and the gap became
 * permanent. Measured on a real profile: seven sessions carried 21.3M tokens the panel
 * never showed, all with `cachedSeq` equal to the platform's `seq`.
 */
test('a second deferral keeps the tokens recorded since the last placement', async () => {
  const sessions = [
    { header: { id: 'small', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 30, 0), 1789000000000) },
    { header: { id: 'big', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(1000, 200, 5000, 0), 1789000000000) },
  ];
  const query = stubQuery(sessions);
  const totals = {
    small: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 },
    big: { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 },
  };
  let seq = 10;
  const projections = {
    getProjectionsFromCache: (header) => ({
      asOfSeq: seq,
      values: { tokenUsage: totals[header.id] },
      meta: {},
    }),
  };
  const handlers = createHandlers(
    { get: () => undefined },
    {
      sessionQuery: query, sessionProjections: projections,
      cachePath: null, aggregateTtlMs: 60_000, splitBudgetMs: 30,
    },
  );
  const first = await settled(handlers);
  assert.equal(first.scope.read, 2, 'the first scan places both sessions');
  assert.equal(first.scope.deferred, 0);

  // The platform records more usage for 'big', and both markers move. Reading 'small'
  // now costs more than the whole budget, so 'big' — which sorts after it by size — is
  // the one deferred.
  totals.big = { uncachedInputTokens: 3000, outputTokens: 900, cacheReadTokens: 9000, cacheWriteTokens: 0 };
  seq = 11;
  const bump = (session, usageTokens) => {
    session.events = session.events.concat([
      { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
      { type: 'step/start', time: 1789000001000, data: { step: 1 } },
      assistant(1789000001000, 2, 1, 'prov', 'm', usageTokens),
    ]);
  };
  bump(sessions[0], usage(0, 0, 0, 0));
  bump(sessions[1], usage(2000, 700, 4000, 0));
  const fastRead = query.readSession;
  query.readSession = async (id) => {
    if (id === 'small') await new Promise((resolve) => setTimeout(resolve, 60));
    return fastRead(id);
  };

  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.deferred, 2, 'both changed closed logs are background work');
  const expected = [3010, 902, 9030, 0];
  assert.deepEqual(totalOfWireDays(second.days), expected, 'the deferred session still contributes its current platform total');

  // Maintenance re-derives both parked deltas, one decode at a time under the explicit
  // 30ms budget, replacing the placeholders without double counting.
  const third = await waitForAggregate(handlers, (value) => value.scope.deferred === 0
    && value.models.every((entry) => entry.key === 'prov/m'));
  assert.equal(third.scope.deferred, 0);
  assert.deepEqual(totalOfWireDays(third.days), expected, 'the total stays exact across the recovery');
  query.readSession = fastRead;
});

test('the durable rollup is keyed on the log, not on the file that holds it', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    // A store that reports a stable event count and a byte size the rewriter
    // changes: compaction must not invalidate an unchanged log.
    let bytes = 1000;
    const query = stubQuery([session]);
    const persistence = {
      stat: async () => ({ header: session.header, eventCount: 4, sizeBytes: bytes }),
      open: async () => { throw new Error('not used'); },
      list: async () => [],
    };
    const first = createHandlers({ get: () => undefined }, { sessionQuery: query, sessionPersistence: persistence, cachePath, aggregateTtlMs: 0 });
    await settled(first);
    await flushed(cachePath, 's1');
    assert.deepEqual(query.reads, ['s1']);
    bytes = 900;
    const second = createHandlers({ get: () => undefined }, { sessionQuery: query, sessionPersistence: persistence, cachePath, aggregateTtlMs: 0 });
    // The rollup is restored before the scan runs, so `summary` answers from it at
    // once and the scan settles behind the response; `settled` asks the way the
    // panel does and hands back the scan's own output.
    const payload = await settled(second);
    assert.deepEqual(query.reads, ['s1'], 'a re-compressed but unchanged log must not be re-read');
    assert.equal(payload.scope.reused, 1, 'the session is answered from the rollup, not re-folded');
    assert.equal(payload.scope.read, 0);
    // Stop the handlers while they are in scope: they are declared inside this block,
    // and a queued catch-up round would otherwise write into the directory below.
    first.stop();
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

/**
 * The single most expensive thing a scan does is decode a log, and one cold decode
 * is longer than any time budget: measured, a 14MB log costs 1062ms to decode while
 * folding its 18151 events costs 10ms. A time budget therefore cannot bound a scan —
 * it is checked *before* a decode — so the count is capped directly.
 */
test('a scan pays for at most its decode budget, and the rest are derived by maintenance', async () => {
  const sessions = [1, 2, 3, 4].map((n) => ({
    header: { id: 's' + n, isSeeded: false },
    inheritedEventCount: 0,
    events: sessionEvents('m', usage(4 * n, 2 * n, 0, 0), 1789000000000 + n),
  }));
  const query = stubQuery(sessions);
  let opens = 0;
  const read = query.readSession;
  query.readSession = async (id) => { opens += 1; return read(id); };
  const handlers = createHandlers(
    { get: () => undefined },
    // Generous time and a generous split budget, so the decode cap is the only limit.
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000, maxDecodesPerScan: 1, splitBudgetMs: 60_000 },
  );

  const first = await settled(handlers);
  assert.equal(first.scope.read, 1, 'one decode per scan');
  assert.equal(first.scope.pending, 3, 'the rest wait for the next scan');
  assert.equal(opens, 1);

  // A later foreground press does not wait for the backlog; the maintenance rounds
  // derive it with the wider catch-up allowance.
  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.read, 0, 'the click does not wait behind closed-log decodes');
  assert.equal(second.scope.pending, 3, 'all three remain pending until maintenance resolves them');
  const final = await waitForAggregate(handlers, (value) => value.scope.deferred === 0 && value.scope.pending === 0);
  assert.equal(final.scope.pending, 0, 'maintenance resolves the remaining backlog');
  assert.equal(opens, 4, 'every session is decoded exactly once');
});

/**
 * A deleted session keeps contributing to a "lifetime" figure, and — the part that
 * ruled out merging the retained sessions into one archived total — a session that
 * comes back must not be counted twice.
 *
 * Production carried 186 entries against 29 live sessions, so merging looked
 * attractive: 157 entries re-walked per scan. But a merged total cannot be
 * un-merged, so a return would double-count it, and the entries are data rather than
 * work: nothing opens a log for a session the listing does not mention. This test is
 * the one that caught it.
 */
test('a deleted session keeps counting, and one that comes back is not double-counted', async () => {
  const session = { header: { id: 'gone', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 50, 0, 0), 1789000000000) };
  const sessions = [session];
  const query = {
    listSessions: async () => sessions.map((entry) => ({ header: entry.header, live: false, persisted: true })),
    listEvents: async () => session.events.map((event, index) => ({ seq: index, type: event.type, time: event.time })),
    readSession: async () => ({ session: session.header, inheritedEventCount: 0, events: session.events }),
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000 });
  const before = await settled(handlers);
  assert.deepEqual(before.models[0].buckets, [100, 50, 0, 0]);
  assert.deepEqual(before.days.map((d) => d.b), [[100, 50, 0, 0]]);

  // Gone from the listing: retained, still counted, and still costing nothing.
  sessions.length = 0;
  const missing = await settled(handlers, { force: true });
  assert.equal(missing.scope.retired, 1, 'the removed session must be reported as retained');
  assert.equal(missing.scope.read, 0, 'and must not cost a read');
  assert.deepEqual(missing.models[0].buckets, [100, 50, 0, 0], 'a lifetime total must not shrink');
  assert.deepEqual(missing.days.map((d) => d.b), [[100, 50, 0, 0]], 'nor the heatmap');
  assert.deepEqual(missing.range, before.range);

  // It comes back: the same usage, counted once, not twice.
  sessions.push(session);
  const returned = await settled(handlers, { force: true });
  assert.equal(returned.scope.retired, 0);
  assert.deepEqual(returned.models[0].buckets, [100, 50, 0, 0], 'a returning session must not be double-counted');
  assert.deepEqual(returned.days.map((d) => d.b), [[100, 50, 0, 0]]);
});

/**
 * The rollup version was bumped to 2, and discarding v1 would be a data loss rather
 * than a cache miss: v1 holds the per-day/per-model contribution of every session
 * ever seen, including the ones whose logs are already deleted, and nothing can
 * re-derive those. A "lifetime" total that shrinks is the one thing this module must
 * never do.
 */
test('the previous rollup version is read, not discarded, so the lifetime total survives', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    // A v1 file in the old shape, holding a session whose log no longer exists.
    await writeFile(cachePath, JSON.stringify({
      version: 1,
      // Deliberately ancient: a rollup is no longer discarded for being old, because
      // that discarded every session's split and forced a full cold re-derivation.
      savedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
      sessions: {
        deleted: { marker: 'sz:1', days: { '2026-01-02': { 'prov/old': [500, 100, 0, 0] } } },
      },
    }), 'utf8');

    const query = stubQuery([{ header: { id: 'live', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
    const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 60_000 });
    const payload = await settled(handlers, { force: true });

    // The deleted session's usage is still in the total, and still on its own day.
    const byKey = new Map(payload.models.map((entry) => [entry.key, entry.buckets]));
    assert.deepEqual(byKey.get('prov/old'), [500, 100, 0, 0], 'a v1 rollup must not lose its history');
    assert.deepEqual(byKey.get('prov/m'), [4, 2, 0, 0]);
    assert.equal(payload.range.first, '2026-01-02');
    assert.equal(payload.range.last, localDayKey(1789000000000));
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

/**
 * A listing that hangs must not hang the host — but it must not be reported as a
 * *fault* either.
 *
 * Everything this module reports is held in memory, so a listing that fails says
 * nothing about the numbers: it only means this round could not check which sessions
 * changed. Treating it as a failed scan turned a CPU-starved host into a red
 * "listing sessions timed out" error over figures that were perfectly good, which is
 * exactly what a user reported. It is a skipped round: the held numbers are
 * re-published with a note, and the round retries on its own.
 */
/**
 * A failed re-read must not shrink the lifetime figure.
 *
 * The log is still there and its usage was already folded once, so a read that fails
 * now says nothing about the session. Blanking the entry made the figure *drop* every
 * time a re-read failed — the one thing this module must never do — and it was found
 * because a test asserted the numbers survived a failure and they did not.
 */
test('a failed re-read keeps the last known contribution instead of dropping it', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 50, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000 });
  const good = await settled(handlers);
  assert.deepEqual(good.models[0].buckets, [100, 50, 0, 0]);
  assert.equal(good.scope.failed, 0);

  // The log grows, so it must be re-read — and that read fails.
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000001000, data: { step: 1 } },
    assistant(1789000001000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  query.readSession = async () => { throw new Error('read exploded'); };

  const after = await settled(handlers, { force: true });
  assert.equal(after.scope.failed, 1, 'the failure is reported');
  assert.equal(after.scope.failedSessions[0].id, 's1');
  assert.deepEqual(
    after.models[0].buckets,
    [100, 50, 0, 0],
    'the numbers this session was last known to contribute must survive the failure',
  );
  handlers.stop();
});

test('a listing that never settles skips the round instead of failing it', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000, listTimeoutMs: 30, degradedRetryMs: 500 },
  );
  await settled(handlers);
  // Now make the listing hang forever.
  query.listSessions = () => new Promise(() => {});
  const started = Date.now();
  const press = await handlers.refresh({});
  assert.ok(Date.now() - started < 200, 'the press itself must not wait');
  let after = press;
  for (let i = 0; i < 200 && after.scanning === true; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    after = await handlers.summary({});
  }
  assert.equal(after.scanning, false, 'the skipped round must stop claiming to be running');
  assert.equal(after.stale, true, 'but the answer stays stale while its automatic retry is queued');
  assert.equal(after.pending, true, 'and the queued retry is visible to the client');
  assert.equal(after.error, '', 'it is not a fault, so it is not shown as one');
  assert.match(after.warning, /timed out/, 'the skipped round says why');
  assert.deepEqual(after.models[0].buckets, [4, 2, 0, 0], 'with the held numbers still shown');
  // Nothing was retired by guesswork: with no listing there is no way to tell a
  // deleted session from an unlisted one, so the pass that would do it is skipped.
  assert.equal(after.scope.retired, 0);
  assert.equal(after.scope.sessions, 1, 'the session count falls back to what is held');
  handlers.stop();
});

test('a scan that cannot list its sessions keeps serving the last numbers', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000, degradedRetryMs: 500 },
  );
  await settled(handlers);
  // A listing that throws outright is treated the same way: transient until proven
  // otherwise, and never a reason to stop showing the numbers.
  query.listSessions = async () => { throw new Error('listing exploded'); };
  const press = await handlers.refresh({});
  let after = press;
  for (let i = 0; i < 200 && after.scanning === true; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    after = await handlers.summary({});
  }
  assert.equal(after.scanning, false);
  assert.equal(after.stale, true, 'the held numbers stay stale until the automatic retry lands');
  assert.equal(after.pending, true, 'and the retry is reported as queued');
  assert.equal(after.error, '', 'a transient listing failure is not a panel error');
  assert.match(after.warning, /listing exploded/);
  assert.deepEqual(after.models[0].buckets, [4, 2, 0, 0]);
  handlers.stop();
});

/**
 * Bounding a scan is not enough on its own.
 *
 * A scan leaves behind sessions it had no budget for, and those would then only be
 * picked up when something asked for a scan — which nothing does while the panel
 * sits open with an aggregate inside its TTL. Measured on a real cold start, the
 * panel stayed at 8 of 15 days and 1 of 9 models indefinitely. So a scan queues its
 * own continuation until the corpus is placed.
 */
test('a scan that leaves work behind queues the next round by itself', async () => {
  const sessions = [1, 2, 3].map((n) => ({
    header: { id: 's' + n, isSeeded: false, version: 4, createdAt: 1789000000000 + n },
    inheritedEventCount: 0,
    events: sessionEvents('m', usage(4 * n, 2 * n, 0, 0), 1789000000000 + n * 1000),
  }));
  const totals = {};
  for (const session of sessions) {
    const buckets = session.events.find((e) => e.type === 'assistant/message').data.usage;
    totals[session.header.id] = {
      uncachedInputTokens: buckets.inputTokens,
      outputTokens: buckets.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
  }
  const projections = {
    getProjectionsFromCache: (header) => (totals[header.id] === undefined
      ? undefined
      : { asOfSeq: 42, values: { tokenUsage: totals[header.id] }, meta: {} }),
  };
  const query = stubQuery(sessions);

  const handlers = createHandlers(
    { get: () => undefined },
    {
      sessionQuery: query, sessionProjections: projections,
      cachePath: null, aggregateTtlMs: 60_000, maxDecodesPerScan: 1, catchUpDelayMs: 1,
    },
  );

  // One press: the first round places one session and queues the rest.
  const first = await settled(handlers, { force: true });
  assert.equal(first.scope.read, 1, 'the decode budget admits one session in this round');
  assert.ok(first.scope.deferred > 0, 'and the rest are left behind');

  // Nothing else asks for a scan; the host finishes the work on its own.
  let final = first;
  for (let i = 0; i < 400; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    final = await handlers.summary({});
    const placed = final.models.every((entry) => entry.key !== UNKNOWN_MODEL_KEY);
    if ((final.scope.deferred ?? 0) === 0 && (final.scope.pending ?? 0) === 0 && placed) break;
  }
  assert.equal(final.scope.deferred, 0, 'the queued rounds place every session');
  assert.equal(final.scope.reused + final.scope.read, 3, 'and every session is accounted for');
  assert.deepEqual(
    final.models.map((entry) => entry.key).sort(),
    ['prov/m'],
    'every session ends up attributed, with no placeholder left',
  );
  handlers.stop();
});

test('a pushed live total reconciles a live session before the cache checkpoint catches up', async () => {
  const session = { header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = incrementalQuery([session]);
  // The persisted projection checkpoint is still at seq 3 with the old total,
  // while the real-time projection has already settled another assistant message.
  const staleCheckpoint = {
    asOfSeq: 3,
    values: { tokenUsage: { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  };
  const projections = { getProjectionsFromCache: () => staleCheckpoint };
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 600000 },
  );
  const first = await settled(handlers);
  assert.deepEqual(first.models[0].buckets, [4, 2, 0, 0]);
  const callsAfterFirst = query.calls.length;

  // The live log grows and the real-time projection reports the new total at seq 6.
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000100000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000100000, data: { step: 1 } },
    assistant(1789000100000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  assert.equal(
    handlers.noteUsage('s1', { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, 6),
    true,
    'a newer real-time total advances the revision',
  );
  // Out-of-order / unchanged totals from older events do not regress or rescan.
  assert.equal(
    handlers.noteUsage('s1', { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }, 3),
    false,
    'an older event is ignored',
  );

  // A plain summary (not force, TTL still fresh) notices the dirty revision, starts
  // the follow-up scan, and answers stale/pending so the client keeps checking.
  const dirty = await handlers.summary({});
  assert.equal(dirty.stale, true, 'the dirty revision makes the old aggregate stale');
  assert.equal(dirty.pending, true, 'and the queued follow-up is reported');
  let second = dirty;
  for (let i = 0; i < 400; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    second = await handlers.summary({});
    if (second.stale === false && second.pending === false) break;
  }
  assert.deepEqual(second.models[0].buckets, [10, 5, 0, 0], 'the live total is used instead of the stale checkpoint total');
  assert.equal(second.scope.read, 1, 'the changed live session was folded, not carried as unchanged');
  assert.ok(query.calls.slice(callsAfterFirst).some((call) => call[0] === 4), 'the delta read starts after the last folded event');
  const callsAfterSecond = query.calls.length;

  // Once reconciled, the stale checkpoint no longer causes another log read: the
  // recorded real-time total is the watermark the published split is stamped with.
  const again = await settled(handlers, { force: true });
  assert.deepEqual(again.models[0].buckets, [10, 5, 0, 0]);
  assert.equal(again.scope.read, 0, 'no re-fold while the applied live total is unchanged');
  assert.equal(query.calls.length, callsAfterSecond, 'the observation was not read again');
});

test('a change arriving during a scan stays pending and a follow-up scan lands it', async () => {
  const session = { header: { id: 's1', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = incrementalQuery([session]);
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 600000, pressWaitMs: 0 },
  );
  await settled(handlers);

  // Hold the next scan's listing after it started (so its revision snapshot is
  // fixed), then record two further settlements while it is in flight.
  let releaseList;
  let enteredList;
  const entered = new Promise((resolve) => { enteredList = resolve; });
  const held = new Promise((resolve) => { releaseList = resolve; });
  const listSessions = query.listSessions;
  let suspend = true;
  query.listSessions = async () => {
    const rows = await listSessions();
    if (suspend) {
      suspend = false;
      enteredList();
      await held;
    }
    return rows;
  };

  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000100000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000100000, data: { step: 1 } },
    assistant(1789000100000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  assert.equal(handlers.noteUsage('s1', { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, 6), true);
  await handlers.summary({});
  await entered;

  // A second change lands while that scan is held: the first scan's snapshot cannot
  // include it, so its completion must leave the aggregate marked stale/pending.
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000200000, data: { turn: 3 } },
    { type: 'step/start', time: 1789000200000, data: { step: 1 } },
    assistant(1789000200000, 3, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  assert.equal(handlers.noteUsage('s1', { uncachedInputTokens: 16, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 }, 9), true);
  releaseList();

  let sawIntermediate = false;
  let final = null;
  for (let i = 0; i < 600; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    const answer = await handlers.summary({});
    if (answer.pending === true || answer.stale === true) sawIntermediate = true;
    if (answer.stale === false && answer.pending === false && answer.models.length > 0
      && answer.models[0].buckets[0] === 16) {
      final = answer;
      break;
    }
  }
  assert.ok(sawIntermediate, 'the answer stayed stale/pending until the follow-up caught up');
  assert.ok(final !== null, 'the follow-up scan published the latest total');
  assert.deepEqual(final.models[0].buckets, [16, 8, 0, 0]);
  assert.equal(final.pending, false);
  handlers.stop();
});

test('each successful catch-up round broadcasts to open panels', async () => {
  const sessions = [1, 2, 3].map((n) => ({
    header: { id: 's' + n, isSeeded: false, version: 4, createdAt: 1789000000000 + n },
    inheritedEventCount: 0,
    events: sessionEvents('m', usage(4 * n, 2 * n, 0, 0), 1789000000000 + n * 1000),
  }));
  const totals = {};
  for (const session of sessions) {
    const buckets = session.events.find((event) => event.type === 'assistant/message').data.usage;
    totals[session.header.id] = {
      uncachedInputTokens: buckets.inputTokens,
      outputTokens: buckets.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
  }
  const projections = {
    getProjectionsFromCache: (header) => (totals[header.id] === undefined
      ? undefined
      : { asOfSeq: 42, values: { tokenUsage: totals[header.id] }, meta: {} }),
  };
  let published = 0;
  const handlers = createHandlers(
    { get: () => undefined },
    {
      sessionQuery: stubQuery(sessions), sessionProjections: projections,
      cachePath: null, aggregateTtlMs: 60_000,
      maxDecodesPerScan: 1, catchUpDelayMs: 1, onPublished: () => { published += 1; },
    },
  );
  const first = await settled(handlers, { force: true });
  assert.ok(first.scope.deferred > 0);
  let final = first;
  for (let i = 0; i < 400; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    final = await handlers.summary({});
    if ((final.scope.deferred ?? 0) === 0 && (final.scope.pending ?? 0) === 0) break;
  }
  assert.equal(final.scope.deferred, 0);
  assert.ok(published >= 3, 'the initial scan and every catch-up round notified listeners, saw ' + published);
  handlers.stop();
});

test('a session log is opened once per scan, not twice', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  let opens = 0;
  const persistence = {
    // `stat` is the cheap change-marker path and must not open a handle.
    stat: async () => ({ header: session.header, revision: 'rev-1', sizeBytes: 100 }),
    open: async () => {
      opens += 1;
      return {
        inheritedEventCount: 0,
        read: async () => ({ events: session.events }),
        close: async () => {},
      };
    },
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, sessionPersistence: persistence, cachePath: null, aggregateTtlMs: 60_000 });
  const payload = await settled(handlers);
  assert.equal(payload.scope.read, 1);
  // One decode per session: fetching the inherited cut used to open the same log a
  // second time, which is a second full zstd decode on a cold memo.
  assert.equal(opens, 1, 'the log is opened once, for both its events and its inherited cut');
});

/**
 * The sticky-stale failure, which is what "the refresh fails" turned out to be.
 *
 * A rejected background scan used to be swallowed while `stale` was recomputed from
 * the request, so it stayed true and the panel polled for ~120s over a scan that had
 * already died. Whatever the cause, the round must end: no claim of work in flight, no
 * permanent staleness, and the last numbers still served.
 */
test('a scan that fails stops reporting itself instead of spinning forever', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000, degradedRetryMs: 5 });
  await settled(handlers);
  // Force a real re-read (the marker must move), and make that read fail.
  query.listSessions = async () => [{ header: { id: 's1', isSeeded: false }, live: false, persisted: true }];
  query.listEvents = async () => [{ seq: 0 }, { seq: 1 }];
  query.readSession = async () => { throw new Error('read exploded'); };
  const forced = await handlers.refresh({});
  // The press waits for its own scan, so by the time it answers the failure has often
  // already been reported. Either signal is honest: work still running, or an answer
  // that is this scan's own output. What must never happen is a silently stale answer
  // presented as a fresh one, which is what this test is about.
  assert.ok(
    forced.scanning === true || forced.scope.failed === 1 || forced.error !== '',
    'the press reports its scan, its contained failure, or its hard failure',
  );
  let after = await handlers.summary({});
  for (let i = 0; i < 50 && after.scanning === true; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    after = await handlers.summary({});
  }
  assert.equal(after.scanning, false, 'a failed scan must stop claiming to be running');
  assert.equal(after.stale, false, 'and the previous numbers are the best answer there is');
  // The read failure is contained to its session: named, counted, and the round still
  // produced an answer rather than dying.
  assert.equal(after.scope.failed, 1, 'the unreadable session is reported, not swallowed');
  assert.equal(after.scope.failedSessions[0].id, 's1');
  assert.equal(after.scope.failedSessions[0].error, 'Error: read exploded');
  assert.deepEqual(after.models[0].buckets, [4, 2, 0, 0]);
  handlers.stop();
});

/**
 * The requirement, stated exactly: keep every day of history, including for sessions
 * that have since been deleted, stored per day.
 *
 * The day dimension is the one thing that cannot be recovered later — a deleted
 * session's log is gone, so if its usage was never attributed to the days it happened
 * on, no later scan can put it there. So a deleted session's entry must survive with
 * its own per-day, per-model detail intact, and there must be no window or age that
 * discards it. Merging removed sessions into one lumped total is exactly what would
 * lose this: a merged total has no day to sit on.
 */
test('a deleted session keeps its usage on the exact days it happened, however old', async () => {
  const live = 1789000000000;                    // 2026-09-23
  const week = live - 7 * 86400000;              // a week earlier
  const year = live - 400 * 86400000;            // more than a year earlier
  const sessions = [
    { header: { id: 'gone-recent', isSeeded: false, createdAt: week }, inheritedEventCount: 0, events: sessionEvents('recent/m', usage(100, 50, 0, 0), week) },
    { header: { id: 'gone-ancient', isSeeded: false, createdAt: year }, inheritedEventCount: 0, events: sessionEvents('ancient/m', usage(7, 3, 0, 0), year) },
    { header: { id: 'alive', isSeeded: false, createdAt: live }, inheritedEventCount: 0, events: sessionEvents('live/m', usage(4, 2, 0, 0), live) },
  ];
  const query = {
    listSessions: async () => sessions.map((entry) => ({ header: entry.header, live: false, persisted: true })),
    listEvents: async (id) => (sessions.find((s) => s.header.id === id)?.events ?? []).map((event, index) => ({ seq: index, type: event.type, time: event.time })),
    readSession: async (id) => {
      const entry = sessions.find((s) => s.header.id === id);
      return { session: entry.header, inheritedEventCount: 0, events: entry.events };
    },
  };
  // A generous decode budget so one round places all three: this test is about what is
  // *kept*, not about how the budget spreads work out. (The budget's own interaction
  // with retention is covered separately — a session deleted before its split was ever
  // derived genuinely has no days, which is why a first-seen session is folded at once.)
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000, maxDecodesPerScan: 20 },
  );
  const before = await settled(handlers, { force: true });
  assert.equal(before.scope.pending, 0, 'every session is placed before any of them is deleted');
  assert.equal(before.scope.failed, 0);

  // Two of the three are deleted. Nothing can re-derive what they contributed.
  sessions.splice(0, 2);
  const after = await settled(handlers, { force: true });
  assert.equal(after.scope.retired, 2, 'both removed sessions are kept, not dropped');

  const byDay = new Map(after.days.map((day) => [day.d, day.b]));
  assert.deepEqual(byDay.get(localDayKey(week)), [100, 50, 0, 0], 'a deleted session still sits on its own day');
  assert.deepEqual(
    byDay.get(localDayKey(year)),
    [7, 3, 0, 0],
    'and a day over a year old is kept too — there is no window and no expiry',
  );
  assert.deepEqual(byDay.get(localDayKey(live)), [4, 2, 0, 0], 'the surviving session is unaffected');

  const models = new Map(after.models.map((model) => [model.key, model.buckets]));
  assert.deepEqual(models.get('prov/recent/m'), [100, 50, 0, 0], 'and its model attribution survives, per day');
  assert.deepEqual(models.get('prov/ancient/m'), [7, 3, 0, 0]);
  handlers.stop();
});

/**
 * A session that appears *now* must be placed *now*, whatever the budget says.
 *
 * The day dimension cannot be recovered: once a log is gone nothing can say which days
 * its tokens were spent on. So a budget that parks a newly appeared session can lose
 * that session's days permanently if it is deleted before the next round reaches it.
 * A new session is also the cheapest case to fold, since its log is still tiny.
 */
test('a session created while the host is running is folded whatever the budget says', async () => {
  const big = { header: { id: 'big', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 10, 0, 0), 1789000000000) };
  const sessions = [big];
  const query = {
    listSessions: async () => sessions.map((entry) => ({ header: entry.header, live: false, persisted: true })),
    listEvents: async (id) => (sessions.find((s) => s.header.id === id)?.events ?? []).map((event, index) => ({ seq: index, type: event.type, time: event.time })),
    readSession: async (id) => {
      const entry = sessions.find((s) => s.header.id === id);
      return { session: entry.header, inheritedEventCount: 0, events: entry.events };
    },
  };
  // A budget of zero decodes: on a cold scan nothing is placed, which is the point.
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000, maxDecodesPerScan: 0 },
  );
  const cold = await settled(handlers);
  assert.equal(cold.scope.read, 0, 'the budget is respected on a cold scan');
  assert.equal(cold.scope.eager, 0, 'and nothing is exempt while the corpus is still unknown');

  // A new session appears while the host is running. It must be placed immediately.
  sessions.push({ header: { id: 'fresh', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('fresh/m', usage(5, 1, 0, 0), 1789000100000) });
  const after = await settled(handlers, { force: true });
  assert.equal(after.scope.eager, 1, 'the newly seen session is folded without regard to the budget');
  assert.equal(after.scope.read, 1);
  assert.deepEqual(
    after.models.find((model) => model.key === 'prov/fresh/m').buckets,
    [5, 1, 0, 0],
    'so its days exist from the moment it appears, and survive it being deleted',
  );
  handlers.stop();
});


/**
 * A session whose log cannot be read is still counted from the public cache view.
 *
 * The registry returns `tokenUsage` through its wire view; no storage row is parsed.
 * Without the cached total, such a session would contribute nothing at all even though
 * the platform can still account for it — the one failure a lifetime figure must not have.
 */
test('a session whose log cannot be read is still counted from the public cache', async () => {
  const header = { id: 's1', isSeeded: false, version: 5, createdAt: 1789000000000 };
  const query = stubQuery([{ header, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  // No marker available, so the log is unreachable and only the row can answer.
  query.listEvents = async () => { throw new Error('log unreadable'); };
  const projections = {
    getProjectionsFromCache: (given, keys, options) => {
      assert.equal(given, header, 'the session header is the public cache lookup');
      assert.deepEqual(keys, ['tokenUsage']);
      assert.deepEqual(options, { acceptLowerFormatVersion: true });
      return {
        asOfSeq: 42,
        values: { tokenUsage: { uncachedInputTokens: 700, outputTokens: 70, cacheReadTokens: 7000, cacheWriteTokens: 0 } },
        meta: {},
      };
    },
  };
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000 },
  );
  const payload = await settled(handlers);
  assert.deepEqual(
    payload.models.find((model) => model.key === UNKNOWN_MODEL_KEY)?.buckets,
    [700, 70, 7000, 0],
    'the platform total is accounted for rather than dropped',
  );
  assert.equal(payload.scope.failed, 0, 'and the session is not reported as a failure either');
  handlers.stop();
});

test('sessions removed from the listing keep counting unless retention is off', async () => {
  const session = { header: { id: 'gone', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 50, 0, 0), 1789000000000) };
  const sessions = [session];
  const query = {
    listSessions: async () => sessions.map((entry) => ({ header: entry.header, live: false, persisted: true })),
    listEvents: async () => session.events.map((event, index) => ({ seq: index, type: event.type, time: event.time })),
    readSession: async () => ({ session: session.header, inheritedEventCount: 0, events: session.events }),
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  const before = await settled(handlers);
  assert.deepEqual(before.models[0].buckets, [100, 50, 0, 0]);
  assert.equal(before.scope.retired, 0);

  sessions.length = 0;
  const after = await settled(handlers, { force: true });
  assert.equal(after.scope.retired, 1, 'the removed session must be reported as retained');
  assert.deepEqual(after.models[0].buckets, [100, 50, 0, 0], 'a lifetime total must not shrink when history is cleaned up');

  const strict = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000, retainSessions: false });
  await settled(strict);
  const emptied = await settled(strict, { force: true });
  assert.equal(emptied.scope.retired, 0);
  assert.equal(emptied.models.length, 0, 'retainSessions:false must drop removed sessions');
});

test('markers change when a log grows', () => {
  assert.equal(markerOf([]), '0:-1');
  assert.equal(markerOf([{ seq: 0 }, { seq: 7 }]), '2:7');
  assert.notEqual(markerOf([{ seq: 7 }]), markerOf([{ seq: 7 }, { seq: 8 }]));
});

test('the payload ranks models and folds the tail into one slice', () => {
  const cache = new Map([
    ['s1', { marker: 'm', days: { '2026-09-09': { 'p/big': [100, 100, 0, 0], 'p/small': [1, 1, 0, 0] } } }],
    ['s2', { marker: 'm', days: { '2026-09-10': { 'p/big': [50, 10, 5, 1], 'p/tiny': [2, 2, 0, 0] } } }],
  ]);
  const payload = buildPayload(cache, new Map([['p/big', 'Big Model']]), 2);
  assert.equal(payload.models.length, 3, 'two kept models plus the folded tail');
  assert.equal(payload.models[0].key, 'p/big');
  assert.equal(payload.models[0].name, 'Big Model');
  assert.equal(payload.models[1].key, 'p/tiny', 'ranking uses input + output');
  assert.equal(payload.models[2].key, OTHER_MODEL_KEY);
  assert.deepEqual(payload.models[2].buckets, [1, 1, 0, 0], 'the folded tail must not lose its usage');
  assert.deepEqual(payload.range, { first: '2026-09-09', last: '2026-09-10' });
  assert.deepEqual(payload.days.map((day) => day.d), ['2026-09-09', '2026-09-10']);
  const first = payload.days[0];
  assert.deepEqual(first.b, [101, 101, 0, 0]);
  assert.deepEqual(first.m, [[0, 100, 100, 0, 0], [2, 1, 1, 0, 0]], 'day slices are index-ordered');
});

test('a model without a name falls back to its id', () => {
  const cache = new Map([['s1', { marker: 'm', days: { '2026-09-10': { 'prov/model-x': [1, 1, 0, 0] } } }]]);
  const payload = buildPayload(cache, new Map(), 8);
  assert.equal(payload.models[0].name, 'model-x');
  assert.equal(payload.models[0].provider, 'prov');
  assert.equal(payload.models[0].model, 'model-x');
});

/**
 * An archived session's usage is recovered from the store and the platform's row.
 *
 * Archiving removes a session from `listSessions` but not from the store or from the
 * projection cache, so a scan used to stop seeing it: its entry froze at the last fold
 * and everything the platform recorded afterwards was invisible for good. Measured on a
 * real profile: one archived session was 35.4M tokens short, and the total stayed wrong
 * no matter how many times the panel was refreshed.
 *
 * The recovery needs no log read: the store supplies the header the projection cache is
 * keyed by, the cache supplies the total, and the amount is parked so the panel counts it.
 */
test('usage recorded for an archived session is recovered from the store', async () => {
  const visible = { header: { id: 'live', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 30, 0), 1789000000000) };
  const archived = { header: { id: 'archived', isSeeded: false, version: 4, createdAt: 1788000000000 } };
  const query = stubQuery([visible]);
  const totals = {
    live: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 },
    archived: { uncachedInputTokens: 700, outputTokens: 70, cacheReadTokens: 35000, cacheWriteTokens: 0 },
  };
  const projections = {
    getProjectionsFromCache: (header) => ({ asOfSeq: 40, values: { tokenUsage: totals[header.id] }, meta: {} }),
  };
  // The store still holds the archived session; the listing does not.
  const persistence = { list: async () => [{ header: archived.header }, { header: visible.header }] };

  // The store is reached the way the plugin reaches it in production — through the
  // composition, not through a test option — because passing it as an option would
  // hide the one mistake this test exists to catch: a backfill that looks for the
  // service in the option bag and therefore never runs inside the real plugin.
  const ctx = {
    get: (name) => (name === 'sessionPersistence' ? persistence : undefined),
  };
  const handlers = createHandlers(
    ctx,
    { sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000 },
  );
  const first = await settled(handlers);
  assert.equal(first.scope.archived, 1, 'the archived session is recovered from the store');
  assert.deepEqual(totalOfWireDays(first.days), [710, 72, 35030, 0], 'and its usage is counted, not dropped');
  const parked = first.models.find((entry) => entry.key === UNKNOWN_MODEL_KEY);
  assert.ok(parked !== undefined, 'a split that cannot be derived is parked, not guessed');
  assert.deepEqual(parked.buckets, [700, 70, 35000, 0], 'the archived amount is parked under the unknown model');
  const modelTotal = first.models.reduce((acc, entry) => acc.map((value, i) => value + entry.buckets[i]), [0, 0, 0, 0]);
  assert.deepEqual(modelTotal, [710, 72, 35030, 0], 'the per-model view adds up to the same total');

  // Recovery is idempotent: the next scan must not add it twice.
  const second = await settled(handlers, { force: true });
  assert.deepEqual(totalOfWireDays(second.days), [710, 72, 35030, 0], 'a later scan does not double count it');
});

test('a flush-named hidden session is recovered from the scan listing without per-id stat', async () => {
  const visible = { header: { id: 'visible', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 30, 0), 1789000000000) };
  const archived = { header: { id: 'archived', isSeeded: false, version: 4, createdAt: 1788000000000 } };
  const totals = {
    visible: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 },
    archived: { uncachedInputTokens: 700, outputTokens: 70, cacheReadTokens: 35000, cacheWriteTokens: 0 },
  };
  const projections = {
    getProjectionsFromCache: (header) => ({ asOfSeq: 40, values: { tokenUsage: totals[header.id] }, meta: {} }),
  };
  let lists = 0;
  let archivedPresent = false;
  const stats = [];
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => {
      lists += 1;
      return archivedPresent
        ? [{ header: visible.header, revision: 'rev-visible' }, { header: archived.header, revision: 'rev-archived' }]
        : [{ header: visible.header, revision: 'rev-visible' }];
    },
    stat: async (id) => {
      stats.push(id);
      if (id === archived.header.id) return { header: archived.header };
      if (id === visible.header.id) return { header: visible.header };
      return undefined;
    },
  };
  const handlers = createHandlers(
    { get: (name) => (name === 'sessionPersistence' ? persistence : undefined) },
    { sessionQuery: stubQuery([visible]), sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000 },
  );
  const first = await settled(handlers);
  assert.equal(first.scope.archived, 0);
  assert.equal(lists, 1);
  archivedPresent = true;
  assert.equal(handlers.noteDurableChange(['archived']), true, 'the flush notification schedules a scan');
  const second = await settled(handlers, { force: true });
  assert.equal(lists, 2, 'each scan lists the store once; that listing also answers the flush-named id');
  assert.deepEqual(stats, [], 'no per-id stat is needed while the scan already holds the full store listing');
  assert.equal(second.scope.archived, 1, 'its archived usage is recovered from the platform cache');
  assert.deepEqual(totalOfWireDays(second.days), [710, 72, 35030, 0]);
  handlers.stop();
});

test('an archived legacy entry is re-derived under the current fold without losing its total', async () => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const header = { id: 'archived', isSeeded: false, version: 4, createdAt: 1788000000000 };
    const events = sessionEvents('m', usage(7, 2, 3, 1), 1788000000000);
    const totals = {
      archived: { uncachedInputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 },
    };
    const projections = {
      getProjectionsFromCache: (given) => ({ asOfSeq: 40, values: { tokenUsage: totals[given.id] }, meta: {} }),
    };
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      sessions: {
        archived: {
          marker: 'old:1',
          days: { [DAY]: { 'prov/m': [1, 1, 0, 0] } },
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 0, open: 0 } },
          placed: true,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    let opens = 0;
    let reads = 0;
    const persistence = {
      persistenceId: '["jsonl","C:/store"]',
      list: async () => [{ header }],
      open: async (id) => {
        if (id !== 'archived') throw new Error('not found');
        opens += 1;
        return {
          inheritedEventCount: 0,
          read: async () => { reads += 1; return { events }; },
          close: async () => {},
        };
      },
    };
    const query = {
      listSessions: async () => [],
      listEvents: async () => [],
      readSession: async () => { throw new Error('handle path was unavailable'); },
    };
    const published = [];
    const handlers = createHandlers(
      { get: (name) => (name === 'sessionPersistence' ? persistence : undefined) },
      {
        sessionQuery: query, sessionProjections: projections, cachePath, aggregateTtlMs: 0,
        maintenanceDelayMs: 1, catchUpDelayMs: 1,
        onPublished: (value) => { published.push(value); },
      },
    );
    const foreground = await settled(handlers);
    assert.equal(foreground.scope.archivedRead, 0, 'the foreground pass returns without waiting for archive logs');
    assert.equal(foreground.foregroundPending, false);
    assert.equal(foreground.maintenancePending, true);
    const first = await waitForAggregate(handlers, (value) => value.models.some((entry) => entry.key === 'prov/m'
      && entry.buckets.length === 4 && entry.buckets[0] === 7 && entry.buckets[1] === 2));
    assert.equal(opens, 1, 'the archived log is opened once');
    assert.equal(reads, 1);
    assert.equal(foreground.scope.archived, 1, 'the cached total is recovered during the foreground scan');
    assert.equal(first.scope.archivedRead, 1, 'the archived split is derived from its own log');
    assert.equal(first.scope.archivedPending, 0);
    assert.equal(first.scope.pending, 0);
    assert.deepEqual(totalOfWireDays(first.days), [7, 2, 3, 1]);
    const model = first.models.find((entry) => entry.key === 'prov/m');
    assert.deepEqual(model.buckets, [7, 2, 3, 1], 'the exact per-model buckets replace the old approximation');
    let written = {};
    for (let i = 0; i < 100; i += 1) {
      written = JSON.parse(await readFile(cachePath, 'utf8'));
      if (written.sessions.archived.fold === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(written.sessions.archived.fold, 2, 'the re-derived archived entry carries its own fold proof');
    assert.equal(written.sessions.archived.marker, 'old:1');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('archived re-derivation reports pending through the fast cap and resumes after the rest window', async () => {
  const ids = ['a1', 'a2', 'a3'];
  const headers = new Map(ids.map((id, index) => [id, { id, isSeeded: false, version: 4, createdAt: 1788000000000 + index }]));
  const totals = new Map(ids.map((id, index) => [id, {
    uncachedInputTokens: 10 + index, outputTokens: 2 + index, cacheReadTokens: 3, cacheWriteTokens: 0,
  }]));
  const projections = {
    getProjectionsFromCache: (header) => ({ asOfSeq: 40 + ids.indexOf(header.id), values: { tokenUsage: totals.get(header.id) }, meta: {} }),
  };
  const reads = [];
  const query = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async (id) => {
      reads.push(id);
      const index = ids.indexOf(id);
      return {
        session: headers.get(id),
        inheritedEventCount: 0,
        events: sessionEvents('m', usage(10 + index, 2 + index, 3, 0), 1788000000000 + index),
      };
    },
  };
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => ids.map((id) => ({ header: headers.get(id) })),
  };
  const published = [];
  const handlers = createHandlers(
    { get: (name) => (name === 'sessionPersistence' ? persistence : undefined) },
    {
      sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000,
      maxDecodesPerScan: 1, catchUpDelayMs: 100, maintenanceDelayMs: 100, catchUpMaxRounds: 1, catchUpRestDelayMs: 450,
      onPublished: (value) => { published.push(value); },
    },
  );
  const waitPublished = async (count) => {
    for (let i = 0; i < 400 && published.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(published.length >= count, 'expected round ' + count + ' to publish');
  };
  await handlers.summary({});
  await waitPublished(1);
  assert.equal(published[0].scope.archivedRead, 0, 'the first publication is the foreground answer');
  assert.equal(published[0].scope.foregroundPending, 0);
  assert.equal(published[0].scope.maintenancePending, 3, 'all archived work is maintenance, not foreground');
  const duringFast = await handlers.summary({});
  assert.equal(duringFast.foregroundPending, false, 'a click no longer waits for archived work');
  assert.equal(duringFast.maintenancePending, true);
  assert.equal(duringFast.stale, true, 'legacy aggregate freshness still reports queued work');
  assert.equal(duringFast.pending, true);
  await waitPublished(2);
  assert.equal(published[1].scope.archivedRead, 1, 'the first maintenance round derives one archived log');
  assert.equal(published[1].scope.archivedPending, 2);
  const duringRest = await handlers.summary({});
  assert.equal(duringRest.stale, true, 'legacy aggregate freshness stays stale across the rest window');
  assert.equal(duringRest.pending, true, 'and legacy pending remains true while the slow timer is armed');
  assert.equal(duringRest.foregroundPending, false, 'but foreground refresh is complete');
  assert.equal(duringRest.maintenancePending, true, 'and the remaining work is reported as maintenance');
  assert.equal(duringRest.scanning, false, 'resting does not claim a scan is running');
  await waitPublished(3);
  assert.equal(published[2].scope.archivedRead, 1, 'the slow continuation resumes after resting');
  assert.equal(published[2].scope.archivedPending, 1);
  await waitPublished(4);
  assert.equal(published[3].scope.archivedRead, 1, 'the final archived log is derived');
  assert.equal(published[3].scope.archivedPending, 0);
  assert.equal(published[3].scope.maintenancePending, 0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const final = await handlers.summary({});
  assert.equal(final.stale, false);
  assert.equal(final.pending, false, 'the slow continuation clears pending once the backlog is finished');
  assert.equal(final.maintenancePending, false);
  assert.equal(final.foregroundPending, false);
  assert.equal(final.scanning, false);
  assert.deepEqual(reads.map((id) => ids.indexOf(id)).sort(), [0, 1, 2], 'all three archived logs were read once');
  handlers.stop();
});

test('an unreadable archived log is attempted once and does not keep catch-up alive', async () => {
  const header = { id: 'broken-archive', isSeeded: false, version: 4, createdAt: 1788000000000 };
  const total = { uncachedInputTokens: 700, outputTokens: 70, cacheReadTokens: 35000, cacheWriteTokens: 0 };
  const projections = {
    getProjectionsFromCache: () => ({ asOfSeq: 40, values: { tokenUsage: total }, meta: {} }),
  };
  let reads = 0;
  const query = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { reads += 1; throw new Error('archive log is corrupt'); },
  };
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => [{ header }],
  };
  const published = [];
  const handlers = createHandlers(
    { get: (name) => (name === 'sessionPersistence' ? persistence : undefined) },
    {
      sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000,
      maxDecodesPerScan: 1, catchUpDelayMs: 5, maintenanceDelayMs: 5, catchUpMaxRounds: 0, catchUpRestDelayMs: 20,
      onPublished: (value) => { published.push(value); },
    },
  );
  const foreground = await settled(handlers);
  assert.equal(foreground.scope.archivedFailed, 0, 'the foreground answer returns before maintenance attempts the archive');
  const first = await waitForAggregate(handlers, (value) => value.maintenancePending === false
    && published.some((entry) => entry.scope.archivedFailed === 1));
  assert.equal(reads, 1, 'the corrupt archived log is attempted once');
  assert.ok(published.some((value) => value.scope.archivedFailed === 1));
  assert.equal(first.scope.archivedRead, 0);
  assert.equal(first.scope.archivedPending, 0);
  assert.equal(first.scope.pending, 0);
  assert.equal(first.pending, false, 'a terminal archived failure does not leave a retry loop armed');
  assert.deepEqual(totalOfWireDays(first.days), [700, 70, 35000, 0], 'its platform total is still counted');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const second = await settled(handlers, { force: true });
  assert.equal(reads, 1, 'later scans do not retry the same terminal failure forever');
  assert.equal(second.scope.archivedFailed, 0, 'the failed entry stays remembered rather than re-queued');
  assert.equal(second.pending, false);
  handlers.stop();
});

test('a foreground press completes while a legacy listed session waits for background maintenance', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const legacy = { header: { id: 'legacy', isSeeded: false, version: 4, createdAt: 1788000000000 }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1788000000000) };
    const fresh = { header: { id: 'fresh', isSeeded: false, version: 4, createdAt: 1789000000000 }, inheritedEventCount: 0, events: sessionEvents('fresh', usage(30, 5, 0, 0), 1789000000000) };
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      sessions: {
        legacy: {
          marker: '4:3',
          days: { [DAY]: { 'prov/m': [4, 2, 0, 0] } },
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 0, open: 0 } },
          cachedBuckets: [4, 2, 0, 0],
          cachedSeq: 7,
          placed: true,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const totals = { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const projections = {
      getProjectionsFromCache: (header) => (header.id === 'legacy'
        ? { asOfSeq: 7, values: { tokenUsage: totals }, meta: {} }
        : undefined),
    };
    const query = stubQuery([legacy, fresh]);
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: query, sessionProjections: projections, cachePath, aggregateTtlMs: 0,
      maintenanceDelayMs: 10000, catchUpDelayMs: 10000,
    });
    const answer = await settled(handlers, { force: true });
    assert.deepEqual(query.reads, ['fresh'], 'the press reads only the foreground session, not the legacy re-derivation');
    assert.equal(answer.foregroundPending, false, 'the foreground answer is complete');
    assert.equal(answer.foregroundScanning, false);
    assert.equal(answer.maintenancePending, true, 'legacy re-derivation remains background maintenance');
    assert.equal(answer.scanning, false, 'no scan is claimed to be running');
    assert.equal(answer.scope.maintenancePending, 1);
    assert.deepEqual(answer.models.find((entry) => entry.key === 'prov/fresh').buckets, [30, 5, 0, 0], 'the fresh usage is published without waiting for the legacy entry');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('an explicit refresh during a maintenance rest cancels the rest and resumes upkeep promptly', async () => {
  const ids = ['b1', 'b2'];
  const headers = new Map(ids.map((id, index) => [id, { id, isSeeded: false, version: 4, createdAt: 1788000000000 + index }]));
  const totals = new Map(ids.map((id, index) => [id, {
    uncachedInputTokens: 10 + index, outputTokens: 2 + index, cacheReadTokens: 3, cacheWriteTokens: 0,
  }]));
  const projections = {
    getProjectionsFromCache: (header) => ({ asOfSeq: 40 + ids.indexOf(header.id), values: { tokenUsage: totals.get(header.id) }, meta: {} }),
  };
  const query = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async (id) => {
      const index = ids.indexOf(id);
      return {
        session: headers.get(id),
        inheritedEventCount: 0,
        events: sessionEvents('m', usage(10 + index, 2 + index, 3, 0), 1788000000000 + index),
      };
    },
  };
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => ids.map((id) => ({ header: headers.get(id) })),
  };
  const published = [];
  const handlers = createHandlers(
    { get: (name) => (name === 'sessionPersistence' ? persistence : undefined) },
    {
      sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000,
      maxDecodesPerScan: 1, catchUpDelayMs: 20, maintenanceDelayMs: 20, catchUpMaxRounds: 1, catchUpRestDelayMs: 1000,
      onPublished: (value) => { published.push({ value, at: Date.now() }); },
    },
  );
  const waitCount = async (count, timeoutMs) => {
    const until = Date.now() + timeoutMs;
    while (published.length < count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(published.length >= count, 'expected publication count ' + count);
  };
  await handlers.summary({});
  await waitCount(2, 1500);
  assert.equal(published[0].value.scope.foregroundPending, 0);
  assert.equal(published[0].value.scope.maintenancePending, 2);
  assert.equal(published[1].value.scope.archivedRead, 1, 'one maintenance round ran before the rest');
  assert.equal(published[1].value.scope.archivedPending, 1);
  assert.equal(published[1].value.scope.maintenancePending, 1);

  // The next automatic round is now in the 1000ms rest. A click must not wait for it.
  const clickAt = Date.now();
  const clicked = await handlers.refresh({});
  assert.equal(clicked.foregroundPending, false, 'the click foreground pass is complete');
  assert.equal(clicked.maintenancePending, true, 'background upkeep is still pending');
  await waitCount(4, 700);
  assert.equal(published[3].value.scope.archivedPending, 0, 'upkeep resumed and finished the last archive');
  assert.ok(published[3].at - clickAt < 700, 'the old 1000ms rest timer was cancelled and replaced by the normal cadence');
  handlers.stop();
});

test('a starved scan still guarantees one decode and hands the rest to maintenance', async () => {
  const session = (id, time) => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), time) });
  const query = stubQuery([session('first', 1789000000000), session('second', 1789000001000)]);
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000, splitBudgetMs: -1, maxDecodesPerScan: 2,
  });
  const answer = await settled(handlers);
  assert.deepEqual(query.reads, ['first'], 'one real decode happens even though every clock check is over budget');
  assert.equal(answer.scope.read, 1, 'the round is not a zero-read busy loop');
  assert.equal(answer.scope.foregroundPending, 0, 'the foreground pass is complete');
  assert.equal(answer.scope.maintenancePending, 1, 'the remaining second session is background work');
  assert.equal(answer.foregroundPending, false);
  assert.equal(answer.maintenancePending, true);
  handlers.stop();
});

/** A sessionQuery stub over an in-memory session table. */
function stubQuery(sessions) {
  const reads = [];
  const listings = [];
  return {
    reads,
    listings,
    listSessions: async () => sessions.map((session) => ({ header: session.header, live: session.live === true, persisted: true })),
    listEvents: async (id) => {
      listings.push(id);
      const session = sessions.find((entry) => entry.header.id === id);
      return session === undefined ? [] : session.events.map((event, index) => ({ sessionId: id, seq: index, type: event.type, time: event.time, surface: 'log' }));
    },
    readSession: async (id) => {
      reads.push(id);
      const session = sessions.find((entry) => entry.header.id === id);
      if (session === undefined) throw new Error('unknown session');
      if (session.unreadable === true) throw new Error('format generation not supported');
      return { session: session.header, inheritedEventCount: session.inheritedEventCount, events: session.events };
    },
  };
}

/**
 * Follow one rescan all the way to its own output.
 *
 * No entry point waits for a scan any more: both answer from what the host already
 * has, and tag that answer `stale` / `scanning` while a scan runs. Tests that want
 * the *scan's* numbers therefore have to ask the way the panel does — request the
 * scan, then keep asking until a new aggregate is published.
 *
 * Waiting on `generatedAt` rather than on the flags matters: `stale` is recomputed
 * from the request (an expired TTL keeps it true even with nothing running), so it
 * cannot distinguish "the scan I asked for has landed" from "the TTL is short".
 *
 * @param handlers - the handler map under test.
 * @param options - `{ force?: boolean }`: force the first request to rescan.
 * @returns the payload produced by the latest completed scan.
 */
async function settled(handlers, options = {}) {
  const first = await handlers.summary(options.force === true ? { force: true } : {});
  // Nothing was started, so this answer already is the current aggregate.
  if (first.warming !== true && first.scanning !== true) return first;
  let value = first;
  for (let i = 0; i < 400; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    value = await handlers.summary({});
    // The "warming up" placeholder carries no numbers, so it is never the answer.
    if (value.warming === true) continue;
    // The first request had nothing to serve, so any real aggregate is the scan's.
    if (first.warming === true) break;
    // Otherwise wait for a *new* aggregate: the one we were handed was the previous
    // scan's, and its `generatedAt` is how the two are told apart.
    if (value.generatedAt !== first.generatedAt) break;
  }
  // A scan publishes its aggregate *before* it writes the durable rollup, so a test
  // that hands that file to a second handler has to wait for the write: it is real
  // filesystem I/O, which needs more than a turn of the event loop. Callers that
  // care call `flushed` themselves.
  return value;
}

/**
 * Poll summary until the scheduler publishes an aggregate matching a predicate.
 * Background maintenance intentionally runs after the foreground click answer, so
 * tests about it must wait for its own SSE-visible publication instead of treating
 * the first foreground result as the final state.
 */
async function waitForAggregate(handlers, predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    last = await handlers.summary({});
    if (predicate(last)) return last;
  }
  throw new Error('aggregate did not reach the expected state: ' + JSON.stringify(last === null ? null : last.scope));
}

/**
 * Wait until a scan's durable write has landed on disk.
 *
 * `settled` stops as soon as the new aggregate is observable, which is before the
 * rollup is written — real filesystem I/O. A fixed sleep is flaky under load, so this
 * polls for the file to actually contain the session.
 *
 * @param cachePath - the rollup path to watch.
 * @param id - the session id the rollup must contain.
 */
async function flushed(cachePath, id) {
  const { readFile } = await import('node:fs/promises');
  for (let i = 0; i < 400; i += 1) {
    try {
      const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
      if (parsed.sessions !== null && parsed.sessions !== undefined && parsed.sessions[id] !== undefined) return;
    } catch (e) {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the rollup was never written for ' + id);
}

/**
 * Wait until the rollup on disk satisfies a predicate; returns the parsed document.
 * Unlike `flushed`, this can observe fields that change on a later save.
 */
async function waitForRollup(cachePath, predicate, timeoutMs = 4000) {
  const { readFile } = await import('node:fs/promises');
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = JSON.parse(await readFile(cachePath, 'utf8'));
      if (predicate(last)) return last;
    } catch (e) {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('the rollup did not reach the expected state: ' + JSON.stringify(last));
}

/**
 * Every press scans, and presses that overlap share one scan.
 *
 * The old rule reused a scan that had finished within the last 600ms. That made a
 * press a silent no-op — it returned `stale: false, scanning: false`, so the panel
 * showed no spinner, asked nothing, and the click looked broken; measured in a live
 * panel, the first of five presses changed nothing at all. Coalescing belongs to
 * overlapping presses, which `refresh` already does by returning the scan in flight.
 */
test('every press scans, and overlapping presses share one scan', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000 });

  const first = await settled(handlers, { force: true });
  assert.equal(query.reads.length, 1, 'the first press scans once');
  assert.equal(first.stale, false, 'and answers with its own scan');

  // Two presses without awaiting between them: the second must join the first rather
  // than start a second pass.
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000001000, data: { step: 1 } },
    assistant(1789000001000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  const before = query.reads.length;
  const [a, b] = await Promise.all([handlers.refresh({}), handlers.refresh({})]);
  assert.equal(query.reads.length - before, 1, 'a second press joins the scan already running, so the log is read once');
  assert.deepEqual(a.models[0].buckets, [10, 5, 0, 0], 'both presses see the scan');
  assert.deepEqual(b.models[0].buckets, [10, 5, 0, 0]);
  assert.equal(a.generatedAt, b.generatedAt, 'both answers are the same scan');
  assert.equal(a.scanning, false);
  assert.equal(b.scanning, false);

  // A press after it settled starts its own scan — it is never answered from the last
  // one, which is what used to swallow the click.
  const press = await handlers.refresh({});
  assert.equal(press.stale, false, 'a later press returns its own scan');
  assert.equal(query.reads.length, before + 1, 'and rescans the corpus it was asked about');
});

test('a press after a quiet period rescans instead of reusing the last scan', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000 },
  );
  await settled(handlers);
  assert.equal(query.reads.length, 1, 'the first press scans');
  // The press is never answered from the scan that just ran: it rescans, and because it
  // waits for that scan it returns the scan's own output rather than a stale copy.
  const listingsBefore = query.listings.length;
  const press = await handlers.refresh({});
  assert.equal(press.stale, false, 'a press returns its own scan, not the previous one');
  assert.equal(query.listings.length, listingsBefore + 1, 'and that scan did list the corpus again');
});

/**
 * A query stub whose live observations expose `data.readEvents`, the read face that
 * replaced the deprecated `events` array. `calls` records every (fromSeq) asked for.
 * `counts` tracks observations, reads through that face, and released handles.
 *
 * @param sessions - in-memory session table.
 * @returns the stub, with the read log in `calls` and counts in `counts`.
 */
function incrementalQuery(sessions) {
  const query = stubQuery(sessions);
  const calls = [];
  const counts = { observations: 0, reads: 0, released: 0 };
  query.calls = calls;
  query.counts = counts;
  query.observeSession = async (id) => {
    const session = sessions.find((entry) => entry.header.id === id);
    if (session === undefined) throw new Error('unknown session');
    const events = session.events;
    counts.observations += 1;
    const observation = {
      source: 'live',
      header: session.header,
      inheritedEventCount: session.inheritedEventCount,
      cursor: events.length === 0 ? -1 : events.length - 1,
      data: {
        readEvents: async (fromSeq, toSeqExclusive) => {
          counts.reads += 1;
          calls.push([fromSeq === undefined ? 0 : fromSeq, toSeqExclusive === undefined ? null : toSeqExclusive]);
          const start = fromSeq === undefined ? 0 : fromSeq;
          return events.slice(start, toSeqExclusive === undefined ? events.length : toSeqExclusive);
        },
      },
      [Symbol.dispose]() { counts.released += 1; },
    };
    // The deprecated array must not be touched on this path: reading it would both
    // break the deprecation contract and defeat the point of the incremental read.
    Object.defineProperty(observation, 'events', {
      get() { throw new Error('the deprecated events array was read'); },
    });
    return observation;
  };
  return query;
}

/**
 * A live session that takes one more step hands the folder only the new events, and the
 * totals still come out right.
 */
test('a live session folds only the events it has not seen yet', async () => {
  const at = 1789000000000;
  const events = [
    { type: 'turn/start', time: at, data: { turn: 1 } },
    { type: 'step/start', time: at, data: { step: 1 } },
    assistant(at + 1000, 1, 1, 'prov', 'mod', usage(10, 4, 0, 0)),
    { type: 'step/end', time: at + 1500, data: { turn: 1, step: 1 } },
  ];
  const session = { header: { id: 'live1', isSeeded: false }, inheritedEventCount: 0, events, live: true };
  const query = incrementalQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const first = await settled(handlers, { force: true });
  assert.deepEqual(query.calls[0], [0, null], 'the first read takes the whole own slice');
  assert.deepEqual(first.models[0].buckets, [10, 4, 0, 0]);
  assert.equal(first.days[0].s.turns, 1, 'the turn that closed step 1 counts');
  assert.equal(first.days[0].s.steps, 1);
  assert.equal(first.days[0].s.open, 1, 'and it is still running');

  events.push(
    { type: 'step/start', time: at + 2000, data: { step: 2 } },
    assistant(at + 3000, 1, 2, 'prov', 'mod', usage(5, 1, 0, 0)),
    { type: 'step/end', time: at + 3500, data: { turn: 1, step: 2 } },
    { type: 'turn/end', time: at + 3600, data: { turn: 1 } },
  );
  query.calls.length = 0;
  const second = await settled(handlers, { force: true });
  assert.deepEqual(query.calls, [[4, null]], 'only the new events after the last folded seq are read');
  assert.deepEqual(second.models[0].buckets, [15, 5, 0, 0], 'and the fold adds them to what it had');
  assert.equal(second.days[0].s.turns, 1, 'the turn is counted once it closed a step');
  assert.equal(second.days[0].s.steps, 2);
  assert.equal(second.days[0].s.open, 0, 'and it is closed now');
  handlers.stop();
});

/** Sum the wire payload's day rows into four buckets. */
function totalOfWireDays(days) {
  const total = [0, 0, 0, 0];
  for (const day of days) {
    for (let i = 0; i < 4; i += 1) total[i] += day.b[i];
  }
  return total;
}

/** Sum the efficiency counters carried by wire day rows. */
function totalStatsOfWireDays(days) {
  const total = { turns: 0, steps: 0, toolMs: 0, llmMs: 0, open: 0 };
  for (const day of days) {
    if (day.s === undefined) continue;
    for (const key of Object.keys(total)) total[key] += day.s[key] ?? 0;
  }
  return total;
}

/** Sum a day × model table, for assertions about session totals. */
function totalOfDays(days) {
  const total = [0, 0, 0, 0];
  for (const day of Object.keys(days)) {
    for (const model of Object.keys(days[day])) {
      const buckets = days[day][model];
      for (let i = 0; i < 4; i += 1) total[i] += buckets[i];
    }
  }
  return total;
}

/** Events for one billed step. */
function sessionEvents(model, buckets, time) {  return [
    { type: 'turn/start', time, data: { turn: 1 } },
    { type: 'step/start', time, data: { step: 1 } },
    assistant(time, 1, 1, 'prov', model, buckets),
    { type: 'turn/end', time: time + 1, data: { turn: 1 } },
  ];
}

test('a scan reads each session once and then reuses unchanged logs', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  const first = await settled(handlers);
  assert.deepEqual(query.reads, ['s1']);
  assert.equal(first.scope.read, 1);
  assert.equal(first.scope.reused, 0);
  assert.deepEqual(first.models[0].buckets, [4, 2, 0, 0]);

  const second = await settled(handlers, { force: true });
  assert.deepEqual(query.reads, ['s1'], 'an unchanged log must not be re-read');
  assert.equal(second.scope.reused, 1);
  assert.equal(second.scope.read, 0);
  assert.deepEqual(second.models[0].buckets, [4, 2, 0, 0], 'a reused rollup still answers the payload');
});

/**
 * The host has one thread, and folding a changed session is synchronous work on
 * it. A scan therefore has to hand the loop back between sessions, or a panel
 * request whose answer is already cached waits for the whole pass: measured
 * against the live host, summary calls issued during a rescan took 0.5–3.9s.
 */
test('a scan yields the loop between sessions', async () => {
  const sessions = [
    { header: { id: 'a', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) },
    { header: { id: 'b', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(6, 3, 0, 0), 1789000001000) },
  ];
  const query = stubQuery(sessions);
  const turned = { value: false, atRead: [] };
  // Queued before the scan, so it sits ahead of the scan's own yield in the
  // check phase. The fake queries below resolve on microtasks, and microtasks
  // never reach the check phase, so this stays false for the whole scan unless
  // the scan hands the loop back itself.
  setImmediate(() => { turned.value = true; });
  const original = query.readSession;
  query.readSession = async (id) => {
    turned.atRead.push(turned.value);
    return original(id);
  };

  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const payload = await settled(handlers);
  assert.equal(payload.scope.sessions, 2);
  assert.equal(turned.atRead.length, 2, 'both sessions must have been read');
  assert.deepEqual(turned.atRead, [true, true], 'every session must be folded only after a macrotask turn');
});

test('a grown log is re-read and replaces its own buckets', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  await settled(handlers);
  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000001000, data: { step: 1 } },
    assistant(1789000001000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);
  const grown = await settled(handlers, { force: true });
  assert.deepEqual(query.reads, ['s1', 's1']);
  assert.equal(grown.scope.read, 1);
  assert.deepEqual(grown.models[0].buckets, [10, 5, 0, 0], 'a replaced rollup must not double count');
});

test('a forked session does not re-count its inherited prefix', async () => {
  const inherited = sessionEvents('parent-model', usage(1000, 500, 0, 0), 1789000000000);
  const own = [
    { type: 'turn/start', time: 1789000002000, data: { turn: 5 } },
    { type: 'step/start', time: 1789000002000, data: { step: 1 } },
    assistant(1789000002000, 5, 1, 'prov', 'own-model', usage(7, 3, 0, 0)),
  ];
  const query = stubQuery([
    { header: { id: 'parent', isSeeded: false }, inheritedEventCount: 0, events: inherited },
    { header: { id: 'fork', isSeeded: true }, inheritedEventCount: inherited.length, events: inherited.concat(own) },
  ]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const payload = await settled(handlers);
  assert.equal(payload.scope.seeded, 1);
  assert.deepEqual(payload.models.map((entry) => entry.key).sort(), ['prov/own-model', 'prov/parent-model']);
  const byKey = new Map(payload.models.map((entry) => [entry.key, entry.buckets]));
  assert.deepEqual(byKey.get('prov/parent-model'), [1000, 500, 0, 0], 'the parent is counted once, not twice');
  assert.deepEqual(byKey.get('prov/own-model'), [7, 3, 0, 0]);
});

test('an unreadable session is skipped without failing the scan', async () => {
  const query = stubQuery([
    { header: { id: 'ok', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) },
    { header: { id: 'legacy', isSeeded: false }, unreadable: true, inheritedEventCount: 0, events: [] },
  ]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const payload = await settled(handlers);
  assert.equal(payload.scope.failed, 1);
  assert.equal(payload.scope.failedSessions.length, 1);
  assert.equal(payload.scope.failedSessions[0].id, 'legacy');
  assert.equal(payload.scope.failedSessions[0].error, 'Error: format generation not supported');
  assert.equal(payload.scope.sessions, 2);
  assert.deepEqual(payload.models[0].buckets, [4, 2, 0, 0], 'one bad session must not lose the good ones');
});

test('an unreadable session is not re-read on every scan', async () => {
  const query = stubQuery([{ header: { id: 'legacy', isSeeded: false }, unreadable: true, inheritedEventCount: 0, events: [] }]);
  let attempts = 0;
  const read = query.readSession;
  query.readSession = async (id) => { attempts += 1; return read(id); };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const first = await settled(handlers);
  assert.equal(first.scope.failed, 1);
  assert.equal(attempts, 1);

  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.failed, 1, 'the failure must keep being reported');
  assert.equal(second.scope.failedSessions[0].id, 'legacy');
  assert.equal(second.scope.failedSessions[0].error, 'Error: format generation not supported');
  assert.equal(attempts, 1, 'an unchanged unreadable log must not be re-read on every scan');
});

test('the aggregate is served from cache inside the TTL and refreshed past it', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60000 });
  const first = await settled(handlers);
  const second = await handlers.summary({});
  assert.equal(second.stale, false);
  assert.equal(second.warming, undefined);
  assert.equal(query.listings.length, 1, 'no second listing inside the TTL');
  assert.deepEqual(second.models, first.models, 'and the cached aggregate is what answers');
  // A press always rescans, even inside the TTL, and waits for the scan it started —
  // so it answers with that scan's result instead of the cached aggregate plus a poll.
  const forced = await handlers.refresh({});
  assert.equal(forced.stale, false, 'the press returns its own scan, so nothing is pending');
  assert.equal(forced.scanning, false);
  const done = await settled(handlers);
  assert.equal(query.listings.length, 2, 'refresh always rescans');
  assert.equal(done.stale, false);
  assert.equal(done.scanning, false);
});

test('a stale aggregate is answered at once and refreshed behind the response', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  // TTL 0 makes every later read stale.
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const cold = await settled(handlers);
  assert.equal(cold.warming, undefined, 'the first answer carries a scan\u2019s output');
  assert.deepEqual(cold.models[0].buckets, [4, 2, 0, 0]);

  session.events = session.events.concat([
    { type: 'turn/start', time: 1789000001000, data: { turn: 2 } },
    { type: 'step/start', time: 1789000001000, data: { step: 1 } },
    assistant(1789000001000, 2, 1, 'prov', 'm', usage(6, 3, 0, 0)),
  ]);

  const listingsBefore = query.listings.length;
  const started = Date.now();
  const stale = await handlers.summary({});
  const elapsed = Date.now() - started;
  // Regression: this call used to block on a full rescan, which re-reads the
  // live session's whole log — 1-2s on a real machine, paid on every panel open.
  assert.equal(stale.stale, true, 'an expired aggregate must be flagged, not silently waited on');
  assert.deepEqual(stale.models[0].buckets, [4, 2, 0, 0], 'the stale answer is the previous scan');
  assert.ok(elapsed < 50, 'the stale answer must not wait for the rescan, took ' + elapsed + 'ms');
  assert.equal(query.listings.length, listingsBefore, 'the rescan must run off the response path');

  for (let i = 0; i < 40 && query.reads.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const landed = await handlers.summary({});
  assert.deepEqual(landed.models[0].buckets, [10, 5, 0, 0], 'the background scan replaced the stale answer');
});

test('the persisted aggregate lets a cold host answer without scanning', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const first = createHandlers({ get: () => undefined }, { sessionQuery: stubQuery([session]), cachePath, aggregateTtlMs: 60000 });
    await settled(first);
    await flushed(cachePath, 's1');

    // A brand-new handler stands in for a restarted web process.
    const coldQuery = stubQuery([session]);
    const second = createHandlers({ get: () => undefined }, { sessionQuery: coldQuery, cachePath, aggregateTtlMs: 60000 });
    const restored = await second.summary({});
    assert.equal(restored.warming, undefined, 'the restored aggregate is served, not a placeholder');
    assert.equal(restored.stale, false, 'a restored aggregate is inside its TTL');
    assert.deepEqual(restored.models[0].buckets, [4, 2, 0, 0]);
    assert.deepEqual(coldQuery.reads, [], 'nothing had to be read to answer');
    assert.deepEqual(coldQuery.listings, [], 'not even a listing');
    first.stop();
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('concurrent callers share one scan', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000 });
  // Three panels opening at once: each is answered at once (none of them waits), and
  // they must all share the single scan that was started for them. The TTL is long
  // so that polling afterwards cannot start a second scan and confuse the count.
  const [a, b, c] = await Promise.all([handlers.summary({}), handlers.summary({}), handlers.summary({})]);
  assert.equal(a.warming, true);
  assert.equal(b.warming, true);
  assert.equal(c.warming, true);
  await settled(handlers);
  assert.equal(query.listings.length, 1, 'three panels opening at once must cost one scan');
});

test('a persistent rollup is written and reused across handler instances', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const first = createHandlers({ get: () => undefined }, { sessionQuery: stubQuery([session]), cachePath, aggregateTtlMs: 60000 });
    await settled(first);
    await flushed(cachePath, 's1');
    const secondQuery = stubQuery([session]);
    const second = createHandlers({ get: () => undefined }, { sessionQuery: secondQuery, cachePath, aggregateTtlMs: 60000 });
    // Force a scan: a plain summary now answers from the restored aggregate, so
    // only an explicit rescan proves the per-session rollup itself survived.
    const payload = await settled(second, { force: true });
    assert.deepEqual(secondQuery.reads, [], 'a warm rollup survives a handler restart');
    assert.equal(payload.scope.reused, 1);
    assert.deepEqual(payload.models[0].buckets, [4, 2, 0, 0]);
    first.stop();
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a rollup from the previous fold is re-derived once for assistant attempts', async () => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const query = stubQuery([session]);
    // Shaped like a 0.10.x rollup: same v5 container and matching marker, but its
    // split came from the old fold and therefore cannot be trusted as complete.
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      sessions: {
        s1: {
          marker: '4:3',
          days: { [DAY]: { 'prov/m': [1, 1, 0, 0] } },
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 1, open: 0 } },
          placed: true,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 0 });
    const payload = await settled(handlers);
    assert.deepEqual(query.reads, ['s1'], 'the old-fold split is read again despite a matching marker');
    assert.deepEqual(payload.models[0].buckets, [4, 2, 0, 0], 'the re-derived split replaces the stale one');
    let written = {};
    for (let i = 0; i < 100; i += 1) {
      written = JSON.parse(await readFile(cachePath, 'utf8'));
      if (written.fold === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(written.fold, 2, 'the rewrite records the accounting fold that produced it');
    assert.equal(written.sessions.s1.fold, 2, 'and every re-derived entry carries its own proof');
    assert.equal(written.version, 5, 'the compatible v5 container stays unchanged');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a partial fold catch-up does not promote untouched legacy entries on the next load', async () => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const legacyEntry = (bucket) => ({
      marker: '4:3',
      days: { [DAY]: { 'prov/m': [bucket, bucket, 0, 0] } },
      stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 1, open: 0 } },
      placed: true,
    });
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      sessions: { s1: legacyEntry(1), s2: legacyEntry(2) },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const session = (id) => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) });
    const firstQuery = stubQuery([session('s1'), session('s2')]);
    const first = createHandlers({ get: () => undefined }, {
      sessionQuery: firstQuery, cachePath, aggregateTtlMs: 0, maxDecodesPerScan: 1,
    });
    await settled(first);
    first.stop();
    assert.equal(firstQuery.reads.length, 1, 'the first round re-derives only one legacy entry');
    let partly = {};
    for (let i = 0; i < 100; i += 1) {
      partly = JSON.parse(await readFile(cachePath, 'utf8'));
      if (partly.sessions.s1.fold === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const promoted = Object.keys(partly.sessions).filter((id) => partly.sessions[id].fold === 2);
    assert.equal(promoted.length, 1, 'only the actually re-derived entry is marked current');
    const legacyId = promoted[0] === 's1' ? 's2' : 's1';

    const secondQuery = stubQuery([session('s1'), session('s2')]);
    const second = createHandlers({ get: () => undefined }, {
      sessionQuery: secondQuery, cachePath, aggregateTtlMs: 0, maxDecodesPerScan: 2,
      splitBudgetMs: 60_000,
    });
    await settled(second, { force: true });
    // The foreground press no longer reads closed backlog; the maintenance round does.
    await waitForAggregate(second, (value) => value.scope.deferred === 0 && value.scope.pending === 0);
    const done = await waitForRollup(cachePath, (parsed) => parsed.sessions.s1 !== undefined
      && parsed.sessions.s1.fold === 2 && parsed.sessions.s2 !== undefined && parsed.sessions.s2.fold === 2);
    second.stop();
    assert.deepEqual(secondQuery.reads, [legacyId], 'the untouched legacy entry is re-derived on the next load');
    assert.equal(done.sessions.s1.fold, 2);
    assert.equal(done.sessions.s2.fold, 2, 'after another round both entries are current');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a stable persistence identity makes revision the canonical durable marker', async () => {
  const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
  const query = stubQuery([session]);
  let revision = 'rev-1';
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    stat: async () => ({ header: session.header, revision, eventCount: 4, sizeBytes: 100 }),
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, sessionPersistence: persistence, cachePath: null, aggregateTtlMs: 60_000 });
  await settled(handlers);
  assert.deepEqual(query.reads, ['s1']);

  // eventCount and sizeBytes stay identical; only the cross-restart-comparable
  // revision moves. With a persistenceId the folder must notice that move.
  revision = 'rev-2';
  session.events = sessionEvents('m', usage(10, 6, 0, 0), 1789000000000);
  const second = await settled(handlers, { force: true });
  assert.deepEqual(query.reads, ['s1', 's1'], 'the stable revision drives change detection');
  assert.deepEqual(second.models[0].buckets, [10, 6, 0, 0]);
  assert.equal(second.scope.reused, 0);
  handlers.stop();
});

test('a revision without persistenceId is scoped to this backend instance', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const persistence = { stat: async () => ({ header: session.header, revision: 'instance-local-rev' }) };
    const firstQuery = stubQuery([session]);
    const handlers = createHandlers({ get: () => undefined }, { sessionQuery: firstQuery, sessionPersistence: persistence, cachePath, aggregateTtlMs: 0 });
    await settled(handlers);
    await flushed(cachePath, 's1');
    const written = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.ok(written.sessions.s1.marker.startsWith('rev@'), 'no plain revision marker survives without a stable identity');
    assert.ok(!written.sessions.s1.marker.startsWith('rev:'), 'a legacy bare rev marker is not emitted');
    handlers.stop();

    // A new backend object has its own revision namespace even in this process and
    // even if it happens to emit the same opaque revision string.
    const replacement = { stat: async () => ({ header: session.header, revision: 'instance-local-rev' }) };
    const secondQuery = stubQuery([session]);
    const second = createHandlers({ get: () => undefined }, { sessionQuery: secondQuery, sessionPersistence: replacement, cachePath, aggregateTtlMs: 0 });
    await settled(second, { force: true });
    assert.deepEqual(secondQuery.reads, ['s1'], 'a replaced no-identity backend does not reuse the old revision marker');
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('switching to a different persistence store re-derives instead of reusing its splits', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const header = { id: 's1', isSeeded: false };
    const sessionA = { header, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const storeA = {
      persistenceId: '["jsonl","C:/store-a"]',
      stat: async () => ({ header, revision: 'same-rev', eventCount: 4 }),
    };
    const first = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([sessionA]), sessionPersistence: storeA, cachePath, aggregateTtlMs: 0,
    });
    await settled(first);
    await flushed(cachePath, 's1');
    assert.equal(JSON.parse(await readFile(cachePath, 'utf8')).store, '["jsonl","C:/store-a"]');
    first.stop();

    // A different logical store may reuse ids and even the same revision token;
    // its logs are unrelated, so the previous store's split must not be carried in.
    const sessionB = { header, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 50, 0, 0), 1789000000000) };
    const queryB = stubQuery([sessionB]);
    const storeB = {
      persistenceId: '["jsonl","C:/store-b"]',
      stat: async () => ({ header, revision: 'same-rev', eventCount: 4 }),
    };
    const second = createHandlers({ get: () => undefined }, {
      sessionQuery: queryB, sessionPersistence: storeB, cachePath, aggregateTtlMs: 0,
    });
    const payload = await settled(second);
    assert.deepEqual(queryB.reads, ['s1'], 'the new store is read from its own log');
    assert.deepEqual(payload.models[0].buckets, [100, 50, 0, 0], 'the old store split is not reused');
    assert.equal(payload.scope.sessions, 1, 'and no old-store session rows leak into the new store');
    let written = {};
    for (let i = 0; i < 100; i += 1) {
      written = JSON.parse(await readFile(cachePath, 'utf8'));
      if (written.store === '["jsonl","C:/store-b"]') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(written.store, '["jsonl","C:/store-b"]', 'the rollup is rebound to the new store');
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a corrupt rollup is ignored rather than trusted', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    await writeFile(cachePath, '{ this is not json', 'utf8');
    const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
    const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 0 });
    const payload = await settled(handlers);
    assert.ok(query.reads.includes('s1'), 'a corrupt cache must fall back to a full read');
    assert.deepEqual(payload.models[0].buckets, [4, 2, 0, 0]);
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('model display names are resolved when the llm service is mounted', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const ctx = { get: (name) => (name === 'llm' ? { listModels: async (provider) => (provider === 'prov' ? [{ provider, id: 'm', name: 'Model M' }] : []) } : undefined) };
  const handlers = createHandlers(ctx, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const payload = await settled(handlers);
  assert.equal(payload.models[0].name, 'Model M');
});

test('a model catalog change invalidates cached names and marks the aggregate dirty', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  let calls = 0;
  let displayName = 'Model M';
  const ctx = {
    get: (name) => (name === 'llm'
      ? {
        listModels: async (provider) => {
          calls += 1;
          return provider === 'prov' ? [{ provider, id: 'm', name: displayName }] : [];
        },
      }
      : undefined),
  };
  // A long TTL proves the invalidation, not the TTL, is what refreshes the name.
  const handlers = createHandlers(ctx, { sessionQuery: query, cachePath: null, aggregateTtlMs: 600_000 });
  const first = await settled(handlers);
  assert.equal(first.models[0].name, 'Model M');
  assert.equal(calls, 1);

  displayName = 'Model M2';
  assert.equal(handlers.invalidateModelNames('prov'), true, 'a catalog change clears the cached names');
  assert.equal(handlers.invalidateModelNames('prov'), false, 'a second notification before the rebuild is a no-op');
  assert.equal(calls, 1, 'the invalidation itself does not call the provider');

  // A dirty-only summary starts the scan in the background and may answer from
  // the previous aggregate before the scan has even marked itself in flight, so
  // wait for the rebuilt label instead of trusting a single `summary()` answer.
  await handlers.summary({});
  let second = null;
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const value = await handlers.summary({});
    if (value.warming !== true && value.models[0].name === 'Model M2') { second = value; break; }
  }
  assert.ok(second !== null, 'the dirty aggregate is rescanned and published');
  assert.equal(second.models[0].name, 'Model M2', 'the next summary rebuilds the labels');
  assert.equal(calls, 2, 'names are resolved once more, without re-reading an unchanged session');
  assert.equal(query.reads.filter((id) => id === 's1').length, 1, 'the session log was not decoded again');
  handlers.stop();
});

test('a failing llm service degrades to raw model ids', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const ctx = { get: (name) => (name === 'llm' ? { listModels: async () => { throw new Error('provider is not mounted'); } } : undefined) };
  const handlers = createHandlers(ctx, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0 });
  const payload = await settled(handlers);
  assert.equal(payload.models[0].name, 'm');
});

/**
 * Names decorate the model rows; the numbers must not wait for them. A provider whose
 * `listModels` never answers would otherwise hold the scan open forever.
 */
test('a hanging llm lookup is abandoned and the raw model id is used', async () => {
  const query = stubQuery([{ header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) }]);
  const ctx = { get: (name) => (name === 'llm' ? { listModels: () => new Promise(() => {}) } : undefined) };
  const handlers = createHandlers(ctx, { sessionQuery: query, cachePath: null, aggregateTtlMs: 0, namesTimeoutMs: 60 });
  const started = Date.now();
  await handlers.summary({});
  // `settled` waits on setImmediate ticks; a timer-based timeout needs the event loop's
  // timer phase to pass, so this test polls on a real clock instead.
  let payload = null;
  for (let i = 0; i < 100 && payload === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const value = await handlers.summary({});
    if (value.warming !== true) payload = value;
  }
  assert.ok(payload !== null, 'the scan must finish rather than wait for the provider');
  assert.ok(Date.now() - started < 2000, 'and quickly');
  assert.equal(payload.models[0].name, 'm', 'the raw id is used until a name is known');
  handlers.stop();
});

/**
 * An unchanged rollup is not rewritten: the file keeps its `savedAt` across a scan that
 * changed nothing.
 */
test('a scan that changes nothing does not rewrite the rollup', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    const query = stubQuery([session]);
    const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 0 });
    await settled(handlers, { force: true });
    let first;
    for (let i = 0; i < 80; i += 1) {
      try { first = JSON.parse(await readFile(cachePath, 'utf8')); break; } catch (e) { await new Promise((r) => setTimeout(r, 25)); }
    }
    assert.ok(typeof first.savedAt === 'number', 'the first scan writes');
    // A second scan over the same, unchanged store.
    await new Promise((r) => setTimeout(r, 60));
    await settled(handlers, { force: true });
    await new Promise((r) => setTimeout(r, 80));
    const second = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(second.savedAt, first.savedAt, 'an unchanged snapshot skips the write');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a composition without sessionQuery fails with a business error', async () => {
  const handlers = createHandlers({ get: () => undefined }, { cachePath: null });
  await assert.rejects(() => handlers.summary({}), (error) => {
    assert.equal(error.code, 'token-stats/no-session-query');
    return true;
  });
});

/**
 * Locate the platform deriver shipped inside the installed DSH.
 *
 * The old `~/.dsh/profiles/node_modules/...` layout only described some local
 * compositions. Global/nvm installs keep `dsh-token-meter` under the DSH CLI's
 * own `node_modules`, so probe the documented env anchors and the usual
 * executable-relative layouts instead of hardcoding one machine's prefix.
 *
 * @param home - the user's home directory.
 * @returns the deriver module path, or undefined when no DSH install was found.
 */
function findTurnUsageDeriver(home) {
  const meter = join('node_modules', '@deepseek-ai', 'dsh-token-meter', 'lib', 'types', 'turn-usage.js');
  const dshNestedMeter = join('@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-token-meter', 'lib', 'types', 'turn-usage.js');
  const profileWeb = join(home, '.dsh', 'profiles', 'web');
  const execDir = dirname(process.execPath);
  const candidates = [
    process.env.DSH_TOKEN_METER_DERIVER,
    process.env.DSH_INSTALL_DIR === undefined ? undefined : join(process.env.DSH_INSTALL_DIR, meter),
    join(home, '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-token-meter', 'lib', 'types', 'turn-usage.js'),
    join(home, '.dsh', 'profiles', 'node_modules', dshNestedMeter),
    join(profileWeb, 'node_modules', dshNestedMeter),
    join(profileWeb, meter),
    join(execDir, 'node_modules', dshNestedMeter),
    join(execDir, meter),
    join(execDir, '..', 'lib', 'node_modules', dshNestedMeter),
    join(execDir, '..', 'lib', meter),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The load-bearing correctness test: on every real Turn that the platform's own
 * `deriveTurnTokenUsage()` can derive, the fold must reproduce all four buckets
 * exactly. The deriver is authoritative but incomplete (it returns undefined for
 * any turn containing a compaction), so it is a cross-check here rather than the
 * source of truth.
 */
test('the fold reproduces the platform deriver on every derivable real turn', async (t) => {
  const home = process.env.USERPROFILE || homedir();
  const sessionsDir = join(home, '.dsh', 'sessions');
  const deriver = findTurnUsageDeriver(home);
  if (!existsSync(sessionsDir)) return t.skip('no session logs on this machine');
  if (deriver === undefined) return t.skip('no installed dsh-token-meter deriver was found (set DSH_TOKEN_METER_DERIVER or DSH_INSTALL_DIR)');

  let deriveTurnTokenUsage;
  try {
    ({ deriveTurnTokenUsage } = await import(pathToFileURL(deriver).href));
  } catch (error) {
    return t.skip('the deriver could not be imported: ' + error.message);
  }

  const logs = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = statSync(path);
      if (info.isDirectory()) walk(path);
      else if (name.endsWith('.jsonl.zstd')) logs.push(path);
    }
  };
  walk(sessionsDir);
  if (logs.length === 0) return t.skip('no session logs on this machine');

  let turns = 0;
  let derivable = 0;
  let undefinedTurns = 0;
  let threw = 0;
  let totalChecked = 0;
  let totalExact = 0;
  const mismatches = [];

  for (const log of logs) {
    let decoded;
    try {
      decoded = decodeSessionLog(log);
    } catch (error) {
      continue;
    }
    for (const turn of turnsOf(decoded.events)) {
      turns += 1;
      let derived;
      try {
        derived = deriveTurnTokenUsage(turn);
      } catch (error) {
        threw += 1;
        continue;
      }
      if (derived === undefined) {
        undefinedTurns += 1;
        continue;
      }
      derivable += 1;
      const folded = foldSession(turn, { dayKey: () => DAY });
      let input = 0;
      let output = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      for (const day of Object.keys(folded.days)) {
        for (const key of Object.keys(folded.days[day])) {
          input += folded.days[day][key][0];
          output += folded.days[day][key][1];
          cacheRead += folded.days[day][key][2];
          cacheWrite += folded.days[day][key][3];
        }
      }
      const mismatch = input !== derived.uncachedInputTokens
        || output !== derived.outputTokens
        || (derived.cacheReadTokens !== undefined && cacheRead !== derived.cacheReadTokens)
        || (derived.cacheWriteTokens !== undefined && cacheWrite !== derived.cacheWriteTokens);
      if (mismatch && mismatches.length < 5) {
        mismatches.push({ log, folded: { input, output, cacheRead, cacheWrite }, derived });
      }
      // The provider's own total must equal the sum of the four buckets; this is
      // what makes the metric switch a truthful split of one number.
      if (typeof derived.totalTokens === 'number') {
        totalChecked += 1;
        if (input + output + cacheRead + cacheWrite === derived.totalTokens) totalExact += 1;
      }
    }
  }

  if (turns === 0) return t.skip('no completed turns in any local session log');
  if (derivable === 0) return t.skip('no derivable turns in any local session log');
  assert.equal(mismatches.length, 0, 'the fold disagreed with the deriver: ' + JSON.stringify(mismatches[0], null, 2));
  assert.ok(derivable > 0, 'the comparison loop must have executed at least one comparison');
  assert.equal(totalExact, totalChecked, 'provider totals must equal input + output + cacheRead + cacheWrite');
  t.diagnostic('turns=' + turns + ' derivable=' + derivable + ' undefined(compaction)=' + undefinedTurns + ' threw=' + threw + ' totalsExact=' + totalExact);
});

/**
 * Deleted sessions are merged into one aggregate only after the grace period and only
 * when a store listing said they are really gone. The numbers must not move; the
 * footnote count must not move; and a session restored from a backup must be taken
 * back out without being counted twice.
 */
test('a deleted session is merged after the grace period, and a restored one is taken back out', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const readRollup = async (predicate) => {
    let parsed = null;
    for (let i = 0; i < 80; i += 1) {
      try {
        parsed = JSON.parse(await readFile(cachePath, 'utf8'));
        if (predicate(parsed)) return parsed;
      } catch (e) { /* not written yet */ }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return parsed;
  };
  try {
    const kept = { header: { id: 'kept', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 0, 0), 1789000000000) };
    const gone = { header: { id: 'gone', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('o', usage(100, 50, 7, 3), 1789000000000) };
    const sessions = [kept, gone];
    let store = [kept.header, gone.header];
    const query = stubQuery(sessions);
    const persistence = { list: async () => store.map((header) => ({ header })) };
    const options = {
      sessionQuery: query,
      sessionPersistence: persistence,
      sessionProjections: {},
      cachePath,
      // A TTL of 0 would make every poll below start another scan, so polling for
      aggregateTtlMs: 60_000,
      deletedGraceMs: 40,
      // Re-list the store on every scan here; production does it every five minutes.
      backfillIntervalMs: 0,
    };
    const handlers = createHandlers({ get: () => undefined }, options);
    // settled trusts the very first answer when it is not marked scanning; a press can
    // land while the previous scan is only just settling. Poll for the new aggregate by
    // its generatedAt instead, which is what the panel itself follows.
    const scan = async (previous) => {
      // Let the previous scan finish settling before pressing again: a press that lands
      // in that gap joins the finished promise and is answered from the old aggregate.
      await new Promise((resolve) => setTimeout(resolve, 30));
      await handlers.summary({ force: true });
      for (let i = 0; i < 400; i += 1) {
        const value = await handlers.summary({});
        if (value.warming !== true && value.scanning !== true && (previous === undefined || value.generatedAt !== previous.generatedAt)) return value;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('scan did not land');
    };
    const original = await scan();
    assert.equal(original.scope.retired, 0);
    const originalDays = original.days;
    const originalModels = original.models;
    const originalStats = totalStatsOfWireDays(original.days);
    assert.deepEqual(totalOfWireDays(originalDays), [110, 52, 7, 3]);

    // Deleted: gone from the listing and from the store. The first scan only starts the
    // countdown, and the row stays exactly where it was.
    sessions.length = 0; sessions.push(kept); store = [kept.header];
    const first = await scan(original);
    assert.equal(first.scope.retired, 1, 'still reported as a retained session');
    assert.deepEqual(totalOfWireDays(first.days), [110, 52, 7, 3], 'a deleted session keeps counting');
    assert.deepEqual(first.days, originalDays, 'the heatmap did not move');
    const marked = await readRollup((parsed) => parsed.sessions !== undefined && parsed.sessions.gone !== undefined && typeof parsed.sessions.gone.missingSince === 'number');
    assert.ok(marked !== null && marked.sessions.gone !== undefined, 'the row is kept with its countdown');
    assert.equal(marked.deleted.tombs.gone, undefined, 'nothing is merged while the grace period runs');

    // Still inside the grace period: a second scan must not merge it yet.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const inside = await scan(first);
    assert.equal(inside.scope.retired, 1);
    assert.deepEqual(inside.days, originalDays);

    // Past the grace period: merged into the aggregate, and not a token moved.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const merged = await scan(inside);
    assert.equal(merged.scope.retired, 1, 'the footnote still counts the deleted session');
    assert.deepEqual(merged.days, originalDays, 'the daily history is identical, not approximately so');
    assert.deepEqual(merged.models, originalModels, 'and so is the per-model view');
    const compacted = await readRollup((parsed) => parsed.deleted !== undefined && parsed.deleted.tombs.gone !== undefined);
    assert.equal(compacted.sessions.gone, undefined, 'the per-session row is gone');
    assert.deepEqual(compacted.deleted.tombs.gone, [100, 50, 7, 3], 'its totals travel with the tombstone');
    assert.deepEqual(compacted.deleted.days, { [localDayKey(1789000000000)]: { 'prov/o': [100, 50, 7, 3] } }, 'the aggregate keeps the day buckets');

    // A new handler (a restarted host) reads the aggregate back and shows the same thing.
    const reloadedHandlers = createHandlers({ get: () => undefined }, options);
    const reloaded = await settled(reloadedHandlers, { force: true });
    assert.deepEqual(reloaded.days, originalDays, 'the aggregate survives a restart');
    assert.equal(reloaded.scope.retired, 1);
    reloadedHandlers.stop();

    // Restored from a backup: listed again. Its old total leaves the aggregate before
    // the fresh read, so it is counted once — not zero times, not twice.
    sessions.push(gone); store = [kept.header, gone.header];
    const restoredPress = await scan(merged);
    assert.deepEqual(restoredPress.days, originalDays, 'the tombstone keeps the history while the restored log waits to be read');
    const restored = await waitForAggregate(handlers, (value) => value.scope.retired === 0
      && value.scope.maintenancePending === 0);
    assert.equal(restored.scope.retired, 0, 'no longer deleted once the restored row is re-read');
    assert.deepEqual(restored.days, originalDays, 'restoring a deleted session does not double-count it');
    assert.deepEqual(restored.models, originalModels);
    assert.deepEqual(totalStatsOfWireDays(restored.days), originalStats, 'and efficiency counters are not duplicated by the restore');
    const afterRestore = await readRollup((parsed) => parsed.deleted !== undefined && parsed.deleted.tombs.gone === undefined && parsed.sessions.gone !== undefined);
    assert.deepEqual(afterRestore.deleted.tombs, {}, 'the tombstone is dropped');
    assert.deepEqual(afterRestore.deleted.days, {}, 'and nothing remains in the aggregate');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

/** An archived session (in the store, not in the listing) is never merged: it is reversible. */
test('an archived session stays a row of its own, even after the grace period', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const archived = { header: { id: 'arch', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(30, 6, 0, 0), 1789000000000) };
    const sessions = [archived];
    const query = stubQuery(sessions);
    const persistence = { list: async () => [{ header: archived.header }] };
    const options = {
      sessionQuery: query,
      sessionPersistence: persistence,
      sessionProjections: {},
      cachePath,
      aggregateTtlMs: 0,
      deletedGraceMs: 20,
    };
    const handlers = createHandlers({ get: () => undefined }, options);
    const original = await settled(handlers, { force: true });
    assert.deepEqual(totalOfWireDays(original.days), [30, 6, 0, 0]);

    // Leaves the listing but stays in the store: archived.
    sessions.length = 0;
    await settled(handlers, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const still = await settled(handlers, { force: true });
    assert.equal(still.scope.retired, 1, 'kept and counted as a retained session');
    assert.deepEqual(still.days, original.days, 'the numbers are unchanged');
    const file = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.ok(file.sessions.arch !== undefined, 'the per-session row is still there');
    assert.equal(file.sessions.arch.missingSince, undefined, 'and no deletion countdown is running');
    assert.deepEqual(file.deleted.tombs, {}, 'nothing was merged');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

/** A store listing that failed is not evidence of absence: nothing merges, no countdown starts. */
test('a failed store listing never starts a deletion countdown', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const kept = { header: { id: 'kept', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 0, 0), 1789000000000) };
    const gone = { header: { id: 'gone', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('o', usage(100, 50, 0, 0), 1789000000000) };
    const sessions = [kept, gone];
    const query = stubQuery(sessions);
    const persistence = { list: async () => { throw new Error('store is not answering'); } };
    const options = {
      sessionQuery: query,
      sessionPersistence: persistence,
      sessionProjections: {},
      cachePath,
      aggregateTtlMs: 0,
      deletedGraceMs: 20,
    };
    const handlers = createHandlers({ get: () => undefined }, options);
    await settled(handlers, { force: true });
    // Disappears from the listing while the store cannot be listed.
    sessions.length = 1;
    await settled(handlers, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const still = await settled(handlers, { force: true });
    assert.equal(still.scope.retired, 1, 'the session is retained');
    assert.deepEqual(totalOfWireDays(still.days), [110, 52, 0, 0], 'and still counted');
    const file = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.ok(file.sessions.gone !== undefined, 'the row is untouched');
    assert.equal(file.sessions.gone.missingSince, undefined, 'and no countdown started without evidence');
    assert.deepEqual(file.deleted.tombs, {}, 'nothing was merged');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

/**
 * A live session first folded before its first usage sample has an empty day table.
 * A later scan that has to defer it must not carry that empty placement onto the new
 * platform row: the seq then matches, so the cheap exit trusts the entry forever and
 * the whole total is invisible. Measured on a real profile: one subagent session
 * carried 10.7M tokens that way.
 */
test('a deferral never freezes an empty pre-usage fold onto a later platform total', async () => {
  const T = 1789000000000;
  const early = [
    { type: 'turn/start', time: T, data: { turn: 1 } },
    { type: 'step/start', time: T, data: { step: 1 } },
  ];
  const sub = { header: { id: 'sub', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: early };
  const slow = { header: { id: 'slow', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 0, 0), T) };
  const sessions = [sub];
  const query = stubQuery(sessions);
  const totals = {
    sub: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    slow: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
  const seqOf = { sub: 10, slow: 2 };
  const projections = {
    getProjectionsFromCache: (header) => ({
      asOfSeq: seqOf[header.id],
      values: { tokenUsage: totals[header.id] },
      meta: {},
    }),
  };
  // One decode per scan. The first scan folds the session before its first usage
  // sample, so it is placed with an empty day table and a zero platform total.
  const handlers = createHandlers(
    { get: () => undefined },
    { sessionQuery: query, sessionProjections: projections, cachePath: null, aggregateTtlMs: 60_000, maxDecodesPerScan: 1 },
  );
  const first = await settled(handlers);
  assert.equal(first.scope.read, 1, 'the session is read on the first scan, before it has billed anything');
  assert.equal(first.scope.deferred, 0);
  assert.deepEqual(totalOfWireDays(first.days), [0, 0, 0, 0], 'no usage yet');

  // It starts billing while a new session shows up. The new session is eager (its days
  // must not be lost), while the existing session becomes background backlog: the
  // foreground pass parks it and its decode is not paid on the request.
  sub.events = sessionEvents('m', usage(100, 20, 1000, 0), T);
  sessions.push(slow);
  totals.sub = { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 1000, cacheWriteTokens: 0 };
  seqOf.sub = 11;
  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.deferred, 1, 'the existing session waits for a background round');
  assert.deepEqual(totalOfWireDays(second.days), [110, 22, 1000, 0], 'its deferred total is still the platform total, not zero');
  assert.ok(second.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY), 'and it is parked as a placeholder, not claimed as placed');

  // Maintenance rounds re-derive the placeholders; the empty pre-usage fold is replaced
  // by the real split instead of being frozen at zero.
  const third = await waitForAggregate(handlers, (value) => value.scope.deferred === 0
    && !value.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY), 5000);
  assert.equal(third.scope.deferred, 0);
  assert.ok(third.scope.read >= 1, 'the subagent is read once the budget allows');
  assert.deepEqual(totalOfWireDays(third.days), [110, 22, 1000, 0], 'the total is exact throughout');
  assert.ok(!third.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY), 'and the split is attributed to its model');
  assert.deepEqual(third.models.find((entry) => entry.key === 'prov/m').buckets, [110, 22, 1000, 0]);
});

test('a reconciled fold keeps every bucket exact and non-negative', () => {
  const T = 1789000000000;
  const dayStep = 24 * 60 * 60 * 1000;
  const dayKey = (ms) => 'd' + String(Math.round((ms - T) / dayStep));
  const events = [
    { type: 'turn/start', time: T, data: { turn: 1 } },
    { type: 'step/start', time: T, data: { step: 1 } },
    assistant(T, 1, 1, 'prov', 'a', usage(1, 0, 0, 0)),
    { type: 'turn/start', time: T + dayStep, data: { turn: 2 } },
    { type: 'step/start', time: T + dayStep, data: { step: 1 } },
    assistant(T + dayStep, 2, 1, 'prov', 'b', usage(1, 0, 0, 0)),
    { type: 'turn/start', time: T + 2 * dayStep, data: { turn: 3 } },
    { type: 'step/start', time: T + 2 * dayStep, data: { step: 1 } },
    assistant(T + 2 * dayStep, 3, 1, 'prov', 'c', usage(0, 100, 0, 0)),
  ];
  const folded = foldSession(events, { dayKey, total: { buckets: [1, 100, 0, 0], seq: 1 } });
  assert.deepEqual(totalOfDays(folded.days), [1, 100, 0, 0], 'the four sums match the platform total exactly');
  for (const day of Object.keys(folded.days)) {
    for (const model of Object.keys(folded.days[day])) {
      for (const value of folded.days[day][model]) {
        assert.ok(Number.isSafeInteger(value) && value >= 0, 'every reconciled cell stays a non-negative integer');
      }
    }
  }
});

test('a deferred changed session is parked on the new platform total and never carried as a stale split', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  try {
    const sessions = [
      { header: { id: 'big', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(1000, 200, 5000, 0), T) },
      { header: { id: 'small', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 30, 0), T) },
    ];
    const query = stubQuery(sessions);
    const totals = {
      big: { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 },
      small: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 },
    };
    const seqOf = { big: 10, small: 10 };
    const projections = {
      getProjectionsFromCache: (header) => ({
        asOfSeq: seqOf[header.id],
        values: { tokenUsage: totals[header.id] },
        meta: {},
      }),
    };
    const options = {
      sessionQuery: query, sessionProjections: projections, cachePath,
      aggregateTtlMs: 60_000, maxDecodesPerScan: 2, maintenanceDelayMs: 60_000,
    };
    const first = createHandlers({ get: () => undefined }, options);
    const initial = await settled(first);
    assert.deepEqual(totalOfWireDays(initial.days), [1010, 202, 5030, 0], 'both sessions start out attributed');
    await waitForRollup(cachePath, (parsed) => parsed.sessions.big !== undefined && parsed.sessions.small !== undefined);
    first.stop();

    // The platform replaces 500 uncached input with 500 cache read in the same slot.
    totals.big = { uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 5500, cacheWriteTokens: 0 };
    seqOf.big = 11;
    const second = createHandlers({ get: () => undefined }, options);
    const parked = await settled(second, { force: true });
    assert.deepEqual(totalOfWireDays(parked.days), [510, 202, 5530, 0], 'the displayed total is the new platform total, not the stale 1000-input placement');
    assert.ok(parked.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY), 'the shrunk placement is parked, not claimed as a stale split');
    assert.equal(parked.foregroundPending, false);
    assert.equal(parked.maintenancePending, true);
    assert.equal(parked.scope.reused, 1, 'the unchanged session still carries over');
    const saved = await waitForRollup(cachePath, (parsed) => parsed.sessions.big !== undefined && parsed.sessions.big.cachedSeq === 11);
    assert.equal(saved.sessions.big.placed, false, 'the parked entry is never stamped as placed');
    assert.deepEqual(saved.sessions.big.cachedBuckets, [500, 200, 5500, 0]);
    second.stop();

    // A fresh handler reading that rollup must not trust the parked row either.
    const third = createHandlers({ get: () => undefined }, options);
    const afterRestart = await settled(third, { force: true });
    assert.deepEqual(totalOfWireDays(afterRestart.days), [510, 202, 5530, 0], 'the corrected total survives a restart');
    assert.deepEqual(afterRestart.scope.failedSessions, []);
    third.stop();

    // With maintenance enabled the log is re-read and the placeholder becomes a real split.
    const fast = createHandlers({ get: () => undefined }, { ...options, maintenanceDelayMs: 1 });
    await settled(fast, { force: true });
    const final = await waitForAggregate(fast, (value) => value.scope.deferred === 0
      && !value.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY));
    assert.deepEqual(totalOfWireDays(final.days), [510, 202, 5530, 0], 're-derivation keeps the platform total exact');
    assert.deepEqual(final.models.map((entry) => entry.key), ['prov/m']);
    fast.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a failing live observation does not abort the scan or leak its lease', async () => {
  const T = 1789000000000;
  const bad = { header: { id: 'bad', isSeeded: false }, live: true, inheritedEventCount: 0, events: sessionEvents('badmodel', usage(9, 3, 0, 0), T) };
  const good = { header: { id: 'good', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('goodmodel', usage(4, 2, 0, 0), T) };
  const query = incrementalQuery([bad, good]);
  const originalObserve = query.observeSession;
  let failLive = true;
  query.observeSession = async (id, options) => {
    const observation = await originalObserve(id, options);
    if (id === 'bad') {
      const originalRead = observation.data.readEvents;
      observation.data.readEvents = async (from, to) => {
        if (failLive) throw new Error('observation expired while reading');
        return originalRead(from, to);
      };
    }
    return observation;
  };
  const handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath: null, aggregateTtlMs: 60_000 });
  const first = await settled(handlers);
  assert.deepEqual(first.scope.failedSessions.map((entry) => entry.id), ['bad'], 'only the failing live session is reported');
  assert.equal(first.scope.failed, 1);
  assert.deepEqual(first.models.map((entry) => entry.key), ['prov/goodmodel'], 'the healthy session still publishes');
  assert.equal(query.counts.released, query.counts.observations, 'every observation lease is released even on failure');

  failLive = false;
  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.failed, 0, 'the next scan retries the live session cleanly');
  const buckets = new Map(second.models.map((entry) => [entry.key, entry.buckets]));
  assert.deepEqual(buckets.get('prov/badmodel'), [9, 3, 0, 0]);
  assert.deepEqual(buckets.get('prov/goodmodel'), [4, 2, 0, 0]);
  assert.equal(query.counts.released, query.counts.observations);
  handlers.stop();
});

test('a metadata failure with a platform total parks the session and retries instead of pinning it', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  const session = { header: { id: 'x', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), T) };
  const query = stubQuery([session]);
  const listEvents = query.listEvents;
  let broken = true;
  query.listEvents = async (id) => {
    if (broken) throw new Error('metadata temporarily unavailable');
    return listEvents(id);
  };
  const totals = { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const projections = { getProjectionsFromCache: () => ({ asOfSeq: 7, values: { tokenUsage: totals }, meta: {} }) };
  try {
    const first = createHandlers({ get: () => undefined }, {
      sessionQuery: query, sessionProjections: projections, cachePath,
      aggregateTtlMs: 60_000, maintenanceDelayMs: 60_000,
    });
    const parked = await settled(first);
    assert.deepEqual(totalOfWireDays(parked.days), [4, 2, 0, 0], 'the platform total is shown while metadata is unavailable');
    assert.ok(parked.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY));
    assert.equal(parked.scope.read, 0, 'a metadata failure is not reported as a log read');
    assert.equal(parked.scope.failed, 0, 'a session the platform can account for is not a failure');
    const saved = await waitForRollup(cachePath, (parsed) => parsed.sessions.x !== undefined && parsed.sessions.x.placed === false);
    assert.equal(saved.sessions.x.placed, false, 'the entry is parked, not marked complete');
    first.stop();

    broken = false;
    const second = createHandlers({ get: () => undefined }, {
      sessionQuery: query, sessionProjections: projections, cachePath,
      aggregateTtlMs: 60_000, maintenanceDelayMs: 1,
    });
    await settled(second, { force: true });
    const final = await waitForAggregate(second, (value) => value.scope.deferred === 0
      && !value.models.some((entry) => entry.key === UNKNOWN_MODEL_KEY));
    assert.deepEqual(totalOfWireDays(final.days), [4, 2, 0, 0]);
    assert.equal(final.models[0].key, 'prov/m');
    assert.equal(query.reads.length, 1, 'the retry reads the log once');
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a rollup with malformed inner tables is repaired instead of crashing every scan', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  try {
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      sessions: {
        x: { marker: 'old', days: { [DAY]: null }, stats: { [DAY]: { turns: 1 } }, placed: true },
        y: { marker: 'old', days: { [DAY]: { 'prov/m': [1, 2, 3] } }, placed: true },
      },
      deleted: { days: { [DAY]: null }, stats: { [DAY]: null }, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const sessions = [
      { header: { id: 'x', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), T) },
      { header: { id: 'y', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(1, 1, 0, 0), T) },
    ];
    const query = stubQuery(sessions);
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: query, cachePath, aggregateTtlMs: 60_000, maxDecodesPerScan: 2,
    });
    const payload = await settled(handlers, { force: true });
    assert.equal(payload.error, '');
    assert.equal(payload.scope.failed, 0);
    assert.deepEqual(payload.models.find((entry) => entry.key === 'prov/m').buckets, [5, 3, 0, 0]);
    assert.deepEqual([...query.reads].sort(), ['x', 'y'], 'damaged rows are dropped and re-read, never trusted');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('store-listing revisions replace per-session stat calls for unchanged closed logs', async () => {
  const T = 1789000000000;
  const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), T) };
  let revision = 'r1';
  const stats = [];
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => [{ header: session.header, revision, eventCount: 4, sizeBytes: 100 }],
    stat: async (id) => {
      stats.push(id);
      return { header: session.header, revision, eventCount: 4, sizeBytes: 100 };
    },
  };
  const query = stubQuery([session]);
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: query, sessionPersistence: persistence, cachePath: null,
    aggregateTtlMs: 60_000, maintenanceDelayMs: 1,
  });
  const first = await settled(handlers);
  assert.deepEqual(first.models[0].buckets, [4, 2, 0, 0]);
  const second = await settled(handlers, { force: true });
  assert.equal(second.scope.reused, 1, 'the unchanged revision carries the split without touching the log');
  assert.deepEqual(query.reads, ['s1']);
  assert.deepEqual(stats, [], 'no per-session stat was needed to prove the log unchanged');

  revision = 'r2';
  await settled(handlers, { force: true });
  const final = await waitForAggregate(handlers, (value) => query.reads.length === 2 && value.scope.deferred === 0, 4000);
  assert.deepEqual(query.reads, ['s1', 's1'], 'a moved revision is re-read by maintenance');
  assert.deepEqual(stats, [], 'the revision still comes from the listing, not from stat');
  assert.deepEqual(final.models[0].buckets, [4, 2, 0, 0]);
  handlers.stop();
});

test('the default rollup path lives under the DSH data directory and is per store', () => {
  const a = defaultCachePath('["jsonl","C:/store-a"]');
  const b = defaultCachePath('["jsonl","C:/store-b"]');
  assert.notEqual(a, b, 'two stores do not share one file');
  assert.ok(a.includes(join('data', 'dsh-token-stats')), 'the file lives under DSH data, not OS temp');
  assert.ok(a.endsWith('.json'));
  assert.ok(!a.endsWith(join('dsh-token-stats', 'rollup-v1.json')));
});

test('two handlers sharing one store file merge their rows instead of overwriting each other', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  const makeHandler = (id) => {
    const session = { header: { id, isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), T) };
    const persistence = {
      persistenceId: '["jsonl","C:/shared-store"]',
      list: async () => [{ header: session.header, revision: 'r-' + id, eventCount: 4, sizeBytes: 100 }],
    };
    return createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([session]), sessionPersistence: persistence, cachePath,
      aggregateTtlMs: 60_000, maxDecodesPerScan: 2, maintenanceDelayMs: 1,
    });
  };
  try {
    const first = makeHandler('a1');
    const second = makeHandler('b1');
    await Promise.all([settled(first), settled(second)]);
    const file = await waitForRollup(cachePath, (parsed) => parsed.sessions.a1 !== undefined && parsed.sessions.b1 !== undefined);
    assert.deepEqual(Object.keys(file.sessions).sort(), ['a1', 'b1'], 'neither writer loses the other process\'s session');
    assert.equal(file.store, '["jsonl","C:/shared-store"]');
    first.stop();
    second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a store-only seeded session with no platform total is folded from its own log', async () => {
  const T = 1789000000000;
  const keep = { header: { id: 'keep', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('keep', usage(10, 2, 0, 0), T) };
  const fork = { header: { id: 'fork', isSeeded: true, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('fork', usage(30, 7, 0, 0), T) };
  const sessions = [keep, fork];
  const query = stubQuery(sessions);
  const listAll = query.listSessions;
  query.listSessions = async () => (await listAll()).filter((record) => record.header.id !== 'fork');
  const store = [keep.header, fork.header];
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => store.map((header) => ({ header, revision: 'rev-' + header.id, eventCount: 4, sizeBytes: 100 })),
  };
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: query, sessionPersistence: persistence, sessionProjections: {},
    cachePath: null, aggregateTtlMs: 60_000, maintenanceDelayMs: 1, maxDecodesPerScan: 2,
  });
  await settled(handlers);
  const final = await waitForAggregate(handlers, (value) => value.models.some((entry) => entry.key === 'prov/fork')
    && value.scope.pending === 0, 4000);
  const buckets = new Map(final.models.map((entry) => [entry.key, entry.buckets]));
  assert.deepEqual(buckets.get('prov/keep'), [10, 2, 0, 0]);
  assert.deepEqual(buckets.get('prov/fork'), [30, 7, 0, 0], 'the seeded session\'s own usage is counted, not skipped forever');
  assert.equal(final.scope.archivedRead, 1);
  handlers.stop();
});

test('restoring a tombstoned store-only seeded session keeps its history until its own log is read', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  try {
    const keep = { header: { id: 'keep', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('keep', usage(10, 2, 0, 0), T) };
    const fork = { header: { id: 'fork', isSeeded: true, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('fork', usage(30, 7, 0, 0), T) };
    const sessions = [keep, fork];
    let forkListed = true;
    let storeHasFork = true;
    const query = stubQuery(sessions);
    const rawList = query.listSessions;
    query.listSessions = async () => (await rawList()).filter((record) => forkListed || record.header.id !== 'fork');
    const persistence = {
      persistenceId: '["jsonl","C:/store"]',
      list: async () => sessions
        .filter((session) => session.header.id !== 'fork' || storeHasFork)
        .map((session) => ({ header: session.header, revision: 'rev-' + session.header.id, eventCount: session.events.length, sizeBytes: 100 })),
    };
    const baseOptions = {
      sessionQuery: query, sessionPersistence: persistence, sessionProjections: {}, cachePath,
      aggregateTtlMs: 60_000, deletedGraceMs: 40, maxDecodesPerScan: 2, backfillIntervalMs: 0,
    };
    const builder = createHandlers({ get: () => undefined }, { ...baseOptions, maintenanceDelayMs: 1 });
    const initial = await settled(builder);
    assert.deepEqual(totalOfWireDays(initial.days), [40, 9, 0, 0]);
    // Let the initial scan settle fully before flipping the store flags. Waiting for
    // the written rollup (rather than a fixed sleep) keeps this deterministic when the
    // suite is busy; a press landing in the settle microtask would join the old scan.
    await waitForRollup(cachePath, (parsed) => parsed.sessions.fork !== undefined
      && parsed.sessions.fork.missingSince === undefined && parsed.sessions.keep !== undefined);
    await new Promise((resolve) => setImmediate(resolve));
    // Remove the seeded session from both the listing and the store and let the grace pass.
    forkListed = false;
    storeHasFork = false;
    await settled(builder, { force: true });
    await waitForRollup(cachePath, (parsed) => parsed.sessions.fork !== undefined
      && typeof parsed.sessions.fork.missingSince === 'number');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 70));
    await settled(builder, { force: true });
    const compacted = await waitForRollup(cachePath, (parsed) => parsed.deleted !== undefined
      && parsed.deleted.tombs !== undefined && parsed.deleted.tombs.fork !== undefined);
    assert.ok(compacted.deleted.items.fork !== undefined, 'the tombstone carries the full per-session detail');
    builder.stop();

    // Restore it to the store only, with no platform total (seeded rows never have one).
    storeHasFork = true;
    const pending = createHandlers({ get: () => undefined }, { ...baseOptions, maintenanceDelayMs: 60_000 });
    const held = await settled(pending, { force: true });
    assert.deepEqual(totalOfWireDays(held.days), [40, 9, 0, 0], 'the tombstone keeps counting while the log waits to be read');
    assert.equal(held.foregroundPending, false);
    assert.equal(held.maintenancePending, true);
    const stillHeld = await waitForRollup(cachePath, (parsed) => parsed.deleted !== undefined
      && parsed.deleted.tombs !== undefined && parsed.deleted.tombs.fork !== undefined
      && parsed.sessions.fork === undefined);
    assert.ok(stillHeld.deleted.items.fork !== undefined, 'the tombstone is not removed before a replacement row exists');
    pending.stop();

    const finish = createHandlers({ get: () => undefined }, { ...baseOptions, maintenanceDelayMs: 1 });
    await settled(finish, { force: true });
    const restored = await waitForAggregate(finish, (value) => value.models.some((entry) => entry.key === 'prov/fork')
      && value.scope.pending === 0, 4000);
    assert.deepEqual(totalOfWireDays(restored.days), [40, 9, 0, 0], 'restoring counts the seeded session exactly once');
    const buckets = new Map(restored.models.map((entry) => [entry.key, entry.buckets]));
    assert.deepEqual(buckets.get('prov/fork'), [30, 7, 0, 0]);
    const done = await waitForRollup(cachePath, (parsed) => parsed.sessions.fork !== undefined
      && parsed.sessions.fork.placed !== false && parsed.deleted.tombs.fork === undefined);
    assert.deepEqual(done.deleted.days, {}, 'the deleted aggregate is empty after the tombstone is settled');
    finish.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a rollup read failure is logged and never overwritten', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  try {
    const messages = [];
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([]), cachePath: dir, aggregateTtlMs: 0,
      log: (level, message) => { messages.push({ level, message }); },
    });
    await settled(handlers, { force: true });
    assert.ok(messages.some((entry) => entry.level === 'error' && /rollup could not be read/.test(entry.message)),
      'the persistence failure is reported through the host logger');
    assert.ok(messages.every((entry) => !/sessionId|tokenUsage|messages/i.test(entry.message)),
      'the logged text carries no session content');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('the warming and normal payloads carry the host day anchor for the browser', async () => {
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: stubQuery([]), cachePath: null, aggregateTtlMs: 60_000,
    dayKey: () => '2031-02-03',
  });
  const cold = await handlers.summary({});
  assert.equal(cold.warming, true, 'the first answer has no data yet');
  assert.equal(cold.today, '2031-02-03', 'even the warming answer carries the host local day');
  const ready = await settled(handlers);
  assert.equal(ready.today, '2031-02-03', 'and so does the published aggregate');
  handlers.stop();
});

test('a legacy TEMP rollup is imported into the DSH data directory and the old file is left alone', async () => {
  const { mkdtemp, writeFile, readFile, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const dataDir = join(dir, 'data');
  const legacy = join(dir, 'legacy-rollup.json');
  try {
    await writeFile(legacy, JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      sessions: {
        kept: {
          marker: 'old',
          days: { [DAY]: { 'prov/m': [4, 2, 0, 0] } },
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 0, open: 0 } },
          placed: true,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const persistence = { persistenceId: '["jsonl","C:/store"]', list: async () => [] };
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([]), sessionPersistence: persistence,
      dataDir, legacyCachePath: legacy, aggregateTtlMs: 60_000,
    });
    const payload = await settled(handlers, { force: true });
    assert.deepEqual(totalOfWireDays(payload.days), [4, 2, 0, 0], 'the imported history is served before any current session exists');
    let written = null;
    for (let i = 0; i < 100; i += 1) {
      try {
        const files = await readdir(dataDir);
        const name = files.find((entry) => entry.startsWith('rollup-') && entry.endsWith('.json'));
        if (name !== undefined) {
          written = JSON.parse(await readFile(join(dataDir, name), 'utf8'));
          if (written.sessions !== undefined && written.sessions.kept !== undefined) break;
        }
      } catch (e) {
        // Directory not written yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(written !== null && written.sessions.kept !== undefined, 'the imported rollup is written under the DSH data directory');
    assert.deepEqual(written.sessions.kept.days[DAY]['prov/m'], [4, 2, 0, 0]);
    assert.ok((await readFile(legacy, 'utf8')).includes('"kept"'), 'the old TEMP file is left untouched');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a seeded session read through the persistence handle drops its entire inherited prefix', async () => {
  const T = 1789000000000;
  const events = sessionEvents('parent', usage(100, 50, 0, 0), T);
  const header = { id: 'fork', isSeeded: true, version: 4, createdAt: T };
  const query = {
    listSessions: async () => [{ header, live: false, persisted: true }],
    listEvents: async () => events.map((event, index) => ({ seq: index, type: event.type, time: event.time })),
    readSession: async () => { throw new Error('the handle read must be used'); },
  };
  let opens = 0;
  const persistence = {
    open: async () => {
      opens += 1;
      return {
        inheritedEventCount: events.length,
        read: async () => ({ events }),
        close: async () => {},
      };
    },
  };
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: query, sessionPersistence: persistence, cachePath: null,
    aggregateTtlMs: 60_000, maxDecodesPerScan: 2,
  });
  const payload = await settled(handlers);
  assert.equal(opens, 1, 'the closed seeded log is read once through the handle');
  assert.deepEqual(payload.models, [], 'a fork whose whole log is the inherited prefix counts nothing');
  assert.deepEqual(totalOfWireDays(payload.days), [0, 0, 0, 0]);
  assert.equal(payload.scope.failed, 0);
  handlers.stop();
});

test('cache-hit scans with platform totals do not rewrite an unchanged rollup', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  try {
    const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: T }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), T) };
    const persistence = {
      persistenceId: '["jsonl","C:/store"]',
      list: async () => [{ header: session.header, revision: 'rev-1', eventCount: 4, sizeBytes: 100 }],
    };
    const projections = {
      getProjectionsFromCache: () => ({
        asOfSeq: 10,
        values: { tokenUsage: { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        meta: {},
      }),
    };
    const query = stubQuery([session]);
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: query, sessionPersistence: persistence, sessionProjections: projections,
      cachePath, aggregateTtlMs: 60_000, maintenanceDelayMs: 60_000,
    });
    await settled(handlers);
    const first = await waitForRollup(cachePath, (parsed) => parsed.sessions.s1 !== undefined);
    const savedAt = first.savedAt;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await settled(handlers, { force: true });
    assert.equal(second.scope.reused, 1);
    const after = JSON.parse(await (await import('node:fs/promises')).readFile(cachePath, 'utf8'));
    assert.equal(after.savedAt, savedAt, 'an unchanged cache-hit scan leaves the rollup file untouched');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a metadata failure with a known total no longer leaves a foreground retry loop', async () => {
  const T = 1789000000000;
  const header = { id: 'live', isSeeded: false, version: 4, createdAt: T };
  let observes = 0;
  const query = {
    listSessions: async () => [{ header, live: true, persisted: false }],
    observeSession: async () => { observes += 1; throw new Error('observation unavailable'); },
    listEvents: async () => [],
    readSession: async () => { throw new Error('should not be read'); },
  };
  const projections = {
    getProjectionsFromCache: () => ({
      asOfSeq: 10,
      values: { tokenUsage: { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      meta: {},
    }),
  };
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: query, sessionProjections: projections, cachePath: null,
    aggregateTtlMs: 60_000, maintenanceDelayMs: 1, catchUpDelayMs: 1,
  });
  const first = await settled(handlers);
  assert.equal(first.scope.foregroundPending, 0, 'a parked known-total session is not a foreground loop');
  assert.equal(first.scope.maintenancePending, 0);
  assert.equal(first.maintenancePending, false);
  assert.equal(observes, 1);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(observes, 1, 'the failure does not self-trigger repeated foreground scans');
  handlers.stop();
});

test('a failed store listing is not retried a second time in the same scan', async () => {
  let lists = 0;
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => { lists += 1; throw new Error('store unavailable'); },
  };
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: stubQuery([]), sessionPersistence: persistence, cachePath: null,
    aggregateTtlMs: 60_000, maintenanceDelayMs: 60_000,
  });
  await settled(handlers, { force: true });
  assert.equal(lists, 1, 'the backfill reuses this scan\'s failed listing attempt instead of paying a second timeout');
  handlers.stop();
});

test('switching the active store rebinds the rollup file and loads the new store history', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const dataDir = join(dir, 'data');
  const T = 1789000000000;
  const STORE_A = '["jsonl","C:/store-a"]';
  const STORE_B = '["jsonl","C:/store-b"]';
  const hashOf = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);
  const pathA = join(dataDir, 'rollup-' + hashOf(STORE_A) + '.json');
  const pathB = join(dataDir, 'rollup-' + hashOf(STORE_B) + '.json');
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(pathB, JSON.stringify({
      version: 5,
      fold: 2,
      store: STORE_B,
      savedAt: Date.now(),
      sessions: {
        b1: {
          marker: 'rev-b1',
          days: { [DAY]: { 'prov/m': [50, 5, 0, 0] } },
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 0, open: 0 } },
          placed: true,
          fold: 2,
          savedAt: 10,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const persistence = { persistenceId: STORE_A, list: async () => [] };
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([]), sessionPersistence: persistence, dataDir,
      legacyCachePath: join(dir, 'no-legacy.json'),
      aggregateTtlMs: 60_000, maintenanceDelayMs: 60_000,
    });
    await settled(handlers, { force: true });
    const aDoc = await waitForRollup(pathA, (parsed) => parsed.store === STORE_A);
    assert.deepEqual(Object.keys(aDoc.sessions), [], 'store A starts empty');
    // Let the first scan settle fully before the identity changes; otherwise the next
    // press can join the already-finishing scan instead of starting a new one.
    await new Promise((resolve) => setTimeout(resolve, 30));
    persistence.persistenceId = STORE_B;
    const switched = await settled(handlers, { force: true });
    assert.deepEqual(totalOfWireDays(switched.days), [50, 5, 0, 0], 'store B\'s rollup is loaded after the identity switches');
    assert.deepEqual(switched.models.map((entry) => entry.key), ['prov/m']);
    const bDoc = await waitForRollup(pathB, (parsed) => parsed.store === STORE_B && parsed.sessions.b1 !== undefined);
    assert.ok(bDoc.sessions.b1 !== undefined);
    const aAgain = JSON.parse(await readFile(pathA, 'utf8'));
    assert.equal(aAgain.store, STORE_A, 'store A\'s file is not overwritten with store B data');
    assert.deepEqual(Object.keys(aAgain.sessions), []);
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a headerless store snapshot is never mistaken for a missing archived session', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1788000000000;
  try {
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      fold: 2,
      savedAt: Date.now(),
      sessions: {
        x: {
          marker: 'rev-x',
          days: { [DAY]: { 'prov/m': [4, 2, 0, 0] } },
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 0, open: 0 } },
          placed: true,
          fold: 2,
          savedAt: 10,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {} },
      aggregate: null,
    }), 'utf8');
    const persistence = {
      persistenceId: '["jsonl","C:/store"]',
      // A damaged snapshot entry is not evidence that the archived session vanished.
      list: async () => [{ header: null }],
    };
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([]), sessionPersistence: persistence, cachePath,
      aggregateTtlMs: 60_000, deletedGraceMs: 20, backfillIntervalMs: 0, maintenanceDelayMs: 60_000,
    });
    await settled(handlers, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 70));
    const second = await settled(handlers, { force: true });
    assert.deepEqual(totalOfWireDays(second.days), [4, 2, 0, 0]);
    const file = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.ok(file.sessions.x !== undefined, 'the archived row is kept while the listing is incomplete');
    assert.equal(file.deleted.tombs.x, undefined, 'and it is not tombstoned after the grace period');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a restored tombstoned session keeps its detailed history when the log cannot be read', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const T = 1789000000000;
  const tombDays = { [DAY]: { 'prov/m': [100, 50, 0, 0] } };
  const tombStats = { [DAY]: { turns: 1, steps: 1, toolMs: 5, llmMs: 7, open: 0 } };
  try {
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      fold: 2,
      savedAt: Date.now(),
      sessions: {},
      deleted: {
        days: tombDays,
        stats: tombStats,
        tombs: { gone: [100, 50, 0, 0] },
        items: { gone: { days: tombDays, stats: tombStats, savedAt: 123 } },
      },
      aggregate: null,
    }), 'utf8');
    const header = { id: 'gone', isSeeded: false, version: 4, createdAt: T };
    const session = { header, unreadable: true, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 50, 0, 0), T) };
    const projections = {
      getProjectionsFromCache: () => ({
        asOfSeq: 9,
        values: { tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        meta: {},
      }),
    };
    await new Promise((resolve) => setTimeout(resolve, 5));
    const saveBoundary = Date.now();
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([session]), sessionProjections: projections, cachePath,
      aggregateTtlMs: 60_000, maintenanceDelayMs: 60_000, maxDecodesPerScan: 2,
    });
    const payload = await settled(handlers);
    assert.deepEqual(payload.models.map((entry) => entry.key), ['prov/m'], 'the tombstone detail is not replaced by an unknown-model placeholder');
    assert.deepEqual(payload.models[0].buckets, [100, 50, 0, 0]);
    const day = payload.days.find((entry) => entry.d === DAY);
    assert.deepEqual(day.s, tombStats[DAY], 'efficiency counters from the tombstone survive the failed restore read');
    const saved = await waitForRollup(cachePath, (parsed) => parsed.savedAt >= saveBoundary);
    assert.ok(saved.deleted.tombs.gone !== undefined, 'the tombstone stays in the deleted aggregate');
    assert.ok(saved.deleted.items.gone !== undefined);
    assert.deepEqual(saved.deleted.items.gone.days, tombDays, 'and its detailed days are still intact');
    assert.equal(saved.sessions.gone, undefined, 'no error-only row is persisted next to a tombstone');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('deleting a failed restoration row again keeps its detailed tombstone', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const tombDays = { [DAY]: { 'prov/m': [100, 50, 0, 0] } };
  const tombStats = { [DAY]: { turns: 1, steps: 1, toolMs: 5, llmMs: 7, open: 0 } };
  try {
    await writeFile(cachePath, JSON.stringify({
      version: 5,
      fold: 2,
      savedAt: Date.now(),
      sessions: {
        gone: {
          marker: 'seen',
          error: 'Error: unreadable log',
          days: {},
          placed: false,
          savedAt: 500,
        },
      },
      deleted: {
        days: tombDays,
        stats: tombStats,
        tombs: { gone: [100, 50, 0, 0] },
        items: { gone: { days: tombDays, stats: tombStats, savedAt: 123 } },
      },
      aggregate: null,
    }), 'utf8');
    const persistence = { persistenceId: '["jsonl","C:/store"]', list: async () => [] };
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([]), sessionPersistence: persistence, cachePath,
      aggregateTtlMs: 60_000, deletedGraceMs: 20, backfillIntervalMs: 0, maintenanceDelayMs: 60_000,
    });
    const first = await settled(handlers, { force: true });
    assert.deepEqual(totalOfWireDays(first.days), [100, 50, 0, 0], 'the tombstone still counts the session');
    const firstFile = await waitForRollup(cachePath, (parsed) => parsed.sessions.gone === undefined
      && parsed.deleted.tombs.gone !== undefined);
    assert.deepEqual(firstFile.deleted.items.gone.days, tombDays, 'an error-only row never replaces the detailed tombstone on disk');
    await new Promise((resolve) => setTimeout(resolve, 70));
    const second = await settled(handlers, { force: true });
    assert.deepEqual(totalOfWireDays(second.days), [100, 50, 0, 0], 're-deleting the failed row keeps the history');
    const secondFile = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(secondFile.sessions.gone, undefined);
    assert.ok(secondFile.deleted.tombs.gone !== undefined);
    assert.deepEqual(secondFile.deleted.items.gone.days, tombDays);
    assert.deepEqual(secondFile.deleted.items.gone.stats, tombStats);
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('lifecycle events with null data still fold their usage', () => {
  const at = 1789000000000;
  const folded = foldSession([
    { type: 'turn/start', time: at, data: null },
    { type: 'step/start', time: at, data: null },
    assistant(at, 1, 1, 'prov', 'm', usage(10, 4, 1, 0)),
    { type: 'step/end', time: at + 1, data: null },
    { type: 'turn/end', time: at + 1, data: null },
  ], { dayKey: () => DAY });
  assert.deepEqual(folded.days[DAY]['prov/m'], [10, 4, 1, 0], 'a null lifecycle payload must not abort the whole session fold');
});

test('concurrent summaries share one durable load before any scan starts', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const at = 1789000000000;
  try {
    const old = { header: { id: 'old', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('old', usage(100, 50, 0, 0), at) };
    const fresh = { header: { id: 'fresh', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('fresh', usage(10, 0, 0, 0), at) };
    const query = stubQuery([old, fresh]);
    let listCalls = 0;
    const listSessions = query.listSessions;
    query.listSessions = async (...args) => { listCalls += 1; return listSessions(...args); };
    const doc = {
      version: 5, fold: 2, savedAt: Date.now(),
      sessions: {
        old: {
          marker: '4:3', fold: 2, placed: true, savedAt: 100,
          stats: { [DAY]: { turns: 1, steps: 1, toolMs: 0, llmMs: 0, open: 0 } },
          days: { [DAY]: { 'prov/old': [100, 50, 0, 0] } },
        },
      },
      deleted: { days: {}, stats: {}, tombs: {}, items: {} },
      aggregate: null,
    };
    let reads = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const readDurableText = async () => { reads += 1; await gate; return JSON.stringify(doc); };
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: query, cachePath, aggregateTtlMs: 60_000, readDurableText,
    });
    const first = handlers.summary({});
    const second = handlers.summary({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 1, 'both callers share one read of the rollup');
    assert.equal(listCalls, 0, 'no scan starts before the shared load has applied the snapshot');
    release();
    await Promise.all([first, second]);
    let final = await handlers.summary({});
    for (let i = 0; i < 600 && totalOfWireDays(final.days).join(',') !== '110,50,0,0'; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      final = await handlers.summary({});
    }
    assert.deepEqual(totalOfWireDays(final.days), [110, 50, 0, 0], 'the scan after the shared load sees both sessions');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a platform total behind the log cannot hide fresh usage or be carried as current', async () => {
  const at = 1789000000000;
  const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('m', usage(10, 2, 0, 0), at) };
  let eventCount = 4;
  let revision = 'rev-1';
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => [{ header: session.header, revision, eventCount, sizeBytes: 100 }],
  };
  const stale = { asOfSeq: 1, values: { tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }, meta: {} };
  const projections = { getProjectionsFromCache: () => stale };
  const handlers = createHandlers({ get: () => undefined }, {
    sessionQuery: stubQuery([session]), sessionPersistence: persistence, sessionProjections: projections,
    cachePath: null, aggregateTtlMs: 60_000,
  });
  const first = await settled(handlers);
  assert.deepEqual(totalOfWireDays(first.days), [10, 2, 0, 0], 'the stale checkpoint must not zero a fresh log fold');
  const second = await settled(handlers, { force: true });
  assert.deepEqual(totalOfWireDays(second.days), [10, 2, 0, 0], 'the log-derived split is carried even while the cache is stale');
  assert.equal(second.scope.read, 0, 'an unchanged log-derived split is reused without another decode');

  session.events = session.events.concat([
    { type: 'turn/start', time: at + 1000, data: { turn: 2 } },
    { type: 'step/start', time: at + 1000, data: { step: 1 } },
    assistant(at + 1000, 2, 1, 'prov', 'm', usage(4, 1, 0, 0)),
  ]);
  eventCount = 7;
  revision = 'rev-2';
  const third = await settled(handlers, { force: true });
  assert.deepEqual(totalOfWireDays(third.days), [14, 3, 0, 0], 'log growth is read even while the platform cache stays behind');
  handlers.stop();
});

test('retainSessions false excludes a persisted tombstone and its loaded aggregate', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const tombDays = { [DAY]: { 'prov/m': [100, 50, 0, 0] } };
    const tombStats = { [DAY]: { turns: 1, steps: 1, toolMs: 3, llmMs: 4, open: 0 } };
    await writeFile(cachePath, JSON.stringify({
      version: 5, fold: 2, savedAt: Date.now(), sessions: {},
      deleted: {
        days: tombDays, stats: tombStats, tombs: { gone: [100, 50, 0, 0] },
        items: { gone: { days: tombDays, stats: tombStats, savedAt: 123 } },
      },
      aggregate: {
        generatedAt: Date.now(), durationMs: 1, today: DAY, timings: {},
        scope: { sessions: 0, failed: 0, retired: 1, seeded: 0, failedSessions: [], read: 0, reused: 0, cached: 0, deferred: 0, pending: 0, foregroundPending: 0, maintenancePending: 0 },
        warning: '',
        models: [{ key: 'prov/m', provider: 'prov', model: 'm', name: 'm', buckets: [100, 50, 0, 0] }],
        days: [{ d: DAY, b: [100, 50, 0, 0], m: [[0, 100, 50, 0, 0]], s: tombStats[DAY] }],
        range: { first: DAY, last: DAY }, push: false, streams: 0,
      },
      aggregateAt: Date.now(),
    }), 'utf8');
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([]), retainSessions: false, cachePath, aggregateTtlMs: 60_000,
    });
    const payload = await settled(handlers);
    assert.deepEqual(totalOfWireDays(payload.days), [0, 0, 0, 0], 'a tombstone is not counted when retention is off');
    assert.equal(payload.scope.retired, 0, 'the footnote does not claim the strict payload retains deleted sessions');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('an unchanged scan does not rebuild the rollup snapshot', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  try {
    const session = { header: { id: 's1', isSeeded: false }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), 1789000000000) };
    let snapshots = 0;
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([session]), cachePath, aggregateTtlMs: 60_000,
      onSaveSnapshot: () => { snapshots += 1; },
    });
    await settled(handlers);
    await waitForRollup(cachePath, (parsed) => parsed.sessions !== undefined && parsed.sessions.s1 !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstCount = snapshots;
    assert.ok(firstCount >= 1, 'the first write builds its snapshot');
    const second = await settled(handlers, { force: true });
    assert.equal(second.scope.read, 0, 'the unchanged second scan reuses its split');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(snapshots, firstCount, 'no unchanged scan serializes the whole rollup just to skip the write');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('the payload caps named model slices at the eight colour slots', () => {
  const models = {};
  for (let i = 0; i < 10; i += 1) models['prov/m' + i] = [1, 0, 0, 0];
  const cache = new Map([['s1', { marker: 'm', days: { [DAY]: models }, stats: {}, placed: true }]]);
  const payload = buildPayload(cache, new Map(), 20);
  assert.equal(payload.models.filter((entry) => entry.key !== OTHER_MODEL_KEY).length, 8, 'never more named slices than colour slots');
  assert.equal(payload.models[payload.models.length - 1].key, OTHER_MODEL_KEY, 'the remainder is folded into the neutral slice');
});

test('an unchanged platform-cached scan also skips rollup snapshot serialization', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const at = 1789000000000;
  try {
    const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), at) };
    const persistence = {
      persistenceId: '["jsonl","C:/store"]',
      list: async () => [{ header: session.header, revision: 'rev-1', eventCount: 4, sizeBytes: 100 }],
    };
    const projections = {
      getProjectionsFromCache: () => ({
        asOfSeq: 4,
        values: { tokenUsage: { uncachedInputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        meta: {},
      }),
    };
    let snapshots = 0;
    const handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([session]), sessionPersistence: persistence, sessionProjections: projections,
      cachePath, aggregateTtlMs: 60_000, onSaveSnapshot: () => { snapshots += 1; },
    });
    await settled(handlers);
    await waitForRollup(cachePath, (parsed) => parsed.sessions !== undefined && parsed.sessions.s1 !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstCount = snapshots;
    const second = await settled(handlers, { force: true });
    assert.equal(second.scope.read, 0, 'the unchanged cached scan reuses its split');
    assert.equal(second.scope.reused, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(snapshots, firstCount, 'the marker-carry path does not rebuild an unchanged snapshot');
    handlers.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a store switch during an in-flight load cannot leave later changes behind an old revision', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const at = 1789000000000;
  const STORE_A = '["jsonl","C:/store-a"]';
  const STORE_B = '["jsonl","C:/store-b"]';
  let handlers;
  try {
    const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), at) };
    const persistence = { persistenceId: STORE_A, list: async () => [] };
    let reads = 0;
    let releaseLoad;
    const loadGate = new Promise((resolve) => { releaseLoad = resolve; });
    const readDurableText = async () => {
      reads += 1;
      if (reads === 1) await loadGate;
      return JSON.stringify({ version: 5, fold: 2, savedAt: Date.now(), sessions: {}, deleted: { days: {}, stats: {}, tombs: {}, items: {} }, aggregate: null });
    };
    handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([session]), sessionPersistence: persistence, dataDir: dir,
      legacyCachePath: join(dir, 'no-legacy.json'), aggregateTtlMs: 60_000, readDurableText,
    });
    handlers.noteDurableChange(['seed']);
    const loading = handlers.summary({ force: true });
    assert.equal(reads, 1, 'the gated load has started');
    persistence.persistenceId = STORE_B;
    releaseLoad();
    await loading;
    let value = await handlers.summary({});
    for (let i = 0; i < 500 && (value.warming === true || value.scanning === true); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      value = await handlers.summary({});
    }
    const pathB = join(dir, 'rollup-' + createHash('sha256').update(STORE_B).digest('hex').slice(0, 16) + '.json');
    await waitForRollup(pathB, (parsed) => parsed.store === STORE_B);
    await new Promise((resolve) => setImmediate(resolve));
    handlers.noteDurableChange(['after']);
    const answer = await handlers.summary({});
    assert.equal(answer.stale, true, 'the change after the store reset must make the aggregate dirty again');
  } finally {
    if (handlers !== undefined) handlers.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('a failed re-read persists the last known contribution for the next boot', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  let handlers;
  let second;
  try {
    const at = 1789000000000;
    const tombDays = { [DAY]: { 'prov/m': [100, 50, 0, 0] } };
    const tombStats = { [DAY]: { turns: 1, steps: 1, toolMs: 3, llmMs: 4, open: 0 } };
    await writeFile(cachePath, JSON.stringify({
      version: 5, fold: 2, savedAt: Date.now(),
      sessions: {
        s1: {
          marker: 'old-marker', fold: 2, placed: true,
          days: tombDays, stats: tombStats, cachedBuckets: [100, 50, 0, 0], cachedSeq: 4,
        },
      },
      deleted: { days: {}, stats: {}, tombs: {}, items: {} }, aggregate: null,
    }), 'utf8');
    const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('m', usage(100, 50, 0, 0), at) };
    const query = stubQuery([session]);
    query.readSession = async () => { throw new Error('read exploded'); };
    handlers = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 60_000 });
    const first = await settled(handlers);
    assert.deepEqual(totalOfWireDays(first.days), [100, 50, 0, 0], 'the failure keeps the last known contribution');
    const saved = await waitForRollup(cachePath, (parsed) => parsed.sessions !== undefined
      && parsed.sessions.s1 !== undefined && typeof parsed.sessions.s1.error === 'string');
    assert.deepEqual(saved.sessions.s1.days, tombDays, 'the error row must still carry its days');
    assert.deepEqual(saved.sessions.s1.stats, tombStats, 'and its per-day efficiency counters');
    handlers.stop();
    handlers = undefined;
    await new Promise((resolve) => setTimeout(resolve, 30));
    second = createHandlers({ get: () => undefined }, { sessionQuery: query, cachePath, aggregateTtlMs: 0 });
    const restarted = await settled(second, { force: true });
    assert.deepEqual(totalOfWireDays(restarted.days), [100, 50, 0, 0], 'the preserved contribution survives a restart');
    const day = restarted.days.find((entry) => entry.d === DAY);
    assert.ok(day !== undefined && day.s !== undefined, 'and its counters survive too');
  } finally {
    if (handlers !== undefined) handlers.stop();
    if (second !== undefined) second.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test('the rollup lock is not stolen from a live owner and a dead owner is reclaimed', async () => {
  const { mkdtemp, readFile, writeFile, utimes, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-test-'));
  const cachePath = join(dir, 'rollup.json');
  const lockPath = cachePath + '.lock';
  let handlers;
  try {
    const at = 1789000000000;
    const session = { header: { id: 's1', isSeeded: false, version: 4, createdAt: at }, inheritedEventCount: 0, events: sessionEvents('m', usage(4, 2, 0, 0), at) };
    const old = new Date(Date.now() - 60_000);
    const liveToken = String(process.pid) + ':1000:live';
    await writeFile(lockPath, liveToken + '\n', 'utf8');
    await utimes(lockPath, old, old);
    handlers = createHandlers({ get: () => undefined }, {
      sessionQuery: stubQuery([session]), cachePath, aggregateTtlMs: 60_000,
      lockTimeoutMs: 80, lockStaleMs: 20, lockHeartbeatMs: 5000,
    });
    const first = await settled(handlers);
    assert.deepEqual(totalOfWireDays(first.days), [4, 2, 0, 0], 'the scan still produces its answer');
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal((await readFile(lockPath, 'utf8')).trim(), liveToken, 'an old lock belonging to a live process is not stolen');
    await assert.rejects(readFile(cachePath, 'utf8'), { code: 'ENOENT' }, 'no rollup is written without ownership');

    const { unlink } = await import('node:fs/promises');
    await unlink(lockPath);
    await writeFile(lockPath, '2147483646:1000:dead\n', 'utf8');
    await utimes(lockPath, old, old);
    const second = await settled(handlers, { force: true });
    const saved = await waitForRollup(cachePath, (parsed) => parsed.sessions !== undefined && parsed.sessions.s1 !== undefined);
    assert.ok(saved.sessions.s1 !== undefined, 'a dead owner\'s stale lock is reclaimed and the write lands');
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(readFile(lockPath, 'utf8'), { code: 'ENOENT' }, 'the acquired lock is released after the write');
    assert.deepEqual(totalOfWireDays(second.days), [4, 2, 0, 0]);
  } finally {
    if (handlers !== undefined) handlers.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
