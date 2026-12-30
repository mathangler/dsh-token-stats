/**
 * dsh-token-stats — Server-Sent-Events hub.
 *
 * One response per open panel; closing the request or peer signal removes it.
 * Transport-only and independent of the statistics engine.
 *
 * @module dsh-token-stats/event-hub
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
