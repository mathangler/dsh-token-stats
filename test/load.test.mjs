/**
 * Load-layer tests for the browser half.
 *
 * The bundle is a classic script, so it is evaluated here with a fake
 * `window`/`document`. Every assertion that claims "the code did X" also counts
 * the calls that prove it, because the expensive failure mode this suite exists
 * to catch is a branch that silently early-returns (the reference plugin shipped
 * a broken nav glyph twice while its suite stayed green for exactly that reason).
 *
 * @module dsh-token-stats/test/load
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Minimal element good enough for the bundle's DOM use. */
function makeElement(tag, scans) {
  return {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    attributes: {},
    dataset: {},
    textContent: '',
    isConnected: true,
    parentNode: null,
    firstElementChild: null,
    children: [],
    setAttribute(name, value) { this.attributes[name] = String(value); },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    remove() { this.isConnected = false; },
    querySelectorAll() { scans.subtree += 1; return []; },
  };
}

/** Count rendered elements carrying one exact class name. */
function classCount(node, name) {
  let total = 0;
  const visit = (current) => {
    if (current === null || current === undefined || typeof current !== 'object') return;
    if (Array.isArray(current)) { for (const child of current) visit(child); return; }
    const cls = current.props === undefined ? undefined : current.props.className;
    if (typeof cls === 'string' && cls.split(' ').includes(name)) total += 1;
    visit(current.children);
  };
  visit(node);
  return total;
}

/** A settings nav row as the shell renders it: an svg followed by the label. */
function makeNavRow(scans, label) {
  const button = makeElement('button', scans);
  button.firstElementChild = makeElement('svg', scans);
  button.textContent = label;
  return button;
}

/**
 * Evaluate the bundle against a fake page and run `apply`.
 * @param activeLocale - locale id the fake locale service reports.
 * @param options - optional row config handed to `apply`.
 * @returns captured module, registrations, style tags and scan counters.
 */
function loadClient(activeLocale = 'zh', options = undefined, storage = undefined) {
  const scans = { subtree: 0, doc: 0 };
  const styleTags = [];
  const observers = [];
  let callback = null;
  let captured = null;
  const timers = [];

  const doc = {
    nodeType: 9,
    body: makeElement('body', scans),
    head: { appendChild: (tag) => { styleTags.push(tag); } },
    createElement: (tag) => makeElement(tag, scans),
    querySelectorAll: () => { scans.doc += 1; return []; },
  };

  class FakeObserver {
    constructor(fn) { callback = fn; this.disconnected = false; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  const win = { __ModuleLoader__: { load: (m) => { captured = m; } } };
  if (storage !== undefined) win.localStorage = storage;
  new Function('window', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout', source)(
    win,
    doc,
    FakeObserver,
    (fn) => { timers.push(fn); return timers.length; },
    () => {},
  );

  const localeRegisters = [];
  const registrations = [];
  const injected = [];
  const effects = [];
  const ctx = {
    effect(fn, label) { const dispose = fn(); effects.push({ label, dispose }); return dispose; },
    slots: {
      inject(name, thunk) { injected.push(name); thunk(); },
      register(registration, component) { registrations.push(Object.assign({}, registration, { component })); return registration; },
    },
    locale: {
      getSnapshot: () => ({ active: activeLocale, locales: [{ id: 'en' }, { id: 'zh' }] }),
      register: (ns, id, dict) => { localeRegisters.push({ ns, id, dict }); return () => {}; },
      bind: () => undefined,
      subscribe: () => () => {},
    },
  };

  const mod = captured.factory((name) => {
    if (name === 'react') {
      return {
        // A descriptor, not an empty object: the render smoke test walks these
        // trees, so the shim has to preserve structure.
        createElement: (type, props, ...children) => ({ type, props: props === null || props === undefined ? {} : props, children }),
        useState: (initial) => [initial, () => {}],
        useRef: (initial) => ({ current: initial === undefined ? null : initial }),
        useEffect: () => {},
        // Direct component invocation in these tests renders once: the memo hooks may
        // simply evaluate, and memo is the identity wrapper.
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        // Direct render is one snapshot; the synced-config hook should therefore read
        // the ref's current value at render time (a real React subscribes as well).
        useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        memo: (component) => component,
        Fragment: 'fragment',
      };
    }
    throw new Error('unexpected require: ' + name);
  });
  mod.apply(ctx, options);

  return { mod, doc, scans, styleTags, observers, timers, fire: (records) => callback(records), registrations, localeRegisters, injected, effects, fake: (label) => makeNavRow(scans, label) };
}

/** In-memory localStorage substitute for preference tests. */
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(String(key), String(value)); },
    removeItem(key) { values.delete(key); },
    read(key) { return values.get(key); },
  };
}

/** Minimal deterministic timer queue for executing the controller's real timers. */
function makeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      tasks.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), every: 0 });
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    setInterval(fn, ms) {
      const every = Math.max(1, Number(ms) || 1);
      const id = nextId;
      nextId += 1;
      tasks.set(id, { fn, at: now + every, every });
      return id;
    },
    clearInterval(id) { tasks.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let bestId = null;
        let best = null;
        for (const [id, task] of tasks) {
          if (task.at > target) continue;
          if (best === null || task.at < best.at || (task.at === best.at && id < bestId)) {
            best = task;
            bestId = id;
          }
        }
        if (best === null) break;
        now = best.at;
        if (best.every > 0) best.at = now + best.every;
        else tasks.delete(bestId);
        best.fn();
      }
      now = target;
    },
    pending() { return tasks.size; },
    now() { return now; },
  };
}

/** A promise the test resolves by hand. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Smallest valid host payload for controller tests. */
function testPayload(generatedAt, extra) {
  return Object.assign({
    generatedAt,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [],
    days: [],
    range: { first: null, last: null },
  }, extra || {});
}

/** A minimal HostObservable: getSnapshot/subscribe plus a test setter. */
function makeHostObservable(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

/** Stable stand-ins for the controller's localized failure text. */
function localizeFailureForTest(result) {
  const map = {
    timeout: 'TIMEOUT',
    network: 'NETWORK',
    badResponse: 'BAD RESPONSE',
    unexpected: 'UNEXPECTED',
    noData: 'NO DATA',
  };
  if (result !== null && result !== undefined && map[result.code] !== undefined) return map[result.code];
  const message = result !== null && result !== undefined && result.error !== undefined ? String(result.error) : '';
  return message === '' ? 'UNEXPECTED' : 'HOST: ' + message;
}

/**
 * Build a real controller with fake timers, a deferred call log and state/press history.
 * Resolve one call with `await h.resolve(index, value)`; `flush()` lets promise handlers run.
 */
function makeControllerHarness(options = {}) {
  const timers = makeTimers();
  const calls = [];
  const states = [];
  const presses = [];
  let visible = options.visible !== undefined ? options.visible : true;
  const { __test } = loadClient().mod;
  const controller = __test.createRefreshController(Object.assign({
    call(method, args, callOptions) {
      const pending = deferred();
      const entry = { method, args, options: callOptions, pending, settled: false };
      calls.push(entry);
      return pending.promise.then((value) => { entry.settled = true; return value; });
    },
    localizeFailure: localizeFailureForTest,
    onState: (state) => states.push(state),
    onPress: (press) => presses.push(press),
    isVisible: () => visible,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  }, options.initialPayload !== undefined ? { initialPayload: options.initialPayload } : {}));
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    __test,
    timers,
    calls,
    states,
    presses,
    controller,
    flush,
    setVisible(next) { visible = next; },
    lastPress() { return presses.length === 0 ? { busy: false, refreshing: false } : presses[presses.length - 1]; },
    async resolve(index, value) {
      calls[index].pending.resolve(value);
      await flush();
    },
  };
}

test('the bundle registers itself under the package name', () => {
  const loaded = loadClient();
  assert.equal(loaded.mod.apply !== undefined, true);
  // The settings section and its glyph, the main page and its left-sidebar row:
  // each seat is requested through `inject` so it waits for its own declaration.
  assert.deepEqual(loaded.injected, ['settings.section', 'settings.section.icon', 'main', 'sidebar.panellist']);
});

test('a left-sidebar entry and its main page share one id', () => {
  const loaded = loadClient('zh');
  const sidebars = loaded.registrations.filter((entry) => entry.name === 'sidebar.panellist');
  assert.equal(sidebars.length, 1, 'exactly one left-sidebar entry');
  const entry = sidebars[0];
  assert.equal(entry.id, 'token-stats');
  assert.equal(entry.order, 50, 'the default order leaves room below 50 for other entries');
  assert.equal(typeof entry.label, 'function', 'the sidebar label must be a thunk for live locale changes');
  assert.equal(entry.label(), '用量统计');
  assert.equal(entry.component, loaded.mod.__test.components.SectionIcon, 'the sidebar row reuses the bar-chart glyph');

  const mains = loaded.registrations.filter((candidate) => candidate.name === 'main');
  assert.equal(mains.length, 1, 'exactly one main page');
  assert.equal(mains[0].key, entry.id, 'the main key must match the sidebar id or clicking the row throws');
  assert.equal(typeof mains[0].component, 'function');

  const page = mains[0].component();
  assert.equal(page.props.className, 'dts-page');
  const scroll = page.children[0];
  assert.equal(scroll.props.className, 'dts-page-scroll');
  const content = scroll.children[0];
  assert.equal(content.props.className, 'dts-page-content');
  assert.equal(typeof content.children[0].type, 'function', 'the page wraps the same panel component');

  const english = loadClient('en').registrations.find((candidate) => candidate.name === 'sidebar.panellist');
  assert.equal(english.label(), 'Usage');
});

test('sidebarOrder is a row config option and leaves the Settings order alone', () => {
  const orderFor = (options) => loadClient('zh', options).registrations
    .find((entry) => entry.name === 'sidebar.panellist').order;
  assert.equal(orderFor(undefined), 50);
  assert.equal(orderFor({}), 50);
  assert.equal(orderFor({ sidebarOrder: 250 }), 250);
  assert.equal(orderFor({ sidebarOrder: 35 }), 35);
  assert.equal(orderFor({ sidebarOrder: '250' }), 50, 'a non-number falls back to the default');
  assert.equal(orderFor({ sidebarOrder: Number.NaN }), 50, 'a non-finite number falls back to the default');
  const settings = loadClient('zh', { sidebarOrder: 250 }).registrations
    .find((entry) => entry.name === 'settings.section');
  assert.equal(settings.order, 40, 'the Settings section keeps its own order');
});

test('sidebarOrder is read through the browser-synced Config references too', () => {
  const orderFor = (options) => loadClient('zh', options).registrations
    .find((entry) => entry.name === 'sidebar.panellist').order;
  assert.equal(orderFor({ sidebarOrder: { get: () => 75 } }), 75, 'a synced Config field is a live get() reference');
  // A current Host hands an activation a Proxy where every field is a ref; fields
  // without a synced value read undefined, and must not break the default.
  const synced = new Proxy({}, {
    get: (_target, key) => ({ get: () => (key === 'sidebarOrder' ? 42 : undefined) }),
  });
  assert.equal(orderFor(synced), 42);
  assert.equal(orderFor({ sidebarOrder: { get: () => undefined } }), 50, 'an absent synced value keeps the default');
  assert.equal(orderFor({ sidebarOrder: { get: () => 'not-a-number' } }), 50);
  assert.equal(orderFor({ sidebarOrder: { get: () => { throw new Error('released config'); } } }), 50);
});

test('the main page keeps the host page column and the sticky header', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  assert.ok(css.includes('.dts-page{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base)'),
    'the page owns the main column and the host page surface');
  assert.ok(css.includes('.dts-page-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}'),
    'the page scrolls inside itself');
  assert.ok(css.includes('max-width:calc(960px + 2 * clamp(24px, 4vw, 48px))'),
    'the page column matches the host 960px pages');
  assert.ok(css.includes('.dts-page .dts-head-title{font-size:var(--dts-fs-20);line-height:var(--dts-lh-20);font-weight:500}'),
    'the page title uses the host first-level page step through the shared type scale');
  assert.ok(css.includes('.dts-page .dts-cards{grid-template-columns:repeat(3,minmax(0,1fr))}'),
    'the main page lays the six overview cards out as a balanced 3x2 grid');
  assert.ok(css.includes('@media (max-width:720px){.dts-page .dts-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}'),
    'medium viewports step down to two columns');
  assert.ok(css.includes('@media (max-width:480px){.dts-page .dts-cards{grid-template-columns:minmax(0,1fr)}}'),
    'narrow viewports step down to one column');
  assert.ok(css.includes('.dts-page .dts-topbar{position:sticky;top:0;z-index:6;background:var(--dsw-alias-bg-base)}'),
    'the page keeps its title and filter bar visible while scrolling');
  assert.ok(css.includes('.dts-page .dts-card-sub{white-space:nowrap}'),
    'the main page subtext (seven-day range) must stay on one line');
});

test('the client registers one settings section with the agreed contract', () => {
  const loaded = loadClient('zh');
  const sections = loaded.registrations.filter((entry) => entry.name === 'settings.section');
  assert.equal(sections.length, 1, 'exactly one settings.section registration');
  const registration = sections[0];
  assert.equal(registration.id, 'token-stats');
  assert.equal(registration.order, 40);
  assert.equal(typeof registration.label, 'function', 'label must be a thunk so it recomputes on locale change');
  assert.equal(registration.label(), '用量统计');
  assert.equal(typeof registration.component, 'function', 'the panel component must be a function');
});

test('the section label follows the active locale', () => {
  const labelFor = (locale) => loadClient(locale).registrations
    .find((entry) => entry.name === 'settings.section').label();
  assert.equal(labelFor('en'), 'Usage');
  assert.equal(labelFor('en-US'), 'Usage');
  assert.equal(labelFor('zh-CN'), '用量统计');
});

test('both locale dictionaries register and stay in sync', () => {
  const loaded = loadClient();
  const ids = loaded.localeRegisters.map((entry) => entry.id).sort();
  assert.deepEqual(ids, ['en', 'zh']);
  assert.equal(loaded.localeRegisters[0].ns, 'dsh-token-stats');
  const en = loaded.localeRegisters.find((entry) => entry.id === 'en').dict;
  const zh = loaded.localeRegisters.find((entry) => entry.id === 'zh').dict;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en and zh must cover the same keys');
  assert.equal(en.title, 'Usage');
  assert.equal(zh.title, '用量统计');
});

test('the sidebar row gets its own glyph through the icon seat', () => {
  const loaded = loadClient();
  // The shell substitutes whatever is registered under the *section's* id and falls
  // back to the settings gear otherwise, so the two ids must agree exactly.
  assert.ok(loaded.injected.includes('settings.section.icon'), 'the icon seat must be requested');
  const section = loaded.registrations.find((entry) => entry.name === 'settings.section');
  const icon = loaded.registrations.find((entry) => entry.name === 'settings.section.icon');
  assert.ok(section !== undefined && icon !== undefined, 'both the panel and its glyph must register');
  assert.equal(icon.id, section.id, 'the glyph id must equal the section id or it never renders');

  const { SectionIcon } = loaded.mod.__test.components;
  assert.equal(typeof SectionIcon, 'function');

  // Drawn at whatever size the row asks for, in the current text colour, on the same
  // 16-unit grid and stroke weight the shipped nav icons use.
  const at16 = SectionIcon({ size: 16, active: false });
  assert.equal(at16.type, 'svg');
  assert.equal(at16.props.width, 16);
  assert.equal(at16.props.height, 16);
  assert.equal(at16.props.viewBox, '0 0 16 16');
  assert.equal(at16.props.stroke, 'currentColor', 'colour must follow the row state, not be baked in');
  assert.equal(at16.props.strokeWidth, 1.4);
  assert.equal(String(at16.props.fill), 'none', 'an outline glyph, not a filled one');
  assert.equal(at16.props['aria-hidden'], 'true', 'the row owns the accessible name');
  assert.equal(at16.props['data-dts-nav-icon'], undefined, 'no DOM-hook marker is needed with the official icon seat');

  // It carries real geometry, and honours a different requested size.
  const paths = collectAll(at16).filter((node) => node.type === 'path');
  assert.equal(paths.length, 4, 'baseline plus three bars');
  assert.ok(paths.every((node) => typeof node.props.d === 'string' && node.props.d.length > 4));
  assert.equal(SectionIcon({ size: 24 }).props.width, 24, 'the shell sets the edge');
  assert.equal(SectionIcon({}).props.width, 16, 'and a missing size falls back to the nav default');
});

test('the stylesheet is injected and tied to the fiber', () => {
  const loaded = loadClient();
  assert.equal(loaded.styleTags.length, 1);
  assert.equal(loaded.styleTags[0].dataset.plugin, 'dsh-token-stats');
  const css = loaded.styleTags[0].textContent;
  assert.equal(typeof css, 'string');
  assert.ok(!css.includes('data-dsh-token-stats-nav'), 'the stylesheet carries no host-nav DOM hook');
  assert.ok(!css.includes('data-dts-nav-icon'), 'the stylesheet does not target a fallback marker');
  const styleEffect = loaded.effects.find((entry) => entry.label.includes('stylesheet'));
  assert.ok(styleEffect !== undefined, 'the style tag must hang on ctx.effect');
  styleEffect.dispose();
  assert.equal(loaded.styleTags[0].isConnected, false, 'disposing the fiber must remove the style tag');
});

test('the stylesheet uses theme tokens and no literal colours', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'no hex colours in the stylesheet');
  assert.ok(!/\brgba?\(/.test(css), 'no rgb()/rgba() colours');
  assert.ok(!/[:,]\s*(white|black)\b/i.test(css), 'no named colours');
  assert.ok(css.includes('var(--dsw-alias-'), 'colours must come from alias tokens');
  assert.ok(!/[^-]dsw-alias-[a-z0-9-]+\s*:/.test(css.replace(/var\(--dsw-alias-[a-z0-9-]+\)/g, 'TOKEN')), 'no self-declared token names');
});

test('every class name carries the plugin prefix', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  const classes = [...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1]);
  assert.ok(classes.length > 20, 'the stylesheet should declare the panel classes');
  for (const name of classes) {
    assert.ok(name.startsWith('dts-'), 'unprefixed class in the stylesheet: ' + name);
  }
});

test('the settings icon relies only on the official icon slot, with no DOM observer fallback', () => {
  const loaded = loadClient();
  assert.equal(loaded.observers.length, 0, 'no MutationObserver watches the host DOM');
  assert.equal(loaded.effects.some((entry) => String(entry.label || '').includes('nav glyph')), false,
    'no DOM-marker effect is registered');
  assert.equal(loaded.mod.__test.markNavButton, undefined, 'legacy marker helpers are gone from the bundle');
  assert.equal(loaded.mod.__test.markNavRowIn, undefined);
  assert.equal(loaded.mod.__test.enclosingButton, undefined);
  assert.equal(loaded.mod.__test.NAV_ATTR, undefined);
  assert.ok(!source.includes('MutationObserver'), 'the bundle source never mentions MutationObserver');
  assert.ok(!source.includes('data-dsh-token-stats-nav'), 'no marker attribute is written on shell buttons');
});

test('chart series use the categorical static ramp, never a theme-neutral alias', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  // Regression: the first version painted data series with
  // --dsw-alias-brand-primary, which the theme resolves to a near-black neutral
  // in the light theme and a near-white one in the dark theme, so every chart
  // rendered as black and white. Series colours must come from the fixed
  // --dsw-static-* ramps instead.
  const seriesRules = css.split('}').filter((rule) => /\.dts-(c\d|lv\d|line|dot(?!-empty)|trend-bar|week-bar|donut-(slice|shadow))/.test(rule));
  assert.ok(seriesRules.length >= 12, 'expected the series/level rules to be present, found ' + seriesRules.length);
  for (const rule of seriesRules) {
    assert.ok(!rule.includes('--dsw-alias-brand-primary'), 'a series colour must not be the brand alias: ' + rule);
    assert.ok(!rule.includes('--dsw-alias-label-'), 'a series colour must not be a text colour: ' + rule);
    assert.ok(!rule.includes('--dsw-alias-state-'), 'a series colour must not be a semantic state colour: ' + rule);
  }
  assert.ok(css.includes('.dts-c0{fill:var(--dsw-static-blue-400);color:var(--dsw-static-blue-400)}'));
  assert.ok(css.includes('.dts-c8{fill:var(--dsw-static-neutral-400)'), 'the folded tail needs its own readable slice');
  assert.ok(/\.dts-cell\[data-future="1"\]\{[^}]*border:1px dashed/.test(css), 'future days must keep a visible slot');
  assert.ok(/\.dts-heat-weekdays span\{[^}]*flex:1 1 0/.test(css), 'weekday labels must share the cell rows\u2019 height');
  assert.ok(!/\.dts-heat-weekdays span\{[^}]*height:12px/.test(css), 'fixed-height weekday labels cannot track square cells');
  // Regression: .dts-swatch had no background at all, so every legend swatch was
  // an invisible 8x8 box.
  assert.ok(/\.dts-swatch\{[^}]*background-color:currentColor/.test(css), 'legend swatches must paint themselves');
  // The ring's separators and depth must be token-painted too, with no literal.
  assert.ok(css.includes('.dts-donut-slice{stroke:var(--dsw-alias-bg-layer-3)'), 'the ring separators must match the card surface');
  assert.ok(css.includes('.dts-donut-shadow-node{flood-color:var(--dsw-static-neutral-1000)'), 'the ring needs a token shadow');
  assert.ok(!/\.dts-(pie-3d|rim-)/.test(css), 'the removed extrusion/rim styling must not linger');
});

test('surfaces follow the shell settings cards through host material tokens', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  // The shell exposes settings-card material as tokens; the root maps them to
  // the card surface, the standalone page keeps its layer-3 surface, and both
  // use the host corner scale instead of a literal radius.
  assert.ok(css.includes('.dts-root{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary);font:inherit;--dts-surface-fill:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-3));--dts-surface-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4))}'),
    'the root maps the shell settings-card tokens with safe fallbacks');
  assert.ok(css.includes('.dts-page .dts-root{height:auto;min-height:100%;--dts-surface-fill:var(--dsw-alias-bg-layer-3);--dts-surface-stroke:var(--dsw-alias-border-l4)}'),
    'the main page keeps its layer-3 / border-l4 surface');
  for (const name of ['dts-card', 'dts-section']) {
    const start = css.indexOf('.' + name + '{');
    assert.ok(start >= 0, 'expected a rule for .' + name);
    const text = css.slice(start, css.indexOf('}', start) + 1);
    assert.ok(text.includes('border:.5px solid var(--dts-surface-stroke)'), name + ' must use the mapped shell hairline: ' + text);
    assert.ok(text.includes('background:var(--dts-surface-fill)'), name + ' must use the mapped shell surface: ' + text);
    assert.ok(text.includes('border-radius:var(--dsw-radius-xl)'), name + ' must use the host corner scale: ' + text);
  }
  assert.ok(/\.dts-date-trigger\{[^}]*height:28px/.test(css), 'date triggers match the other compact controls');
});

test('the type scale and radii follow host font and corner tokens', () => {
  const css = loadClient().styleTags[0].textContent;
  const ruleOf = (selector) => {
    let start = -1;
    for (let from = 0; ;) {
      const at = css.indexOf(selector + '{', from);
      if (at < 0) break;
      // Skip the shared `.dts-root,.dts-tip{...}` list when asked for `.dts-tip`.
      if (at === 0 || css[at - 1] !== ',') { start = at; break; }
      from = at + 1;
    }
    assert.ok(start >= 0, 'expected a rule for ' + selector);
    return css.slice(start, css.indexOf('}', start) + 1);
  };
  // The shared scale is relative to the host content font size and clamped.
  const scale = [
    ['--dts-fs-12', 'clamp(12px,calc(var(--dsh-content-font-size,14px) - 2px),17px)'],
    ['--dts-fs-13', 'clamp(13px,calc(var(--dsh-content-font-size,14px) - 1px),19px)'],
    ['--dts-fs-14', 'clamp(13px,var(--dsh-content-font-size,14px),22px)'],
    ['--dts-fs-15', 'clamp(14px,calc(var(--dsh-content-font-size,14px) + 1px),23px)'],
    ['--dts-fs-16', 'clamp(15px,calc(var(--dsh-content-font-size,14px) + 2px),24px)'],
    ['--dts-fs-20', 'clamp(18px,calc(var(--dsh-content-font-size,14px) + 6px),28px)'],
  ];
  for (const [name, value] of scale) {
    assert.ok(css.includes(name + ':' + value), name + ' must track --dsh-content-font-size, got ' + ruleOf('.dts-root,.dts-tip'));
  }
  assert.ok(css.includes('.dts-root,.dts-tip{'), 'the scale is shared with a portaled tooltip');
  // Line heights grow with their own step; at the 14px default they reproduce
  // the previous pixels: 12/18, 13/20, 14/18, 15/20, 16/24 and 20/28.
  for (const [name, value] of [
    ['--dts-lh-12', 'calc(var(--dts-fs-12) + 6px)'],
    ['--dts-lh-13', 'calc(var(--dts-fs-13) + 7px)'],
    ['--dts-lh-14', 'calc(var(--dts-fs-14) + 4px)'],
    ['--dts-lh-15', 'calc(var(--dts-fs-15) + 5px)'],
    ['--dts-lh-16', 'calc(var(--dts-fs-16) + 8px)'],
    ['--dts-lh-20', 'calc(var(--dts-fs-20) + 8px)'],
  ]) {
    assert.ok(css.includes(name + ':' + value), name + ' must grow with its font step');
  }
  // Body and heading sizes use the scale; only the fixed 10/11px small text
  // (including chart geometry labels) keeps a literal pixel size.
  const literalSizes = [...css.matchAll(/font-size:(\d+)px/g)].map((match) => Number(match[1]));
  assert.ok(literalSizes.length > 0, 'the fixed small text still has literal sizes');
  assert.ok(literalSizes.every((size) => size <= 11), '12px+ text must use the shared scale, saw ' + literalSizes.join(', '));
  assert.ok(literalSizes.includes(10) && literalSizes.includes(11), '10px and 11px small text stay fixed');
  // Every corner comes from a host radius token; the circular pulse dot stays 50%.
  const radii = [...css.matchAll(/border-radius:([^;}]+)/g)].map((match) => match[1]);
  assert.ok(radii.length > 0);
  for (const radius of radii) {
    assert.ok(radius === '50%' || /^var\(--dsw-radius-(xs|sm|md|lg|xl)\)$/.test(radius),
      'a literal radius bypasses the host corner scale: ' + radius);
  }
  for (const token of ['--dsw-radius-xs', '--dsw-radius-sm', '--dsw-radius-md', '--dsw-radius-lg', '--dsw-radius-xl']) {
    assert.ok(css.includes(token), token + ' should be used by the mapped radii');
  }
  // Fixed dimensions that could clip at the largest font step grow with it.
  const pageButton = ruleOf('.dts-page-btn');
  assert.ok(pageButton.includes('font-size:var(--dts-fs-14)'), 'pager arrows follow the 14px step');
  assert.ok(pageButton.includes('min-width:24px') && pageButton.includes('min-height:24px'), 'pager arrows stay at least 24px');
  assert.ok(pageButton.includes('width:calc(var(--dts-fs-14) + 10px)') && pageButton.includes('height:calc(var(--dts-fs-14) + 10px)'),
    'pager arrows grow with their font step');
  assert.ok(css.includes('--dts-bar-name-width:calc(var(--dts-fs-12) * 4 + 8px)'), 'bar labels derive 56px from --dts-fs-12');
  assert.ok(css.includes('--dts-bar-indent:calc(var(--dts-bar-name-width) + 10px)'), 'bar legends share the 66px indent at default');
  const barName = ruleOf('.dts-bar-name');
  assert.ok(barName.includes('width:var(--dts-bar-name-width)'), 'bar names use the shared bar width');
  assert.ok(ruleOf('.dts-bar-legend').includes('padding-left:var(--dts-bar-indent)'), 'bar legends use the shared bar indent');
  assert.ok(ruleOf('.dts-bar-note').includes('padding-left:var(--dts-bar-indent)'), 'bar notes use the shared bar indent');
  const button = ruleOf('.dts-btn');
  assert.ok(button.includes('height:28px') && ruleOf('.dts-seg-btn').includes('height:28px'),
    'buttons keep their 28px height, which holds the largest 12px-step line');
  // Tooltip: portaled outside the root, so it states its own font and z-index.
  const tip = ruleOf('.dts-tip');
  assert.ok(tip.includes('z-index:1100'), 'the tooltip sits above host overlays');
  assert.ok(tip.includes('font-family:var(--dsw-font-family,inherit)'), 'the tooltip carries the host font');
  assert.ok(tip.includes('font-size:var(--dts-fs-12)'), 'the tooltip keeps its 12px step on the shared scale');
  assert.ok(tip.includes('line-height:calc(var(--dts-fs-12) + 4px)'), 'the tooltip line height grows with its font');
  assert.ok(tip.includes('pointer-events:none'), 'the tooltip never intercepts the pointer');
  assert.ok(css.includes('@media (prefers-reduced-motion:reduce)'), 'reduced-motion rules remain');
});

test('the smoothed line never overshoots its own data', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.smoothPath([[0, 10], [10, 20]]), 'M 0.00 10.00 L 10.00 20.00', 'two points stay a straight line');
  const flat = __test.smoothPath([[0, 100], [10, 100], [20, 100], [30, 100]]);
  for (const match of flat.matchAll(/C ([0-9.]+) ([0-9.]+) ([0-9.]+) ([0-9.]+)/g)) {
    assert.equal(Number(match[2]), 100, 'a flat series must stay flat');
    assert.equal(Number(match[4]), 100, 'a flat series must stay flat');
  }
  // Every control point's y must stay inside the segment it belongs to, which is
  // what keeps a cumulative curve from dipping below a value it never had.
  const points = [[0, 100], [10, 90], [20, 95], [30, 40], [40, 42]];
  const path = __test.smoothPath(points);
  const controls = [...path.matchAll(/C ([0-9.]+) ([0-9.]+) ([0-9.]+) ([0-9.]+)/g)];
  assert.equal(controls.length, points.length - 1, 'one cubic segment per gap');
  for (let i = 0; i < controls.length; i += 1) {
    const low = Math.min(points[i][1], points[i + 1][1]);
    const high = Math.max(points[i][1], points[i + 1][1]);
    for (const y of [Number(controls[i][2]), Number(controls[i][4])]) {
      assert.ok(y >= low - 0.01 && y <= high + 0.01, 'control point ' + y + ' escaped [' + low + ', ' + high + ']');
    }
  }
});

/**
 * Every chart body must actually execute.
 *
 * The load layer only ever called `apply`, so a component that referenced a
 * renamed helper, mis-ordered a hook, or divided by an empty array would have
 * kept the whole suite green while the panel rendered nothing.
 */
test('every chart renders a synthetic payload and emits its primitives', () => {
  const { __test } = loadClient().mod;
  const t = (key) => {
    const value = __test.ZH[key];
    return value === undefined ? key : value;
  };
  const payload = {
    generatedAt: 0,
    scope: { sessions: 3, failed: 0, retired: 0, seeded: 0 },
    models: [
      { key: 'p/alpha', provider: 'p', model: 'alpha', name: 'Alpha', buckets: [300, 40, 900, 0] },
      { key: 'p/beta', provider: 'p', model: 'beta', name: 'Beta', buckets: [120, 30, 400, 0] },
      { key: '__other__', provider: '', model: '', name: '', buckets: [5, 5, 5, 0] },
    ],
    days: [
      { d: '2026-09-04', b: [10, 2, 30, 0], m: [[0, 10, 2, 30, 0]] },
      { d: '2026-09-05', b: [400, 60, 1200, 0], m: [[0, 400, 30, 900, 0], [1, 0, 30, 300, 0]] },
      { d: '2026-09-06', b: [15, 13, 75, 0], m: [[1, 10, 8, 70, 0], [2, 5, 5, 5, 0]] },
    ],
    range: { first: '2026-09-04', last: '2026-09-06' },
  };
  const model = __test.prepare(payload);
  assert.equal(model.days.length, 3);

  /** Walk a rendered tree and collect every element/primitive type used. */
  const types = (node, seen = []) => {
    if (node === null || node === undefined || node === false) return seen;
    if (Array.isArray(node)) {
      for (const child of node) types(child, seen);
      return seen;
    }
    if (typeof node !== 'object') return seen;
    seen.push(typeof node.type === 'string' ? node.type : 'Component');
    types(node.children, seen);
    return seen;
  };
  const countOf = (list, name) => list.filter((entry) => entry === name).length;

  const days = __test.eachDay('2026-09-04', '2026-09-06');
  const cases = [
    ['HeatGrid', { t, model, metric: 'all' }, ['div']],
    ['WeeklyPlot', { t, model, metric: 'all' }, ['svg', 'rect']],
    ['TrendPlot', { t, model, metric: 'all', days }, ['svg', 'path', 'rect', 'circle']],
    ['DonutChart', { t, model, metric: 'all', days }, ['svg', 'path', 'text']],
  ];
  for (const [name, props, expected] of cases) {
    const element = __test.components[name](props);
    assert.ok(element !== null && element !== undefined, name + ' returned nothing');
    const seen = types(element);
    for (const primitive of expected) {
      assert.ok(seen.includes(primitive), name + ' did not emit any <' + primitive + '> (saw ' + [...new Set(seen)].join(',') + ')');
    }
  }

  // Content checks: a chart that renders the right tags but no data is still broken.
  const donut = types(__test.components.DonutChart({ t, model, metric: 'all', days }));
  assert.ok(countOf(donut, 'path') >= 2, 'the ring must draw a segment per model');
  const heat = types(__test.components.HeatGrid({ t, model, metric: 'all' }));
  // Unmeasured (the shim exposes no ResizeObserver) the grid assumes a typical
  // card. Count real cells, not the structural wrappers around them; the color
  // legend lives in the section header so it does not add cells here.
  const heatCells = classCount(__test.components.HeatGrid({ t, model, metric: 'all' }), 'dts-cell');
  assert.ok(heatCells >= 12 * 7, 'the heatmap must cover at least 12 weeks of cells, saw ' + heatCells);
  assert.ok(heatCells <= 53 * 7, 'the heatmap window must stay bounded, saw ' + heatCells);
  assert.equal(heatCells % 7, 0, 'the grid must be whole weeks, saw ' + heatCells);
  assert.ok(countOf(heat, 'div') > 0);
  const weekly = types(__test.components.WeeklyPlot({ t, model, metric: 'all' }));
  // One bar plus one full-height hover target per week, empty weeks included,
  // and the SAME week count as the daily grid — that is what keeps the two
  // views' time ranges aligned and the bars wide.
  const sharedWeeks = __test.heatmapWeeks(0);
  assert.equal(countOf(weekly, 'rect'), sharedWeeks * 2, 'the weekly view must share the daily window, saw ' + countOf(weekly, 'rect'));
  assert.ok(sharedWeeks < 53, 'the shared window must be narrower than a fixed year, saw ' + sharedWeeks);
  const cumulative = null;
  void cumulative;
  const trend = types(__test.components.TrendPlot({ t, model, metric: 'all', days }));
  assert.ok(countOf(trend, 'path') >= 2, 'one polyline per model with data');
  // One baseline plus a tick mark per labelled x (three buckets here).
  assert.ok(countOf(trend, 'line') >= 3, 'the axis must draw tick marks, saw ' + countOf(trend, 'line'));
  assert.ok(trend.filter((entry) => entry === 'circle').length >= 3, 'empty buckets keep a muted marker');
});

test('the panel arranges its sections and keeps the notes outside them', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const payload = {
    generatedAt: 0,
    scope: { sessions: 2, failed: 0, retired: 0, seeded: 0 },
    models: [
      { key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 2, 30, 0] },
      { key: 'p/b', provider: 'p', model: 'b', name: 'Beta', buckets: [4, 1, 9, 0] },
    ],
    days: [{ d: '2026-09-05', b: [14, 3, 39, 0], m: [[0, 10, 2, 30, 0], [1, 4, 1, 9, 0]] }],
    range: { first: '2026-09-05', last: '2026-09-05' },
  };
  __test.seedPayload(payload);
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });
  const tree = Panel();

  const all = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    all.push(node);
    walk(node.children);
  };
  walk(tree);

  const withClass = (name) => all.filter((node) => {
    const cls = node.props === undefined ? undefined : node.props.className;
    return typeof cls === 'string' && cls.split(' ').includes(name);
  });
  const contains = (node, name) => {
    let found = false;
    const visit = (current) => {
      if (found || current === null || current === undefined || typeof current !== 'object') return;
      if (Array.isArray(current)) { for (const child of current) visit(child); return; }
      const cls = current.props === undefined ? undefined : current.props.className;
      if (typeof cls === 'string' && cls.split(' ').includes(name)) { found = true; return; }
      visit(current.children);
    };
    visit(node);
    return found;
  };
  const textOf = (node) => {
    let out = '';
    const visit = (current) => {
      // A string is not an object, so this has to be tested before the early
      // return or the walker silently collects nothing.
      if (typeof current === 'string') { out += current; return; }
      if (current === null || current === undefined || typeof current !== 'object') return;
      if (Array.isArray(current)) { for (const child of current) visit(child); return; }
      visit(current.children);
    };
    visit(node);
    return out;
  };
  // Sections: the scale block plus the shared model block.
  assert.equal(withClass('dts-section').length, 2, 'expected exactly two cards');
  assert.equal(withClass('dts-subsection').length, 2, 'the model card holds two sub-blocks');
  // Cards are components, so they are counted by type and read from props: a
  // direct call to Panel() returns elements, it does not render them.
  const cards = all.filter((node) => node.type === __test.components.Card);
  assert.equal(cards.length, 6, 'the dashboard carries six figures, saw ' + cards.length);
  const labels = cards.map((node) => node.props.label);
  for (const key of ['statLifetime', 'statPeak', 'statToday', 'statWeek', 'statDailyAvg', 'statCacheShare']) {
    assert.ok(labels.includes(__test.ZH[key]), 'the dashboard is missing ' + key);
  }
  // The corpus itself moved to the footnote, where a skipped session stays
  // visible because it shrinks every total.
  assert.ok(!labels.includes(__test.ZH.statSessions), 'the session count is no longer a headline figure');
  assert.ok(!labels.includes('活跃天数'), 'active days is carried by the daily-average card instead');
  const modelCard = withClass('dts-section').find((node) => contains(node, 'dts-subsection'));
  assert.ok(modelCard !== undefined, 'the model section must contain both sub-blocks');
  assert.ok(contains(modelCard, 'dts-heat') === false, 'the daily grid belongs to the other card');
  // Regression: a misplaced paren silently moved the footnotes inside the model
  // card, which no other test could see.
  assert.ok(!contains(modelCard, 'dts-note'), 'the footnotes must sit outside every card');
  assert.equal(withClass('dts-note').length, 3, 'three footnotes must render');
  const notes = textOf(all.find((node) => node.props && node.props.className === 'dts-root'));
  assert.ok(notes.includes('输入+输出'), 'the renamed metric must appear in the note');
  assert.ok(notes.includes('趋势') && notes.includes('占比'), 'the shortened sub-titles must render');
  assert.ok(notes.includes('分模型用量'), 'the shared section title must render');
  assert.ok(notes.includes('粒度'), 'the active granularity must be reported');
});
test('the trend granularity follows the range', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.granularityFor(1), 'day');
  assert.equal(__test.granularityFor(31), 'day');
  assert.equal(__test.granularityFor(32), 'week');
  assert.equal(__test.granularityFor(180), 'week');
  assert.equal(__test.granularityFor(181), 'month');
  assert.equal(__test.granularityFor(730), 'month');
  assert.equal(__test.granularityFor(731), 'year');

  const days = __test.eachDay('2026-01-01', '2026-12-31');
  assert.equal(__test.bucketize(days, 'day').length, days.length);
  const weeks = __test.bucketize(days, 'week');
  assert.ok(weeks.length >= 52 && weeks.length <= 54, 'a year is ~53 weeks, got ' + weeks.length);
  assert.ok(weeks.every((bucket) => bucket.keys.length >= 1), 'every bucket keeps its days');
  assert.equal(weeks.reduce((a, bucket) => a + bucket.keys.length, 0), days.length, 'no day may be dropped');
  const months = __test.bucketize(days, 'month');
  assert.equal(months.length, 12);
  assert.deepEqual(months[0], {
    key: '2026-01', label: '2026-01', first: '2026-01-01', last: '2026-01-31',
    keys: __test.eachDay('2026-01-01', '2026-01-31'),
  });
  assert.ok(weeks.every((bucket) => bucket.first === bucket.keys[0] && bucket.last === bucket.keys[bucket.keys.length - 1]),
    'every bucket names its actual first and last day');
  const years = __test.bucketize(days, 'year');
  assert.equal(years.length, 1);
  assert.deepEqual([years[0].first, years[0].last], ['2026-01-01', '2026-12-31']);
  const partialYear = __test.bucketize(['2026-06-15', '2026-06-16'], 'year');
  assert.deepEqual([partialYear[0].first, partialYear[0].last], ['2026-06-15', '2026-06-16'],
    'a partial bucket keeps the real range instead of padding to the calendar period');
  assert.deepEqual(__test.tickIndices(5, 3), [0, 2, 4]);
  assert.deepEqual(__test.tickIndices(1, 6), [0]);
  assert.deepEqual(__test.tickIndices(0, 6), []);
  assert.ok(__test.tickIndices(53, 6).length <= 6);
});

test('trend tooltips and accessible names describe the whole bucket range', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const view = (days) => {
    const payload = {
      generatedAt: 0,
      today: days[days.length - 1],
      scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
      models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 2, 3, 0] }],
      days: [{ d: days[0], b: [10, 2, 3, 0], m: [[0, 10, 2, 3, 0]] }],
      range: { first: days[0], last: days[days.length - 1] },
    };
    const shown = [];
    const tree = __test.components.TrendPlot({
      t,
      model: __test.prepare(payload),
      metric: 'all',
      days,
      onShow: (event, lines) => { shown.push(lines); },
    });
    const hits = collectAll(tree).filter((node) => node.props !== undefined && node.props.className === 'dts-trend-hit');
    return {
      hits,
      show(index) { hits[index].props.onMouseEnter({}); return shown[shown.length - 1]; },
    };
  };

  const weekDays = __test.eachDay('2024-01-01', '2024-02-11');
  assert.equal(__test.granularityFor(weekDays.length), 'week');
  const weeks = view(weekDays);
  assert.equal(weeks.hits.length, 6);
  assert.equal(weeks.hits[0].props['aria-label'], '2024-01-01 \u2192 2024-01-07\uff1a15 tokens');
  assert.equal(weeks.show(0)[0], '2024-01-01 \u2192 2024-01-07 \u00b7 15 tokens');

  const monthDays = __test.eachDay('2024-01-01', '2024-06-30');
  assert.equal(__test.granularityFor(monthDays.length), 'month');
  const months = view(monthDays);
  assert.equal(months.hits.length, 6);
  assert.equal(months.hits[0].props['aria-label'], '2024-01-01 \u2192 2024-01-31\uff1a15 tokens');
  assert.equal(months.show(0)[0], '2024-01-01 \u2192 2024-01-31 \u00b7 15 tokens');
  assert.ok(months.hits[5].props['aria-label'].includes('2024-06-01 \u2192 2024-06-30'));

  const yearDays = __test.eachDay('2022-01-01', '2024-12-31');
  assert.equal(__test.granularityFor(yearDays.length), 'year');
  const years = view(yearDays);
  assert.equal(years.hits.length, 3);
  assert.equal(years.hits[0].props['aria-label'], '2022-01-01 \u2192 2022-12-31\uff1a15 tokens');
  assert.equal(years.show(0)[0], '2022-01-01 \u2192 2022-12-31 \u00b7 15 tokens');
  assert.ok(years.hits[2].props['aria-label'].includes('2024-01-01 \u2192 2024-12-31'));

  const dayView = view(__test.eachDay('2024-01-01', '2024-01-03'));
  assert.equal(dayView.hits[0].props['aria-label'], '2024-01-01\uff1a15 tokens', 'a day bucket stays a single date');
  assert.equal(dayView.show(0)[0], '2024-01-01 \u00b7 15 tokens');
});

test('the day-scale window adapts its week count to the measured width', () => {
  const { __test } = loadClient().mod;
  const pitch = 26 + 3;
  // Before a width is measured the former eighteen-week window is the fallback.
  assert.equal(__test.heatmapWeeks(0), 18, 'unmeasured keeps the fallback');
  assert.equal(__test.heatmapWeeks(), 18);
  // Each width gets as many whole 26px weeks (plus 3px gaps) as fit, with the
  // cell size and grid style unchanged. The wide sidebar page (928px inner
  // column) is the case that motivated this: 31 weeks instead of 18.
  for (const [width, weeks] of [
    [1600, 54], [1400, 47], [1184, 40], [1000, 33], [928, 31], [820, 27],
    [600, 20], [560, 18], [530, 17], [420, 13], [300, 9],
  ]) {
    assert.equal(__test.heatmapWeeks(width), weeks, 'width ' + width + ' fits ' + weeks + ' weeks');
    const geometry = __test.gridGeometry(width);
    assert.equal(geometry.weeks, weeks);
    assert.equal(geometry.cell, 26, 'cells keep their 26px size at ' + width);
    assert.equal(geometry.gridWidth, 18 + weeks * pitch, 'the grid is whole columns at ' + width);
    assert.ok(geometry.gridWidth <= width + 0.5, 'the block must not overflow at ' + width);
    assert.ok(width - geometry.gridWidth < pitch, 'the block fills the width to within one column at ' + width + ', leftover ' + (width - geometry.gridWidth));
    assert.equal(geometry.height, 216, 'the day-scale height stays unchanged at ' + width);
  }
  // Only a card narrower than the minimum six-week window shrinks the cells;
  // until then it loses columns rather than square size.
  for (const width of [180, 150, 100]) {
    const geometry = __test.gridGeometry(width);
    assert.equal(geometry.weeks, 6, 'a tiny card keeps six weeks at ' + width);
    assert.ok(geometry.cell < 26 && geometry.cell >= 6, 'only below the minimum window does the cell shrink at ' + width + ': ' + geometry.cell);
    assert.ok(geometry.gridWidth <= width + 0.5, 'a tiny card must not overflow at ' + width);
  }
  assert.equal(__test.gridGeometry(0).cell, 26, 'an unmeasured card assumes a typical one');
  assert.equal(__test.gridGeometry(0).weeks, 18, 'an unmeasured grid keeps eighteen weeks');
});

/**
 * The cold-open bug, pinned from the two sides it actually failed on.
 *
 * The panel measures its slot with a callback ref, because the slot only exists
 * once an answer has rendered: on a cold open an effect keyed on nothing ran
 * while the ref was still null, the panel kept the 820px fallback geometry inside
 * a 530px dialog, and the user saw 18px squares with 85px of dead space under
 * them plus a weekly chart drawn off the right edge of the card. Both halves are
 * asserted here so neither can come back silently.
 */
test('an unmeasured panel reserves no height and never overflows its slot', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 2, 30, 0] }],
    days: [{ d: '2026-09-05', b: [10, 2, 30, 0], m: [[0, 10, 2, 30, 0]] }],
    range: { first: '2026-09-05', last: '2026-09-05' },
  };
  __test.seedPayload(payload);
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });

  const slotOf = () => {
    const found = [];
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const child of node) walk(child); return; }
      if (node.props && node.props.className === 'dts-viewslot') found.push(node);
      walk(node.children);
    };
    walk(Panel());
    return found[0];
  };

  // Cold open: nothing measured yet, so nothing may be reserved. A reservation
  // derived from the fallback is exactly what left the dead space.
  __test.seedMeasuredWidth(0);
  assert.equal(slotOf().props.style, undefined, 'an unmeasured slot must not reserve a fallback height');
  // Once measured, the reservation is stated and it is the block's own height.
  __test.seedMeasuredWidth(530);
  assert.equal(slotOf().props.style.minHeight, __test.viewSlotHeight(530) + 'px');

  // The weekly chart is as wide as its slot when measured, and stretches to it
  // (rather than overflowing) when it is not.
  const model = __test.prepare(payload);
  const svgOf = (width) => {
    const found = [];
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const child of node) walk(child); return; }
      if (node.type === 'svg') found.push(node);
      walk(node.children);
    };
    walk(__test.components.WeeklyPlot({ t, model, metric: 'all', width }));
    return found[0];
  };
  assert.equal(svgOf(0).props.style.width, '100%', 'an unmeasured chart must stay inside its slot');
  for (const width of [530, 820, 1184]) {
    const geometry = __test.gridGeometry(width);
    assert.equal(svgOf(width).props.style.width, geometry.gridWidth + 'px');
    assert.ok(geometry.gridWidth <= width + 0.5, 'the chart must not be laid out wider than its slot at ' + width + 'px');
  }
});

/**
 * Both perceived waits this round is about came from the same place: the panel
 * used to restart from zero width and from a stale aggregate on every mount.
 * These two tests pin the width half — the slot reserves a stable height and a
 * remount begins from the last real measurement instead of the 820px fallback.
 */
test('the day-scale views share one measured slot that reserves their height', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 2, 30, 0] }],
    days: [{ d: '2026-09-05', b: [10, 2, 30, 0], m: [[0, 10, 2, 30, 0]] }],
    range: { first: '2026-09-05', last: '2026-09-05' },
  };
  __test.seedPayload(payload);
  // What a second mount of the panel sees: the width the last one measured.
  __test.seedMeasuredWidth(560);
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });
  const tree = Panel();

  const all = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    all.push(node);
    walk(node.children);
  };
  walk(tree);

  const slot = all.filter((node) => node.props && node.props.className === 'dts-viewslot');
  assert.equal(slot.length, 1, 'both day-scale views must share exactly one slot');
  assert.equal(slot[0].props.style.minHeight, __test.viewSlotHeight(560) + 'px', 'the slot height must follow the remembered width');
  assert.equal(__test.measuredWidth(), 560, 'rendering must not reset the remembered width');
  const daily = all.filter((node) => node.type === __test.components.Heatmap);
  assert.equal(daily.length, 1, 'the daily grid is the default view');
  assert.equal(daily[0].props.width, 560, 'the view must be handed the slot\u2019s shared measurement');

  // Both views are built from one geometry, so the reserved height is exactly
  // the block they draw: swapping them cannot move anything below the slot, and
  // there is no slack in the reservation either.
  for (const width of [0, 300, 560, 820, 1184, 1600]) {
    const geometry = __test.gridGeometry(width);
    assert.equal(__test.viewSlotHeight(width), Math.round(geometry.height), 'the slot must be the block its views draw at ' + width + 'px');
  }
  // The block has one height at any normal width: a wider card gains week
  // columns instead of growing taller, and a narrower one loses columns rather
  // than shrinking every square.
  assert.equal(__test.viewSlotHeight(560), __test.viewSlotHeight(1600), 'the block must not grow with the card');
  assert.ok(__test.viewSlotHeight(560) < 230, 'the block stays compact, saw ' + __test.viewSlotHeight(560));
  assert.equal(__test.viewSlotHeight(300), __test.viewSlotHeight(560), 'a narrow card loses columns instead of height');
  assert.ok(__test.gridGeometry(300).weeks < __test.gridGeometry(560).weeks, 'the narrow card shows fewer weeks');
});

test('a wide measured slot fills with more weeks and the pager window follows it', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const recent = dayKeyBack(3);
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/m', provider: 'p', model: 'm', name: 'M', buckets: [100, 1, 0, 0] }],
    days: [{ d: recent, b: [100, 1, 0, 0], m: [[0, 100, 1, 0, 0]] }],
    range: { first: recent, last: recent },
  };
  __test.seedPayload(payload);
  // The main-area page's inner column: 960px content minus the section padding.
  __test.seedMeasuredWidth(928);
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });
  const tree = Panel();
  const all = collectAll(tree);
  const heat = all.find((node) => node.type === __test.components.Heatmap);
  assert.ok(heat !== undefined, 'the panel renders the daily view');
  assert.equal(heat.props.width, 928, 'the heatmap gets the measured slot width');
  const geometry = __test.gridGeometry(928);
  assert.equal(geometry.weeks, 31);
    const cells = collectAll(__test.components.HeatGrid(heat.props))
      .filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-cell'));
    assert.equal(cells.length, 31 * 7, 'a 928px slot fills with 31 whole weeks');
    const block = collectAll(__test.components.HeatGrid(heat.props)).find((node) => node.props.className === 'dts-heat');
  assert.equal(block.props.style.width, geometry.gridWidth + 'px', 'the grid uses its full computed width');
  const range = all.find((node) => node.props.className === 'dts-page-range');
  assert.ok(range !== undefined, 'the pager label is rendered');
  const today = new Date();
  const expectedStart = __test.dayKeyOf(__test.addDays(today, -(today.getDay() + 6) % 7 - 7 * (31 - 1)));
  assert.equal(String(range.children), expectedStart + ' \u2192 ' + dayKeyBack(0), 'the pager label uses the same 31-week window');
});

test('the two day-scale views derive one window from a passed width', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const model = __test.prepare({ generatedAt: 0, scope: {}, models: [], days: [], range: { first: null, last: null } });
  const collect = (node, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const child of node) collect(child, out); return out; }
    out.push(node);
    collect(node.children, out);
    return out;
  };
  const countOf = (node, name) => collect(node).filter((entry) => entry.type === name).length;
  const withClass = (node, name) => collect(node).filter((entry) => typeof entry.props.className === 'string' && entry.props.className.split(' ').includes(name));
  const isCell = (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-cell');

  for (const width of [420, 560, 900, 1400]) {
    const geometry = __test.gridGeometry(width);
    const heatTree = __test.components.HeatGrid({ t, model, metric: 'all', width });
    const barTree = __test.components.WeeklyPlot({ t, model, metric: 'all', width });
    const cells = collect(heatTree).filter(isCell);
    assert.equal(cells.length, geometry.weeks * 7, 'the daily grid must use the passed width at ' + width + 'px');
    assert.equal(countOf(barTree, 'rect'), geometry.weeks * 2, 'the weekly view must use the same window at ' + width + 'px');
    // The two views are one block: same explicit width, and the bars' viewBox is
    // the grid's own rectangle with a 1:1 scale, so their columns line up.
    const block = withClass(heatTree, 'dts-heat');
    assert.equal(block.length, 1, 'the daily grid must be one explicitly sized block');
    assert.equal(block[0].props.style.width, geometry.gridWidth + 'px', 'the grid block must be the computed width');
    assert.equal(withClass(heatTree, 'dts-heat-center').length, 1, 'the grid block must be centred in the slot');
    const svg = collect(barTree).filter((entry) => entry.type === 'svg')[0];
    assert.equal(svg.props.viewBox, '0 0 ' + geometry.gridWidth + ' ' + geometry.height, 'the bars must occupy the same rectangle as the grid');
    assert.equal(svg.props.style.width, geometry.gridWidth + 'px', 'the bars must not be stretched to the card width');
    assert.equal(withClass(barTree, 'dts-heat-center').length, 1, 'the bar block must be centred in the slot');
  }
});

/**
 * The two views were measured against each other in a real browser once, and
 * their columns matched exactly; this pins the geometry they were measured from,
 * because a one-gap error in the first column is invisible in a unit test but
 * obvious on screen as a week sitting a few pixels left of its own days.
 */
test('a week sits exactly under its seven days', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const model = __test.prepare({ generatedAt: 0, scope: {}, models: [], days: [], range: { first: null, last: null } });
  const collect = (node, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const child of node) collect(child, out); return out; }
    out.push(node);
    collect(node.children, out);
    return out;
  };
  for (const width of [420, 560, 820, 1184]) {
    const geometry = __test.gridGeometry(width);
    // The stylesheet lays the grid out as `gutter | column × weeks` with one gap
    // between every pair, so the block's width has to be exactly that sum.
    const sum = geometry.gutter + geometry.gap * geometry.weeks + geometry.weeks * geometry.cell;
    assert.ok(Math.abs(geometry.gridWidth - sum) < 1e-6, 'the block must be the width the grid lays out at ' + width + 'px');
    const bars = collect(__test.components.WeeklyPlot({ t, model, metric: 'all', width }))
      .filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-week-bar'));
    assert.equal(bars.length, geometry.weeks, 'one bar per week at ' + width + 'px');
    // A bar is inset inside its column — the gap the reader asked for — but its
    // centre is the column's centre, which is what keeps a week under its days.
    assert.ok(bars[0].props.width < geometry.cell, 'a bar must be narrower than its column at ' + width + 'px');
    assert.ok(bars[0].props.width >= geometry.cell - 8, 'but not so narrow that it reads as a line: ' + bars[0].props.width);
    assert.equal(bars[0].props.x + bars[0].props.width / 2, geometry.gutter + geometry.gap + geometry.cell / 2, 'the first bar must be centred in the first grid column');
    for (let i = 1; i < bars.length; i += 1) {
      assert.ok(Math.abs((bars[i].props.x - bars[i - 1].props.x) - geometry.pitch) < 1e-9, 'every bar must keep the grid pitch');
    }
  }
});

/**
 * The other half of the perceived wait: the host answers a cached aggregate at
 * once and rescans behind the response, so the panel has to follow up. These
 * pin the follow-up decision, including its bound.
 */
test('a stale answer is followed up a bounded number of times', () => {
  const { __test } = loadClient().mod;
  const last = __test.STALE_MAX_TRIES;
  assert.ok(last >= 3, 'the follow-ups must cover a multi-second rescan, saw ' + last);
  assert.equal(__test.staleFollowUp({ stale: true, days: [] }, 0), true, 'a stale answer needs another request');
  assert.equal(__test.staleFollowUp({ stale: true, days: [] }, last - 1), true, 'the retries are not cut short');
  assert.equal(__test.staleFollowUp({ stale: true, days: [] }, last), false, 'the follow-ups must stop');
  assert.equal(__test.staleFollowUp({ stale: false, days: [] }, 0), false, 'a fresh answer is final');
  assert.equal(__test.staleFollowUp({ ok: false, error: 'boom' }, 0), false, 'a failure is not retried into a poll');
  assert.equal(__test.staleFollowUp(null, 0), false, 'a missing value must not schedule anything');
  // The schedule has to start quickly and still cover a long rescan: the first
  // open after a boot measured 27.5s of rescanning behind an already-painted
  // answer, so the total covered wait is asserted, not just the count.
  const waits = [];
  for (let i = 0; i < last; i += 1) waits.push(__test.staleRetryDelay(i));
  assert.equal(waits[0], 700, 'the first follow-up must be quick, saw ' + waits[0]);
  assert.ok(waits.every((wait, i) => i === 0 || wait >= waits[i - 1]), 'the schedule must not speed up: ' + waits.join(','));
  assert.ok(waits[waits.length - 1] <= 2500, 'the cadence must ease off, saw ' + waits[waits.length - 1]);
  const covered = waits.reduce((a, b) => a + b, 0);
  assert.ok(covered >= 25000, 'the follow-ups must cover the slowest measured rescan, saw ' + covered + 'ms');
});

/**
 * A press now returns its own scan whenever that scan is quick, so `scanning: true`
 * is what a panel sees for a slow one. The follow-ups for that flag start fast — a
 * warm scan finishes in 150-600ms, and a fixed 1.5s first poll made every press take
 * at least that long, measured at 1.5s/3.5s/4.5s/5.0s in a live panel — then back off
 * to the long cadence, and the budget still covers a cold scan of a large history.
 */
test('a running scan is followed up on its own longer budget', () => {
  const { __test } = loadClient().mod;
  const scanningTries = __test.SCAN_MAX_TRIES;
  assert.ok(scanningTries > __test.STALE_MAX_TRIES, 'a reported scan may take longer than a cached answer\'s follow-ups');
  const ramp = __test.SCAN_RETRY_RAMP;
  let scanningCovered = 0;
  for (let i = 0; i < scanningTries; i += 1) scanningCovered += __test.staleRetryDelay(i, true);
  assert.ok(scanningCovered >= 90000, 'the covered wait must outlast a cold scan of a large history, saw ' + scanningCovered + 'ms');
  assert.equal(__test.staleFollowUp({ stale: false, scanning: true, days: [] }, 0), true, 'a running scan is not a final answer');
  assert.equal(__test.staleFollowUp({ stale: false, scanning: true, days: [] }, scanningTries - 1), true, 'the scan budget is not cut short');
  assert.equal(__test.staleFollowUp({ stale: false, scanning: true, days: [] }, scanningTries), false, 'and it is still bounded');
  assert.equal(__test.staleFollowUp({ stale: true, scanning: true, days: [] }, __test.STALE_MAX_TRIES), true, 'a stale answer rides the scan budget, not the short one');
  // Fast first look: the common scan is over before the slow cadence would have looked.
  assert.ok(__test.staleRetryDelay(0, true) <= 300, 'the first look at a running scan must be quick, saw ' + __test.staleRetryDelay(0, true));
  assert.ok(ramp.every((wait, i) => i === 0 || wait >= ramp[i - 1]), 'the scan cadence must never speed up: ' + ramp.join(','));
  assert.equal(ramp[ramp.length - 1], __test.SCAN_RETRY_MS, 'and it settles on the long cadence');
  assert.equal(__test.staleRetryDelay(scanningTries * 2, true), __test.SCAN_RETRY_MS, 'a long scan stays on that cadence');
  assert.equal(__test.staleRetryDelay(0, false), 700, 'and a quiet host keeps the original quick first retry');
});

test('the ring path closes an annulus', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.ringPath(50, 50, 40, 24, 0, Math.PI * 2), null, 'a full circle is drawn as a stroked circle instead');
  const path = __test.ringPath(50, 50, 40, 24, 0, Math.PI / 2);
  assert.equal(typeof path, 'string');
  assert.ok(path.startsWith('M '));
  assert.ok(path.includes('A 40 40') && path.includes('A 24 24'), 'both the outer and inner arcs must be present');
  assert.ok(path.trim().endsWith('Z'), 'the ring segment must be closed');
});

test('unit-scaled formatting follows the active locale', () => {
  const { __test } = loadClient().mod;
  const zh = (key) => ({ localeTag: 'zh-CN', units: [[1e12, '万亿'], [1e8, '亿'], [1e4, '万'], [1e3, '千']] })[key];
  const en = (key) => ({ localeTag: 'en-US', units: [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']] })[key];
  assert.equal(__test.formatUnits(999, zh), '999');
  assert.equal(__test.formatUnits(1500, zh), '1.5千');
  assert.equal(__test.formatUnits(45670, zh), '4.57万');
  assert.equal(__test.formatUnits(123456789, zh), '1.23亿');
  assert.equal(__test.formatUnits(1234567890123, zh), '1.23万亿', 'larger magnitudes must not fall back to raw digits');
  assert.equal(__test.formatUnits(1500, en), '1.5K');
  assert.equal(__test.formatUnits(45670000, en), '45.7M');
  assert.equal(__test.formatUnits(1234567890, en), '1.23B');
  assert.equal(__test.formatUnitsExact(45670, zh), '4.57万\uff08' + __test.formatFull(45670, 'zh-CN') + '\uff09');
  assert.equal(__test.formatUnitsExact(1234567, en), '1.23M (1,234,567)', 'English uses half-width parentheses and a space');
  assert.equal(__test.formatUnitsExact(45670, en), '45.7K (45,670)');
  assert.equal(__test.formatUnitsExact(999, zh), '999', 'below the first unit the exact number is already shown');
  assert.equal(__test.formatUnits(1234, () => undefined), __test.formatFull(1234), 'a locale with no unit table falls back to grouping');
  const noUnitsDe = (key) => (key === 'localeTag' ? 'de-DE' : undefined);
  assert.equal(__test.formatUnits(1234567, noUnitsDe), (1234567).toLocaleString('de-DE'),
    'the unit-less fallback groups in the UI locale, not the browser locale');
  assert.equal(__test.formatFull(1234567, 'de-DE'), (1234567).toLocaleString('de-DE'));
  assert.equal(__test.formatFull(1234567, 'en-US'), (1234567).toLocaleString('en-US'));
  assert.equal(__test.formatFull(1234567), (1234567).toLocaleString(), 'the locale argument stays optional');
});

test('dashboard exact-number titles use the UI locale tag', () => {
  const { __test } = loadClient().mod;
  const localeTag = 'de-DE';
  const t = (key) => {
    if (key === 'localeTag') return localeTag;
    return __test.ZH[key] === undefined ? key : __test.ZH[key];
  };
  const payload = {
    generatedAt: 1,
    today: '2024-01-15',
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [1_000_000, 200_000, 34_567, 0] }],
    days: [{ d: '2024-01-15', b: [1_000_000, 200_000, 34_567, 0], m: [[0, 1_000_000, 200_000, 34_567, 0]] }],
    range: { first: '2024-01-15', last: '2024-01-15' },
  };
  __test.seedPayload(payload);
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });
  const cards = collectAll(Panel()).filter((node) => node.type === __test.components.Card);
  const lifetime = cards.find((node) => node.props.label === __test.ZH.statLifetime);
  assert.ok(lifetime !== undefined, 'the lifetime card is rendered');
  const deGrouped = (1_234_567).toLocaleString(localeTag);
  assert.notEqual(deGrouped, (1_234_567).toLocaleString('en-US'), 'the fixture locale groups differently');
  assert.equal(lifetime.props.title, deGrouped + ' ' + __test.ZH.tokens);
});

test('the all-inclusive metric matches the provider accumulator', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.metricOf([10, 2, 5, 1], 'all'), 18);
  assert.equal(__test.metricOf([10, 2, 5, 1], 'total'), 12);
  assert.equal(__test.metricOf([10, 2, 5, 1], 'cacheWrite'), 1);
});

test('pure helpers behave as the charts rely on them', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.NS, pkg.name);
  assert.equal(__test.CHANNEL, '/token-stats');
  assert.equal(__test.formatFull(1234567).replace(/\u00a0|,|\s/g, ''), '1234567');
  assert.equal(__test.dayKeyOf(new Date(2026, 8, 10)), '2026-09-10');
  assert.deepEqual(__test.eachDay('2026-01-30', '2026-02-02'), ['2026-01-30', '2026-01-31', '2026-02-01', '2026-02-02']);
  assert.deepEqual(__test.eachDay('2026-03-01', '2026-02-01'), [], 'an inverted range yields nothing');
  assert.equal(__test.parseDay('2026-09-10').getMonth(), 8);
  assert.equal(__test.metricOf([10, 2, 5, 1], 'total'), 12);
  assert.equal(__test.metricOf([10, 2, 5, 1], 'cacheRead'), 5);
  assert.equal(__test.colorClass(0), 'dts-c0');
  assert.equal(__test.colorClass(99), 'dts-c8', 'the palette must clamp rather than invent classes');
  const max = 264790000;
  assert.equal(__test.intensityOf(0, max), 0, 'no usage draws nothing');
  assert.equal(__test.intensityOf(max, max), 1, 'the busiest day is fully saturated');
  assert.equal(__test.intensityOf(max * 2, max), 1, 'above the anchor clamps to full');
  assert.equal(__test.intensityOf(1, 0), 0, 'nothing to scale against means nothing painted');
  assert.equal(__test.intensityOf(100, max), __test.intensityOf(100, max), 'the mapping is deterministic');
  for (const pair of [[1000, 100000], [100000, 10000000], [10000000, 200000000]]) {
    assert.ok(__test.intensityOf(pair[1], max) > __test.intensityOf(pair[0], max), 'intensity must increase with usage');
  }
  // The regression that killed the logarithmic scale: on real data the two
  // busiest days were 111M and 265M — a 153M gap — and log put them 0.07 apart,
  // which is invisible. The power law keeps that separation.
  const second = __test.intensityOf(111570000, max);
  assert.ok(1 - second > 0.2, 'a day 2.4x smaller than the peak must be clearly lighter, saw ' + (1 - second).toFixed(3));
  // ...while ordinary days still differ from each other, which pure linear
  // scaling cannot do (15M vs 26M would be 0.04 apart).
  const ordinaryLow = __test.intensityOf(14960000, max);
  const ordinaryHigh = __test.intensityOf(25890000, max);
  assert.ok(ordinaryHigh - ordinaryLow > 0.05, 'ordinary days must stay distinguishable, saw ' + (ordinaryHigh - ordinaryLow).toFixed(3));
  // The old curve's 0.15 floor is gone: tiny usage fades toward the surface, so
  // the low end is a faint wash instead of a guaranteed blue block.
  assert.ok(__test.intensityOf(1, 1e12) < 0.001, 'tiny usage must fade toward the background, not hit a floor');
});

test('the fused heat scale is pale at the low end and keeps the busy range wide', () => {
  const { __test } = loadClient().mod;
  const peak = 914093599;
  // Real data: 525k against a 914M peak. The old floor-0.15 curve painted 0.18
  // opacity here; the fused scale puts it at 7.3%, a barely-there wash.
  const quiet = __test.intensityOf(524963, peak);
  assert.ok(Math.abs(quiet - 0.0734) < 0.001, '525k should sit at 7.3% depth, saw ' + quiet.toFixed(4));
  assert.ok(quiet < 0.08, 'the low end must be much paler than the old 0.18 floor');
  // The busy range keeps the old power curve's wide spread: 100M -> 250M -> 520M -> peak.
  const oneHundred = __test.intensityOf(100000000, peak);
  const twoFifty = __test.intensityOf(250000000, peak);
  const fiveTwenty = __test.intensityOf(520000000, peak);
  assert.ok(Math.abs(oneHundred - 0.4610) < 0.001, '100M should sit at 46.1%, saw ' + oneHundred.toFixed(4));
  assert.ok(twoFifty - oneHundred > 0.15, '100M -> 250M must stay a wide step, saw ' + (twoFifty - oneHundred).toFixed(3));
  assert.ok(fiveTwenty - twoFifty > 0.15, '250M -> 520M must stay a wide step, saw ' + (fiveTwenty - twoFifty).toFixed(3));
  assert.ok(1 - fiveTwenty > 0.15, '520M -> peak must stay a wide step, saw ' + (1 - fiveTwenty).toFixed(3));
  assert.ok(1 - oneHundred > 0.5, 'the last 9x of usage must own over half the colour ramp');
  // Still a continuous monotone curve, no steps introduced.
  let previous = 0;
  for (let i = 1; i <= 200; i += 1) {
    const current = __test.intensityOf((peak * i) / 200, peak);
    assert.ok(current > previous, 'depth must rise strictly with usage at ' + i);
    previous = current;
  }
});

test('heat cells are painted with an OKLab blue-500 mix, not opacity', () => {
  const loaded = loadClient();
  const { __test } = loaded.mod;
  const css = loaded.styleTags[0].textContent;
  assert.ok(css.includes('.dts-cell-on{background:var(--dsw-static-blue-500);box-shadow:none}'),
    'the fallback deep end must be the blue-500 token');
  assert.ok(!css.includes('.dts-cell-on{background:var(--dsw-static-blue-400)'), 'the old blue-400 fallback must be gone');
  assert.equal(__test.heatColor(0.5), 'color-mix(in oklab, var(--dsw-static-blue-500) 50.00%, var(--dsw-alias-bg-layer-2))');
  assert.equal(__test.heatColor(1), 'color-mix(in oklab, var(--dsw-static-blue-500) 100.00%, var(--dsw-alias-bg-layer-2))');
  assert.equal(__test.heatColor(2), __test.heatColor(1), 'depths above the anchor clamp to the deep end');

  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const day = __test.dayKeyOf(new Date());
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/m', provider: 'p', model: 'm', name: 'M', buckets: [500000, 0, 0, 0] }],
    days: [{ d: day, b: [500000, 0, 0, 0], m: [[0, 500000, 0, 0, 0]] }],
    range: { first: day, last: day },
  };
  const model = __test.prepare(payload);
  const tree = __test.components.HeatGrid({ t, model, metric: 'all' });
  const lit = collectAll(tree).filter((node) => typeof node.props.className === 'string'
    && node.props.className.split(' ').includes('dts-cell-on'));
  assert.equal(lit.length, 1, 'exactly the one active day is painted');
  const style = lit[0].props.style;
  assert.ok(style !== undefined && typeof style.background === 'string', 'the painted cell carries an inline background');
  assert.ok(style.background.startsWith('color-mix(in oklab, var(--dsw-static-blue-500) '),
    'depth must be an OKLab mix of blue-500 with the theme surface, saw ' + style.background);
  assert.equal(style.opacity, undefined, 'depth must no longer ride on opacity');
});

test('prepare indexes the payload the way the charts read it', () => {
  const { __test } = loadClient().mod;
  const payload = {
    generatedAt: 0,
    scope: { sessions: 2, failed: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'A', buckets: [3, 4, 5, 6] }],
    days: [
      { d: '2026-09-09', b: [1, 2, 3, 4], m: [[0, 1, 2, 3, 4]] },
      { d: '2026-09-10', b: [2, 2, 2, 2], m: [[0, 2, 2, 2, 2]] },
    ],
    range: { first: '2026-09-09', last: '2026-09-10' },
  };
  const model = __test.prepare(payload);
  assert.equal(model.days.length, 2);
  assert.equal(model.activeDays, 2);
  assert.equal(model.first, '2026-09-09');
  assert.equal(model.byDay.get('2026-09-10').b[0], 2);
  assert.deepEqual(model.byDay.get('2026-09-10').m.get(0), [2, 2, 2, 2]);

  const label = (key) => __test.modelLabel({ key, name: key }, (k) => k);
  assert.equal(label('p/a'), 'p/a');
  assert.equal(__test.modelLabel({ key: '__other__' }, (k) => (k === 'other' ? 'other' : k)), 'other');
  assert.equal(__test.modelLabel({ key: '__unknown__' }, (k) => (k === 'unknown' ? 'unknown' : k)), 'unknown');
});

test('range presets are anchored on today, not on the last recorded day', () => {
  const { __test } = loadClient().mod;
  const today = new Date();
  const todayKey = __test.dayKeyOf(today);
  const week = __test.presetRange('7', { first: '2020-01-01', last: '2020-01-02' });
  assert.equal(week.to, todayKey);
  assert.equal(__test.eachDay(week.from, week.to).length, 7);
  const month = __test.presetRange('30', { first: null, last: null });
  assert.equal(__test.eachDay(month.from, month.to).length, 30);
  const year = __test.presetRange('year', { first: null, last: null });
  assert.equal(year.from, today.getFullYear() + '-01-01');
  const all = __test.presetRange('all', { first: '2026-01-01', last: '2026-02-01' });
  assert.deepEqual(all, { from: '2026-01-01', to: '2026-02-01' });
});

/** `YYYY-MM-DD` for a day `back` days before today, in local time. */
function dayKeyBack(back) {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
  const pad = (n) => String(n).padStart(2, '0');
  return day.getFullYear() + '-' + pad(day.getMonth() + 1) + '-' + pad(day.getDate());
}

/** Walk a rendered tree. */
function collectAll(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) collectAll(child, out); return out; }
  out.push(node);
  collectAll(node.children, out);
  return out;
}

/** Join every text child in a rendered tree. */
function textContent(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join(' ');
  if (typeof node !== 'object') return '';
  return textContent(node.children);
}

/** A cell's day key from a rendered heatmap, using the key the component gave it. */
const cellEntry = (node) => ({ key: node.props.key, on: String(node.props.className).includes('dts-cell-on') });

/**
 * The day-scale window can move through history.
 *
 * The grid is a fixed-length window, which is what stops it wandering on a wide
 * screen — but it also means anything older than the window is unreachable unless the
 * window can be pointed at it. These are the three properties that matter: pages exist
 * only where there is usage, a page actually moves the window, and both views agree on
 * where a page starts.
 */
test('the pager lists only the windows that hold usage', () => {
  const { __test } = loadClient().mod;
  const recent = dayKeyBack(3);
  const older = dayKeyBack(200);
  const olderKey = dayKeyBack(400);
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/m', provider: 'p', model: 'm', name: 'M', buckets: [100, 1, 0, 0] }],
    days: [
      // Oldest first, as the host sends them.
      { d: olderKey, b: [40, 0, 0, 0], m: [[0, 40, 0, 0, 0]] },
      { d: older, b: [5, 0, 0, 0], m: [[0, 5, 0, 0, 0]] },
      { d: recent, b: [100, 1, 0, 0], m: [[0, 100, 1, 0, 0]] },
    ],
    range: { first: olderKey, last: recent },
  };
  const model = __test.prepare(payload);
  const pager = __test.pagerFor(model, 'all');

  assert.equal(pager.pages[0], 0, 'the newest window is always a page');
  assert.ok(pager.pages.length >= 3, 'each stretch of usage must be reachable, saw ' + pager.pages.join(','));
  assert.deepEqual([...pager.pages].sort((a, b) => a - b), pager.pages, 'pages must ascend');
  assert.equal(pager.pageDays, __test.heatmapWeeks() * 7, 'a page is exactly one window long');

  // Only pages with usage are offered: walking every page from 0 to the last one, each
  // must contain at least one day that holds usage under this metric.
  const withUsage = new Set();
  for (const day of model.days) {
    if (__test.metricOf(day.b, 'all') <= 0) continue;
    const back = __test.dayDiff(__test.dayKeyOf(pager.start), day.d);
    withUsage.add(back >= 0 ? 0 : Math.ceil(-back / pager.pageDays));
  }
  assert.deepEqual(pager.pages, [...withUsage].sort((a, b) => a - b), 'an empty window must not be offered');
  assert.ok(pager.pages.every((entry) => withUsage.has(entry)));

  // A metric that no older day carries must not keep those pages alive.
  const byOutput = __test.pagerFor(model, 'output');
  assert.deepEqual(byOutput.pages, [0], 'a page with no usage under this metric is not offered');

  // dayDiff is DST-safe: whole days only.
  assert.equal(__test.dayDiff('2026-03-01', '2026-04-01'), 31);
  assert.equal(__test.dayDiff('2026-04-01', '2026-03-01'), -31);
});

test('a page moves both day-scale views to the same older window', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const recent = dayKeyBack(3);
  const older = dayKeyBack(200);
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/m', provider: 'p', model: 'm', name: 'M', buckets: [100, 1, 0, 0] }],
    days: [
      { d: older, b: [5, 0, 0, 0], m: [[0, 5, 0, 0, 0]] },
      { d: recent, b: [100, 1, 0, 0], m: [[0, 100, 1, 0, 0]] },
    ],
    range: { first: older, last: recent },
  };
  const model = __test.prepare(payload);
  const pager = __test.pagerFor(model, 'all');
  const page = pager.pages.find((entry) => entry > 0);
  assert.ok(page !== undefined, 'the older day must have its own page');
  const pageStart = __test.addDays(pager.start, -pager.pageDays * page);

  const cellsOf = (tree) => collectAll(tree).filter((node) => typeof node.props.className === 'string'
    && node.props.className.split(' ').includes('dts-cell')
    && typeof node.props.key === 'string').map(cellEntry);

  // The newest window shows the recent day only; the older page shows the old one only,
  // and both keep the same number of days so the grid is the same shape.
  const newest = cellsOf(__test.components.HeatGrid({ t, model, metric: 'all' }));
  const moved = cellsOf(__test.components.HeatGrid({ t, model, metric: 'all', startDate: pageStart }));
  assert.equal(newest.length, __test.heatmapWeeks() * 7);
  assert.equal(moved.length, newest.length, 'a page must not change the window length');
  assert.ok(newest.find((cell) => cell.key === recent).on, 'the recent day is lit in the newest window');
  assert.ok(!newest.some((cell) => cell.key === older), 'the old day is outside the newest window');
  assert.ok(moved.find((cell) => cell.key === older).on, 'the old day is lit on its own page');
  assert.ok(!moved.some((cell) => cell.key === recent), 'the recent day is outside the older page');

  // The bars follow the same start, so week i still sits under heatmap column i.
  const barsOf = (tree) => collectAll(tree).filter((node) => node.type === 'rect'
    && typeof node.props.className === 'string' && node.props.className.includes('dts-week-bar'));
  const barsNewest = barsOf(__test.components.WeeklyPlot({ t, model, metric: 'all' }));
  const barsMoved = barsOf(__test.components.WeeklyPlot({ t, model, metric: 'all', startDate: pageStart }));
  assert.equal(barsNewest.length, __test.heatmapWeeks(), 'one bar per week');
  assert.equal(barsMoved.length, barsNewest.length, 'the same window length on every page');
  const heightOf = (bar) => Number(bar.props.height);
  const litIndex = (bars) => bars.findIndex((bar) => heightOf(bar) > 0);
  const newestIndex = litIndex(barsNewest);
  const movedIndex = litIndex(barsMoved);
  assert.ok(newestIndex >= 0, 'the newest window must draw a bar for the week that holds usage');
  assert.ok(movedIndex >= 0, 'the older page must draw a bar for the week that holds usage');
  assert.equal(barsNewest.filter((bar) => heightOf(bar) > 0).length, 1, 'only the week with usage draws a bar');
  assert.equal(barsMoved.filter((bar) => heightOf(bar) > 0).length, 1);
  assert.notEqual(newestIndex, movedIndex, 'the two windows must place that week at different columns');
  // And the bar it drew is the week the day actually falls in, which is the property
  // that keeps the bars under the right heatmap columns instead of merely looking right.
  for (const [bars, start, index, dayKey] of [
    [barsNewest, pager.start, newestIndex, recent],
    [barsMoved, pageStart, movedIndex, older],
  ]) {
    const weekStart = __test.dayKeyOf(__test.addDays(start, 7 * index));
    const weekEnd = __test.dayKeyOf(__test.addDays(start, 7 * index + 6));
    assert.ok(dayKey >= weekStart && dayKey <= weekEnd,
      'the lit bar must be the week holding ' + dayKey + ', got ' + weekStart + '..' + weekEnd);
    assert.ok(bars.length > index);
  }
});

test('the panel always shows the pager, dimmed when there is nowhere to go', () => {
  const { __test } = loadClient().mod;
  const panelFor = (days) => {
    const Panel = __test.createPanel({}, { translate: (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]), subscribeLocale: () => () => {} });
    __test.seedPayload({
      generatedAt: 0,
      scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
      models: [{ key: 'p/m', provider: 'p', model: 'm', name: 'M', buckets: [100, 1, 0, 0] }],
      days,
      range: { first: days[0].d, last: days[days.length - 1].d },
    });
    const tree = Panel();
    const rows = collectAll(tree);
    return {
      pager: rows.filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-pager')),
      arrows: rows.filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-page-btn')),
      range: rows.filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-page-range')),
    };
  };

  // Everything inside one window: the control is still there so the feature is
  // discoverable before there is anything to page through, and so the grid always
  // states the period it covers — but neither arrow leads anywhere, and both say so.
  const recentOnly = panelFor([{ d: dayKeyBack(3), b: [10, 1, 0, 0], m: [[0, 10, 1, 0, 0]] }]);
  assert.equal(recentOnly.pager.length, 1, 'the control must be visible even with nothing to page to');
  assert.equal(recentOnly.arrows.length, 2, 'both arrows are present, dimmed rather than removed');
  assert.equal(recentOnly.range.length, 1, 'and the label still states the period on screen');
  assert.equal(recentOnly.arrows[0].props.disabled, true, 'nothing older exists');
  assert.equal(recentOnly.arrows[1].props.disabled, true, 'and nothing newer either');
  assert.equal(
    String(recentOnly.range[0].children),
    __test.dayKeyOf(__test.addDays(new Date(), -(new Date().getDay() + 6) % 7 - 7 * (__test.heatmapWeeks() - 1))) + ' \u2192 ' + dayKeyBack(0),
    'with one window of history the label is still the plain last window',
  );

  // History older than the window: two arrows, and the back arrow is the live one.
  const withHistory = panelFor([
    { d: dayKeyBack(200), b: [5, 0, 0, 0], m: [[0, 5, 0, 0, 0]] },
    { d: dayKeyBack(3), b: [10, 1, 0, 0], m: [[0, 10, 1, 0, 0]] },
  ]);
  assert.equal(withHistory.pager.length, 1, 'history beyond the window must offer paging');
  assert.equal(withHistory.arrows.length, 2, 'one arrow per direction');
  assert.equal(withHistory.range.length, 1, 'the pager must state which stretch is on screen');
  const [back, forward] = withHistory.arrows;
  assert.equal(back.props.disabled, false, 'there is older usage, so back is offered');
  assert.equal(forward.props.disabled, true, 'the newest window is where it starts, so forward is not');
  assert.equal(back.props['aria-label'], __test.ZH.olderUsage);
  assert.equal(forward.props['aria-label'], __test.ZH.newerUsage);
  // The label names the window actually on screen: the newest one ends today, and
  // starts one whole window earlier.
  const shown = String(withHistory.range[0].children);
  const today = dayKeyBack(0);
  const windowStart = __test.dayKeyOf(__test.addDays(new Date(), -(new Date().getDay() + 6) % 7 - 7 * (__test.heatmapWeeks() - 1)));
  assert.equal(shown, windowStart + ' \u2192 ' + today, 'the label must state the window on screen, saw ' + shown);

  // History that stops well before the current window leaves the newest page empty.
  // The view then sits on the only window that holds usage, and the control must still
  // be there: its label is the only thing on screen saying which period is shown.
  const staleOnly = panelFor([{ d: dayKeyBack(400), b: [4, 1, 0, 0], m: [[0, 4, 1, 0, 0]] }]);
  assert.equal(staleOnly.pager.length, 1, 'a lone older window still needs the control');
  assert.equal(staleOnly.range.length, 1, 'and its label, because the grid no longer ends today');
  // The label states the window's two ends, so the day it holds sits between them.
  const [staleFrom, staleTo] = String(staleOnly.range[0].children).split(' \u2192 ');
  assert.ok(dayKeyBack(400) >= staleFrom && dayKeyBack(400) <= staleTo,
    'the label must cover the window holding the data, saw ' + staleFrom + '..' + staleTo);
  assert.ok(staleTo < dayKeyBack(0), 'and must not claim to end today');
  const [staleBack, staleForward] = staleOnly.arrows;
  assert.equal(staleBack.props.disabled, true, 'nothing older than that window holds usage');
  assert.equal(staleForward.props.disabled, true, 'and nothing newer does either, so neither arrow leads anywhere');

});

/**
 * Daily efficiency: the figures the panel derives from the host's per-day counters.
 *
 * The contract that matters is what happens to a day that cannot be divided: it must be
 * left out of the averages and reported, never averaged in as a zero.
 */
test('efficiency divides only the days that can be divided', () => {
  const { __test } = loadClient().mod;
  const today = __test.dayKeyOf(new Date());
  const yesterday = __test.dayKeyOf(__test.addDays(new Date(), -1));
  const older = __test.dayKeyOf(__test.addDays(new Date(), -2));
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [600, 0, 0, 0] }],
    days: [
      // Two turns, equal model and tool time.
      { d: older, b: [100, 0, 0, 0], m: [[0, 100, 0, 0, 0]], s: { turns: 2, steps: 4, toolMs: 60000, llmMs: 60000, open: 0 } },
      // One turn, still running, mostly tool time.
      { d: yesterday, b: [200, 0, 0, 0], m: [[0, 200, 0, 0, 0]], s: { turns: 1, steps: 2, toolMs: 180000, llmMs: 60000, open: 1 } },
      // Usage but no counters at all: a split that came from the platform total alone.
      { d: today, b: [300, 0, 0, 0], m: [[0, 300, 0, 0, 0]] },
    ],
    range: { first: older, last: today },
  };
  const model = __test.prepare(payload);
  assert.ok(model.stats.has(older), 'a day with counters is indexed');
  assert.equal(model.stats.has(today), false, 'a day without them is not');

  const eff = __test.summarizeEfficiency(model, [older, yesterday, today], 'all');
  assert.equal(eff.turns, 3);
  assert.equal(eff.excluded, 1, 'the undividable day is counted as excluded');
  assert.equal(eff.tokens, 300, 'and its tokens stay out of the average');
  assert.equal(eff.perTurn, 100);
  assert.equal(eff.turnMs, 120000, '(60s + 180s + 60s + 60s) over three turns');
  assert.equal(Number(eff.share.toFixed(1)), 66.7, 'tool share is tool over model + tool');
  assert.equal(eff.open, 1, 'the running turn is reported');
});

/**
 * A day that has not started yet must say so.
 *
 * The card opens on today, so the first thing many users see is a morning with nothing in
 * it. That state has to be a sentence, not four frames of zeroes or, worse, a claim that
 * "today is still growing" about a number that does not exist.
 */
test('an empty today explains itself instead of showing zeros', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = __test.dayKeyOf(new Date());
  const older = __test.dayKeyOf(__test.addDays(new Date(), -2));
  const model = __test.prepare({
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 0, 0, 0] }],
    days: [{ d: older, b: [100, 0, 0, 0], m: [[0, 100, 0, 0, 0]], s: { turns: 1, steps: 2, toolMs: 1000, llmMs: 1000, open: 0 } }],
    range: { first: older, last: older },
  });
  const tree = __test.components.EfficiencySection({
    t, model, metric: 'all', preset: 'today', onPreset: () => {},
    rangeOptions: [{ value: 'today', label: t('rangeToday') }, { value: '7', label: t('range7') }],
  });
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    walk(node.children);
  };
  walk(tree);
  const joined = texts.join(' | ');
  assert.ok(joined.includes(t('effNoTurnsToday')), 'the day says it has nothing yet, saw ' + joined);
  assert.ok(!joined.includes(t('effGrowing')), 'and does not claim to be growing');
  assert.equal(classCount([tree], 'dts-eff-box'), 0, 'no frames of zeroes');
  assert.equal(classCount([tree], 'dts-bar-block'), 0, 'no empty bars');
  let dayRows = 0;
  const countRows = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) { for (const child of node) countRows(child); return; }
    if (node.props !== undefined && node.props !== null && node.props.className === 'dts-eff-day') dayRows += 1;
    countRows(node.children);
  };
  countRows(tree);
  assert.equal(dayRows, 1, 'the detail still lists the day, once');
  assert.ok(joined.includes('\u2014'), 'and its figures are dashes, not zeroes');
});

/**
 * The card is its own section, between the two that predate it, and one switch removes it
 * without touching either of them.
 */
test('the efficiency card is a section of its own, and switches off alone', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = __test.dayKeyOf(new Date());
  __test.seedPayload({
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 10, 300, 0] }],
    days: [{ d: today, b: [100, 10, 300, 0], m: [[0, 100, 10, 300, 0]], s: { turns: 1, steps: 3, toolMs: 4000, llmMs: 6000, open: 0 } }],
    range: { first: today, last: today },
  });
  // The test shim does not call function components, so the card appears in the tree as
  // the component itself: this asserts where it is wired and with which props, which is
  // exactly the contract the other two sections depend on.
  const flatten = (node, out) => {
    if (node === null || node === undefined) return out;
    if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out; }
    out.push(node);
    flatten(node.children, out);
    return out;
  };
  const body = (tree) => flatten(tree, []).find((node) => node.props !== undefined && node.props !== null && node.props.className === 'dts-body');

  const shown = body(__test.createPanel({}, { translate: t, subscribeLocale: () => () => {} })());
  assert.ok(shown !== undefined, 'the panel body must render');
  const children = [];
  for (const child of shown.children) {
    if (child === null || child === undefined) continue;
    if (child.type === 'fragment') {
      for (const inner of child.children) if (inner !== null && inner !== undefined) children.push(inner);
    } else {
      children.push(child);
    }
  }
  const strip = children.findIndex((child) => child.type === __test.components.EfficiencySection);
  assert.ok(strip > 0, 'the card must not be the first block, saw index ' + strip);
  const isSection = (child) => child.props !== undefined && child.props !== null && child.props.className === 'dts-section';
  assert.ok(isSection(children[strip - 1]), 'the block before it is the daily section');
  assert.ok(children.slice(strip + 1).some(isSection), 'and the model section follows it');
  assert.equal(children[strip].props.rangeOptions[0].value, 'today', 'the card offers today as its first range');
  assert.equal(children[strip].props.preset, 'today', 'and opens on today');

  const hidden = body(__test.createPanel({}, { translate: t, subscribeLocale: () => () => {}, showEfficiency: false })());
  assert.equal(flatten(hidden, []).filter((node) => node.type === __test.components.EfficiencySection).length, 0, 'the switch removes exactly that card');
  assert.ok(flatten(hidden, []).filter((node) => node.props !== undefined && node.props !== null && node.props.className === 'dts-section').length >= 2, 'and leaves the others in place');
});

test('the efficiency card frames its figures and explains its gaps', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = __test.dayKeyOf(new Date());
  const yesterday = __test.dayKeyOf(__test.addDays(new Date(), -1));
  const payload = {
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [400, 0, 0, 0] }],
    days: [
      { d: yesterday, b: [100, 10, 300, 0], m: [[0, 100, 10, 300, 0]], s: { turns: 2, steps: 6, toolMs: 180000, llmMs: 60000, open: 1 } },
      { d: today, b: [200, 0, 0, 0], m: [[0, 200, 0, 0, 0]] },
    ],
    range: { first: yesterday, last: today },
  };
  const model = __test.prepare(payload);
  const tree = __test.components.EfficiencySection({
    t,
    model,
    metric: 'all',
    preset: '7',
    onPreset: () => {},
    rangeOptions: [{ value: 'today', label: t('rangeToday') }, { value: '7', label: t('range7') }],
  });
  assert.equal(classCount([tree], 'dts-eff-box'), 4, 'four framed figures');
  assert.equal(classCount([tree], 'dts-bar-block'), 2, 'a time bar and a usage bar');
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    walk(node.children);
  };
  walk(tree);
  const joined = texts.join(' | ');
  assert.ok(joined.includes(t('effExcluded').replace('{n}', '1')), 'the undividable day is reported, saw ' + joined);
  assert.ok(joined.includes(t('effOpenTurns').replace('{n}', '1')), 'the running turn is reported');
  assert.ok(joined.includes(t('effGrowing')), 'today still growing is stated');
  assert.ok(joined.includes(t('effRunning')), 'the day itself is marked as running');
  assert.ok(joined.includes(t('effSteps')), 'steps per turn has its own frame');
  assert.ok(joined.includes('%'), 'the bars state their shares');
  // The header must name what the column holds: "工具" over a column of 36.3% reads as a
  // duration, which it is not.
  assert.ok(joined.includes(t('effToolShareCol')), 'the tool column names itself');
  assert.notEqual(t('effToolShareCol'), t('effToolTime'), 'and does not reuse the duration label');
  // Nothing in this card may look like a comparison: no arrows, no "vs" wording.
  assert.ok(!/[↑↓]/.test(joined), 'no period-over-period badges, saw ' + joined);
  assert.ok(!/[+−]\s*\d/.test(joined), 'no signed deltas either');
});

test('today is a first-class range, and its table is one row', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = __test.dayKeyOf(new Date());
  const model = __test.prepare({
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 0, 0, 0] }],
    days: [{ d: today, b: [100, 0, 0, 0], m: [[0, 100, 0, 0, 0]], s: { turns: 1, steps: 2, toolMs: 1000, llmMs: 1000, open: 0 } }],
    range: { first: today, last: today },
  });
  assert.deepEqual(__test.presetRange('today', model), { from: today, to: today }, 'today spans exactly one day');
  const tree = __test.components.EfficiencySection({
    t, model, metric: 'all', preset: 'today', onPreset: () => {},
    rangeOptions: [{ value: 'today', label: t('rangeToday') }, { value: '7', label: t('range7') }],
  });
  let dayRows = 0;
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (node.props !== undefined && node.props !== null && node.props.className === 'dts-eff-day') dayRows += 1;
    walk(node.children);
  };
  walk(tree);
  assert.equal(dayRows, 1, 'the today view lists exactly one day');
});

test('the detail table lists the newest days of the period, and says so', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const days = [];
  for (let back = 20; back >= 0; back -= 1) {
    const day = __test.dayKeyOf(__test.addDays(new Date(), -back));
    days.push({ d: day, b: [100, 0, 0, 0], m: [[0, 100, 0, 0, 0]], s: { turns: 1, steps: 1, toolMs: 1000, llmMs: 1000, open: 0 } });
  }
  const model = __test.prepare({
    generatedAt: 0,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 0, 0, 0] }],
    days,
    range: { first: days[0].d, last: days[days.length - 1].d },
  });
  const tree = __test.components.EfficiencySection({
    t, model, metric: 'all', preset: '30', onPreset: () => {},
    rangeOptions: [{ value: '30', label: t('range30') }],
  });
  let rowsShown = 0;
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (node.props !== undefined && node.props !== null && node.props.className === 'dts-eff-day') rowsShown += 1;
    walk(node.children);
  };
  walk(tree);
  assert.equal(rowsShown, 14, 'fourteen day rows are listed, saw ' + rowsShown);
  const texts = [];
  const collect = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { for (const child of node) collect(child); return; }
    collect(node.children);
  };
  collect(tree);
  assert.ok(texts.join(' | ').includes(t('effDetailWindow').replace('{n}', '14')), 'and the preview is stated');
});

  /**
   * Header and numbers in the efficiency detail table must sit at the same end of their
   * column. `.dts-eff-table th{text-align:left}` (one class + one element) beat a bare
   * `.dts-eff-num{text-align:right}` (one class), so every numeric header rendered at
   * the left edge of its column while the numbers rendered at the right edge — the
   * column boxes were equal, the text inside them was not. The selector must stay
   * scoped to the table so it wins the cascade.
   */
  test('numeric table headers align with their numbers', () => {
    assert.ok(source.includes('.dts-eff-table .dts-eff-num{text-align:right}'), 'the numeric rule is scoped to the table so it beats the th rule');
    assert.ok(!/['"]\.dts-eff-num\{/.test(source), 'no bare one-class rule that loses to `.dts-eff-table th`');
    assert.ok(source.includes('.dts-eff-table th{font-weight:400;text-align:left'), 'the first column header is still left-aligned');
  });

/**
 * The transport/controller contract. Behaviour (coalescing, release, timeout) is covered
 * below with a real controller and fake timers; these assertions only pin the wiring
 * that the static shim cannot exercise: automatic triggers all read `summary`, only a
 * press starts `refresh`, and the poll is one timer switched by stream health.
 */
test('automatic triggers read summary, only a press refreshes, and the poll is one switched timer', () => {
  assert.match(source, /const AUTO_REFRESH_MS = 60000;/, 'the healthy-stream backstop is a minute');
  assert.match(source, /const FALLBACK_POLL_MS = 12000;/, 'a broken stream falls back to a 12s poll');
  assert.match(source, /const method = force === true \? 'refresh' : 'summary';/, 'a press starts refresh; its follow-ups read summary');
  assert.ok(source.includes("pending = call('summary', {}, { signal:"), 'every automatic request calls summary');
  assert.ok(!source.includes("call('refresh'"), 'no other call site may force a scan');
  assert.ok(source.includes('if (streamOpen === next) return;'), 'stream health only reschedules when it changes');
  assert.ok(source.includes('streamOpen ? autoMs : fallbackMs'), 'one poll timer switches between 60s and 12s');
  assert.ok(source.includes('if (!alive) return;\n          if (!isVisible()) return;\n          // Auto refresh is always a read'), 'auto polling is skipped while hidden');
  assert.ok(source.includes('const onChanged = () => controller.changed();'), 'changed frames go through the coalescer');
  assert.ok(source.includes('const onOpen = () => controller.open();'), 'reconnect asks the controller to read once');
  assert.ok(source.includes('const onError = () => controller.streamError();'), 'stream errors switch to the fallback cadence');
  const changedAt = source.indexOf('function changed() {');
  assert.ok(changedAt > 0, 'the coalescer exists');
  const changed = source.slice(changedAt, changedAt + 420);
  assert.ok(changed.includes('if (quietDebounce !== null) return;'), 'a frame inside the window does not reset or duplicate the window');
  assert.ok(changed.includes('quietDebounce = setT('), 'changed frames run on a timer (about 275ms), not on every frame');
  assert.ok(changed.includes('startQuiet()'), 'the window ends in one quiet summary');
  assert.ok(!changed.includes("call('refresh'"), 'a change frame never forces a scan');
  assert.ok(source.includes('function open() {\n        if (!alive) return;\n        setStreamOpen(true);\n        if (isVisible()) quietNow();'),
    'SSE open is a quiet read after switching the cadence');
  assert.ok(source.includes('function visible() {\n        if (!alive || !isVisible()) return;\n        quietNow();'),
    'a background tab does not trigger a read');
});

test('foreground pending keeps the long polling budget while maintenance alone does not hold refresh feedback', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.staleFollowUp({ stale: false, scanning: false, pending: true, days: [] }, 0), true,
    'a legacy host with a queued follow-up scan is not a final answer');
  assert.equal(
    __test.staleFollowUp({ stale: true, scanning: false, pending: true, days: [] }, __test.STALE_MAX_TRIES),
    true,
    'legacy pending still rides the long scan budget instead of the short stale one',
  );
  assert.equal(
    __test.staleFollowUp({ stale: true, scanning: false, pending: true, days: [] }, __test.SCAN_MAX_TRIES),
    false,
    'and stays bounded',
  );
  const foreground = { stale: true, scanning: false, pending: true, foregroundPending: true, foregroundScanning: false, maintenancePending: true, maintenanceScanning: false, days: [] };
  assert.equal(__test.staleFollowUp(foreground, 0), true, 'foreground work is followed');
  assert.equal(__test.staleFollowUp(foreground, __test.SCAN_MAX_TRIES - 1), true, 'with the long scanning budget');
  assert.equal(__test.staleFollowUp(foreground, __test.SCAN_MAX_TRIES), false, 'and the same bound');
  const maintenanceOnly = { stale: true, scanning: true, pending: true, foregroundPending: false, foregroundScanning: false, maintenancePending: true, maintenanceScanning: true, days: [] };
  assert.equal(__test.staleFollowUp(maintenanceOnly, 0), false, 'background maintenance alone never keeps a click updating');
  assert.ok(__test.FALLBACK_POLL_MS >= 10000 && __test.FALLBACK_POLL_MS <= 15000, 'the fallback poll is 10–15s');
  assert.equal(__test.ZH.catchingUp, '后台补齐中…');
  assert.equal(__test.ZH.refreshing, '更新中…');
  assert.equal(__test.EN.catchingUp, 'Background catch-up…');
  assert.equal(__test.EN.refreshing, 'Updating…');
  assert.ok(source.includes("typeof payload.maintenancePending === 'boolean'"), 'the header uses the maintenance split when the host provides it');
  assert.ok(source.includes("title: t('catchingUp')"), 'the single status slot carries its full wording as a tooltip');
});

test('client refresh controller versions answers, queues quiet work and guards the button', () => {
  // The browser shim never runs effects, so these concurrency guards are pinned on
  // the source; the state machine itself is executed with fake timers and deferred
  // responses in the controller tests below.
  assert.ok(source.includes('function createRefreshController(options) {'), 'the state machine is a React-free controller');
  assert.ok(source.includes('createRefreshController,'), 'and is exported through __test');
  assert.ok(source.includes('pressSeq += 1;'), 'each press gets a fresh owner ticket');
  assert.ok(source.includes('if (ticket === 0 || pressOwner !== ticket) return;'), 'only the owning press may release feedback');
  assert.ok(source.includes('if (!alive || pressOwner !== ticket || pressReq !== requestId) return;'), 'a superseded press response is ignored');
  assert.ok(source.includes('queuedQuiet = true;'), 'a quiet trigger during a press is remembered');
  assert.ok(source.includes('if (alive && queuedQuiet) {'), 'and flushed after the press settles');
  assert.ok(source.includes('if (quietPending) {'), 'quiet triggers during an in-flight summary coalesce into one pending read');
  assert.ok(source.includes('if (generatedAt < appliedAt) return;'), 'an older aggregate cannot move the numbers backwards');
  assert.ok(source.includes('if (pressOwner !== 0) { queuedQuiet = true; return; }'), 'quiet never interrupts a press chain');
  assert.ok(source.includes('pressTries = tries + 1;'), 'follow-ups keep their chain budget');
  assert.ok(source.includes('const controller = newAbort();'), 'each request owns an AbortController');
  assert.ok(source.includes("code: 'timeout'"), 'a timeout is folded into a failure result');
  assert.ok(source.includes('AbortController'), 'the transport aborts fetch');
  assert.ok(source.includes("role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'"), 'the status slot is a live region');
  assert.ok(source.includes("'aria-disabled': pressing ? 'true' : undefined"), 'the refresh button stays focusable');
  assert.ok(source.includes("'aria-busy': pressing ? 'true' : undefined"), 'and announces its busy state');
  assert.ok(!source.includes('disabled: busy || refreshing'), 'the refresh button is no longer natively disabled');
});

test('durations read in the unit a person would use', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.formatDuration(42_000), '42s');
  assert.equal(__test.formatDuration(89_000), '89s');
  assert.equal(__test.formatDuration(90_000), '2m', 'ninety seconds rounds to minutes');
  assert.equal(__test.formatDuration(37 * 60_000), '37m');
  assert.equal(__test.formatDuration(89 * 60_000), '89m');
  assert.equal(__test.formatDuration(2.5 * 3_600_000), '2.5h');
  assert.equal(__test.formatDuration(12 * 3_600_000), '12h', 'a whole number of hours keeps no decimal');
  assert.equal(__test.formatDuration(Number.NaN), '\u2014');
});

test('unit formatting promotes at the rounding boundary in both locales', () => {
  const { __test } = loadClient().mod;
  const en = (key) => __test.EN[key];
  const zh = (key) => __test.ZH[key];
  assert.equal(__test.formatUnits(999_499, en), '999K');
  assert.equal(__test.formatUnits(999_500, en), '1M', '999.5K must not read 1000K');
  assert.equal(__test.formatUnits(999_999, en), '1M');
  assert.equal(__test.formatUnits(999_500_000, en), '1B', '999.5M must not read 1000M');
  assert.equal(__test.formatUnits(999_999_999, en), '1B');
  assert.equal(__test.formatUnits(999_950_000, en), '1B');
  assert.equal(__test.formatUnits(99_999_999, zh), '1亿', '9999.9999万 must not read 10000万');
  assert.equal(__test.formatUnits(99_995_000, zh), '1亿');
  assert.equal(__test.formatUnits(99_994_999, zh), '9999万');
  assert.equal(__test.formatUnits(12_345, en), '12.3K');
  assert.equal(__test.formatUnits(12_345, zh), '1.23万');
  assert.equal(__test.formatUnits(9_000, zh), '9千');
  assert.equal(__test.formatUnits(9_999, zh), '1万');
});

test('model color slots are deterministic, stable across rank changes and distinct', () => {
  const { __test } = loadClient().mod;
  const keys = ['p/a', 'p/b', 'p/c', 'p/d'];
  const first = __test.assignModelColors(keys);
  const reversed = __test.assignModelColors([...keys].reverse());
  assert.deepEqual([...first.entries()].sort(), [...reversed.entries()].sort(), 'a cold load is order independent');
  const used = [...first.values()];
  assert.equal(new Set(used).size, used.length, 'four models get four distinct slots');
  assert.ok(used.every((slot) => slot >= 0 && slot < __test.MODEL_COLOR_SLOTS));

  // A usage rank swap keeps every existing model on its old slot.
  const swapped = __test.assignModelColors(['p/d', 'p/b', 'p/a', 'p/c'], first);
  for (const key of keys) assert.equal(swapped.get(key), first.get(key), key + ' changed color on a rank swap');

  // A new model takes a free slot and does not recolor the existing models.
  const added = __test.assignModelColors(['p/new', 'p/d', 'p/b', 'p/a', 'p/c'], first);
  for (const key of keys) assert.equal(added.get(key), first.get(key), key + ' changed color when a model was added');
  assert.ok(!used.includes(added.get('p/new')), 'the new model must take an unused slot');
  const special = __test.assignModelColors(['p/a', '__other__', '__unknown__'], first);
  assert.equal(special.get('__other__'), 8, 'folded slices stay neutral');
  assert.equal(special.get('__unknown__'), 8, 'unattributed slices stay neutral');
});

test('tooltip placement flips and clamps inside the viewport', () => {
  const { __test } = loadClient().mod;
  const viewport = { width: 1000, height: 800 };
  const size = { width: 200, height: 100 };
  const above = __test.placeTooltip({ x: 500, y: 400 }, size, viewport);
  assert.equal(above.placement, 'above');
  assert.equal(above.left, 400);
  assert.equal(above.top, 290);
  const below = __test.placeTooltip({ x: 500, y: 20 }, size, viewport);
  assert.equal(below.placement, 'below', 'no room above flips below');
  assert.equal(below.top, 30);
  const leftEdge = __test.placeTooltip({ x: 10, y: 400 }, size, viewport);
  assert.equal(leftEdge.horizontal, 'right');
  assert.equal(leftEdge.left, 10);
  const rightEdge = __test.placeTooltip({ x: 990, y: 400 }, size, viewport);
  assert.equal(rightEdge.horizontal, 'left');
  assert.equal(rightEdge.left, 790);
  const tiny = __test.placeTooltip({ x: 5, y: 5 }, { width: 5000, height: 5000 }, { width: 200, height: 150 });
  assert.equal(tiny.left, 8);
  assert.equal(tiny.top, 8);
  assert.ok(tiny.left + 5000 <= 200 || tiny.left === 8, 'oversized tips are clamped to the margin');
});

test('payload.today anchors presets, the pager and heat cells over the browser date', () => {
  const { __test } = loadClient().mod;
  const today = '2025-03-05';
  const model = __test.prepare({
    generatedAt: 0,
    today,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] }],
    days: [{ d: today, b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]] }],
    range: { first: today, last: today },
  });
  assert.equal(model.today, today);
  assert.deepEqual(__test.presetRange('7', model, today), { from: '2025-02-27', to: today });
  assert.deepEqual(__test.presetRange('today', model, today), { from: today, to: today });
  assert.equal(__test.presetRange('year', model, today).from, '2025-01-01');
  const pager = __test.pagerFor(model, 'all', 18, today);
  const day = __test.parseDay(today);
  assert.equal(__test.dayKeyOf(pager.start), __test.dayKeyOf(__test.addDays(day, -((day.getDay() + 6) % 7) - 7 * 17)));

  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const cells = collectAll(__test.components.HeatGrid({ t, model, metric: 'all', today }))
    .filter((node) => node.props !== undefined && typeof node.props.className === 'string'
      && node.props.className.split(' ').includes('dts-cell'));
  const todayCell = cells.find((node) => node.props.key === today);
  assert.ok(todayCell !== undefined, 'the payload today is inside the default window');
  assert.equal(todayCell.props['data-future'], '0');
  const tomorrow = cells.find((node) => node.props.key === '2025-03-06');
  assert.ok(tomorrow !== undefined && tomorrow.props['data-future'] === '1', 'days after payload.today are future');
  assert.ok(!cells.some((node) => node.props.key === '2025-03-10'), 'the grid still ends with the host week');
});

test('the panel cards use payload.today instead of the browser date', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = '2025-03-05';
  __test.seedPayload({
    generatedAt: 123,
    today,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] }],
    days: [{ d: today, b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]] }],
    range: { first: today, last: today },
  });
  const tree = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} })();
  const cards = collectAll(tree).filter((node) => node.type === __test.components.Card);
  const todayCard = cards.find((node) => node.props.label === __test.ZH.statToday);
  const weekCard = cards.find((node) => node.props.label === __test.ZH.statWeek);
  assert.equal(todayCard.props.sub, today);
  assert.equal(weekCard.props.sub, '2025-02-27 \u2192 2025-03-05');
  const range = collectAll(tree).find((node) => node.type === __test.components.EfficiencySection);
  assert.equal(range.props.today, today, 'the efficiency card receives the same anchor');
});

test('efficiency hints follow the selected metric and active days follow its usage', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = '2025-03-05';
  const model = __test.prepare({
    generatedAt: 0,
    today,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 5, 7, 0] }],
    days: [
      { d: '2025-03-03', b: [0, 0, 7, 0], m: [[0, 0, 0, 7, 0]], s: { turns: 1, steps: 1, toolMs: 1000, llmMs: 1000, open: 0 } },
      { d: '2025-03-04', b: [0, 5, 0, 0], m: [[0, 0, 5, 0, 0]], s: { turns: 1, steps: 1, toolMs: 1000, llmMs: 1000, open: 0 } },
      { d: today, b: [100, 0, 0, 0], m: [[0, 100, 0, 0, 0]], s: { turns: 1, steps: 2, toolMs: 1000, llmMs: 1000, open: 0 } },
    ],
    range: { first: '2025-03-03', last: today },
  });
  assert.equal(__test.activeDaysFor(model, 'all'), 3, 'every day with any token is active under all');
  assert.equal(__test.activeDaysFor(model, 'input'), 1);
  assert.equal(__test.activeDaysFor(model, 'output'), 1);
  assert.equal(__test.activeDaysFor(model, 'cacheRead'), 1);
  assert.equal(__test.activeDaysFor(model, 'cacheWrite'), 0);
  assert.ok(Math.abs(__test.dailyAverageFor(model, 'all') - 112 / 3) < 1e-9, 'the daily average uses all tokens over the three active days');
  assert.equal(__test.dailyAverageFor(model, 'input'), 100, 'input average uses its own total and its own active day');
  assert.equal(__test.dailyAverageFor(model, 'output'), 5);
  assert.equal(__test.dailyAverageFor(model, 'cacheRead'), 7);
  assert.equal(__test.dailyAverageFor(model, 'cacheWrite'), 0, 'a caliber with no usage cannot divide by zero');

  const tree = __test.components.EfficiencySection({
    t, model, metric: 'input', preset: '7', today, onPreset: () => {},
    rangeOptions: [{ value: 'today', label: t('rangeToday') }, { value: '7', label: t('range7') }],
  });
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    walk(node.children);
  };
  walk(tree);
  const joined = texts.join(' | ');
  assert.ok(joined.includes(t('effPerTurnCaliber').replace('{metric}', t('metricInput'))),
    'the per-turn hint must name the selected input caliber, saw ' + joined);
  assert.ok(!joined.includes(t('effPerTurnCaliber').replace('{metric}', t('metricAll'))), 'it must not claim all tokens');
  assert.ok(joined.includes(t('effUsageCompositionNote')), 'the composition bar is labelled as all tokens');
});

test('showEfficiency is read through plain and synced config references', () => {
  const payload = {
    generatedAt: 0,
    today: '2025-03-05',
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] }],
    days: [{ d: '2025-03-05', b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]], s: { turns: 1, steps: 1, toolMs: 1000, llmMs: 1000, open: 0 } }],
    range: { first: '2025-03-05', last: '2025-03-05' },
  };
  const countFor = (options) => {
    const loaded = loadClient('zh', options);
    loaded.mod.__test.seedPayload(payload);
    const panel = loaded.registrations.find((entry) => entry.name === 'settings.section').component;
    const all = collectAll(panel());
    return {
      efficiency: all.filter((node) => node.type === loaded.mod.__test.components.EfficiencySection).length,
      sections: all.filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-section')).length,
    };
  };
  assert.equal(countFor(undefined).efficiency, 1, 'the default keeps the card');
  assert.equal(countFor({}).efficiency, 1);
  assert.equal(countFor({ showEfficiency: true }).efficiency, 1);
  const hidden = countFor({ showEfficiency: false });
  assert.equal(hidden.efficiency, 0, 'plain false hides exactly the efficiency card');
  assert.ok(hidden.sections >= 2, 'the day and model sections remain');
  assert.equal(countFor({ showEfficiency: { get: () => false } }).efficiency, 0, 'a synced Config reference hide works');
  assert.equal(countFor({ showEfficiency: { get: () => true } }).efficiency, 1);
  const synced = new Proxy({}, {
    get: (_target, key) => ({ get: () => (key === 'showEfficiency' ? false : undefined) }),
  });
  assert.equal(countFor(synced).efficiency, 0, 'the current Host SyncedConfig shape reaches showEfficiency');

  // A runtime config update replaces the ref's value without remounting the plugin;
  // the next render must read the new value rather than the one seen at apply time.
  let liveValue = true;
  const liveConfig = new Proxy({}, {
    get: (_target, key) => (key === 'showEfficiency'
      ? { get: () => liveValue, subscribe: () => () => {} }
      : undefined),
  });
  const live = loadClient('zh', liveConfig);
  live.mod.__test.seedPayload(payload);
  const livePanel = live.registrations.find((entry) => entry.name === 'settings.section').component;
  const countLive = () => collectAll(livePanel()).filter((node) => node.type === live.mod.__test.components.EfficiencySection).length;
  assert.equal(countLive(), 1);
  liveValue = false;
  assert.equal(countLive(), 0, 'a runtime showEfficiency change reaches the next render through the synced ref');
});

test('a HostObservable showEfficiency is injected as a slot hook into both routes', () => {
  const payload = {
    generatedAt: 0,
    today: '2025-03-05',
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] }],
    days: [{ d: '2025-03-05', b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]], s: { turns: 1, steps: 1, toolMs: 1000, llmMs: 1000, open: 0 } }],
    range: { first: '2025-03-05', last: '2025-03-05' },
  };
  const source = makeHostObservable(true);
  const loaded = loadClient('zh', { showEfficiency: source });
  const { __test } = loaded.mod;
  const settings = loaded.registrations.find((entry) => entry.name === 'settings.section');
  const main = loaded.registrations.find((entry) => entry.name === 'main');
  for (const entry of [settings, main]) {
    assert.equal(typeof entry.inject, 'function', entry.name + ' must carry the observable inject');
    const injected = entry.inject();
    assert.deepEqual(Object.keys(injected), ['hooks']);
    assert.equal(injected.hooks.showEfficiency, source, 'the inject preserves the host observable reference');
  }

  // Only a HostObservable (getSnapshot + subscribe) becomes a slot hook. Plain
  // values and legacy synced-config getters/Proxies keep the old value read.
  const plainOptions = [
    undefined,
    {},
    { showEfficiency: true },
    { showEfficiency: false },
    { showEfficiency: { get: () => false } },
    { showEfficiency: { get: () => false, subscribe: () => () => {} } },
    new Proxy({}, {
      get: (_target, key) => (key === 'showEfficiency' ? { get: () => false, subscribe: () => () => {} } : undefined),
    }),
  ];
  for (const options of plainOptions) {
    const plain = loadClient('zh', options);
    for (const name of ['settings.section', 'main']) {
      const entry = plain.registrations.find((candidate) => candidate.name === name);
      assert.equal(entry.inject, undefined, name + ' must not inject a non-observable option');
      assert.equal(Object.prototype.hasOwnProperty.call(entry, 'inject'), false, name + ' must omit inject entirely');
    }
  }

  // The injected selector hook drives the efficiency card.
  __test.seedPayload(payload);
  const useShowEfficiency = (selector) => selector(source.getSnapshot());
  const countWith = (component, props) => collectAll(component(props))
    .filter((node) => node.type === __test.components.EfficiencySection).length;
  assert.equal(countWith(settings.component, { useShowEfficiency }), 1, 'true keeps the card');
  source.set(false);
  assert.equal(countWith(settings.component, { useShowEfficiency }), 0, 'false hides the efficiency card');
  assert.ok(collectAll(settings.component({ useShowEfficiency }))
    .filter((node) => node.props !== undefined && node.props.className === 'dts-section').length >= 2,
  'the other sections stay');
  source.set(true);
  assert.equal(countWith(settings.component, { useShowEfficiency }), 1, 'a later true shows it again');

  // The main page wrapper forwards the slot props, including the injected hook.
  const forwarded = { useShowEfficiency, useDocumentPortal: () => null };
  const pageTree = main.component(forwarded);
  const panelNode = collectAll(pageTree).find((node) => node.type === settings.component);
  assert.ok(panelNode !== undefined, 'the main page renders the shared Panel');
  assert.equal(panelNode.props, forwarded, 'TokenStatsPage forwards the props it received');
  source.set(false);
  assert.equal(countWith(panelNode.type, panelNode.props), 0, 'the main page sees the injected switch');
  source.set(true);
  assert.equal(countWith(panelNode.type, panelNode.props), 1);
});

test('charts expose labels, one roving tab stop per plot and a live status slot', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = '2025-03-05';
  const payload = {
    generatedAt: Date.UTC(2025, 2, 5, 12, 0, 0),
    today,
    scope: { sessions: 2, failed: 0, retired: 0, seeded: 0 },
    models: [
      { key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 10, 30, 0] },
      { key: 'p/b', provider: 'p', model: 'b', name: 'Beta', buckets: [20, 4, 7, 0] },
    ],
    days: [
      { d: '2025-03-04', b: [40, 6, 12, 0], m: [[0, 40, 6, 12, 0], [1, 0, 0, 0, 0]] },
      { d: today, b: [60, 4, 18, 0], m: [[0, 60, 4, 18, 0], [1, 20, 4, 7, 0]] },
    ],
    range: { first: '2025-03-04', last: today },
  };
  const model = __test.prepare(payload);
  const classes = (node, name) => collectAll(node).filter((entry) => entry.props !== undefined
    && typeof entry.props.className === 'string' && entry.props.className.split(' ').includes(name));

  const cells = classes(__test.components.HeatGrid({ t, model, metric: 'all', today }), 'dts-cell');
  const tabbableCells = cells.filter((node) => node.props.tabIndex === 0);
  assert.equal(tabbableCells.length, 1, '200+ cells must be one roving tab stop, not 200 tab stops');
  assert.ok(cells.some((node) => node.props.role === 'img' && typeof node.props['aria-label'] === 'string'
    && node.props['aria-label'].includes('tokens')), 'cells carry a readable date/value label');
  assert.ok(cells.some((node) => typeof node.props['aria-label'] === 'string' && node.props['aria-label'].includes(today)),
    'the payload today cell carries its date and value in the accessible name');

  const weekly = __test.components.WeeklyPlot({ t, model, metric: 'all', today });
  const weekHits = classes(weekly, 'dts-week-hit');
  assert.ok(weekHits.length > 0);
  assert.equal(weekHits.filter((node) => node.props.tabIndex === 0).length, 1, 'the weekly plot has one tab stop');
  assert.ok(weekHits.every((node) => node.props.role === 'img' && typeof node.props['aria-label'] === 'string'));
  assert.ok(classes(weekly, 'dts-chart').every((node) => node.props.role === 'group' && node.props['aria-label'] === t('weeklyTitle')));

  const trend = __test.components.TrendPlot({ t, model, metric: 'all', days: __test.eachDay(today, today) });
  const trendHits = classes(trend, 'dts-trend-hit');
  assert.equal(trendHits.length, 1);
  assert.equal(trendHits[0].props.tabIndex, 0);
  assert.equal(trendHits[0].props.role, 'img');
  assert.ok(trendHits[0].props['aria-label'].includes(today));

  const heatWrap = collectAll(__test.components.Heatmap({ t, model, metric: 'all', today }))
    .find((node) => node.props !== undefined && node.props.className === 'dts-chart-wrap');
  assert.equal(heatWrap.props.role, 'group', 'chartShell now uses its label');
  assert.equal(heatWrap.props['aria-label'], t('heatmapTitle'));

  __test.seedPayload(payload);
  const tree = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} })();
  const nodes = collectAll(tree);
  const live = nodes.find((node) => node.props !== undefined && node.props.role === 'status');
  assert.ok(live !== undefined, 'the header has a persistent status slot');
  assert.equal(live.props['aria-live'], 'polite');
  assert.equal(live.props['aria-atomic'], 'true');
  const button = nodes.find((node) => node.type === 'button' && node.props.className === 'dts-btn');
  assert.ok(button !== undefined);
  assert.equal(button.props.disabled, undefined, 'the refresh button is not natively disabled');
  assert.ok(Object.prototype.hasOwnProperty.call(button.props, 'aria-disabled'), 'aria-disabled guards the busy state');
  assert.ok(Object.prototype.hasOwnProperty.call(button.props, 'aria-busy'));
  assert.equal(typeof button.props.onClick, 'function');
  const legend = nodes.find((node) => node.props !== undefined && node.props.className === 'dts-heat-legend');
  assert.ok(legend !== undefined, 'the daily view carries a less→more color legend');
  assert.equal(legend.props.role, 'img');
  const legendSwatches = collectAll(legend).filter((node) => node.type === 'i' && typeof node.props.style === 'object'
    && typeof node.props.style.background === 'string');
  assert.equal(legendSwatches.length, 5, 'the legend shows five depth steps');
  const css = loadClient().styleTags[0].textContent;
  assert.ok(css.includes('@media (prefers-reduced-motion:reduce)'), 'the pulse respects reduced motion');
  assert.ok(css.includes('.dts-btn[aria-disabled="true"]'), 'visual disabling follows the ARIA state, not native disabled');
  assert.ok(source.includes("role: 'tooltip'"), 'the owned tooltip is exposed as a tooltip');
  const updated = nodes.find((node) => node.props !== undefined && typeof node.props.className === 'string'
    && node.props.className.split(' ').includes('dts-updated') && typeof node.props.title === 'string' && node.props.title.includes('2025'));
  assert.ok(updated !== undefined, 'the updated-at label has a full date/time tooltip');
});

test('controller: initial mount and quiet triggers read summary and never own press feedback', async () => {
  const initial = makeControllerHarness();
  initial.controller.start();
  assert.equal(initial.calls.length, 1);
  assert.equal(initial.calls[0].method, 'summary', 'the mount read is quiet, not a forced refresh');
  assert.deepEqual(initial.lastPress(), { busy: false, refreshing: false });
  await initial.resolve(0, testPayload(10));
  assert.equal(initial.controller.getState().payload.generatedAt, 10);

  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.quietNow();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].method, 'summary');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  await h.resolve(0, testPayload(11));
  h.controller.visible();
  assert.equal(h.calls.length, 2, 'returning to the tab reads summary');
  assert.equal(h.calls[1].method, 'summary');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  await h.resolve(1, testPayload(12));
  h.controller.click();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].method, 'refresh', 'only an explicit click calls refresh');
  assert.deepEqual(h.lastPress(), { busy: true, refreshing: true });
  await h.resolve(2, testPayload(13));
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.controller.getState().payload.generatedAt, 13);
});

test('controller: quiet triggers during a press queue once and run after release', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.click();
  h.controller.quietNow();
  h.controller.quietNow();
  h.controller.changed();
  h.timers.advance(300);
  assert.equal(h.calls.length, 1, 'nothing quiet may run while the press owns the chain');
  await h.resolve(0, testPayload(10, { foregroundPending: false, foregroundScanning: false }));
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.calls.length, 2, 'the queued quiet work runs exactly once after release');
  assert.equal(h.calls[1].method, 'summary');
  await h.resolve(1, testPayload(11));
  assert.equal(h.calls.length, 2, 'and no more');
  assert.equal(h.controller.getState().payload.generatedAt, 11);
});

test('controller: one quiet summary in flight coalesces all new triggers into one pending read', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.quietNow();
  h.controller.quietNow();
  h.controller.changed();
  h.timers.advance(275);
  assert.equal(h.calls.length, 1, 'no second quiet request while the first is unresolved');
  await h.resolve(0, testPayload(10));
  assert.equal(h.calls.length, 2, 'all pending triggers become one follow-up read');
  await h.resolve(1, testPayload(11));
  assert.equal(h.calls.length, 2);
  for (const call of h.calls) assert.equal(call.method, 'summary');
});

test('controller: SSE changed frames are coalesced and a click wins over a pending frame', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.changed();
  h.controller.changed();
  h.controller.changed();
  h.timers.advance(274);
  assert.equal(h.calls.length, 0, 'the 275ms window has not closed yet');
  h.timers.advance(1);
  assert.equal(h.calls.length, 1, 'three frames inside the window make one read');
  assert.equal(h.calls[0].method, 'summary');
  await h.resolve(0, testPayload(10));
  // A frame during an in-flight summary sets one pending read; another frame adds nothing.
  h.controller.changed();
  h.timers.advance(275);
  assert.equal(h.calls.length, 2);
  h.controller.changed();
  h.timers.advance(275);
  assert.equal(h.calls.length, 2);
  await h.resolve(1, testPayload(11));
  assert.equal(h.calls.length, 3);
  await h.resolve(2, testPayload(12));
  assert.equal(h.calls.length, 3);

  const click = makeControllerHarness();
  click.controller.start({ initial: false });
  click.controller.changed();
  click.controller.click();
  assert.equal(click.calls.length, 1);
  assert.equal(click.calls[0].method, 'refresh', 'the click supersedes the pending frame');
  click.timers.advance(500);
  assert.equal(click.calls.length, 1, 'the debounced change must not fire during/after the click as extra work');
  await click.resolve(0, testPayload(13));
  assert.equal(click.calls.length, 1);
  assert.deepEqual(click.lastPress(), { busy: false, refreshing: false });
});

test('controller: a press follows its foreground chain before releasing and warming handles stale/error', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.click();
  await h.resolve(0, testPayload(10, { foregroundPending: true, foregroundScanning: false }));
  assert.equal(h.lastPress().busy, true, 'a queued foreground follow-up must not release the press early');
  assert.equal(h.calls.length, 1);
  assert.equal(h.controller.getState().payload.generatedAt, 10);
  h.timers.advance(250);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].method, 'summary');
  assert.equal(h.lastPress().busy, true);
  await h.resolve(1, testPayload(11, { foregroundPending: false, foregroundScanning: false }));
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.controller.getState().payload.generatedAt, 11);

  // Warming with no aggregate can be stale while every foreground flag is false.
  h.controller.click();
  await h.resolve(2, Object.assign(testPayload(12), {
    warming: true, stale: true, error: '', foregroundPending: false, foregroundScanning: false,
  }));
  assert.equal(h.lastPress().busy, true, 'warming is not terminal while stale');
  assert.equal(h.controller.getState().error, '');
  assert.equal(h.calls.length, 3);
  h.timers.advance(700);
  assert.equal(h.calls.length, 4);
  await h.resolve(3, testPayload(13));
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.controller.getState().payload.generatedAt, 13);

  // A real host error on warming is reported instead of the generic no-data message.
  h.controller.click();
  await h.resolve(4, Object.assign(testPayload(14), {
    warming: true, stale: true, error: 'boom', foregroundPending: true, foregroundScanning: false,
  }));
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.controller.getState().error, 'HOST: boom');
  assert.equal(h.controller.getState().payload.generatedAt, 13, 'the previous numbers stay');
});

test('controller: timeouts and failures release the press and keep the old payload', async () => {
  const old = testPayload(5);
  const h = makeControllerHarness({ initialPayload: old });
  h.controller.start({ initial: false });
  h.controller.click();
  await h.resolve(0, { ok: false, code: 'timeout', error: 'timeout' });
  assert.equal(h.controller.getState().payload, old, 'a timeout must not blank the panel');
  assert.equal(h.controller.getState().error, 'TIMEOUT');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });

  h.controller.click();
  await h.resolve(1, { ok: false, code: 'host', error: 'boom' });
  assert.equal(h.controller.getState().payload, old);
  assert.equal(h.controller.getState().error, 'HOST: boom');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });

  h.controller.click();
  await h.resolve(2, { ok: false, code: 'badResponse', error: 'non-JSON' });
  assert.equal(h.controller.getState().error, 'BAD RESPONSE');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });

  h.controller.click();
  await h.resolve(3, { ok: false, code: 'unexpected' });
  assert.equal(h.controller.getState().error, 'UNEXPECTED');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
});

test('controller: a new click takes over; an old response cannot release or paint', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.click();
  const firstSignal = h.calls[0].options.signal;
  h.controller.click();
  assert.equal(firstSignal.aborted, true, 'the superseded request is really aborted');
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].method, 'refresh');
  assert.equal(h.calls[1].method, 'refresh');
  assert.deepEqual(h.lastPress(), { busy: true, refreshing: true });
  await h.resolve(0, testPayload(99));
  assert.equal(h.controller.getState().payload, null, 'the superseded answer is ignored');
  assert.deepEqual(h.lastPress(), { busy: true, refreshing: true }, 'the new press still owns the button');
  await h.resolve(1, testPayload(100));
  assert.equal(h.controller.getState().payload.generatedAt, 100);
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });

  // A quiet response arriving while a press is in flight must not release the press.
  const interleaved = makeControllerHarness();
  interleaved.controller.start({ initial: false });
  interleaved.controller.quietNow();
  interleaved.controller.click();
  await interleaved.resolve(0, testPayload(9));
  assert.deepEqual(interleaved.lastPress(), { busy: true, refreshing: true });
  await interleaved.resolve(1, testPayload(10));
  assert.deepEqual(interleaved.lastPress(), { busy: false, refreshing: false });
  assert.equal(interleaved.controller.getState().payload.generatedAt, 10);
});

test('controller: a click invalidates an in-flight quiet read so its late failure cannot poison the new payload', async () => {
  for (const failure of [
    { ok: false, code: 'timeout', error: 'timeout' },
    { ok: false, code: 'network', error: 'offline' },
  ]) {
    const h = makeControllerHarness();
    h.controller.start({ initial: false });
    h.controller.quietNow();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].method, 'summary');
    const quietSignal = h.calls[0].options.signal;
    h.controller.click();
    assert.equal(quietSignal.aborted, true, 'the click aborts the in-flight quiet request');
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].method, 'refresh');
    await h.resolve(1, testPayload(20, { days: [{ d: '2025-03-05', b: [1, 0, 0, 0], m: [] }] }));
    assert.equal(h.controller.getState().error, '');
    assert.equal(h.controller.getState().payload.generatedAt, 20);
    assert.equal(h.controller.getState().payload.days.length, 1);
    assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
    await h.resolve(0, failure);
    assert.equal(h.controller.getState().error, '', 'a superseded quiet failure must not overwrite the click result');
    assert.equal(h.controller.getState().payload.generatedAt, 20, 'the click payload stays current');
    assert.equal(h.controller.getState().payload.days.length, 1);
  }
});

test('controller: a quiet trigger during a click still runs after the click and survives the superseded response', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.quietNow();
  const quietSignal = h.calls[0].options.signal;
  h.controller.click();
  assert.equal(quietSignal.aborted, true);
  h.controller.quietNow();
  assert.equal(h.calls.length, 2, 'the fresh quiet trigger waits for the press');
  await h.resolve(1, testPayload(30));
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.calls.length, 3, 'the fresh quiet read starts after the press releases');
  assert.equal(h.calls[2].method, 'summary');
  // The superseded read fails only now, while the fresh quiet read is in flight.
  await h.resolve(0, { ok: false, code: 'timeout', error: 'timeout' });
  assert.equal(h.controller.getState().error, '', 'the old quiet failure is ignored');
  assert.equal(h.controller.getState().payload.generatedAt, 30);
  await h.resolve(2, testPayload(31));
  assert.equal(h.controller.getState().payload.generatedAt, 31, 'the fresh quiet read still lands');
  assert.equal(h.controller.getState().error, '');
  assert.equal(h.calls.length, 3, 'nothing else is queued');
});

test('controller: stop aborts fetches, clears follow-up timers and can restart for StrictMode', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.click();
  const signal = h.calls[0].options.signal;
  assert.equal(signal.aborted, false);
  h.controller.stop();
  assert.equal(signal.aborted, true, 'unmount aborts the in-flight fetch');
  assert.equal(h.controller.isAlive(), false);
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
  assert.equal(h.timers.pending(), 0, 'poll, follow-up and debounce timers are all gone');
  const before = h.states.length;
  await h.resolve(0, testPayload(99));
  assert.equal(h.states.length, before, 'a late answer after stop must not publish');
  h.controller.start({ initial: false });
  assert.equal(h.controller.isAlive(), true);
  h.controller.quietNow();
  assert.equal(h.calls.length, 2);
  await h.resolve(1, testPayload(100));
  assert.equal(h.controller.getState().payload.generatedAt, 100, 'the restarted StrictMode mount works');

  const timer = makeControllerHarness();
  timer.controller.start({ initial: false });
  timer.controller.click();
  await timer.resolve(0, testPayload(1, { foregroundPending: true, foregroundScanning: false }));
  assert.ok(timer.timers.pending() > 0, 'a follow-up is armed');
  timer.controller.stop();
  assert.equal(timer.timers.pending(), 0, 'stop clears the armed follow-up too');
  assert.deepEqual(timer.lastPress(), { busy: false, refreshing: false });
});

test('controller: appliedAt guards against a late older aggregate while errors still release', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.quietNow();
  await h.resolve(0, testPayload(200));
  assert.equal(h.controller.getState().payload.generatedAt, 200);
  h.controller.click();
  await h.resolve(1, testPayload(100));
  assert.equal(h.controller.getState().payload.generatedAt, 200, 'an older generatedAt never overwrites newer numbers');
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false }, 'but the press still settles');
  // Equal generations may carry newer flags (maintenance/stale), so >= is deliberate.
  h.controller.click();
  await h.resolve(2, testPayload(200, { days: [{ d: '2025-03-05', b: [1, 0, 0, 0], m: [] }] }));
  assert.equal(h.controller.getState().payload.days.length, 1);
  assert.deepEqual(h.lastPress(), { busy: false, refreshing: false });
});

test('controller: auto polling is summary-only, switches 12s→60s on SSE open and skips hidden tabs', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.timers.advance(11_999);
  assert.equal(h.calls.length, 0);
  h.timers.advance(1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].method, 'summary', 'the degraded poll reads, never refreshes');
  await h.resolve(0, testPayload(10));
  h.controller.open();
  assert.equal(h.controller.isStreamOpen(), true);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].method, 'summary', 'SSE open is a quiet summary');
  await h.resolve(1, testPayload(11));
  h.timers.advance(59_999);
  assert.equal(h.calls.length, 2, 'the healthy backstop is 60s, not 12s');
  h.timers.advance(1);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].method, 'summary');
  await h.resolve(2, testPayload(12));
  h.controller.streamError();
  h.timers.advance(12_000);
  assert.equal(h.calls.length, 4, 'a broken stream falls back to the 12s read');
  assert.equal(h.calls[3].method, 'summary');

  const hidden = makeControllerHarness({ visible: false });
  hidden.controller.start({ initial: false });
  hidden.controller.changed();
  hidden.timers.advance(275);
  assert.equal(hidden.calls.length, 0, 'a hidden tab ignores SSE change frames');
  hidden.timers.advance(12_000);
  assert.equal(hidden.calls.length, 0, 'a hidden tab does not poll');
  hidden.setVisible(true);
  hidden.timers.advance(12_000);
  assert.equal(hidden.calls.length, 1);
});

test('controller: a poll heartbeat does not reset an active quiet follow-up chain', async () => {
  const h = makeControllerHarness({ fallbackPollMs: 100, autoRefreshMs: 1000 });
  h.controller.start({ initial: false });
  h.controller.quietNow();
  assert.equal(h.calls.length, 1);
  await h.resolve(0, testPayload(1, { stale: true, scanning: true, pending: true }));
  // The stale follow-up is queued 250ms out; poll ticks at 100ms and 200ms must leave it
  // alone instead of replacing it with a fresh tries=0 chain.
  h.timers.advance(100);
  assert.equal(h.calls.length, 1, 'the 100ms poll tick does not start a parallel summary');
  h.timers.advance(100);
  assert.equal(h.calls.length, 1, 'nor does the 200ms tick');
  h.timers.advance(50);
  assert.equal(h.calls.length, 2, 'the originally scheduled follow-up still fires at its own delay');
  assert.equal(h.calls[1].method, 'summary');
  h.controller.stop();
});

test('controller: automatic follow-ups pause while the tab is hidden and resume on visibility', async () => {
  const h = makeControllerHarness();
  h.controller.start({ initial: false });
  h.controller.quietNow();
  await h.resolve(0, testPayload(1, { stale: true, scanning: true, pending: true }));
  h.setVisible(false);
  h.timers.advance(3000);
  assert.equal(h.calls.length, 1, 'a hidden tab does not keep following up a running scan');
  h.setVisible(true);
  h.controller.visible();
  assert.equal(h.calls.length, 2, 'becoming visible reads once more');
  assert.equal(h.calls[1].method, 'summary');
  h.controller.stop();
});

test('hostCall aborts a hung request at the per-request timeout and classifies failures', async () => {
  const { __test } = loadClient().mod;
  const timers = makeTimers();
  let aborted = false;
  let seenUrl = '';
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    seenUrl = url;
    init.signal.addEventListener('abort', () => {
      aborted = true;
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });
  const pending = __test.hostCall('refresh', {}, {
    fetchImpl,
    timeoutMs: 50,
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
  });
  timers.advance(50);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'timeout');
  assert.equal(aborted, true, 'the timeout really aborts the fetch');
  assert.equal(timers.pending(), 0, 'the timeout timer is cleaned up after settling');
  assert.equal(seenUrl, __test.CHANNEL + '/refresh');

  const nonJson = await __test.hostCall('summary', {}, {
    fetchImpl: () => Promise.resolve({ status: 200, json: () => Promise.reject(new SyntaxError('bad')) }),
  });
  assert.equal(nonJson.ok, false);
  assert.equal(nonJson.code, 'badResponse');

  const hostFailure = await __test.hostCall('summary', {}, {
    fetchImpl: () => Promise.resolve({
      status: 200,
      json: () => Promise.resolve({ ok: false, error: { code: 'token-stats/internal', message: 'boom' } }),
    }),
  });
  assert.equal(hostFailure.code, 'host');
  assert.equal(hostFailure.error, 'boom');

  const offline = await __test.hostCall('summary', {}, {
    fetchImpl: () => Promise.reject(new Error('offline')),
  });
  assert.equal(offline.code, 'network');
  assert.equal(offline.error, 'offline');
});

test('a locale switch invalidates memoized labels', () => {
  // t keeps the same function identity across a language switch, so the memoized
  // derivations must also depend on the locale version; otherwise month names,
  // weekdays, granularity and the efficiency rows stay in the old language.
  assert.ok(source.includes('const [localeTick, setTick] = React.useState(0);'), 'the panel keeps a locale version');
  assert.ok(source.includes('locale: localeTick'), 'charts and the efficiency card receive it');
  assert.ok(source.includes('locale: props.locale'), 'memoized wrappers pass it to their memoized plots');
  assert.ok(source.includes('}, [startInput, todayKey, weeks, model, metric, t, locale]);'), 'the heat grid recalculates month names');
  assert.ok(source.includes('}, [model, total, todayKey, includesToday, t, locale, props.modelFilterActive]);'), 'efficiency notices recalc');
  assert.ok(source.includes('}), [shown, model, metric, t, locale]);'), 'efficiency rows recalc');
  assert.ok(source.includes("}[d.granularity];"), 'the granularity label is localized at render time, not cached in derived');
  assert.ok(!source.includes('d.granularityLabel'), 'no memoized localized granularity field remains');
});

test('tooltips render through the slot document portal when one is provided', () => {
  const { __test } = loadClient().mod;
  const tip = {
    left: 12,
    top: 34,
    placement: 'below',
    viewport: { width: 1000, height: 800 },
    anchor: { x: 0, y: 0 },
    measured: false,
    lines: ['2025-03-05', [0, 'tokens', '10']],
  };
  function DocumentPortal(props) { return props.children; }

  const inline = __test.renderTip(tip, undefined, null);
  assert.equal(inline.type, 'div');
  assert.equal(inline.props.className, 'dts-tip');
  assert.equal(inline.props.role, 'tooltip');
  assert.equal(inline.props.style.left, '12px');
  assert.equal(inline.props.style.top, '34px');
  assert.equal(inline.props['aria-hidden'], undefined, 'the tooltip stays exposed as role=tooltip');

  const wrapped = __test.renderTip(tip, undefined, DocumentPortal);
  assert.equal(wrapped.type, DocumentPortal, 'the tip is rendered inside the portal component');
  assert.equal(wrapped.children.length, 1);
  const inner = wrapped.children[0];
  assert.equal(inner.type, 'div');
  assert.equal(inner.props.className, 'dts-tip');
  assert.equal(inner.props.style.left, '12px');
  assert.equal(DocumentPortal({ children: inner }), inner, 'the portal is an ordinary function component');
  assert.equal(__test.renderTip(null, undefined, DocumentPortal), null, 'no tip, no portal element');

  // The ref measurement path is still attached inside the portal wrapper.
  let measured = null;
  const measuredTree = __test.renderTip(tip, (element) => { measured = element; }, DocumentPortal);
  const measuredNode = measuredTree.children[0];
  assert.equal(typeof measuredNode.props.ref, 'function', 'the tooltip keeps its measuring ref');
  const fakeNode = { nodeType: 1 };
  measuredNode.props.ref(fakeNode);
  assert.equal(measured, fakeNode, 'the ref still receives the mounted tooltip element');

  // Four chart wrappers and the exact-value cards all take Portal from props.
  assert.equal((source.match(/useTip\(props\.Portal\)/g) || []).length, 5,
    'all tooltip surfaces pass their Portal through useTip');
  assert.equal((source.match(/renderTip\(tip\.tip, tip\.measure, tip\.portal\)/g) || []).length, 3,
    'every tooltip outlet forwards the portal');

  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = '2025-03-05';
  __test.seedPayload({
    generatedAt: Date.UTC(2025, 2, 5, 12, 0, 0),
    today,
    scope: { sessions: 2, failed: 0, retired: 0, seeded: 0 },
    models: [
      { key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [100, 10, 30, 0] },
      { key: 'p/b', provider: 'p', model: 'b', name: 'Beta', buckets: [20, 4, 7, 0] },
    ],
    days: [
      { d: '2025-03-04', b: [40, 6, 12, 0], m: [[0, 40, 6, 12, 0], [1, 0, 0, 0, 0]] },
      { d: today, b: [60, 4, 18, 0], m: [[0, 60, 4, 18, 0], [1, 20, 4, 7, 0]] },
    ],
    range: { first: '2025-03-04', last: today },
  });
  let portalCalls = 0;
  const useDocumentPortal = () => { portalCalls += 1; return DocumentPortal; };
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });
  const tree = Panel({ useDocumentPortal });
  assert.equal(portalCalls, 1, 'the portal component is resolved once per render');
  const nodes = collectAll(tree);
  for (const [name, component] of [
    ['Heatmap', __test.components.Heatmap],
    ['TrendChart', __test.components.TrendChart],
    ['DonutChart', __test.components.DonutChart],
  ]) {
    const node = nodes.find((candidate) => candidate.type === component);
    assert.ok(node !== undefined, name + ' must render');
    assert.equal(node.props.Portal, DocumentPortal, name + ' receives the resolved portal component');
  }
  const plainHeat = collectAll(Panel()).find((node) => node.type === __test.components.Heatmap);
  assert.equal(plainHeat.props.Portal, null, 'without the slot prop the tooltip falls back inline');
});

test('the segmented control follows host tablist keyboard semantics', () => {
  const { __test } = loadClient().mod;
  const options = [
    { value: 'a', label: 'A' },
    { value: 'b', label: 'B' },
    { value: 'c', label: 'C', disabled: true },
    { value: 'd', label: 'D' },
  ];
  const render = (props) => __test.components.Segmented(props);
  const tabsOf = (tree) => collectAll(tree).filter((node) => node.type === 'button' && node.props.role === 'tab');

  const tree = render({ label: 'Metric', options, value: 'b', onChange: () => {} });
  const list = collectAll(tree).find((node) => node.props !== undefined && node.props.role === 'tablist');
  assert.ok(list !== undefined, 'the control exposes a tablist');
  assert.equal(list.props['aria-label'], 'Metric', 'the tablist carries the visible label');
  const tabs = tabsOf(tree);
  assert.equal(tabs.length, 4);
  assert.deepEqual(tabs.map((tab) => tab.props['aria-selected']), [false, true, false, false],
    'aria-selected follows the value');
  assert.deepEqual(tabs.map((tab) => tab.props.tabIndex), [-1, 0, -1, -1],
    'only the selected tab is in the tab order');
  assert.deepEqual(tabs.map((tab) => tab.props['data-on']), ['0', '1', '0', '0'], 'the visual data-on hook stays');
  assert.ok(tabs.every((tab) => !Object.prototype.hasOwnProperty.call(tab.props, 'aria-pressed')),
    'aria-pressed is gone');
  assert.equal(tabs[2].props.disabled, true, 'a disabled option stays unusable');

  // Clicks only report a different, enabled value.
  const clicks = [];
  const clickTabs = tabsOf(render({ label: 'Metric', options, value: 'b', onChange: (value) => clicks.push(value) }));
  clickTabs[1].props.onClick();
  assert.deepEqual(clicks, [], 'clicking the selected tab does not fire onChange');
  clickTabs[0].props.onClick();
  clickTabs[2].props.onClick();
  clickTabs[3].props.onClick();
  assert.deepEqual(clicks, ['a', 'd'], 'clicking another enabled tab switches once per click');

  const press = (opts, value, key, currentTarget) => {
    const calls = [];
    let prevented = 0;
    const currentTabs = tabsOf(render({
      label: 'Metric', options: opts, value, onChange: (next) => calls.push(next),
    }));
    const at = opts.findIndex((option) => option.value === value);
    currentTabs[at].props.onKeyDown({
      key,
      preventDefault: () => { prevented += 1; },
      currentTarget: currentTarget === undefined ? null : currentTarget,
    });
    return { calls, prevented };
  };

  for (const [key, expected] of [['ArrowRight', 'd'], ['ArrowDown', 'd'], ['End', 'd']]) {
    const result = press(options, 'b', key);
    assert.deepEqual(result.calls, [expected], 'b -> ' + key + ' lands on ' + expected);
    assert.equal(result.prevented, 1, key + ' calls preventDefault');
  }
  for (const [key, expected] of [['ArrowLeft', 'a'], ['ArrowUp', 'a'], ['Home', 'a']]) {
    const result = press(options, 'b', key);
    assert.deepEqual(result.calls, [expected], 'b -> ' + key + ' lands on ' + expected);
    assert.equal(result.prevented, 1, key + ' calls preventDefault');
  }
  assert.deepEqual(press(options, 'a', 'ArrowLeft').calls, ['d'], 'left wraps and skips the disabled option');
  assert.deepEqual(press(options, 'd', 'ArrowRight').calls, ['a'], 'right wraps around the list');

  const edges = [
    { value: 'a', label: 'A' },
    { value: 'b', label: 'B' },
    { value: 'c', label: 'C', disabled: true },
  ];
  assert.deepEqual(press(edges, 'a', 'End').calls, ['b'], 'End lands on the last enabled option');
  assert.deepEqual(press(edges, 'b', 'ArrowRight').calls, ['a'], 'right wraps past a disabled tail');

  // A walk key that lands on the current value is still consumed but not re-reported.
  for (const [key, value] of [['Home', 'a'], ['End', 'd']]) {
    const result = press(options, value, key);
    assert.deepEqual(result.calls, [], key + ' on its own endpoint must not re-fire onChange');
    assert.equal(result.prevented, 1, 'the walk key is still consumed');
  }
  const allDisabled = [
    { value: 'a', label: 'A', disabled: true },
    { value: 'b', label: 'B', disabled: true },
  ];
  const none = press(allDisabled, 'a', 'ArrowRight');
  assert.deepEqual(none.calls, [], 'nothing happens when every option is disabled');
  assert.equal(none.prevented, 1);

  for (const key of ['Enter', ' ', 'Tab', 'Escape']) {
    const result = press(options, 'b', key);
    assert.deepEqual(result.calls, [], key + ' is not a walk key');
    assert.equal(result.prevented, 0, key + ' must not be prevented');
  }

  assert.equal(__test.walkSegmented(options, 1, 'ArrowRight').value, 'd');
  assert.equal(__test.walkSegmented(options, 1, 'ArrowLeft').value, 'a');
  assert.equal(__test.walkSegmented(options, 0, 'Home').value, 'a');
  assert.equal(__test.walkSegmented(options, 3, 'End').value, 'd');
  assert.equal(__test.walkSegmented(options, 1, 'ArrowRight').disabled, undefined);
  assert.equal(__test.walkSegmented([{ value: 'x', disabled: true }], 0, 'ArrowRight'), undefined);
  assert.equal(__test.walkSegmented([{ value: 'x', disabled: true }], 0, 'Home'), undefined);

  // Focus follows the change so the roving tab stop stays on the focused tab.
  const focused = [];
  const focusHost = {
    parentNode: { children: options.map((option) => ({ focus: () => focused.push(option.value) })) },
  };
  const focusResult = press(options, 'b', 'ArrowRight', focusHost);
  assert.deepEqual(focusResult.calls, ['d']);
  assert.deepEqual(focused, ['d'], 'focus moves to the newly selected tab');
});

test('view preferences round-trip through versioned storage and fall back safely', () => {
  const { __test } = loadClient().mod;
  const store = memoryStorage();
  const defaults = {
    metric: 'all', view: 'daily', preset: '30', effPreset: 'today',
    customModel: { from: '', to: '' }, customEff: { from: '', to: '' }, models: null,
  };
  assert.deepEqual(__test.defaultPreferences(), defaults);
  const requested = {
    metric: 'output', view: 'weekly', preset: 'custom', effPreset: '90',
    customModel: { from: '2026-01-01', to: '2026-01-31' },
    customEff: { from: '2026-01-02', to: '2026-01-02' },
    models: ['p/b', 'p/a', 'p/b'],
  };
  assert.equal(__test.savePreferences(requested, store), true);
  const raw = JSON.parse(store.read(__test.PREF_STORAGE_KEY));
  assert.equal(raw.version, __test.PREF_VERSION);
  assert.deepEqual(raw.models, ['p/b', 'p/a'], 'model keys are de-duplicated in their selected order');
  assert.deepEqual(__test.readPreferences(store), Object.assign({}, requested, { models: ['p/b', 'p/a'] }));

  store.setItem(__test.PREF_STORAGE_KEY, '{broken');
  assert.deepEqual(__test.readPreferences(store), defaults, 'invalid JSON falls back to defaults');
  store.setItem(__test.PREF_STORAGE_KEY, JSON.stringify({ version: 99, metric: 'output' }));
  assert.deepEqual(__test.readPreferences(store), defaults, 'an unknown preference version is ignored');

  const invalid = __test.sanitizePreferences({
    version: 1, metric: 'cacheRead', view: 'weekly', preset: 'custom', effPreset: 'custom',
    customModel: { from: '2026-02-01', to: '2026-01-01' },
    customEff: { from: '', to: '' }, models: [],
  });
  assert.equal(invalid.metric, 'cacheRead', 'a valid metric survives');
  assert.equal(invalid.view, 'weekly', 'a valid view survives');
  assert.equal(invalid.preset, '30', 'an inverted custom range falls back to the model default');
  assert.equal(invalid.effPreset, 'today', 'a missing custom range falls back to the efficiency default');
  assert.equal(invalid.models, null, 'an empty model selection means all models');

  const overlong = __test.sanitizePreferences({
    version: 1, preset: 'custom', customModel: { from: '2010-01-01', to: '2026-01-01' },
  });
  assert.equal(overlong.preset, '30', 'a range over the calendar guard is rejected');
  const blocked = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  assert.deepEqual(__test.readPreferences(blocked), defaults, 'blocked storage never breaks the panel');
  assert.equal(__test.savePreferences(requested, blocked), false, 'blocked writes fail quietly');
});

test('model selection helpers scope token data and preserve colors', () => {
  const { __test } = loadClient().mod;
  const payload = {
    generatedAt: 0,
    today: '2026-01-10',
    scope: { sessions: 2, failed: 0, retired: 0, seeded: 0 },
    models: [
      { key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 1, 5, 0] },
      { key: 'p/b', provider: 'p', model: 'b', name: 'Beta', buckets: [6, 0, 3, 0] },
    ],
    days: [
      { d: '2026-01-09', b: [12, 1, 6, 0], m: [[0, 10, 1, 5, 0], [1, 2, 0, 1, 0]] },
      { d: '2026-01-10', b: [4, 0, 2, 0], m: [[1, 4, 0, 2, 0]] },
    ],
    range: { first: '2026-01-09', last: '2026-01-10' },
  };
  const prepared = __test.prepare(payload);
  const colored = __test.colorModel(prepared, __test.assignModelColors(prepared.models.map((entry) => entry.key)));
  const keys = ['p/a', 'p/b', 'p/c'];
  assert.deepEqual(__test.normalizeModelSelection(['p/b', 'p/a'], keys), ['p/a', 'p/b'], 'selection follows payload order');
  assert.equal(__test.normalizeModelSelection(['p/a', 'p/b', 'p/c'], keys), null, 'selecting everything means all models');
  assert.equal(__test.normalizeModelSelection(['missing'], keys), null, 'only vanished models means all models');
  assert.deepEqual(__test.nextModelSelection(null, keys, 'p/b', false), ['p/a', 'p/c'], 'unchecking one from all leaves the rest selected');
  assert.deepEqual(__test.nextModelSelection(['p/a'], keys, 'p/c', true), ['p/a', 'p/c']);
  assert.deepEqual(__test.nextModelSelection(['p/a', 'p/c'], keys, 'p/b', true), null, 'checking the last missing model returns to all');
  assert.equal(__test.nextModelSelection(['p/a'], keys, 'p/a', false), null, 'unchecking the last model returns to all');

  const filtered = __test.filterModelByKeys(colored, ['p/b']);
  assert.equal(filtered.models.length, 1);
  assert.equal(filtered.models[0].key, 'p/b');
  assert.equal(filtered.models[0].color, colored.models[1].color, 'filtering keeps the stable color slot');
  assert.deepEqual(filtered.byDay.get('2026-01-09').b, [2, 0, 1, 0], 'day totals follow the selected model only');
  assert.deepEqual(filtered.byDay.get('2026-01-09').m.get(0), [2, 0, 1, 0], 'the model map is re-indexed for the charts');
  assert.equal(filtered.byDay.get('2026-01-09').m.size, 1);
  assert.deepEqual(filtered.byDay.get('2026-01-10').b, [4, 0, 2, 0]);
  assert.equal(__test.activeDaysFor(filtered, 'all'), 2);
  assert.equal(__test.filterModelByKeys(colored, null), colored, 'no filter returns the same prepared model');
  assert.equal(__test.filterModelByKeys(colored, ['missing']), colored, 'an empty intersection falls back to all');
  assert.equal(colored.models.length, 2, 'the source model is never mutated');
  assert.deepEqual(colored.byDay.get('2026-01-09').b, [12, 1, 6, 0]);
});

test('custom ranges validate against the Host day and fall back safely', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const empty = __test.prepare({ models: [], days: [], range: { first: null, last: null } });
  assert.equal(__test.customRangeIssue('2026-01-01', '2026-01-31', '2026-02-01'), '');
  assert.equal(__test.customRangeIssue('', '2026-01-31', '2026-02-01'), 'incomplete');
  assert.equal(__test.customRangeIssue('2026-02-01', '2026-01-31', '2026-02-01'), 'order');
  assert.equal(__test.customRangeIssue('2026-01-01', '2026-02-02', '2026-02-01'), 'future');
  assert.equal(__test.customRangeIssue('2010-01-01', '2026-01-01', '2026-01-02'), 'tooLong');
  assert.equal(__test.customRangeMessage('future', t), __test.ZH.rangeErrFuture);
  assert.deepEqual(__test.effectiveCustomRange({ from: '2026-01-01', to: '2026-01-31' }, '2026-02-01'),
    { from: '2026-01-01', to: '2026-01-31' });
  assert.equal(__test.effectiveCustomRange({ from: '2026-02-01', to: '2026-01-31' }, '2026-02-01'), null);
  assert.deepEqual(__test.presetRange('custom', empty, '2026-02-01', { from: '2026-01-01', to: '2026-01-03' }),
    { from: '2026-01-01', to: '2026-01-03' });
  assert.deepEqual(__test.presetRange('custom', empty, '2026-02-01', { from: '2026-01-01', to: '2026-02-05' }),
    { from: '2026-01-03', to: '2026-02-01' }, 'an invalid in-memory custom range gets the last-30-days fallback');
  assert.deepEqual(__test.clampRangeToToday({ from: '2026-01-01', to: '2026-03-01' }, '2026-02-01'),
    { from: '2026-01-01', to: '2026-02-01' });
});

test('the panel scopes token figures by model while efficiency stays global', () => {
  const base = loadClient();
  const __test = base.mod.__test;
  const payload = {
    generatedAt: 0, today: '2026-01-10',
    scope: { sessions: 2, failed: 0, retired: 0, seeded: 0 },
    models: [
      { key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] },
      { key: 'p/b', provider: 'p', model: 'b', name: 'Beta', buckets: [5, 0, 0, 0] },
    ],
    days: [{ d: '2026-01-10', b: [15, 0, 0, 0], m: [[0, 10, 0, 0, 0], [1, 5, 0, 0, 0]], s: { turns: 2, steps: 4, toolMs: 1000, llmMs: 2000, open: 0 } }],
    range: { first: '2026-01-10', last: '2026-01-10' },
  };
  const store = memoryStorage();
  store.setItem(__test.PREF_STORAGE_KEY, JSON.stringify({
    version: __test.PREF_VERSION, metric: 'all', view: 'daily', preset: '30', effPreset: 'today',
    customModel: { from: '', to: '' }, customEff: { from: '', to: '' }, models: ['p/a'],
  }));
  const loaded = loadClient('zh', undefined, store);
  const testApi = loaded.mod.__test;
  const translate = (key) => (testApi.ZH[key] === undefined ? key : testApi.ZH[key]);
  testApi.seedPayload(payload);
  const Panel = testApi.createPanel({}, { translate, subscribeLocale: () => () => {} });
  const tree = Panel();
  const nodes = collectAll(tree);
  const cards = nodes.filter((node) => node.type === testApi.components.Card);
  const lifetime = cards.find((node) => node.props.label === testApi.ZH.statLifetime);
  assert.ok(lifetime !== undefined, 'the lifetime card renders');
  assert.equal(lifetime.props.value, testApi.formatUnits(10, translate), 'the KPI covers only the selected model');
  assert.equal(lifetime.props.title, testApi.formatFull(10, 'zh-CN') + ' tokens');
  const efficiency = nodes.find((node) => node.type === testApi.components.EfficiencySection);
  assert.equal(efficiency.props.modelFilterActive, true, 'the efficiency card is told that a model filter is active');
  assert.equal(efficiency.props.model.models.length, 2, 'efficiency still receives the full model set');
  assert.deepEqual(efficiency.props.model.byDay.get('2026-01-10').b, [15, 0, 0, 0], 'efficiency tokens stay unfiltered');
  for (const component of [testApi.components.Heatmap, testApi.components.TrendChart, testApi.components.DonutChart]) {
    const node = nodes.find((candidate) => candidate.type === component);
    assert.ok(node !== undefined, 'chart renders');
    assert.equal(node.props.model.models.length, 1, 'the chart only sees the selected model');
    assert.equal(node.props.model.models[0].key, 'p/a');
  }
  const filterbar = nodes.find((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-filterbar'));
  assert.ok(filterbar !== undefined, 'the filter bar renders above the dashboard');
  const trigger = nodes.find((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-model-trigger'));
  assert.ok(trigger !== undefined, 'the model filter uses a controlled trigger');
  assert.equal(trigger.props['aria-expanded'], false, 'the closed popover is not expanded');
  assert.equal(trigger.props['aria-haspopup'], 'true');
  assert.ok(textContent(trigger).includes('Alpha'), 'one selected model is named in the trigger');
  assert.ok(trigger.props['aria-label'].includes('Alpha'));
  assert.ok(!nodes.some((node) => node.type === 'details'), 'the old native details dropdown is gone');
  assert.ok(!nodes.some((node) => node.type === testApi.components.ModelMenu), 'the panel is not rendered until opened');
  const rangeControl = nodes.find((node) => node.type === testApi.components.RangeControls);
  assert.ok(rangeControl.props.options.some((option) => option.value === 'custom'), 'model range offers a custom option');
  assert.ok(efficiency.props.rangeOptions.some((option) => option.value === 'custom'), 'efficiency range offers a custom option');
  const legendButton = nodes.find((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('dts-legend-btn'));
  assert.ok(legendButton !== undefined, 'the trend legend is a filter button');
  assert.equal(typeof legendButton.props.onClick, 'function');
  assert.ok(legendButton.props['aria-label'].includes('Alpha'));
});

test('a stored custom range renders its dates and the efficiency scope note', () => {
  const base = loadClient();
  const __test = base.mod.__test;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const payload = {
    generatedAt: 0, today: '2026-01-10',
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [15, 0, 0, 0] }],
    days: [
      { d: '2026-01-09', b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]], s: { turns: 1, steps: 2, toolMs: 1000, llmMs: 2000, open: 0 } },
      { d: '2026-01-10', b: [5, 0, 0, 0], m: [[0, 5, 0, 0, 0]], s: { turns: 1, steps: 2, toolMs: 500, llmMs: 500, open: 0 } },
    ],
    range: { first: '2026-01-09', last: '2026-01-10' },
  };
  const store = memoryStorage();
  store.setItem(__test.PREF_STORAGE_KEY, JSON.stringify({
    version: __test.PREF_VERSION, metric: 'all', view: 'daily', preset: 'custom', effPreset: 'custom',
    customModel: { from: '2026-01-09', to: '2026-01-10' }, customEff: { from: '2026-01-10', to: '2026-01-10' }, models: null,
  }));
  const loaded = loadClient('zh', undefined, store);
  const testApi = loaded.mod.__test;
  const translate = (key) => (testApi.ZH[key] === undefined ? key : testApi.ZH[key]);
  testApi.seedPayload(payload);
  const Panel = testApi.createPanel({}, { translate, subscribeLocale: () => () => {} });
  const nodes = collectAll(Panel());
  const rangeControl = nodes.find((node) => node.type === testApi.components.RangeControls);
  assert.equal(rangeControl.props.value, 'custom');
  assert.deepEqual(rangeControl.props.draft, { from: '2026-01-09', to: '2026-01-10' });
  assert.deepEqual(rangeControl.props.applied, { from: '2026-01-09', to: '2026-01-10' });
  assert.ok(textContent(Panel()).includes('2026-01-09 → 2026-01-10'));

  const fullModel = testApi.prepare(payload);
  const efficiencyTree = testApi.components.EfficiencySection({
    t: translate,
    model: fullModel,
    metric: 'all',
    preset: 'custom',
    onPreset: () => {},
    rangeOptions: [
      { value: 'today', label: translate('rangeToday') },
      { value: 'custom', label: translate('rangeCustom') },
    ],
    today: '2026-01-10',
    customRange: { from: '2026-01-10', to: '2026-01-10' },
    customDraft: { from: '2026-01-10', to: '2026-01-10' },
    customError: '',
    onCustomDraft: () => {},
    modelFilterActive: true,
  });
  const efficiencyNodes = collectAll(efficiencyTree);
  const efficiencyRange = efficiencyNodes.find((node) => node.type === testApi.components.RangeControls);
  assert.equal(efficiencyRange.props.value, 'custom');
  assert.deepEqual(efficiencyRange.props.draft, { from: '2026-01-10', to: '2026-01-10' });
  assert.deepEqual(efficiencyRange.props.applied, { from: '2026-01-10', to: '2026-01-10' });
  const efficiencyText = textContent(efficiencyTree);
  assert.ok(efficiencyText.includes(testApi.ZH.effModelScope), 'the efficiency card explains that it ignores the model filter');
  assert.ok(efficiencyText.includes('2026-01-10 → 2026-01-10'), 'the efficiency scope names its range');
});

test('an empty history renders an explanatory empty state without dashboard controls', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  __test.seedPayload({
    generatedAt: 0, today: '2026-01-10',
    scope: { sessions: 0, failed: 0, retired: 0, seeded: 0 },
    models: [], days: [], range: { first: null, last: null },
  });
  const Panel = __test.createPanel({}, { translate: t, subscribeLocale: () => () => {} });
  const tree = Panel();
  const nodes = collectAll(tree);
  const empty = nodes.find((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-empty'));
  assert.ok(empty !== undefined, 'the empty panel explains itself');
  assert.ok(textContent(empty).includes(__test.ZH.emptyTitle));
  assert.ok(textContent(empty).includes(__test.ZH.emptyBody));
  assert.equal(nodes.filter((node) => node.type === __test.components.Card).length, 0, 'no zero-valued cards');
  assert.ok(!nodes.some((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-filterbar')), 'no filters over empty data');
});

test('custom-range controls edit drafts and keep the applied range on errors', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const drafts = [];
  const tree = __test.components.RangeControls({
    t,
    ariaLabel: t('range'),
    options: [{ value: '7', label: t('range7') }, { value: 'custom', label: t('rangeCustom') }],
    value: 'custom',
    onChange: () => {},
    today: '2026-02-01',
    draft: { from: '2026-01-01', to: '2026-01-31' },
    error: __test.customRangeMessage('future', t),
    applied: { from: '2026-01-01', to: '2026-01-31' },
    onDraftChange: (next) => drafts.push(next),
  });
  const nodes = collectAll(tree);
  const dates = nodes.filter((node) => node.type === __test.components.DateField);
  assert.equal(dates.length, 2);
  assert.deepEqual(dates.map((node) => node.props.value), ['2026-01-01', '2026-01-31']);
  assert.ok(dates.every((node) => node.props.today === '2026-02-01'), 'the date picker caps the end at the Host day');
  const alert = nodes.find((node) => node.props.role === 'alert');
  assert.ok(alert !== undefined);
  assert.ok(textContent(alert).includes(t('rangeErrFuture')));
  assert.ok(textContent(alert).includes(t('rangeStill').replace('{from}', '2026-01-01').replace('{to}', '2026-01-31')));
  dates[0].props.onChange('2026-01-05');
  assert.deepEqual(drafts[0], { from: '2026-01-05', to: '2026-01-31' });
});

test('date fields use the DSH-style calendar panel and menu surface', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  assert.equal(__test.formatDateDisplay('2026-01-05'), '2026/01/05');
  assert.equal(__test.formatDateDisplay('not-a-date'), '');
  assert.deepEqual(__test.calendarViewOf('2026-01-05', '2026-02-01'), { year: 2026, month: 0, day: 5 });
  assert.deepEqual(__test.calendarViewOf('', '2026-02-01'), { year: 2026, month: 1, day: 1 });
  assert.equal(__test.daysInMonth(2024, 1), 29, 'leap February');
  assert.deepEqual(__test.shiftCalendarMonth({ year: 2026, month: 0, day: 31 }, 1), { year: 2026, month: 1, day: 28 });
  const jan = __test.calendarRows({ year: 2026, month: 0, day: 5 });
  assert.equal(jan.length, 5);
  assert.equal(jan[0][0], null);
  assert.equal(jan[0][3].iso, '2026-01-01');
  assert.equal(jan[4][5].iso, '2026-01-31');
  assert.equal(jan[4][6], null, 'the final week is padded to seven columns');
  const feb = __test.calendarRows({ year: 2024, month: 1, day: 5 });
  assert.equal(feb.flat().filter(Boolean).length, 29);

  const field = __test.components.DateField({
    t, label: t('rangeFrom'), value: '2026-01-05', today: '2026-01-10', onChange: () => {},
  });
  const nodes = collectAll(field);
  const trigger = nodes.find((node) => node.type === 'button' && node.props.className === 'dts-date-trigger');
  assert.ok(trigger !== undefined);
  assert.ok(textContent(trigger).includes('2026/01/05'), 'the trigger uses the official slash date display');
  assert.equal(trigger.props['aria-haspopup'], 'dialog');
  assert.equal(trigger.props['aria-expanded'], false);
  assert.ok(trigger.props['aria-label'].includes('2026/01/05'));
  assert.ok(nodes.some((node) => node.type === __test.components.CalendarGlyph), 'the official calendar glyph is rendered');

  const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8');
  assert.ok(source.includes('background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay))'), 'popovers use the DSH menu surface with a fallback');
  assert.ok(source.includes('box-shadow:var(--dsw-elevation-prominent,0 4px 16px var(--dsw-alias-bg-mask-drop))'), 'popovers use the DSH prominent elevation with a fallback');
  assert.ok(source.includes('backdrop-filter:var(--dsw-menu-backdrop-filter,none)'), 'popovers use the DSH menu blur with a fallback');
  assert.ok(source.includes('width:232px'), 'the calendar matches the official 232px picker width');
  assert.ok(source.includes('dts-date-cell-selected'), 'the selected day uses the DSH active-chip fill');
  assert.ok(!source.includes("type: 'date'"), 'native browser date inputs are gone');
});

test('exact-value cards are focusable and weekly labels stop at today', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const card = __test.components.Card({ label: t('statLifetime'), value: '1.2K', title: '1,234 tokens' });
  assert.equal(card.props.role, 'group');
  assert.equal(card.props.tabIndex, 0);
  assert.ok(card.props['aria-label'].includes('1,234 tokens'), 'the exact count is in the accessible name');
  assert.equal(typeof card.props.onFocus, 'function');
  assert.equal(typeof card.props.onClick, 'function');

  const today = '2026-12-30';
  const payload = {
    generatedAt: 0, today,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] }],
    days: [{ d: today, b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]] }],
    range: { first: today, last: today },
  };
  const model = __test.prepare(payload);
  const weekly = __test.components.WeeklyPlot({ t, model, metric: 'all', today });
  const hits = collectAll(weekly).filter((node) => node.props['data-dts-week'] !== undefined);
  const last = hits[hits.length - 1];
  assert.ok(last.props['aria-label'].startsWith('2026-12-28 → 2026-12-30'), 'the current week ends on the Host day, saw ' + last.props['aria-label']);
  assert.ok(!last.props['aria-label'].includes('2027-01-03'), 'future days are not named in the label');

  const toggled = [];
  const donut = __test.components.DonutChart({
    t, model, metric: 'all', days: [today], onToggleModel: (key) => toggled.push(key),
  });
  const legendButtons = collectAll(donut).filter((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('dts-legend-btn'));
  assert.equal(legendButtons.length, 1);
  legendButtons[0].props.onClick();
  assert.deepEqual(toggled, ['p/a']);
});

test('hover tooltips follow the pointer across KPI and chart targets', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const today = '2026-01-10';
  const payload = {
    generatedAt: 0, today,
    scope: { sessions: 1, failed: 0, retired: 0, seeded: 0 },
    models: [{ key: 'p/a', provider: 'p', model: 'a', name: 'Alpha', buckets: [10, 0, 0, 0] }],
    days: [{ d: today, b: [10, 0, 0, 0], m: [[0, 10, 0, 0, 0]] }],
    range: { first: today, last: today },
  };
  const model = __test.prepare(payload);

  const card = __test.components.Card({ label: t('statLifetime'), value: '10', title: '10 tokens' });
  assert.equal(typeof card.props.onMouseEnter, 'function');
  assert.equal(typeof card.props.onMouseMove, 'function', 'cards track the pointer after entering at an edge');
  assert.equal(typeof card.props.onFocus, 'function');

  const heat = collectAll(__test.components.HeatGrid({ t, model, metric: 'all', today }))
    .find((node) => node.props['data-dts-idx'] !== undefined && node.props['data-future'] !== '1');
  assert.equal(typeof heat.props.onMouseMove, 'function', 'a heatmap cell follows the pointer inside the cell');
  const week = collectAll(__test.components.WeeklyPlot({ t, model, metric: 'all', today }))
    .find((node) => node.props['data-dts-week'] !== undefined);
  assert.equal(typeof week.props.onMouseMove, 'function', 'a weekly hit column follows the pointer');
  const trend = collectAll(__test.components.TrendPlot({ t, model, metric: 'all', days: [today] }))
    .find((node) => node.props['data-dts-bucket'] !== undefined);
  assert.equal(typeof trend.props.onMouseMove, 'function', 'a trend bucket follows the pointer');
  const donut = __test.components.DonutChart({ t, model, metric: 'all', days: [today] });
  const slice = collectAll(donut).find((node) => typeof node.props.className === 'string' && node.props.className.includes('dts-donut-slice'));
  assert.equal(typeof slice.props.onMouseMove, 'function', 'a donut slice follows the pointer');

  // Every tooltip wrapper forwards the stable tracker, not just a fresh show handler.
  const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8');
  assert.equal((source.match(/onMove: tip\.move/g) || []).length, 3, 'heatmap, weekly and trend wrappers forward tip.move');
  assert.ok(source.includes('onMouseMove: move,'), 'cards use the same tracker');
  assert.ok(source.includes('Math.abs(event.clientX - previous.anchor.x) < 6'), 'pointer movement is coalesced below a small threshold');
  assert.ok(source.includes('if (previous === null || previous.size === undefined) return previous;'), 'movement is ignored until a tooltip exists with a measured/estimated box');
});

test('the model menu keeps selection controls open and offers select-all and only-one', () => {
  const { __test } = loadClient().mod;
  const t = (key) => (__test.ZH[key] === undefined ? key : __test.ZH[key]);
  const models = [
    { key: 'p/a', name: 'Alpha', color: 0 },
    { key: 'p/b', name: 'Beta', color: 1 },
    { key: 'p/c', name: 'Gamma', color: 2 },
  ];
  const calls = [];
  const render = (selectedKeys) => __test.components.ModelMenu({
    t,
    models,
    selectedKeys,
    onSelectAll: () => calls.push(['all']),
    onToggle: (key, checked) => calls.push(['toggle', key, checked]),
    onOnly: (key) => calls.push(['only', key]),
  });
  const tree = render(['p/a']);
  const nodes = collectAll(tree);
  const title = nodes.find((node) => typeof node.props.className === 'string' && node.props.className.includes('dts-model-menu-title'));
  assert.equal(textContent(title), '选择模型（1/3）');
  const selectAll = nodes.find((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('dts-model-selectall'));
  assert.equal(selectAll.props.disabled, false, 'select-all is available when the selection is a subset');
  selectAll.props.onClick();
  const checkboxes = nodes.filter((node) => node.type === 'input' && node.props.type === 'checkbox');
  assert.deepEqual(checkboxes.map((node) => node.props.checked), [true, false, false]);
  checkboxes[1].props.onChange({ target: { checked: true } });
  checkboxes[2].props.onChange({ target: { checked: false } });
  const onlyButtons = nodes.filter((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('dts-model-only'));
  assert.equal(onlyButtons.length, 3);
  assert.ok(onlyButtons[1].props['aria-label'].includes('Beta'));
  onlyButtons[1].props.onClick();
  assert.equal(nodes.some((node) => typeof node.props.className === 'string' && node.props.className.includes('dts-model-done')), false, 'the redundant Done button is gone');
  assert.deepEqual(calls, [['all'], ['toggle', 'p/b', true], ['toggle', 'p/c', false], ['only', 'p/b']]);
  assert.ok(textContent(tree).includes(t('modelFilterHint')));

  const allSelected = collectAll(render(null));
  const allTitle = allSelected.find((node) => typeof node.props.className === 'string' && node.props.className.includes('dts-model-menu-title'));
  assert.equal(textContent(allTitle), '选择模型（3/3）');
  const allButton = allSelected.find((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('dts-model-selectall'));
  assert.equal(allButton.props.disabled, true, 'select-all is disabled while every model is selected');
  assert.deepEqual(allSelected.filter((node) => node.type === 'input' && node.props.type === 'checkbox').map((node) => node.props.checked), [true, true, true]);

  // The dropdown is controlled, not a native details element, and toggling a
  // checkbox has no blur handler that could collapse it under the pointer.
  const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8');
  assert.ok(!source.includes('relatedTarget'), 'the old details blur-close path is gone');
  assert.ok(!source.includes('dts-model-summary'), 'the native summary styling is gone');
  assert.ok(source.includes("document.addEventListener('mousedown', closeOutside, true)"), 'outside pointer presses close the popover');
  assert.ok(source.includes("document.addEventListener('touchstart', closeOutside, true)"), 'outside touches close the popover');
  assert.ok(source.includes("document.addEventListener('focusin', closeOutside, true)"), 'tabbing focus out closes the popover');
  assert.ok(source.includes("document.addEventListener('keydown', closeOnEscape)"), 'Escape closes the popover');
  assert.ok(source.includes('setModelMenuOpen((open) => !open)'), 'the trigger toggles the controlled popover');
});
