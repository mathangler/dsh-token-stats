/**
 * Route-layer tests for the host half.
 *
 * These drive the real `webServer` handler that `apply` registers, with fake
 * request/response objects, and prove the platform's conventions hold: the trust
 * fence runs before any read, wire faults are 4xx/5xx, and business failures are
 * HTTP 200 with a failure envelope.
 *
 * @module dsh-token-stats/test/route
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { apply, CHANNEL, Config } from '../lib/index.js';

test('the Host Config schema projects sidebarOrder and showEfficiency to the browser as volatile fields', () => {
  const defaults = Config({});
  assert.equal(typeof defaults.sidebarOrder.get, 'function', 'sidebarOrder must be a synced Config ref');
  assert.equal(defaults.sidebarOrder.get(), 50);
  assert.equal(typeof defaults.showEfficiency.get, 'function', 'showEfficiency must be a synced Config ref');
  assert.equal(defaults.showEfficiency.get(), true);
  assert.equal(defaults.maxModels, 8);
  assert.equal(defaults.retainSessions, true);
  const configured = Config({ sidebarOrder: 60, maxModels: 4, retainSessions: false, showEfficiency: false });
  assert.equal(configured.sidebarOrder.get(), 60, 'a configured value is visible through the live ref');
  assert.equal(configured.showEfficiency.get(), false, 'the documented hide switch reaches the browser half');
  assert.equal(configured.maxModels, 4, 'ordinary fields stay plain Host values');
  assert.equal(configured.retainSessions, false);
  assert.equal(Config({ sidebarOrder: -5 }).sidebarOrder.get(), -5, 'any finite number is accepted');
  assert.throws(() => Config({ maxModels: 9 }), 'maxModels cannot exceed the eight named colour slots');
});

/**
 * Install the plugin against a stub context and return the registered route.
 *
 * `inject` runs its body immediately when the named services are already
 * present, which is what a full composition looks like; the stub reports every
 * optional key as available so the eager warm-up path is exercised too.
 */
function mount(config, options = {}) {
  const routes = [];
  const disposers = [];
  const warmups = [];
  // The trust fence is read through `ctx.get('connection')`: current harnesses removed
  // `requestRejection` (the web server's route `auth` is the fence there), so a stub
  // offers it only when a test asks for a legacy composition.
  const connection = options.connection === undefined ? undefined : options.connection;
  // The projection change feed, when a test provides one: the plugin subscribes to it to
  // push updates instead of making the panel poll.
  const projections = options.projections;
  // Optional alpha.2 services used by the durable-change path.
  const sessions = options.sessions;
  const persistence = options.persistence;
  const listeners = new Map();
  const pendingInjects = [];
  let projectionsActive = options.deferProjections !== true;
  const ctx = {
    effect: (fn) => { const dispose = fn(); disposers.push(dispose); return dispose; },
    get: (name) => {
      if (name === 'connection') return connection;
      if (name === 'sessionProjections') return projectionsActive ? projections : undefined;
      if (name === 'sessions') return sessions;
      if (name === 'sessionPersistence') return persistence;
      if (name === 'std:timer') return options.stdTimer;
      if (name === 'llm') return options.llm;
      return undefined;
    },
    on: (name, listener) => {
      const list = listeners.get(name) ?? [];
      list.push(listener);
      listeners.set(name, list);
      return () => {
        const current = listeners.get(name) ?? [];
        const index = current.indexOf(listener);
        if (index >= 0) current.splice(index, 1);
      };
    },
    inject: (names, run) => {
      warmups.push(names);
      if (options.deferProjections === true && names.length === 1 && names[0] === 'sessionProjections') {
        pendingInjects.push(run);
        return;
      }
      run(ctx);
    },
    webServer: { register: (route) => { routes.push(route); return () => {}; } },
  };
  // Production uses the 700ms quiet window. Event tests only need to observe that
  // the window coalesces, so a small override keeps this file fast and deterministic.
  const effectiveConfig = config !== null && typeof config === 'object'
    ? Object.assign({ changeDebounceMs: 5 }, config)
    : config;
  apply(ctx, effectiveConfig);
  return {
    route: routes[0],
    warmups,
    disposers,
    emit: (name, ...args) => {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
    },
    eventCount: (name) => (listeners.get(name) ?? []).length,
    activateProjections: () => {
      projectionsActive = true;
      while (pendingInjects.length > 0) pendingInjects.shift()(ctx);
    },
    dispose: () => { for (const dispose of disposers) if (typeof dispose === 'function') dispose(); },
  };
}

/** A request stream carrying the given body plus the headers the code reads. */
function fakeRequest(options = {}) {
  const stream = Readable.from([Buffer.from(options.body === undefined ? '{}' : options.body, 'utf8')]);
  stream.method = options.method === undefined ? 'POST' : options.method;
  stream.headers = options.contentType === null ? {} : { 'content-type': options.contentType === undefined ? 'application/json' : options.contentType };
  stream.url = options.url === undefined ? CHANNEL + '/summary' : options.url;
  stream.rejectAs = options.rejectAs;
  return stream;
}

/** A response object that records what the handler wrote. */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk); },
  };
}

/** Run one request through the mounted route. */
async function call(options, config, mountOptions) {
  const mounted = mount(config, mountOptions);
  const res = fakeResponse();
  await mounted.route.handler(fakeRequest(options), res);
  mounted.dispose();
  let parsed = null;
  try { parsed = JSON.parse(res.body); } catch (e) { parsed = null; }
  return { res, parsed };
}

test('the route is published as a prefix on the plugin channel', () => {
  const mounted = mount();
  assert.equal(mounted.route.kind, 'prefix');
  assert.equal(mounted.route.path, CHANNEL);
  assert.equal(typeof mounted.route.handler, 'function');
  mounted.dispose();
});

test('an untrusted caller is rejected before any read', async () => {
  const { res, parsed } = await call(
    { rejectAs: 401, body: '{ not json' },
    undefined,
    { connection: { requestRejection: (req) => req.rejectAs } },
  );
  assert.equal(res.statusCode, 401);
  assert.equal(res.body, '', 'a rejected request must not receive a body');
  assert.equal(parsed, null);
});

test('a harness without requestRejection still serves, instead of throwing', async () => {
  // This is the regression the route hit when the harness moved admission into the
  // route `auth` and dropped the old method: calling it threw inside the handler, and
  // the server reported that as a bodiless 400.
  const { res, parsed } = await call({});
  assert.equal(res.statusCode, 200, 'a bodiless 400 was the old failure');
  assert.ok(parsed !== null, 'the answer must still be a JSON envelope');
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
});

test('a non-POST method is refused with 405 and an Allow header', async () => {
  const { res } = await call({ method: 'GET' });
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, 'POST');
});

test('a non-JSON content type is refused with 415', async () => {
  const { res, parsed } = await call({ contentType: 'text/plain' });
  assert.equal(res.statusCode, 415);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'token-stats/bad-request');
});

test('a missing content type is refused with 415', async () => {
  const { res } = await call({ contentType: null });
  assert.equal(res.statusCode, 415);
});

test('a malformed endpoint is refused with 404', async () => {
  const { res, parsed } = await call({ url: CHANNEL + '/summary%20extra' });
  assert.equal(res.statusCode, 404);
  assert.equal(parsed.error.code, 'token-stats/unknown-endpoint');
});

test('an unknown endpoint is refused with 404', async () => {
  const { res, parsed } = await call({ url: CHANNEL + '/nope' });
  assert.equal(res.statusCode, 404);
  assert.equal(parsed.error.code, 'token-stats/unknown-endpoint');
  assert.ok(parsed.error.message.includes('nope'));
});

test('internal handler controls are never reachable over HTTP', async () => {
  for (const endpoint of ['invalidateModelNames', 'noteUsage', 'noteDurableChange', 'stop']) {
    const { res, parsed } = await call({ url: CHANNEL + '/' + endpoint });
    assert.equal(res.statusCode, 404, endpoint + ' must stay a Host-internal method');
    assert.equal(parsed.error.code, 'token-stats/unknown-endpoint');
  }
});

test('an oversized body is refused with 413', async () => {
  const { res, parsed } = await call({ body: 'x'.repeat(70 * 1024) });
  assert.equal(res.statusCode, 413);
  assert.equal(parsed.error.code, 'token-stats/too-large');
});

test('a non-JSON body is refused with 400', async () => {
  const { res, parsed } = await call({ body: '{ not json' });
  assert.equal(res.statusCode, 400);
  assert.equal(parsed.error.code, 'token-stats/bad-request');
});

test('an empty body is accepted as an empty payload', async () => {
  const { res, parsed } = await call({ body: '   ' });
  assert.equal(res.statusCode, 200);
  assert.equal(parsed.ok, false, 'the composition has no sessionQuery, so the business call must fail loudly');
  assert.equal(parsed.error.code, 'token-stats/no-session-query');
});

test('a business failure is HTTP 200 with a failure envelope', async () => {
  const { res, parsed } = await call({});
  assert.equal(res.statusCode, 200);
  assert.equal(parsed.ok, false);
  assert.equal(typeof parsed.error.message, 'string');
  assert.ok(parsed.error.message.length > 0, 'the panel needs a reason, not just a code');
});

test('a successful call answers the value envelope with the payload', async () => {
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 's1', isSeeded: false } }],
    listEvents: async () => [{ seq: 0 }, { seq: 1 }],
    readSession: async () => ({
      session: { id: 's1' },
      inheritedEventCount: 0,
      events: [
        { type: 'turn/start', time: 1789000000000, data: { turn: 1 } },
        { type: 'step/start', time: 1789000000000, data: { step: 1 } },
        {
          type: 'assistant/message',
          time: 1789000000000,
          data: {
            turn: 1,
            step: 1,
            usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 0 },
            message: { source: { kind: 'model', provider: 'prov', model: 'mod' } },
          },
        },
        { type: 'turn/end', time: 1789000000001, data: { turn: 1 } },
      ],
    }),
  };
  // A cold host answers "warming up" at once instead of blocking the request for the
  // whole scan, so the numbers arrive on a follow-up — exactly what the panel does.
  // The mount is held open across both requests, because each fresh mount is a new
  // handler with nothing in it.
  const mounted = mount({ sessionQuery, cachePath: null });
  const first = fakeResponse();
  await mounted.route.handler(fakeRequest({}), first);
  const firstParsed = JSON.parse(first.body);
  assert.equal(first.statusCode, 200);
  assert.equal(firstParsed.ok, true);
  assert.equal(firstParsed.value.warming, true, 'the first answer must not wait for a scan');
  let res = first;
  let parsed = firstParsed;
  for (let i = 0; i < 200 && parsed.value.warming === true; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    res = fakeResponse();
    await mounted.route.handler(fakeRequest({}), res);
    parsed = JSON.parse(res.body);
  }
  mounted.dispose();
  assert.equal(res.statusCode, 200);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.warming, undefined, 'a follow-up carries the scan output');
  assert.equal(parsed.value.models.length, 1);
  assert.equal(parsed.value.models[0].key, 'prov/mod');
  assert.deepEqual(parsed.value.models[0].buckets, [10, 4, 1, 0]);
  assert.equal(parsed.value.scope.read, 1);
  assert.equal(parsed.value.days.length, 1);
  assert.deepEqual(parsed.value.days[0].b, [10, 4, 1, 0]);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('the route declares the platform fence, and the legacy one is honoured', async () => {
  // The current fence is the route's own `auth`: the server refuses an unauthenticated
  // caller before the handler runs, so the handler never fences by itself.
  const mounted = mount();
  assert.equal(mounted.route.auth, 'required', 'the route must require an admitted Peer');
  mounted.dispose();

  // On a harness that still has the old explicit fence, it is consulted first.
  let consulted = 0;
  const legacy = mount(undefined, {
    connection: { requestRejection: () => { consulted += 1; return 401; } },
  });
  assert.equal(legacy.route.auth, 'required');
  const res = fakeResponse();
  await legacy.route.handler(fakeRequest({}), res);
  assert.equal(consulted, 1, 'the legacy fence must be consulted when the harness has one');
  assert.equal(res.statusCode, 401);
  legacy.dispose();

  // A connection service that exists but no longer carries the method is not a fault.
  let served = 0;
  const modern = mount(undefined, { connection: { admit: () => ({ kind: 'allow' }) } });
  const ok = fakeResponse();
  await modern.route.handler(fakeRequest({}), ok);
  assert.equal(ok.statusCode, 200);
  served += 1;
  assert.equal(served, 1);
  modern.dispose();
});

/**
 * The panel's stream endpoint.
 *
 * `GET <channel>/events` must answer as a stream instead of a body envelope, and it must
 * not be mistaken for a bad POST: the panel opens it once and keeps it, so the handler
 * leaves the response open rather than ending it.
 */
test('the events endpoint answers as a stream, not as a body', async () => {
  const mounted = mount();
  const frames = [];
  const res = {
    statusCode: 0,
    headers: {},
    ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    write(frame) { frames.push(String(frame)); },
    end() { this.ended = true; },
  };
  const listeners = {};
  const req = { method: 'GET', url: CHANNEL + '/events', headers: {}, on: (event, listener) => { listeners[event] = listener; } };

  await mounted.route.handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.ok(frames.some((frame) => frame.startsWith('retry:')), 'the stream advertises its reconnect delay');
  assert.equal(res.ended, false, 'the response stays open for the life of the panel');

  // A method this route does not serve is still refused with 405, not streamed.
  const rejected = fakeResponse();
  await mounted.route.handler(fakeRequest({ method: 'GET', url: CHANNEL + '/summary' }), rejected);
  assert.equal(rejected.statusCode, 405);
  assert.equal(rejected.headers.allow, 'POST');

  mounted.dispose();
});

/**
 * A settlement with no panel attached must not start a scan: the host keeps listening,
 * but scanning for an audience of zero is pure waste. Once a stream is open, the same
 * settlement does scan and is broadcast.
 */
test('a settlement with no panel attached starts no scan', async () => {
  let listener = null;
  const projections = { onChanged: (fn) => { listener = fn; return () => { listener = null; }; } };
  let listings = 0;
  const sessionQuery = {
    listSessions: async () => { listings += 1; return []; },
    readSession: async () => ({ session: {}, inheritedEventCount: 0, events: [] }),
  };
  const mounted = mount({ sessionQuery, cachePath: null, aggregateTtlMs: 0 }, { projections });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const before = listings;
  listener({ id: 'panel-test' }, 'tokenUsage', { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1 }, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(listings, before, 'no panel is attached, so the settlement must not scan');

  // Attach one panel to the push channel.
  const frames = [];
  const res = {
    statusCode: 0,
    headers: {},
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(frame) { frames.push(String(frame)); },
    end() {},
  };
  await mounted.route.handler({ method: 'GET', url: CHANNEL + '/events', headers: {}, on: () => {} }, res);
  listener({ id: 'panel-test' }, 'tokenUsage', { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 2 }, 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(listings > before, 'with a panel attached the settlement scans');
  assert.ok(frames.some((frame) => frame.startsWith('event: changed')), 'and the panel is told');
  mounted.dispose();
});

/**
 * The change feed is what makes a press unnecessary: when the platform records usage,
 * the host scans once and every open panel hears about it. A change to any other
 * projection unit must not wake the panel — `contextPressure` moves constantly and has
 * nothing to do with the numbers this panel shows.
 */
test('a recorded settlement is pushed to an open panel, other units are not', async () => {
  let listener = null;
  let unsubscribed = 0;
  const projections = {
    onChanged: (fn) => {
      listener = fn;
      return () => { unsubscribed += 1; listener = null; };
    },
  };
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount({ sessionQuery, cachePath: null, aggregateTtlMs: 60_000 }, { projections });
  // Let the eager warm-up scan finish before attaching a stream, so the only frame
  // this test counts is the one caused by the recorded settlement below.
  await new Promise((resolve) => setTimeout(resolve, 60));
  const frames = [];
  const res = {
    statusCode: 0,
    headers: {},
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(frame) { frames.push(String(frame)); },
    end() {},
  };
  await mounted.route.handler({ method: 'GET', url: CHANNEL + '/events', headers: {}, on: () => {} }, res);
  const changedFrames = () => frames.filter((frame) => frame.startsWith('event: changed')).length;
  assert.equal(changedFrames(), 0);

  listener({}, 'contextPressure', {}, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(changedFrames(), 0, 'a unit this panel does not show must not trigger a scan');

  listener({ id: 's1' }, 'tokenUsage', { uncachedInputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(changedFrames(), 1, 'the settlement reaches the panel without a click');

  mounted.dispose();
  assert.equal(unsubscribed, 1, 'unloading the plugin unsubscribes from the feed');
});

test('the projection feed subscribes when sessionProjections becomes active later', async () => {
  let listener = null;
  let unsubscribed = 0;
  const projections = {
    onChanged: (fn) => {
      listener = fn;
      return () => { unsubscribed += 1; listener = null; };
    },
  };
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    { projections, deferProjections: true },
  );
  assert.equal(listener, null, 'no listener is attached before the registry is active');
  await new Promise((resolve) => setTimeout(resolve, 50));
  mounted.activateProjections();
  assert.equal(typeof listener, 'function', 'the deferred inject callback subscribes once active');

  // A fresh aggregate now advertises push: true.
  const refreshed = fakeResponse();
  await mounted.route.handler(fakeRequest({ url: CHANNEL + '/refresh', body: '{}' }), refreshed);
  assert.equal(JSON.parse(refreshed.body).value.push, true, 'the payload advertises the now-active feed');

  const frames = [];
  const res = {
    statusCode: 0,
    headers: {},
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(frame) { frames.push(String(frame)); },
    end() {},
  };
  await mounted.route.handler({ method: 'GET', url: CHANNEL + '/events', headers: {}, on: () => {} }, res);
  listener({ id: 's1' }, 'tokenUsage', { uncachedInputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, 1);
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.ok(frames.some((frame) => frame.startsWith('event: changed')), 'an event reaches the stream after late activation');
  mounted.dispose();
  assert.equal(unsubscribed, 1, 'unloading the plugin disposes the late subscription');
});

test('a change with no stream attached is remembered and scanned on the next summary', async () => {
  let listener = null;
  const projections = {
    onChanged: (fn) => { listener = fn; return () => { listener = null; }; },
  };
  let listings = 0;
  const sessionQuery = {
    listSessions: async () => { listings += 1; return []; },
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    { projections },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  const before = listings;
  listener({ id: 's1' }, 'tokenUsage', { uncachedInputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(listings, before, 'no scan runs when the debounce fires with zero streams attached');

  const res = fakeResponse();
  await mounted.route.handler(fakeRequest({ body: '{}' }), res);
  const value = JSON.parse(res.body).value;
  assert.equal(value.stale, true, 'the dirty revision makes the answer stale even inside the TTL');
  assert.equal(value.pending, true, 'and reports the queued follow-up scan');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(listings > before, 'the summary request starts the overdue scan');
  mounted.dispose();
});

test('a persistence flush for a still-live session is left to the projection feed', async () => {
  let stats = 0;
  let lists = 0;
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => { lists += 1; return []; },
    stat: async () => { stats += 1; return undefined; },
  };
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    {
      projections: { onChanged: () => () => {} },
      sessions: { get: (id) => (id === 'live' ? { id } : undefined) },
      persistence,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const statsBefore = stats;
  const listsBefore = lists;
  mounted.emit('session-persistence/flush', ['live']);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(stats, statsBefore, 'a live flush must not trigger a point store check');
  assert.equal(lists, listsBefore, 'nor a store backfill');
  mounted.dispose();
});

test('a hidden durable change from flush is reconciled from the scan listing and pushed', async () => {
  const checked = [];
  let lists = 0;
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => { lists += 1; return []; },
    stat: async (id) => { checked.push(id); return undefined; },
  };
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    {
      projections: { onChanged: () => () => {} },
      sessions: { get: () => undefined },
      persistence,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(lists, 1, 'the first scan did its one full listing');
  const frames = [];
  const res = {
    statusCode: 0,
    headers: {},
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(frame) { frames.push(String(frame)); },
    end() {},
  };
  await mounted.route.handler({ method: 'GET', url: CHANNEL + '/events', headers: {}, on: () => {} }, res);
  mounted.emit('session-persistence/flush', ['gone']);
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.deepEqual(checked, [], 'no per-id stat is needed while the scan already holds a full store listing');
  assert.equal(lists, 2, 'the follow-up scan takes one store listing that serves the revision map and backfill');
  assert.ok(frames.some((frame) => frame.startsWith('event: changed')), 'the reconciled result reaches the panel');
  mounted.dispose();
});

test('a hidden durable flush with no panel is remembered and checked by the next summary scan', async () => {
  const checked = [];
  let lists = 0;
  const persistence = {
    persistenceId: '["jsonl","C:/store"]',
    list: async () => { lists += 1; return []; },
    stat: async (id) => { checked.push(id); return undefined; },
  };
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    {
      projections: { onChanged: () => () => {} },
      sessions: { get: () => undefined },
      persistence,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  mounted.emit('session-persistence/flush', ['hidden']);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(checked, [], 'no panel is attached, so the debounce itself scans nothing');
  const res = fakeResponse();
  await mounted.route.handler(fakeRequest({ body: '{}' }), res);
  const value = JSON.parse(res.body).value;
  assert.equal(value.stale, true, 'the durable change still makes the cached answer stale');
  assert.equal(value.pending, true, 'and schedules the follow-up scan');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(checked, [], 'the summary scan uses its single store listing instead of per-id stats');
  assert.equal(lists, 2, 'the summary starts one scan with one store listing');
  mounted.dispose();
});

test('the std:timer service owns the debounce and is cancelled on unload', async () => {
  const scheduled = [];
  const stdTimer = {
    timeout(callback, delay) {
      const entry = { callback, delay, cancelled: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
  };
  let listener = null;
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000, changeDebounceMs: 700 },
    {
      projections: { onChanged: (fn) => { listener = fn; return () => { listener = null; }; } },
      sessions: { get: () => undefined },
      persistence: { list: async () => [], stat: async () => undefined },
      stdTimer,
    },
  );
  assert.equal(scheduled.length, 1, 'the warm-up uses std:timer');
  assert.equal(scheduled[0].delay, 0);
  mounted.emit('session-persistence/flush', ['hidden']);
  const debounce = scheduled.find((entry) => entry.delay === 700);
  assert.ok(debounce !== undefined, 'the change debounce also uses std:timer');
  mounted.dispose();
  assert.equal(scheduled[0].cancelled, true, 'unload cancels the warm-up timer');
  assert.equal(debounce.cancelled, true, 'unload cancels the pending change debounce');
  assert.equal(mounted.eventCount('session-persistence/flush'), 0, 'unload releases the flush subscription');
});

test('llm/models-updated is subscribed through the optional llm feed and released on unload', () => {
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    { llm: { listModels: async () => [] } },
  );
  assert.equal(mounted.eventCount('llm/models-updated'), 1, 'the model metadata feed is subscribed');
  assert.ok(mounted.warmups.some((names) => names.length === 1 && names[0] === 'llm'), 'llm stays an optional injection');
  mounted.dispose();
  assert.equal(mounted.eventCount('llm/models-updated'), 0, 'unload releases the model metadata feed');
});

test('unload and peer abort close open event streams', async () => {
  const sessionQuery = {
    listSessions: async () => [],
    listEvents: async () => [],
    readSession: async () => { throw new Error('no sessions'); },
  };
  const mounted = mount(
    { sessionQuery, cachePath: null, aggregateTtlMs: 60_000 },
    { projections: { onChanged: () => () => {} } },
  );
  const makeStream = () => ({
    statusCode: 0,
    headers: {},
    ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write() {},
    end() { this.ended = true; },
  });
  const request = { method: 'GET', url: CHANNEL + '/events', headers: {}, on: () => {} };
  const aborted = makeStream();
  const controller = new AbortController();
  await mounted.route.handler({ ...request }, aborted, { signal: controller.signal });
  assert.equal(aborted.ended, false, 'a live peer keeps its stream open');
  controller.abort();
  assert.equal(aborted.ended, true, 'aborting the peer signal actually closes the stream');

  const lingering = makeStream();
  await mounted.route.handler({ ...request }, lingering);
  assert.equal(lingering.ended, false);
  mounted.dispose();
  assert.equal(lingering.ended, true, 'unloading the plugin closes every remaining stream');
});
