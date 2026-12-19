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
function loadClient(activeLocale = 'zh', options = undefined) {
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
      };
    }
    throw new Error('unexpected require: ' + name);
  });
  mod.apply(ctx, options);

  return { mod, doc, scans, styleTags, observers, timers, fire: (records) => callback(records), registrations, localeRegisters, injected, effects, fake: (label) => makeNavRow(scans, label) };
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
  assert.equal(entry.order, 50, 'the default order sits after the Skills / Archived entries at 40');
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
  assert.ok(css.includes('.dts-page .dts-head-title{font-size:20px;line-height:28px;font-weight:500}'),
    'the page title uses the host first-level page step');
  assert.ok(css.includes('.dts-page .dts-cards{grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}'),
    'the main page gives overview cards room for the seven-day range (four columns at 960px)');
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
  assert.ok(at16.props['data-dts-nav-icon'] !== undefined, 'the legacy fallback identifies it by this');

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
  assert.ok(css.includes('button[data-dsh-token-stats-nav] > svg:not([data-dts-nav-icon]){display:none}'),
    'the legacy nav rule must leave a shell-rendered icon alone');
  assert.ok(css.includes('mask:url("data:image/svg+xml;utf8,'), 'the legacy glyph must be a mask so it follows state colours');
  const styleEffect = loaded.effects.find((entry) => entry.label.includes('stylesheet'));
  assert.ok(styleEffect !== undefined, 'the style tag must hang on ctx.effect');
  styleEffect.dispose();
  assert.equal(loaded.styleTags[0].isConnected, false, 'disposing the fiber must remove the style tag');
});

test('the stylesheet uses theme tokens and no literal colours', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  // The mask data URI carries stroke='black' on purpose: a mask only reads
  // alpha, and the visible colour comes from background-color:currentColor.
  const withoutDataUris = css.replace(/url\("data:[^"]*"\)/g, 'url(data-uri)');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(withoutDataUris), 'no hex colours outside the mask');
  assert.ok(!/\brgba?\(/.test(withoutDataUris), 'no rgb()/rgba() colours');
  assert.ok(!/[:,]\s*(white|black)\b/i.test(withoutDataUris), 'no named colours');
  assert.ok(withoutDataUris.includes('var(--dsw-alias-'), 'colours must come from alias tokens');
  assert.ok(!/[^-]dsw-alias-[a-z0-9-]+\s*:/.test(withoutDataUris.replace(/var\(--dsw-alias-[a-z0-9-]+\)/g, 'TOKEN')), 'no self-declared token names');
});

test('every class name carries the plugin prefix', () => {
  const loaded = loadClient();
  // The mask data URI embeds xmlns='http://www.w3.org/2000/svg', so it has to be
  // removed before scanning for class selectors.
  const css = loaded.styleTags[0].textContent.replace(/url\("data:[^"]*"\)/g, 'url(data-uri)');
  const classes = [...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1]);
  assert.ok(classes.length > 20, 'the stylesheet should declare the panel classes');
  for (const name of classes) {
    assert.ok(name.startsWith('dts-'), 'unprefixed class in the stylesheet: ' + name);
  }
});

test('the nav row is marked synchronously from the mutation that inserted it', () => {
  const loaded = loadClient();
  assert.equal(loaded.observers.length, 1, 'an observer must actually be created');
  const row = loaded.fake('用量统计');
  const container = makeElement('div', loaded.scans);
  container.querySelectorAll = () => { loaded.scans.subtree += 1; return [row]; };

  const subtreeScansBefore = loaded.scans.subtree;
  const docScansBefore = loaded.scans.doc;
  loaded.fire([{ addedNodes: [container] }]);

  assert.ok(row.hasAttribute('data-dsh-token-stats-nav'), 'the row must be marked by the observer callback');
  assert.equal(loaded.scans.subtree, subtreeScansBefore + 1, 'the callback must scan the inserted subtree');
  assert.equal(loaded.scans.doc, docScansBefore, 'the mount path must not walk the whole document');
});

test('steady state short-circuits without scanning', () => {
  const loaded = loadClient();
  const row = loaded.fake('用量统计');
  const container = makeElement('div', loaded.scans);
  container.querySelectorAll = () => { loaded.scans.subtree += 1; return [row]; };
  loaded.fire([{ addedNodes: [container] }]);

  const subtreeScans = loaded.scans.subtree;
  const docScans = loaded.scans.doc;
  for (let i = 0; i < 50; i += 1) {
    loaded.fire([{ addedNodes: [makeElement('div', loaded.scans)] }]);
  }
  assert.equal(loaded.scans.subtree, subtreeScans, 'a marked row must make the hot path exit immediately');
  assert.equal(loaded.scans.doc, docScans, 'steady state must not scan the document');
});

test('a label inserted as a text node still marks its row', () => {
  const loaded = loadClient();
  const row = makeElement('button', loaded.scans);
  row.firstElementChild = makeElement('svg', loaded.scans);
  row.textContent = '';
  const text = { nodeType: 3, parentNode: row };
  loaded.fire([{ addedNodes: [text] }]);
  assert.ok(!row.hasAttribute('data-dsh-token-stats-nav'), 'an unlabelled row is not ours');

  row.textContent = '用量统计';
  loaded.fire([{ addedNodes: [{ nodeType: 3, parentNode: row }] }]);
  assert.ok(row.hasAttribute('data-dsh-token-stats-nav'), 'a text-node label must resolve to its enclosing button');
});

test('the observer and its backstop timer are disposed with the fiber', () => {
  const loaded = loadClient();
  const navEffect = loaded.effects.find((entry) => entry.label.includes('nav glyph'));
  assert.ok(navEffect !== undefined);
  navEffect.dispose();
  assert.equal(loaded.observers[0].disconnected, true, 'the observer must be disconnected');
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

test('surfaces match the shell settings cards verbatim', () => {
  const loaded = loadClient();
  const css = loaded.styleTags[0].textContent;
  // Read out of dsh-client-ui-settings-plugins:
  //   .card{border:.5px solid var(--dsw-alias-border-l4);
  //         background:var(--dsw-alias-bg-layer-3);border-radius:16px}
  // Two earlier attempts got this wrong in opposite directions: first a
  // bg-layer-1 surface with a border (the shell's *input* treatment), then a
  // borderless module-platform surface at 12px. Both read as a different design.
  for (const name of ['dts-card', 'dts-section']) {
    const start = css.indexOf('.' + name + '{');
    assert.ok(start >= 0, 'expected a rule for .' + name);
    const text = css.slice(start, css.indexOf('}', start) + 1);
    assert.ok(text.includes('border:.5px solid var(--dsw-alias-border-l4)'), name + ' must use the shell hairline: ' + text);
    assert.ok(text.includes('background:var(--dsw-alias-bg-layer-3)'), name + ' must use the shell surface: ' + text);
    assert.ok(text.includes('border-radius:16px'), name + ' must use the shell radius: ' + text);
  }
  assert.ok(/\.dts-input\{[^}]*height:32px/.test(css), 'inputs follow the shell 32px control height');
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
    ['Heatmap', { t, model, metric: 'all' }, ['div']],
    ['WeeklyBars', { t, model, metric: 'all' }, ['svg', 'rect']],
    ['TrendChart', { t, model, metric: 'all', days }, ['svg', 'path', 'rect', 'circle']],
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
  const heat = types(__test.components.Heatmap({ t, model, metric: 'all' }));
  // Unmeasured (the shim exposes no ResizeObserver) the grid assumes a typical
  // card. Count real cells, not the structural wrappers around them: the legend
  // adds five cells of its own, and the rest must be whole weeks.
  const heatCells = classCount(__test.components.Heatmap({ t, model, metric: 'all' }), 'dts-cell');
  assert.ok(heatCells >= 12 * 7, 'the heatmap must cover at least 12 weeks of cells, saw ' + heatCells);
  assert.ok(heatCells <= 53 * 7, 'the heatmap window must stay bounded, saw ' + heatCells);
  assert.equal(heatCells % 7, 0, 'the grid must be whole weeks, saw ' + heatCells);
  assert.ok(countOf(heat, 'div') > 0);
  const weekly = types(__test.components.WeeklyBars({ t, model, metric: 'all' }));
  // One bar plus one full-height hover target per week, empty weeks included,
  // and the SAME week count as the daily grid — that is what keeps the two
  // views' time ranges aligned and the bars wide.
  const sharedWeeks = __test.heatmapWeeks(0);
  assert.equal(countOf(weekly, 'rect'), sharedWeeks * 2, 'the weekly view must share the daily window, saw ' + countOf(weekly, 'rect'));
  assert.ok(sharedWeeks < 53, 'the shared window must be narrower than a fixed year, saw ' + sharedWeeks);
  const cumulative = null;
  void cumulative;
  const trend = types(__test.components.TrendChart({ t, model, metric: 'all', days }));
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
  assert.deepEqual(months[0], { key: '2026-01', label: '2026-01', keys: __test.eachDay('2026-01-01', '2026-01-31') });
  assert.equal(__test.bucketize(days, 'year').length, 1);
  assert.deepEqual(__test.tickIndices(5, 3), [0, 2, 4]);
  assert.deepEqual(__test.tickIndices(1, 6), [0]);
  assert.deepEqual(__test.tickIndices(0, 6), []);
  assert.ok(__test.tickIndices(53, 6).length <= 6);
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
    walk(__test.components.WeeklyBars({ t, model, metric: 'all', width }));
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
  const cells = collectAll(heat.type(heat.props))
    .filter((node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dts-cell'));
  assert.equal(cells.length, 31 * 7, 'a 928px slot fills with 31 whole weeks');
  const block = collectAll(heat.type(heat.props)).find((node) => node.props.className === 'dts-heat');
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
    const heatTree = __test.components.Heatmap({ t, model, metric: 'all', width });
    const barTree = __test.components.WeeklyBars({ t, model, metric: 'all', width });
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
    const bars = collect(__test.components.WeeklyBars({ t, model, metric: 'all', width }))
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
  const zh = (key) => ({ units: [[1e12, '万亿'], [1e8, '亿'], [1e4, '万'], [1e3, '千']] })[key];
  const en = (key) => ({ units: [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']] })[key];
  assert.equal(__test.formatUnits(999, zh), '999');
  assert.equal(__test.formatUnits(1500, zh), '1.5千');
  assert.equal(__test.formatUnits(45670, zh), '4.57万');
  assert.equal(__test.formatUnits(123456789, zh), '1.23亿');
  assert.equal(__test.formatUnits(1234567890123, zh), '1.23万亿', 'larger magnitudes must not fall back to raw digits');
  assert.equal(__test.formatUnits(1500, en), '1.5K');
  assert.equal(__test.formatUnits(45670000, en), '45.7M');
  assert.equal(__test.formatUnits(1234567890, en), '1.23B');
  assert.equal(__test.formatUnitsExact(45670, zh), '4.57万\uff08' + __test.formatFull(45670) + '\uff09');
  assert.equal(__test.formatUnitsExact(999, zh), '999', 'below the first unit the exact number is already shown');
  assert.equal(__test.formatUnits(1234, () => undefined), __test.formatFull(1234), 'a locale with no unit table falls back to grouping');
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
  const tree = __test.components.Heatmap({ t, model, metric: 'all' });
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
  const newest = cellsOf(__test.components.Heatmap({ t, model, metric: 'all' }));
  const moved = cellsOf(__test.components.Heatmap({ t, model, metric: 'all', startDate: pageStart }));
  assert.equal(newest.length, __test.heatmapWeeks() * 7);
  assert.equal(moved.length, newest.length, 'a page must not change the window length');
  assert.ok(newest.find((cell) => cell.key === recent).on, 'the recent day is lit in the newest window');
  assert.ok(!newest.some((cell) => cell.key === older), 'the old day is outside the newest window');
  assert.ok(moved.find((cell) => cell.key === older).on, 'the old day is lit on its own page');
  assert.ok(!moved.some((cell) => cell.key === recent), 'the recent day is outside the older page');

  // The bars follow the same start, so week i still sits under heatmap column i.
  const barsOf = (tree) => collectAll(tree).filter((node) => node.type === 'rect'
    && typeof node.props.className === 'string' && node.props.className.includes('dts-week-bar'));
  const barsNewest = barsOf(__test.components.WeeklyBars({ t, model, metric: 'all' }));
  const barsMoved = barsOf(__test.components.WeeklyBars({ t, model, metric: 'all', startDate: pageStart }));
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
  const children = shown.children.filter((child) => child !== null && child !== undefined);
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
   * The refresh paths, pinned on the source (the shim cannot run effects): a push frame
 * asks for the fresh answer, not for another scan; the timer is a minute-long backstop
 * that also only reads; and a reconnect asks once.
 */
test('a push frame reads the fresh answer; reconnects and the backstop reconcile', () => {
  assert.match(source, /const AUTO_REFRESH_MS = 60000;/, 'the backstop tick is a minute');
  assert.match(source, /const FALLBACK_POLL_MS = 12000;/, 'a broken stream falls back to a 12s poll');
  assert.ok(source.includes("addEventListener('changed', onChanged)"), 'the changed handler is attached');
  const changedAt = source.indexOf('const onChanged = () => {');
  assert.ok(changedAt > 0, 'the changed handler exists');
  const changed = source.slice(changedAt, changedAt + 240);
  assert.ok(changed.includes('load(false, 0, true)'), 'the changed handler reads without forcing, saw ' + changed.replace(/\s+/g, ' '));
  assert.ok(!changed.includes('load(true'), 'and never forces a scan');
  const tickAt = source.indexOf('const tick = () => {');
  assert.ok(tickAt > 0, 'the backstop tick exists');
  const tick = source.slice(tickAt, tickAt + 160);
  assert.ok(tick.includes('load(true, 0, true)'), 'the minute backstop performs a quiet forced reconcile');
  assert.ok(source.includes("addEventListener('open', onOpen)"), 'a reconnect asks once on open');
  const openAt = source.indexOf('const onOpen = () => {');
  assert.ok(openAt > 0, 'the open handler exists');
  const open = source.slice(openAt, openAt + 240);
  assert.ok(open.includes('load(true, 0, true)'), 'a reconnect reconciles instead of only reading cache');
  assert.ok(source.includes("addEventListener('error', onError)"), 'stream errors clear the open flag');
  const fallbackAt = source.indexOf('const fallback = () => {');
  assert.ok(fallbackAt > 0, 'the degraded poll exists');
  const fallback = source.slice(fallbackAt, fallbackAt + 360);
  assert.ok(fallback.includes('streamOpen.current !== true') && fallback.includes('load(true, 0, true)'),
    'when the stream is not open the fallback forces a reconcile');
});

test('pending catch-up answers keep the long polling budget and show updating state', () => {
  const { __test } = loadClient().mod;
  assert.equal(__test.staleFollowUp({ stale: false, scanning: false, pending: true, days: [] }, 0), true,
    'a queued follow-up scan is not a final answer');
  assert.equal(
    __test.staleFollowUp({ stale: true, scanning: false, pending: true, days: [] }, __test.STALE_MAX_TRIES),
    true,
    'pending rides the long scan budget instead of the short stale one',
  );
  assert.equal(
    __test.staleFollowUp({ stale: true, scanning: false, pending: true, days: [] }, __test.SCAN_MAX_TRIES),
    false,
    'and stays bounded',
  );
  assert.ok(__test.FALLBACK_POLL_MS >= 10000 && __test.FALLBACK_POLL_MS <= 15000, 'the fallback poll is 10–15s');
  assert.equal(__test.ZH.catchingUp, '仍在补齐…');
  assert.equal(__test.ZH.refreshing, '更新中…');
  assert.equal(__test.EN.catchingUp, 'Still catching up…');
  assert.equal(__test.EN.refreshing, 'Updating…');
  assert.ok(source.includes("payload !== null && payload.pending === true"), 'the header renders the catching-up state');
});

test('client refresh logic versions answers and queues, rather than drops, updates during a press', () => {
  // The browser shim never runs effects, so these concurrency guards are pinned on
  // the source: only the newest request may apply or schedule, a press keeps quiet
  // updates queued and flushes one afterwards, and follow-up timers are cleared
  // before replacement.
  assert.ok(source.includes('const request = ++requestSeq.current;'), 'each request gets a ticket');
  assert.ok(source.includes('requestSeq.current === request'), 'only the newest request may write state');
  assert.ok(source.includes('queuedQuiet.current = true;'), 'a quiet trigger during a press is remembered');
  assert.ok(source.includes('if (alive.current !== false) load(false, 0, true);'), 'and flushed after the press settles');
  assert.ok(source.includes('if (generatedAt >= appliedAt.current)'), 'an older aggregate cannot overwrite a newer one');
  const timerAt = source.indexOf('const scheduleFollowUp = (fn, delay) => {');
  assert.ok(timerAt > 0, 'one follow-up scheduler exists');
  const timer = source.slice(timerAt, timerAt + 300);
  assert.ok(timer.includes('clearTimeout(timer.current)'), 'a new follow-up replaces the old timer');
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
