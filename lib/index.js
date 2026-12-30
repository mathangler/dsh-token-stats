/**
 * dsh-token-stats — host half.
 *
 * A Cordis plugin row (`name: 'dsh-token-stats'`) that publishes one JSON route
 * on the composition's `webServer` and dispatches it onto the method map from
 * `host-core.js`. The plugin is self-contained: no profile patch, no code
 * generation, no lifecycle script.
 *
 * Why it registers its own route instead of using `connection.rpc.handle(...)`:
 * that helper registers the channel through `owner.webServer`, where `owner` is
 * the Connection service's context. In cordis 4.x a service context is a shadow
 * whose service lookups resolve in the PROVIDER's fiber chain, so `webServer`
 * would have to be injected by the *connection* row rather than by this one.
 * Registering directly on our own `webServer` avoids that, and is the pattern
 * the shipped `@deepseek-ai/dsh-host-open-in-app` host plugin uses.
 *
 * Security is not hand-rolled: the route declares `auth: 'required'`, so the
 * composition's own admission (Host/Origin fence plus the browser login token)
 * refuses an unauthenticated caller before this handler runs, and hands an
 * admitted `peer` in. Harnesses that predate the route `auth` field are covered
 * by the older `connection.requestRejection` fence, probed at mount time so a
 * server that no longer has it cannot throw from inside a request.
 *
 * @module dsh-token-stats
 */
import { createEventHub, createHandlers, StatsError } from './host-core.js';
import z from '@deepseek-ai/schemastery';

/** Cordis plugin name reported to the loader. */
const name = 'token-stats';

/**
 * Row config.
 *
 * `sidebarOrder` is `.volatile()` so the Host projects it into the browser
 * half's synced Config (the left sidebar order can then be changed in
 * `cordis.patch.yml` without editing code); the ordinary fields stay on the
 * Host. Unknown keys — the core's test seams such as `cachePath` — pass
 * through Schemastery untouched.
 */
export const Config = z.object({
  // The browser palette has eight named-model slots; a larger value used to
  // render the extra models in the neutral folded-tail colour.
  maxModels: z.number().step(1).min(1).max(8).default(8),
  retainSessions: z.boolean().default(true),
  sidebarOrder: z.number().default(50).volatile(),
  // Synced to the browser half so `showEfficiency: false` actually hides the card.
  // Before 0.12 the option was read on the client from a plain config object, but only
  // volatile Host fields cross that boundary — the documented switch silently did nothing.
  showEfficiency: z.boolean().default(true).volatile(),
});

/**
 * `webServer` carries the route. The trust fence is no longer a required
 * dependency: the route's own `auth: 'required'` is what fences a request on a
 * current harness, and the legacy `connection.requestRejection` is read
 * opportunistically through `ctx.get(...)` (see `createLegacyFence`). Requiring
 * `connection` here would also make the plugin wait on a service it does not
 * need. The session, persistence, projection and model services are read
 * optionally through `ctx.get(...)` by host-core, so a composition without them
 * degrades to a visible error instead of a boot failure — and one without the
 * projection services simply loses the fast path and folds the logs itself.
 */
const inject = ['webServer'];

/**
 * Make a small, rate-limited logger from the Cordis logger service.
 *
 * Persistence failures used to be swallowed in empty catch blocks, so a read-only or
 * failing rollup showed up only as "the numbers stopped changing". Only static
 * persistence-level messages are passed here — never session ids, prompts or token
 * counts. Repeated identical messages are limited to one per minute.
 *
 * @param ctx - host plugin context.
 * @returns `(level, message) => void`.
 */
function createHostLogger(ctx) {
  let logger = null;
  try {
    const service = ctx !== undefined && ctx !== null ? ctx.logger : null;
    logger = typeof service === 'function' ? service('dsh-token-stats') : service;
  } catch (e) {
    logger = null;
  }
  const recent = new Map();
  return (level, message) => {
    try {
      const method = logger !== null && logger !== undefined ? logger[level] : undefined;
      if (typeof method !== 'function') return;
      const text = String(message);
      const key = level + ':' + text.slice(0, 120);
      const now = Date.now();
      if (now - (recent.get(key) ?? 0) < 60_000) return;
      if (recent.size > 100) recent.clear();
      recent.set(key, now);
      method.call(logger, text);
    } catch (e) {
      // Logging must never break a request or the platform's event drive.
    }
  };
}

/** Absolute route prefix owned by this plugin; must match the client half. */
const CHANNEL = '/token-stats';

/** Panel requests are small JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * How long the change feed waits before scanning once.
 *
 * `tokenUsage` changes per settled assistant message, so a working turn would otherwise
 * trigger a scan every few seconds. One quiet window collapses a burst of them into a
 * single scan that every open panel is told about.
 */
const CHANGE_DEBOUNCE_MS = 700;

/** One endpoint segment: the names host-core exports, and nothing else. */
const ENDPOINT_RE = /^[A-Za-z0-9_$.-]+$/;

/**
 * The only handler methods the HTTP channel may invoke.
 *
 * `createHandlers()` also returns internal control methods such as the change
 * feeds and `stop`; those are for this Host module, never for a browser request.
 * Keeping the public surface explicit stops a future internal helper from
 * silently becoming a remote endpoint.
 */
const PUBLIC_ENDPOINTS = new Set(['summary', 'refresh']);

/**
 * Schedule one host-side timeout, preferring the platform `std:timer` service.
 *
 * The timer service moved from `timer` to `std:timer` in 0.4.0-alpha.2. It is
 * read through `ctx.get('std:timer')`: property access (`ctx.std.timer`) requires
 * the plugin to inject that service, and this plugin deliberately keeps optional
 * services optional so a minimal composition still activates. Using the helper's
 * returned disposer lets unload cancel a pending quiet window or warm-up even
 * when the host fiber unloads first. Older compositions without the service keep
 * the native timer, annotated with `unref` so a debounce never keeps a process
 * alive.
 *
 * @param ctx - host plugin context.
 * @param callback - invoked after the delay.
 * @param delay - milliseconds.
 * @returns `{ cancel, unref }`; cancel is idempotent.
 */
function startTimer(ctx, callback, delay) {
  let cancel = null;
  let active = true;
  const fire = () => {
    if (!active) return;
    active = false;
    callback();
  };
  try {
    const timer = ctx !== undefined && ctx !== null && typeof ctx.get === 'function'
      ? ctx.get('std:timer')
      : undefined;
    if (timer !== undefined && timer !== null && typeof timer.timeout === 'function') {
      const dispose = timer.timeout(fire, delay);
      if (typeof dispose === 'function') cancel = dispose;
    }
  } catch (e) {
    // An old/partial context exposes no timer service; use the native path below.
    cancel = null;
  }
  if (cancel === null) {
    const handle = setTimeout(fire, delay);
    if (handle !== undefined && handle !== null && typeof handle.unref === 'function') handle.unref();
    cancel = () => clearTimeout(handle);
  }
  return {
    unref() { return this; },
    cancel() {
      if (!active) return;
      active = false;
      try { cancel(); } catch (e) { /* already fired or disposed */ }
    },
  };
}

/**
 * The older explicit trust fence, when the composition still has one.
 *
 * `connection.requestRejection(req)` used to answer the admission status for a
 * request (or `undefined` when it may proceed). Newer harnesses moved admission
 * into the web server's route `auth` and removed the method, so calling it
 * unconditionally threw a `TypeError` from inside the handler — which the server
 * reports as a bodiless `400`, surfacing in the panel as "HTTP 400 with a
 * non-JSON body". Probing with `ctx.get` keeps this correct on both: a harness
 * without the method simply relies on the route `auth`.
 *
 * @param ctx - the plugin context.
 * @returns a fence `(req) => status | undefined`, or null when unavailable.
 */
function createLegacyFence(ctx) {
  let connection;
  try {
    connection = ctx.get('connection');
  } catch (e) {
    return null;
  }
  if (connection === null || connection === undefined) return null;
  const reject = connection.requestRejection;
  if (typeof reject !== 'function') return null;
  return (req) => reject.call(connection, req);
}

/** Success envelope; the client half unwraps `value`. */
const ok = (value) => ({ ok: true, value });

/** Failure envelope; the client half surfaces `error.message`. */
const fail = (code, message, details) => ({ ok: false, error: { code, message, details: details === undefined ? {} : details } });

/** JSON response. `no-store`: every answer is a live fact about this machine. */
function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/**
 * Run one endpoint and answer it with the platform's envelope convention.
 * @param handlers - the host-core method map.
 * @param endpoint - validated endpoint name.
 * @param req - incoming request.
 * @param res - outgoing response.
 */
async function dispatch(handlers, endpoint, req, res) {
  const fn = PUBLIC_ENDPOINTS.has(endpoint) && Object.prototype.hasOwnProperty.call(handlers, endpoint)
    ? handlers[endpoint]
    : undefined;
  if (typeof fn !== 'function') {
    sendJson(res, 404, fail('token-stats/unknown-endpoint', 'unknown endpoint ' + JSON.stringify(endpoint)));
    return;
  }
  const raw = await readBoundedBody(req);
  if (raw === null) {
    sendJson(res, 413, fail('token-stats/too-large', 'request body exceeds ' + MAX_BODY_BYTES + ' bytes'));
    return;
  }
  let payload = {};
  if (raw.trim() !== '') {
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      sendJson(res, 400, fail('token-stats/bad-request', 'body is not valid JSON'));
      return;
    }
  }
  try {
    const args = payload !== null && typeof payload === 'object' ? payload : {};
    sendJson(res, 200, ok(await fn(args)));
  } catch (error) {
    // Business failures are answered as HTTP 200 with a failure envelope, the
    // convention the platform's own channels use, so the panel can show the
    // reason instead of a generic transport fault.
    const code = error instanceof StatsError ? error.code : 'token-stats/internal';
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, 200, fail(code, message));
  }
}

/**
 * Host plugin body: publish the route and schedule one warm-up scan.
 * @param ctx - Host Cordis context.
 * @param config - optional row config, forwarded to the core as its options.
 */
function apply(ctx, config) {
  // The row's config goes straight through: the core's own defaults are the live
  // panel's behaviour (a press waits briefly for its own scan), and a test that wants
  // something else overrides that one option. `changeDebounceMs` is an optional test
  // seam; production uses the quiet window below.
  const options = config === undefined || config === null ? {} : config;
  const changeDebounceMs = typeof options.changeDebounceMs === 'number' && Number.isFinite(options.changeDebounceMs)
    ? Math.max(0, options.changeDebounceMs) : CHANGE_DEBOUNCE_MS;
  // One stream hub for every open panel, and the flag the payload reports so a panel
  // only opens a stream the host can actually feed.
  const hub = createEventHub();
  let feedActive = false;

  /**
   * Scan once after the platform records usage, then tell the panels.
   *
   * The feed reports every projection change, and `tokenUsage` changes once per settled
   * assistant message — several per turn. Coalescing them means a busy turn costs one
   * scan per quiet window instead of one per settlement, and every panel still hears
   * about the result.
   */
  let pending = null;
  const notifySoon = (handlers) => {
    if (pending !== null) return;
    pending = startTimer(ctx, () => {
      pending = null;
      // Nobody is looking. The change is already recorded in the handler's dirty
      // revision/live totals; the next panel open or reconnect asks for a summary,
      // which sees the revision lag and starts the scan then. Scanning for an audience
      // of zero would only spend CPU, and dropping the revision would make the panel
      // serve an old aggregate as fresh until its TTL expired.
      if (hub.size() === 0) return;
      // Automatic updates are revision/TTL-gated by the host. Only an explicit click
      // calls the forcing `refresh` endpoint; a debounced platform change is just a
      // fresh reason to ask for the maintained aggregate.
      Promise.resolve(handlers.summary({})).catch(() => {});
    }, changeDebounceMs);
    pending.unref();
  };
  // A plugin unload inside the quiet window must not leave a scan callback behind.
  ctx.effect(() => () => {
    if (pending !== null) {
      pending.cancel();
      pending = null;
    }
  }, 'dsh-token-stats: change debounce timer');

  // The payload reports whether a stream will deliver anything, so the panel never opens
  // one against a host whose change feed is absent.
  const runtime = Object.assign({}, options, {
    push: () => feedActive,
    streams: () => hub.size(),
    // Every successful scan — push-triggered, catch-up continuation, press or
    // periodic reconciliation — broadcasts only after its aggregate is published.
    onPublished: () => { hub.broadcast(); },
    log: createHostLogger(ctx),
  });
  const handlers = createHandlers(ctx, runtime);

  // Even when optional services never mount, unloading must cancel queued maintenance
  // and timers. Previously this cleanup lived inside an `inject` of all four optional
  // services, so a composition missing `llm` or `sessionPersistence` never registered it.
  ctx.effect(() => () => { handlers.stop(); }, 'dsh-token-stats: stop scheduling');

  // Warm the aggregate as soon as the services this plugin reads are mounted,
  // rather than on the first request. The scan is dominated by reading session
  // logs once (see host-core), so paying it here means the first panel open is
  // answered from memory. `inject` holds this body until `sessionQuery` exists,
  // and a re-run (the service appearing later, or a locale reload) simply scans
  // again; nothing else here depends on how often it runs.
  ctx.inject(['sessionQuery'], () => {
    // Only the query service is required to scan. Persistence/projections/llm are
    // consulted through ctx.get on every scan; waiting for all four here meant an
    // optional service that never mounted also disabled the warm-up entirely.
    // Deferred one macrotask so the scan cannot run inside service initialization,
    // where a synchronous read would block the mounting fiber.
    const timer = startTimer(ctx, () => {
      Promise.resolve(handlers.summary({})).catch(() => {});
    }, 0);
    timer.unref();
    ctx.effect(() => () => {
      timer.cancel();
    }, 'dsh-token-stats: eager warm-up');
  });

  // Push instead of poll: the projection registry reports every change the platform
  // records, so an open panel hears about new usage instead of asking on a timer.
  //
  // The subscription must wait for the optional service to become ACTIVE. Reading
  // `ctx.get('sessionProjections')` once inside a synchronous effect raced plugin
  // activation: if the projection registry had not mounted yet the read was
  // `undefined`, `feedActive` stayed false forever and the panel silently lost push.
  // `ctx.inject` runs its callback when the service is available and re-arms it if
  // the service reloads; registering the listener inside that scope means unloading
  // the plugin also disposes it.
  ctx.inject(['sessionProjections'], (scope) => {
    const owner = scope !== undefined && scope !== null && typeof scope.effect === 'function' ? scope : ctx;
    const readProjections = () => {
      try {
        const scoped = scope !== undefined && scope !== null && typeof scope.get === 'function'
          ? scope.get('sessionProjections')
          : undefined;
        if (scoped !== undefined && scoped !== null) return scoped;
      } catch (e) {
        // Fall through to the outer lookup.
      }
      try {
        return ctx.get('sessionProjections');
      } catch (e) {
        return undefined;
      }
    };
    owner.effect(() => {
      const projections = readProjections();
      if (projections === undefined || projections === null || typeof projections.onChanged !== 'function') {
        feedActive = false;
        return undefined;
      }
      let dispose;
      try {
        // `tokenUsage` is the only unit this plugin reports; the feed carries every unit.
        dispose = projections.onChanged((session, key, value, seq) => {
          if (key !== 'tokenUsage') return;
          const id = session !== null && session !== undefined ? session.id : undefined;
          try {
            if (handlers.noteUsage(id, value, seq) === true) notifySoon(handlers);
          } catch (e) {
            // A malformed projection value must not break the platform's event drive;
            // the dirty revision is simply not advanced for this event.
          }
        });
      } catch (e) {
        feedActive = false;
        return undefined;
      }
      // Set only after a successful subscription, so the panel never opens a stream
      // the host cannot feed.
      feedActive = true;
      // A harness whose feed ignores the key argument would notify on every projection
      // change; the debounce keeps that to one scan per quiet window either way.
      return () => {
        feedActive = false;
        if (typeof dispose === 'function') dispose();
      };
    }, 'dsh-token-stats: projection change feed');
  });

  // Durable changes outside the live `tokenUsage` feed (deletion, restoration,
  // migration, external writes). Alpha.2 emits this after coalescing; older
  // hosts never do, so their periodic store backfill is unchanged. Live sessions
  // are already covered by the projection feed and are not re-scanned just
  // because their write-behind log flush landed.
  ctx.inject(['sessionPersistence'], (scope) => {
    const owner = scope !== undefined && scope !== null && typeof scope.effect === 'function' ? scope : ctx;
    if (typeof owner.on !== 'function') return;
    const readSessions = () => {
      for (const source of [scope, ctx]) {
        if (source === undefined || source === null || typeof source.get !== 'function') continue;
        try {
          const sessions = source.get('sessions');
          if (sessions !== undefined && sessions !== null) return sessions;
        } catch (e) {
          // Try the outer context; a missing optional service is not an error.
        }
      }
      return undefined;
    };
    const onFlush = (sessionIds) => {
      try {
        if (Array.isArray(sessionIds)) {
          if (sessionIds.length === 0) return;
          const sessions = readSessions();
          if (sessions !== undefined && typeof sessions.get === 'function') {
            let hidden = false;
            for (const id of sessionIds) {
              if (id === undefined || id === null) continue;
              let live;
              try { live = sessions.get(id); } catch (e) { live = undefined; }
              if (live === undefined) { hidden = true; break; }
            }
            if (!hidden) return;
          }
        }
        if (handlers.noteDurableChange(sessionIds) === true) notifySoon(handlers);
      } catch (e) {
        // A malformed notification must never break the persistence backend's drive.
      }
    };
    owner.effect(() => {
      const dispose = owner.on('session-persistence/flush', onFlush);
      return typeof dispose === 'function' ? dispose : undefined;
    }, 'dsh-token-stats: persistence flush feed');
  });

  // Model display metadata can change without any session log changing (a
  // provider renames a model, or activates another catalog). Invalidate the
  // names resolved for that provider and mark the aggregate dirty so the next
  // summary rebuilds the labels; no new token scan is needed when no open panel
  // is listening. Older hosts never emit this event and keep the TTL refresh.
  ctx.inject(['llm'], (scope) => {
    const owner = scope !== undefined && scope !== null && typeof scope.effect === 'function' ? scope : ctx;
    if (typeof owner.on !== 'function') return;
    owner.effect(() => {
      const dispose = owner.on('llm/models-updated', (provider) => {
        try {
          if (handlers.invalidateModelNames(provider) === true) notifySoon(handlers);
        } catch (e) {
          // A malformed provider notification must never break the platform's event drive.
        }
      });
      return typeof dispose === 'function' ? dispose : undefined;
    }, 'dsh-token-stats: model metadata feed');
  });

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: CHANNEL,
        // The platform's fence, first: an unauthenticated caller is refused by the
        // server before this handler runs, and never reaches a body read. `required`
        // is also the server's documented default; stating it keeps the intent
        // explicit if that default ever changes.
        auth: 'required',
        handler: async (req, res, peer) => {
          // A harness that predates the `auth` field still has the old explicit
          // fence, which is applied here when it exists. A harness that has dropped
          // it must not crash inside a request — the server would turn the throw into
          // a bare 400, which is exactly the failure this guard removes.
          const legacyFence = createLegacyFence(ctx);
          if (legacyFence !== null) {
            const rejection = legacyFence(req);
            if (rejection !== undefined) {
              res.statusCode = rejection;
              res.end();
              return;
            }
          }
          const pathname = new URL(String(req.url), 'http://localhost').pathname;
          const endpoint = pathname.slice(CHANNEL.length).replace(/^\//, '');
          // The panel's push channel. It is a stream, so it is answered before the body
          // rules below, and it holds the response open instead of ending it.
          if (req.method === 'GET' && endpoint === 'events') {
            // The peer's signal ends when this browser connection's admission scope
            // ends; passing it closes the stream even if the socket lingers.
            hub.add(req, res, peer !== null && peer !== undefined ? peer.signal : undefined);
            return;
          }
          if (req.method !== 'POST') {
            res.statusCode = 405;
            res.setHeader('allow', 'POST');
            res.end();
            return;
          }
          const mediaType = String(req.headers['content-type'] || '')
            .split(';', 1)[0]
            .trim()
            .toLowerCase();
          if (mediaType !== 'application/json') {
            sendJson(res, 415, fail('token-stats/bad-request', 'content type must be application/json'));
            return;
          }
          if (!ENDPOINT_RE.test(endpoint)) {
            sendJson(res, 404, fail('token-stats/unknown-endpoint', 'malformed endpoint'));
            return;
          }
          await dispatch(handlers, endpoint, req, res);
        },
      }),
    `dsh-token-stats: ${CHANNEL} route`,
  );

  // A plugin unload/reload closes every open SSE stream; the browser's EventSource
  // reconnects to the next instance automatically. Without this the old hub's
  // heartbeat timers kept running after the plugin was gone.
  ctx.effect(() => () => { hub.close(); }, 'dsh-token-stats: event streams');
}

export { apply, inject, name, CHANNEL };
