# dsh-token-stats

Token usage statistics for DeepSeek Harness: a **Usage** entry in the left sidebar
opens a standalone main-area page, and the same panel is also available in Settings.

Version 0.13.3 aligns the popovers and date picker with DSH's visual system: the model
filter now uses `--dsw-specific-menu`, the shared menu blur and `--dsw-elevation-prominent`,
and the redundant "Done" button is removed because selection applies immediately and
outside clicks already close the popover. Custom dates no longer use the browser's native
date control; they use the same 232px month calendar as DSH's scheduler (28px day cells,
selected-day chip, today hairline, future days disabled, arrow-key navigation and Escape).

Version 0.13.2 redesigns the model selector: a controlled popover replaces the native
`<details>` dropdown, so toggling models no longer closes it on blur. It adds a top
"Select all" action, per-row "Only" isolation, a bottom "Done" button, trigger summaries
and closing via outside click, Escape or focus leaving the popover.

Version 0.13.1 fixes hover positioning: tooltips on KPI cards and chart targets now
follow the pointer after entry (with a small movement threshold) instead of staying
pinned to the target's first edge.

Version 0.13.0 focuses on usability and maintainability: the main-page overview cards
use a responsive 3×2 grid, a sticky metric/model filter bar and browser-local view
preferences arrive, token KPIs and charts can be scoped to selected models while the
efficiency card stays global and says so, and the efficiency/model ranges accept custom
dates. Exact values gain keyboard, touch and screen-reader access, plus an explanatory
empty state and small UI fixes. On the Host side, folding, payload construction and the
SSE hub now live in dedicated ESM modules while `host-core.js` keeps its existing
exports.

## What it shows

| Block | What it is |
|---|---|
| Dashboard | Six figures: lifetime tokens, peak day (with its date), today, last 7 days, daily average (per active day), and the cache-read share of all tokens. The main page uses 3×2 on wide screens, two columns at medium widths, and one column when narrow |
| Daily and Weekly | A GitHub-style contribution heatmap and a bar per week over the same block. The whole-week window adapts to the available width; the daily view uses 26px cells with 3px gaps, centres the grid, and keeps a dashed slot for future days |
| Efficiency | Turns, steps, model/tool wall time, usage per turn, and time per turn over its own range (default: today; 7 days, 30 days, 90 days, this year, and all time are also available). It presents four summary figures, model-vs-tool and token-composition bars, and a collapsible daily table |
| Trend and Share | A smooth line per model and a ring with a named legend for the selected range. Axis granularity follows the range: day up to a month, week up to six months, month up to two years, year beyond |

The day-scale block holds one width-dependent window at a time. The arrows beside
its title move both the daily and weekly views together; they are dimmed when there
is nothing to page to, and paging skips stretches with no usage under the selected
metric. The controls remain visible even when all history fits in one window.

The metric switcher drives the heatmap, weekly bars, trend, and share. It also drives
token figures throughout the panel: the efficiency card's usage per turn, the
dashboard's daily average, and its active-day counts. The efficiency card opens on
**today** by default. Its token-composition bar always describes all token buckets,
independent of the metric selected at the top; a cache-write segment appears only when
that bucket is non-zero, and the label states the distinction. Usage composition and
per-turn denominators also explain when days or turns cannot be divided rather than
treating unknown data as zero.

**Model filtering** lives in the sticky control bar. Its trigger says “All models” when
unfiltered, the model name for a single selection, or “N models selected” for a subset;
the complete list lives in the hover title and accessible name. Clicking the trigger opens
a controlled popover with “Choose models (n/total)” and “Select all” at the top, custom
checkboxes and an “Only” shortcut on every row, and a hint at the bottom. The popover
uses the DSH menu surface (`--dsw-specific-menu`, backdrop blur and
`--dsw-elevation-prominent`). Toggles apply immediately and keep the popover open. It
closes via the trigger, an outside click, focus moving out, or Escape. Removing the last selected model
returns to all models; “Select all” restores every model and is disabled while all are
selected. When active, the six Token KPI cards, daily/weekly view, trend and share cover
only the selected models; the efficiency card remains global and explains that. Clicking
a trend or share legend also removes that model from the filter.

**Custom date ranges** are available in both the efficiency and model-usage range
selectors, independently. Endpoints are inclusive, the end cannot be later than the
Host's `today`, the start cannot follow the end, and the span is capped at 4000 days. An
invalid draft shows an inline message and leaves the last valid applied range in place.
Date triggers show `YYYY/MM/DD` with a calendar glyph and open a DSH-style month panel:
232px wide, 8px padding, Monday-first, 28px cells, the selected day on the active chip
fill, today with a hairline, future days disabled, and arrow/Enter navigation plus Escape.
the overview cards and daily/weekly grid keep their fixed definitions.

**View preferences** (metric, daily/weekly view, both ranges, custom dates, model
filter) are stored in browser `localStorage` under `dsh-token-stats.preferences` with a
version number, shared by the main page and Settings, and never uploaded. History paging
position is not stored; malformed or blocked storage falls back to defaults.

* **Total** — uncached input + output + cache read + cache write, matching the
  provider's `totalTokens`.
* **Input + output** — uncached input + output only.
* **Input**, **Output**, **Cache read**, and **Cache write** — individual buckets.
  Cache write is offered only when the data contains a non-zero cache-write bucket.

All displayed numbers are unit-scaled in the active locale: 万 / 亿 in Chinese and
K / M / B in English; carries at unit thresholds round into the next unit. Model colours
are keyed by the model's stable key, so a model keeps its colour across charts, ranges,
and metric changes.

## Entry points and configuration

* **Usage in the left sidebar**: a global panel row at `order: 50`. It opens a
  main-area page using the host's page column and scroll region. It can be unpinned
  and re-pinned from More like other global panels.
* **Settings → Usage**: the original entry remains and shows the same component and
  data. Its Settings navigation order stays fixed at 40.

`sidebarOrder` moves only the left-sidebar row. `maxModels` controls how many models
keep separate slices; the remainder are merged into **Other models**. `retainSessions`
keeps usage from sessions missing from the current listing; setting it to `false`
counts only sessions present in the current session listing, so totals can fall when
sessions are archived or removed. `showEfficiency: false` hides only the efficiency
card and leaves every other chart in place.

The main page keeps its title, metric switch and model filter visible while scrolling;
Settings uses the same panel and data without the sticky behaviour. Overview cards expose
their exact value on hover, keyboard focus and touch, and carry it in the accessible
name. An explanatory empty state appears when there is no usage at all.

Configure the Host row in the profile's `cordis.patch.yml`:

```yaml
- id: token-stats
  name: dsh-token-stats
  config:
    maxModels: 8
    retainSessions: true
    showEfficiency: true
    sidebarOrder: 50
```

| Field | Default | Meaning |
|---|---|---|
| `maxModels` | `8` | Number of models that keep their own slice; must be between 1 and 8. The tail becomes "Other models" |
| `retainSessions` | `true` | Keep contribution from sessions no longer in the current listing. `false` limits the totals to currently listed sessions and excludes existing deleted-session tombstones from the payload |
| `showEfficiency` | `true` | Set to `false` to remove the efficiency card only. Current DSH injects the config field through the slot's `hooks` compartment; a plain boolean config is also read. A runtime change reaches the next render without remounting |
| `sidebarOrder` | `50` | Left-sidebar row order. Does not move the Settings section. Reload or restart `dsh web` after editing |

## Install and compatibility

Requires Node.js 20 or newer. Release 0.13.3 supports the two current DSH release
channels: npm `latest` `0.4.0-rc.2` and `alpha` `0.4.1-alpha.1`; older versions are not
promised. `engines.dsh` is still intentionally not declared, so a version declaration
never blocks installation or loading; optional services use capability detection and
fallbacks. DSH releases outside the verified channels should be treated as untested.

```bash
dsh plugin --profile web add github:mathangler/dsh-token-stats
```

If the new row does not appear automatically, reload or restart the running `dsh web`
process. The bundle patch inserts one Host row; the browser half is loaded from
`exports["./client"]` because the package declares `dsh.client.platform: web`.

The client panel registers its title and strings with the locale service in Chinese
and English and updates when the active language changes. `locale/en.json` and
`locale/zh.json` provide the plugin-inventory title and description without activating
the plugin, and `icon.svg` supplies its plugin icon. The UI uses the host's public
slots for the left-sidebar row, main page, Settings section, and Settings glyph.

A normal open or automatic refresh answers from the aggregate the Host already
maintains, so numbers already on screen stay visible while work continues. An explicit
Refresh asks for a new scan and waits up to 500 ms for that foreground pass before
returning; an unfinished pass is followed up by the client. A forced scan does not wait
for an entire cold scan to finish before answering.

To update a profile copy installed from a moving git reference, remove it and add it
again; pnpm does not necessarily re-resolve an unchanged git specifier:

```bash
dsh plugin --profile web remove dsh-token-stats
dsh plugin --profile web add github:mathangler/dsh-token-stats
```

## Where the numbers come from

Usage is read from local session logs. `assistant/message` carries the final sample in
`data.usage` (or as the last raw `usage` chunk in its stream); the provider and model
come from `data.message.source`. `assistant/attempt` can also carry the final sample
as a raw `usage` chunk. An attempt-only settlement is attributed to the model of the
attempt it replaces or to the most recent known route; without route evidence its
usage goes to the unattributed bucket.

* **Attempt slots follow the platform projection.** One replaceable slot exists per
  `(turn, step)`. A later usage sample replaces the earlier buckets in the same slot;
  `llm/retry-started`, or a billed `assistant/attempt` whose stream reached its
  `finish` chunk, closes the slot so the next attempt adds. An attempt without usage
  changes nothing.
* **Forked sessions.** A seeded session's durable log includes its parent's events as
  a leading prefix. `inheritedEventCount` events are skipped, so a fork is not counted
  twice. Platform cache rows for seeded sessions lack the inherited cut in their
  header identity; the fold therefore reads the child's own events.
* **Day boundaries follow the Host's local timezone.** The payload carries the Host's
  local `today`; the browser uses it for "today", preset ranges, and the heatmap anchor,
  so a browser in another timezone does not shift the stored day buckets.
* **Removed and archived sessions.** A session that leaves the listing but still
  exists in the session store is archived and keeps its own row. A session absent from
  both for 24 continuous hours is treated as deleted and becomes an itemized tombstone.
  It stores its full per-day/per-model buckets and efficiency counters, so a later
  restoration removes exactly that contribution instead of scaling the aggregate.
  With `retainSessions: false`, removed and archived sessions are not counted.
* **Older deleted aggregates.** A rollup from before 0.12 may contain only a merged
  deleted table plus per-session totals. That history is upgraded on read into
  per-session items by allocating each day/model bucket from those totals. The
  per-session allocation is necessarily approximate, but the combined totals and
  day-level history match the previous display exactly. New tombstones carry exact
  itemized data.
* **Skipped sessions stay visible.** A log the read path rejects is reported with its
  reason in the footnote tooltip, because a skipped session would make every total
  smaller. A session that cannot be read on a later scan keeps its last known
  contribution rather than being blanked.

The platform's own `deriveTurnTokenUsage()` is **not** the source of truth. It is
turn-level, cannot attribute usage to a model, and returns `undefined` for any turn
containing a compaction. On the development corpus it accounted for 294.7M tokens
where this fold accounted for 340.2M, about 13% less. It is used only as a test
cross-check: for every turn it can derive, all four folded buckets must match.

## Refresh, background work, and durable storage

### Foreground and background scans

Only an explicit click sends `/refresh` and forces a scan. Opening the panel, SSE
change frames, a visibility change, the periodic heartbeat, and fallback polling all
send `/summary`; the Host decides from its dirty revision and 60-second aggregate TTL
whether a scan is actually due. A Host with no aggregate yet answers "warming up" at
once and starts a bounded initial fill in the background. A debounced platform change
does not trigger a scan when no panel is connected; it advances the dirty revision for
the next summary.

Each scan calls `sessionQuery.listSessions()` once and, when that listing succeeded and
persistence is available, `sessionPersistence.list()` once. The store listing supplies
each session's revision and byte size, which are reused as durable markers and for the
backfill store list. On the unchanged path there is no per-session
`persistence.stat()`; individual metadata checks remain for cases such as a flush naming
a hidden session. A `session-persistence/flush` for hidden sessions is point-checked
with `stat` rather than causing an extra full listing. The scan itself still performs
its one store listing.

Foreground work is time-sensitive: live sessions (observed and folded incrementally),
sessions that first appear after the Host's initial listing, and a small initial fill
when no aggregate exists. A foreground round has a default budget of 1,000 ms and at
most 2 log decodes; the initial empty-state fill uses the same budget. All other listed
backlog, legacy re-derivation, and archive backfill are maintenance. Maintenance
defaults to at most 8 decodes and a 600 ms budget per round, a 500 ms cadence, and a
30-second rest after 40 fast rounds. It yields between sessions when foreground work is
waiting. Test seams can override these budgets.

`sessionQuery.listSessions()` and `observeSession()` receive an `AbortSignal` when the
service supports it, and individual session I/O is also bounded by a timeout, so one
hung listing or read cannot leave a scan in flight forever. When listing sessions
fails temporarily, the previous numbers are published with a "not re-checked" warning
and the round retries instead of reporting a wrong total.

A change to a `tokenUsage` projection is coalesced for 700 ms on the Host. If a panel is
attached, it asks for a summary; if no panel is attached, only the dirty revision moves.
If the recorded totals have not changed, the change does not schedule an automatic
scan. A session that is still active is reconciled against real-time totals rather than
waiting for the write-behind projection checkpoint. The client receives `changed` over
the SSE channel only after a scan publishes.

### Automatic browser refresh

With a healthy SSE stream, the panel asks for a summary every 60 seconds. When the
stream is absent, not open, or errored, it polls every 12 seconds instead; one interval
is switched between the two cadences, so they never overlap. Returning to the tab asks
immediately. A changed frame from SSE is coalesced for about 275 ms, and triggers that
arrive while a quiet summary is in flight are merged into one pending read. A click
keeps its own follow-up chain and a new click takes over the old one; background
triggers during a click run once after it settles. If a "warming" response carries an
error, the error is shown instead of being treated as an empty chart.

Every request has its own 12-second timeout and `AbortController`, so a wedged Host or
half-open connection cannot leave the button stuck. Timeouts, aborts, transport errors,
and non-JSON responses have localized messages. Opening or reconnecting the SSE stream
also requests one summary to catch up on missed frames. The Host closes open event
streams when the plugin unloads and when the browser connection's `peer.signal` aborts.

### Durable rollup

The rollup preserves per-day/per-model history, including sessions whose logs are later
deleted. In 0.12 it lives under the DSH data directory:

```text
$DSH_HOME/data/dsh-token-stats/rollup-<store-hash>.json
```

`DSH_HOME` defaults to `~/.dsh` when unset. Backends without a stable `persistenceId`
use `rollup-default.json`; distinct stores get distinct hash-named files. This replaces
the previous single file in the operating system's temporary directory. The rollup is
still ordinary disk data: backups, disk failure, and manual deletion remain outside the
plugin's control.

* **One-time import.** If the new file does not exist and the old
  `dsh-token-stats/rollup-v1.json` exists in the OS temporary directory, the plugin
  imports it when its store tag is absent or matches the current store. Subsequent
  writes go to the DSH data directory. The old TEMP file is left in place and is not
  deleted.
* **Concurrent writers.** Saves take a short-lived advisory lock beside the rollup,
  read the current file, merge rows and tombstones (newer `savedAt` wins; for an id
  present as both a row and a tombstone, the newer side decides whether it was
  restored or deleted), and replace the file atomically. A busy lock skips that save
  rather than risking corruption.
* **Corrupt or unreadable files.** Invalid JSON is preserved as
  `<rollup>.corrupt-<timestamp>` before a replacement is created. An unknown version,
  unreadable file, or a file belonging to a different persistence store is not
  overwritten; persistence writes are skipped to protect it. One malformed inner
  table is dropped and its session is re-read instead of breaking every later scan.
* **Format compatibility.** The on-disk layout version remains 5; new fields such as
  per-session tombstone details and merge timestamps are additive, so existing v5
  readers can still read the fields they know. Entries produced by an older accounting
  fold are re-derived once rather than trusted as current.
  Keeping full per-session detail for 243 deleted sessions made this profile's rollup
  about 1.5 MB (the previous aggregate-only file was about 117 KB); that is the disk
  cost of exact restoration and merge.
* **No age expiry.** The rollup no longer expires after 24 hours. Switching to a
  different persistence store uses a different file rather than mixing old splits into
  the new store.

### Speed: what changed and what did not

An audit on the real corpus measured the 0.11-era foreground scan at 1,143 ms, with
roughly 0.9–1.0 s spent in 137 per-session `persistence.stat()` calls. In 0.12 one
`persistence.list()` call per scan (about 45–53 ms on that corpus) supplies the same
revision and size metadata. The test suite asserts that the unchanged path makes no
per-session `stat()` calls.

Measured with 0.12.0 on DSH 0.4.0-rc.1 against the real profile (171 listed sessions,
243 itemized tombstones, a 1.5 MB rollup): an idle `/summary` answered in 3.7–7.5 ms;
an explicit click's `/refresh` took 70–93 ms over HTTP, of which the internal scan was
57–79 ms with **zero log decodes** and all 171 sessions reused; in the real browser the
button went to "Updating…" within about 16 ms and was restored to an available
"Refresh" after 81–95 ms. The startup warm-up on that profile still decoded 8 new or
changed logs (about 1.6 s in the last isolated preview); that is the cold-read path,
not the steady-state click path. The 1.5 MB rollup's unchanged-content check and
serialization cost about 8–10 ms of those scans.

Measured with 0.12.1 on DSH 0.4.1-alpha.1 against a copy of the real profile (182 listed
sessions, 259 itemized tombstones, a 1.5 MB rollup): an idle `/summary` answered in
about 4 ms; an explicit `/refresh` took 109–118 ms over HTTP, with a 95–103 ms internal
scan and **zero log decodes** (all 182 sessions reused). In the browser the button
entered "Updating…" after about 12 ms and returned to "Refresh" after 108 ms once the
initial warm-up traffic had settled. The isolated copy keeps its own rollup and
projection-cache copy, so these numbers do not include work caused by the copy's first
scan.

The following operation measurements are from the 0.11 era. They explain why avoiding
a log decode matters, but they are **not** a 0.12 end-to-end result:

| operation (0.11-era measurements) | 14 MB log | 5 MB log |
|---|---:|---:|
| `persistence.open()` — zstd decode | 1,062 ms | 435 ms |
| `handle.read()` — parse events | 16 ms | 14 ms |
| `foldSession` over 18,151 events | 10 ms | — |
| `open()` again from the backend memo | 6 ms | 11 ms |
| `query.readSession` (validated replay) | 11,293 ms | 4,456 ms |

0.12 still runs on the Host's main thread. There is no worker thread or custom
`sessionProjections` unit; the fold uses the platform's existing projection units and
fold/observe APIs. A large single compressed log frame can still decode synchronously
on the Host for hundreds of milliseconds, causing a brief stall. The new design reduces
repeated log work and moves ordinary backlog derivation behind foreground work, but it
does not eliminate that single-frame cost. The steady-state click path above was
measured end to end in a real browser; a cold or changed log still pays for its decode.

## Accessibility and interaction

* The status slot is a persistent polite live region, errors use `role="alert"`, and
  busy Refresh is marked `aria-disabled` and `aria-busy` while remaining focusable.
  Only an explicit click shows "Updating…"; remaining background work uses
  "Background catch-up…" in the same header slot, and silent refresh leaves the button
  untouched.
* Charts have accessible labels. The heatmap and trend chart each expose one roving
  tab stop with arrow-key navigation; the weekly view has keyboard-navigable bars.
  The heatmap includes a labelled colour-scale legend.
* Segmented controls are tablists with roving tab stops. Left/Right/Up/Down move to the
  next or previous enabled option (wrapping around), Home/End jump to the first or last
  enabled option, and focus follows the selected option.
* Body text follows the host content font-size setting. Corners use the host radius
  tokens; Settings surfaces use the host settings-card material. Chart geometry labels
  stay at their fixed small sizes so the plotted grid cannot collide at large text sizes.
* Tooltips are portaled through the host document layer above dialogs. They flip or
  clamp inside the viewport, hide on scroll/resize/Escape, can be opened by touch/pen,
  and wrap long labels within a 320 px maximum width.
* Animations and transitions are disabled under `prefers-reduced-motion: reduce`.
* The "Updated" clock and date formatting follow the active locale; transport error
  messages are localized when they occur. Displayed "today", preset dates, and the
  heatmap anchor use the Host's local day from `payload.today`.

## Troubleshooting

Persistence-layer failures are reported through the Host logger under the name
`dsh-token-stats`. Identical messages are rate-limited to about once per minute, and
the messages contain persistence-level details such as a failed path or the backup name
for a corrupt rollup; they do not contain session ids, prompts, or token details. Check
the DSH Host logs first when numbers stop being persisted or a restart starts without
expected history.

The panel also keeps diagnostics in its payload: `scope.failedSessions`, `warning`,
and timings for listing, store lookup, cache reads, backfill, model-name lookup,
payload building, inspection, reading, folding, and saving. A temporary failure to list
sessions is a skipped round, not a data loss: the previous numbers remain visible with
a quiet "not re-checked" note and the Host retries. Business errors from the route are
returned as envelope errors with the old data still visible when possible.

After the required services mount, the Host schedules one warm-up summary on the next
macrotask; there is no ten-second delay. The client still runs its own initial summary,
periodic summary heartbeat, and fallback polling as described above.

## Privacy

All aggregation is computed locally from session logs already on disk, and the plugin
adds no prompt, tool, or agent-context content. The one indirect network path is model
display-name lookup: when the platform's `llm` service is available, the plugin calls
`llm.listModels(provider)` for providers present in the data, and a provider adapter may
query the network to answer that list-models request. The plugin does not send usage
figures, prompts, or session contents with it. If no `llm` service is mounted, model rows
use raw ids and no lookup is made. Resolved names are cached briefly and invalidated as
soon as `llm/models-updated` reports a catalog change.

Token totals and history stay in the local rollup under the DSH data directory. Keep
that file in whatever backup scheme you use for local application data if you want the
history of already-deleted sessions to survive disk loss or manual cleanup.

## Tests

```bash
# Point DSH_HOME at a scratch directory so default-path tests never touch your real data.
npm test
# Fast client contract/component checks only.
npm run test:fast
# Route or host-core suites separately.
npm run test:route
npm run test:host
```

The suite has `load` tests (bundle contract, slots, styles, rendered components,
accessibility, preferences/filters/ranges, pure helpers and the refresh controller),
`route` tests (trust fence, wire errors, envelopes, SSE lifecycle), and `host-core` tests
(folding, payload, incremental scans, foreground/background scheduling, rollup
migration/merging and logging). A cross-check against the platform's own
`deriveTurnTokenUsage()` runs over the local logs and the installed `dsh-token-meter`;
it is skipped only when no local DSH logs or deriver are available. The repository does
not currently include a CI workflow, CHANGELOG, lockfile or declared `engines.dsh`
range.

Code layout: `lib/index.js` is the Host route adapter; `lib/fold.js` owns pure folding and
reconciliation; `lib/payload.js` builds the wire payload; `lib/event-hub.js` manages SSE
connections; `lib/host-core.js` keeps the rollup, incremental scan, scheduling and
compatible exports; `lib/client.js` is the browser half (still one classic script).

## License

MIT
