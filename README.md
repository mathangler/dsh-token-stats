# dsh-token-stats

Token usage statistics for DeepSeek Harness: a **Usage** entry in the left sidebar
opens a standalone main-area page, and the same page is also mounted in Settings.

It reads the durable session logs this machine already has and turns them into
the numbers you would otherwise have to guess at.

## What it shows

| Block | What it is |
|---|---|
| Dashboard | Six figures: lifetime tokens, peak day (with its date), today, last 7 days, daily average (per active day), and the cache-read share of all tokens |
| Daily | A GitHub-style contribution heatmap ending today: 26px squares with 3px gaps whose **week-column count adapts to the available width** (filling it to within one column; about 31 weeks on the wide main-area page, fewer in narrow cards, minimum 6, with 18 weeks as the unmeasured-first-frame fallback), centred in the card. The cell size, gaps and palette themselves do not change. Colour depth is continuous (see below). Days that have not happened yet keep a dashed slot |
| Weekly | One bar per week over the **same block**: same window, column pitch, width and height, aligned column-for-column, with each bar inset inside its column so consecutive weeks read as separate bars |
| Trend | One smooth line per model over the selected range. The axis granularity follows the range: day up to a month, week up to six months, month up to two years, year beyond |
| Share | A ring chart of per-model usage in the selected range, with a named legend and the range total in the middle |

### Paging through older history

The day-scale block holds one window at a time (the whole week columns that fit
the current width), so the window can be moved: the two arrows beside the section
title step it back and forward a whole window at a time, and the label between them
states which stretch is on screen. Both the daily grid and the weekly bars move
together — they are one block seen two ways, so a page is a page for whichever view
is selected. When the width changes, the week count and with it the paging window
change too.

An arrow is offered **only when there is usage in that direction**, and it is dimmed
rather than removed when there is not, so the control neither moves under the pointer
nor hides the fact that history exists. Paging skips stretches that hold no usage under
the current metric instead of stepping through blank windows, and it is computed from
the data itself, so it never lands on an empty page.

The control is always visible, including when one window covers all of history. There
the grid is still the last whole weeks ending today that fit the current width, so both arrows are dimmed and
do nothing — that is deliberate: it makes paging discoverable before there is anything
to page through, and the label keeps stating which period is on screen, which stops
being obvious as soon as the window can move. An arrow lightens up exactly when the
direction has usage to move to.

One range control drives **both** the trend and the share chart — they share a
single card, so the scope is stated once.

A metric switcher drives the heatmap, the trend and the ring together:

* **Total** — uncached input + output + cache read + cache write, which is
  exactly what a provider reports as `totalTokens`.
* **Input + output** — the narrower figure, excluding cache reads. On a warm
  session cache reads dominate (98.8% on the machine this was built against), so
  the two are offered side by side rather than blended.
* Input, Output, Cache read, and Cache write — the last one appears only if the
  deployment ever reports it; no provider mounted here does.

All displayed numbers are unit-scaled in the active locale: 万 / 亿 in Chinese,
K / M / B in English.

## Entry points

Two equivalent ways in, rendering the same panel component and the same data:

* **Usage in the left sidebar**: a global panel row at `order: 50`, after
  Plugins (0), Automations (10), Review (20) and the Skills / Archived-sessions
  entries (40), with 41–49 and 51+ still free for later entries. Clicking it opens a **main-area** page (not the
  Settings dialog): the host's 960px first-level page column (responsive
  `clamp(24px, 4vw, 48px)` gutters, its own scroll region, a 20px page title)
  around the identical content; the row reuses the Settings glyph (a bar chart).
  Like every global panel it can be unpinned/re-pinned from More, and clicking a
  session or New Session returns to the conversation.
* **Settings → Usage**: the original entry stays and shows the same content.

The sidebar row and its main page share the id `token-stats`. To move the row
later you do not edit code: add `config.sidebarOrder` to the `token-stats` row in
the profile's `cordis.patch.yml` (default 50), then reload/restart `dsh web`:

```yaml
- id: token-stats
  name: dsh-token-stats
  config:
    sidebarOrder: 60
```

`sidebarOrder` only moves this plugin; every other entry sorts by its own
`order`, so give one a smaller value to place it before this panel. It must be a
number and defaults to 50 when omitted; the Host declares it as a `volatile`
Config field so the browser half reads the live value.

## Install

```bash
dsh plugin --profile web add github:mathangler/dsh-token-stats
```

Then restart the running `dsh web` process.

The bundle patch inserts one host row into the profile. The browser half is
loaded automatically because `package.json` declares `dsh.client.platform: web`.
Built and verified against DSH `0.2.3-alpha.2`. Request admission follows the
harness: a current one fences the route through its own `auth: 'required'`, while an
older one is still fenced by `connection.requestRejection` when that method exists —
it is probed at mount time, because a harness that dropped it would otherwise throw
inside the handler and answer a bodiless `400`.

The panel follows the harness language: every string is registered with the
`locale` service in English and Chinese, and it re-renders on a language change.
The plugin's own entry in the plugin inventory does too — `locale/en.json` and
`locale/zh.json` carry its title and description, which the harness reads from the
exported resources without activating the plugin, so the row is translated even
while the plugin is disabled. `locale/zh.json` matches the `zh` preference this
profile sets; the English file is also the fallback for any other language. Its
icon follows the same 36×36 gradient tile and white line art as the other plugins
in this profile, drawn as a contribution grid — the thing the plugin exists to draw.

The **settings sidebar glyph** uses the harness's `settings.section.icon` seat: the
shell renders the row's button and label itself and substitutes whatever is registered
under the same id as the section, falling back to its gear only when nothing matches.
The registered glyph is a bar chart on a 16-unit grid, `stroke: currentColor` so the
row's normal, hover and selected colours come for free, and its geometry was measured
against the shipped icons beside it (average ink box 12.25 × 12.39 from about
(1.9, 2.0); this one is 12.4 × 12.1 from (1.8, 2.1)). This uses only the public seat:
the bundle never observes or marks host navigation DOM. A shell without that seat shows
its default gear; the plugin's other functions are unaffected.

A refresh answers immediately and keeps the numbers on screen while the rescan
runs behind it. A harness whose `sessionQuery` offers `observeSession` reads a
running session through that observation; on a harness without it the plugin
still works and reads whole session logs instead.

To update an installed copy, remove it first and add it again — pnpm will not
re-resolve a git HEAD while the spec is unchanged:

```bash
dsh plugin --profile web remove dsh-token-stats
dsh plugin --profile web add github:mathangler/dsh-token-stats
```

On restricted networks `github.com` itself may be unreachable while **installs
still work**: pnpm fetches the tarball from `codeload.github.com`, a different
host.

## Where the numbers come from

Token usage is recorded on durable assistant settlements:
`assistant/message` carries the final sample in `data.usage` (or as the last raw
`usage` chunk in its stream) and the provider/model on `data.message.source`.
`assistant/attempt` has no route, but when its stream carries a usage chunk that
is real billed usage too — a final step may end with only an attempt and no
message. Such an attempt is attributed to the model of the attempt it replaces,
or to the most recently routed model; with no route evidence it lands under the
unknown-model bucket.

* **Attempt slots follow the platform projection.** There is one replaceable
  slot per `(turn, step)`. A later usage sample in the same slot replaces the
  earlier buckets; `llm/retry-started`, or a billed `assistant/attempt` whose
  stream reached its `finish` chunk, closes the slot so the next attempt adds.
  An attempt without usage changes nothing. This mirrors the platform's
  `tokenUsage` fold and counts attempt-only steps instead of silently dropping
  them.
* **Forked sessions.** A seeded session's log contains its parent's events as a
  leading prefix. `inheritedEventCount` events are skipped, so a fork is never
  counted twice.
* **Day boundaries** follow the machine's local timezone.
* **Ranking.** Models are ranked by Total; beyond eight models the tail is merged
  into one "Other models" slice rather than dropped.
* **Removed sessions keep counting.** A session that disappears from the listing
  keeps its last known usage, because a "lifetime" figure that shrinks whenever
  old history is cleaned up would be worse than useless. The footnote reports how
  many such sessions are retained. Set `retainSessions: false` to count listed
  logs only, in which case the totals do decrease when sessions are removed.
  **Archived** sessions (still in the session store, i.e. `persistence.list()`) stay
  ordinary per-session rows because archiving is reversible. Only sessions
  **confirmed deleted** — in neither the listing nor the store — are merged, after
  24 hours of continuous absence, into one aggregate by adding their day × model
  buckets cell by cell: totals, the heatmap, per-model slices and the efficiency
  card are unchanged to the token. Each merged session leaves a tombstone (id and
  its four totals): if it reappears (restored from a backup) its old total is taken
  back out proportionally before it is read normally, so it is never counted twice.
  A scan whose store listing failed neither merges anything nor starts the
  24-hour countdown.
* **Skipped sessions stay visible.** A log the read path refuses is counted and
  reported with its reason in the footnote's tooltip, because a skipped session
  shrinks every total.

The platform's own `deriveTurnTokenUsage()` is **not** used as the source of
truth. It is turn-level, so it cannot attribute usage to a model, and it returns
`undefined` for any turn containing a compaction. On the machine this was
developed against it accounted for 294.7M tokens where this fold accounts for
340.2M — it silently loses about 13% of real usage. It is instead used as a
cross-check in the test suite, where the fold must reproduce all four buckets
exactly on every turn the deriver can derive, including attempt-only usage.

## Colour scale

The heatmap anchors its depth on the busiest day in the current page (the whole week columns that fit the width) for
the selected metric, using a floorless power curve:

`depth = min(1, day usage / busiest day in page) ** 0.35`

The old formula was `opacity = 0.15 + 0.85 * (value / max) ** 0.45`: its 0.15 floor
made any day with usage visibly blue, and the 0.45 exponent packed ordinary days
together. On real data (peak 914M):

| Day | Old | Now |
|---|---|---|
| 525k | 0.180 | 7.3% |
| 1M | 0.189 | 9.2% |
| 5.2M | 0.233 | 16.4% |
| 10M | 0.261 | 20.6% |
| 52M | 0.384 | 36.7% |
| 100M | 0.464 | 46.1% |
| 250M | 0.624 | 63.5% |
| 520M | 0.809 | 82.1% |
| 914M | 1.000 | 100% |

* **Pale low end**: 525k is only 7.3% deep, 1M 9.2%, 5.2M 16.4% — small days are a
  faint wash rather than a clear blue block, and zero usage stays uncoloured.
* **Wide busy range**: 100M to 914M (9.1x) owns 46.1% -> 100% of the ramp, and each
  sampled 2–2.5x step is at least 0.15 apart (46.1 -> 63.5 -> 82.1 -> 100); the old
  curve's separation at the top is kept.
* **Versus a soft log**: `asinh(value / 2M) / asinh(max / 2M)` also had a pale low
  end, but put 100M at 67.5% and 520M at 91.7%, crowding 52M through 914M at the top
  and leaving fewer levels for high usage, so it was not used.

**The colour is not an opacity stack**: each cell is the unused-cell surface
`--dsw-alias-bg-layer-2` mixed toward `--dsw-static-blue-500` (`rgb(59,130,246)`)
linearly in OKLab according to depth (`color-mix(in oklab, …)`). Lightness steps are
therefore even; the light theme mixes from white, the dark theme from its dark
surface, and both end at `blue-500`.

The exponent is the named constant `INTENSITY_EXPONENT` (0.35): lower it to push
colour toward the low end, raise it to push colour toward the high end. One
consequence is inherent to any ramp anchored on the busiest day in the page: an
extreme outlier would push every other day toward the background.

## Performance and caching

**The cost of a session log is its decode, and nothing else.** Measured on a real
corpus (36 sessions, 190 known ids, one 14MB log):

| operation | 14MB log | 5MB log |
|---|---|---|
| `persistence.open()` — the zstd decode | **1062ms** | 435ms |
| `handle.read()` — parse the events | **16ms** | 14ms |
| `foldSession` over 18151 events | **10ms** | — |
| `open()` again, from the backend's memo | 6ms | 11ms |
| `query.readSession` (validated: replays the log) | **11293ms** | 4456ms |

So reading *less* of a log saves nothing — the decode is unavoidable and dominates by
two orders of magnitude — while *never opening* one saves everything. Every policy
below follows from that.

* **The platform's `tokenUsage` projection is the first source, read through its public
  cache face.** `dsh-token-meter` registers a projection unit and
  `dsh-session-projection-cache` checkpoints it, so the harness has already folded every
  session's provider-reported totals. The plugin only calls
  `sessionProjections.getProjectionsFromCache(header, ['tokenUsage'], { acceptLowerFormatVersion: true })`
  and reads the four published totals; it never calls private `recordFor`/
  `viewCheckpoint` or parses raw storage rows. A host without that public method simply
  has no fast path and folds the logs normally. When cached totals are available, a
  session whose log cannot be read is still counted at its platform total.
* **Nothing decodes a log on the request path.** A request is answered from state the
  host already maintains. The first request a freshly booted host receives used to
  *block* for the whole first scan — measured at 4014ms with a 4s listing and 9014ms
  with a 9s one — which is exactly the moment a user is staring at it. It now answers
  "warming up" at once and lets the panel poll.
* **A scan pays for at most `MAX_DECODES_PER_SCAN` (2) decodes**, on top of a 1s
  budget and a 20s ceiling. A time budget alone cannot bound this: it is checked
  *before* a decode, and one cold decode (1062ms) is longer than the whole budget, so
  a scan that read four sessions cost 7.4s in production. Counting decodes bounds the
  worst case directly.
* **A scan that leaves work behind queues the next round itself.** Bounding alone is
  not enough: the residue would otherwise only advance when something asked for a
  scan, and nothing does while the panel sits open inside its TTL. Measured on a real
  cold start, the panel stayed at 8 of 15 days and 1 of 9 models indefinitely. Each
  round is still bounded and nothing touches a request, so a cold corpus places itself
  within a few seconds in the background.
* **A parked session is revisited, and its total is right meanwhile.** A session a
  scan had no budget for still reports the platform's **exact** total — under the
  unattributed key, on the day it was created — so the lifetime figure is never a
  placeholder. Only the calendar placement is, and the entry records that (`placed`)
  so a later round comes back for it. Treating a parked entry as a finished split is
  what made the partial heatmap permanent.
* **Only a real split is carried over.** A split is proven current when the platform's
  row for that session has not moved since it was derived: the log's usage content is
  exactly what produced that row. That check costs one comparison and replaces the
  `stat`/`observeSession` a marker used to need — which on the live session was
  `observeSession` over a 13MB log, paid on every refresh to conclude that nothing had
  changed.
* **One open per session, not two.** The events and the inherited cut come back from
  the same handle, because a second open on a cold memo is another full decode.
* **A closed session is read through the persistence handle, not `readSession`.**
  `readSession` returns a *validated* snapshot: it replays the whole log to prove it is
  well-formed, which is right before resuming a session and 8× too much here
  (**11293ms against 1355ms** for the same 14MB log, identical totals).
* **The durable state is not discarded for being old.** It used to expire after 24h,
  which threw away every session's split — including the deleted sessions' history,
  which exists nowhere else — and forced a fully cold re-derivation. Entries are
  revalidated per session against the platform's own row instead, so age proves
  nothing and expiry only destroyed work.
* **The rollup's layout version is not a delete button.** Version 1 is still read:
  the per-day and per-model contributions of sessions whose logs are *already gone*
  cannot be re-derived from anything, so a version bump that discarded the file would
  make the lifetime total shrink.
* **The rollup knows which fold and which store produced it.** Alpha.2 exposes a
  stable `persistenceId` and revisions comparable across restarts of that store;
  the fold uses that revision as its canonical durable change marker. Older
  backends keep `eventCount` / `sizeBytes`, and a revision without an identity is
  tagged to the current backend instance so a saved marker is never trusted after
  a restart. The split also records the accounting fold version, so entries from
  before attempt-aware counting are derived once more. Switching to a different
  persistence store discards the old store's splits instead of mixing them in.
* **A failed scan reports itself instead of leaving `stale` true forever.** A rejected
  background scan used to be swallowed while `stale` was recomputed from the request,
  so it stayed true and the panel polled for two minutes over a scan that had already
  died — reported as "the refresh fails". The failure is now recorded, `stale` goes
  false, the reason travels with the numbers, and a cooldown stops a retry storm.
* **`listSessions` is bounded.** It is the only call in a scan that can hang, and
  nothing else in the composition accepts an abort signal; a listing that never
  settles used to leave the request pending forever.
* **A deferred session still shows the platform's total.** The panel sums day/model
  placements, and a scan that ran out of budget kept the previous placement while adopting
  the platform's current row — then stamped that row's `seq` on it and kept `placed: true`,
  so every later scan trusted it and the missing amount became permanent until the row
  moved again. That is what "the numbers changed but Refresh does not show it" was:
  measured on a real profile, 12 entries carried 55.7M tokens the panel never showed.
  Every scan now reconciles each placement against the platform total it is stamped with
  and parks any shortfall on the newest placed day, under the unknown-model key: totals
  are exact at all times, history stays where it was, and a session the scan can read
  replaces the parked part with its real split as soon as its row moves.
* **A session the listing no longer mentions is recovered from the store.** Archiving
  hides a session from `listSessions` but keeps its files, so a scan would stop seeing it:
  its entry would freeze at the last fold and everything recorded afterwards would be
  invisible. Every few minutes (and always on the first scan after boot) the scan asks the
  persistence service for its whole artifact list, and for each session the listing does
  not mention it reads the platform's row and parks that amount, so the total is exact
  without a log read. A split not yet derived under the current fold — including legacy
  archived entries after an upgrade — is queued for one bounded log read under the same
  decode/time budget. Catch-up resumes the queue until each archive is placed or its log
  fails terminally; an unreadable archive keeps its platform total and records why.
  On DSH 0.4.0-alpha.2+ the new coalesced `session-persistence/flush` notification
  also names durable changes (deletion, restored archive, migration, external
  writes). Changes for sessions still live are left to the projection feed; a
  hidden id is checked with point `stat` after the same 700ms coalescing window,
  without forcing another full-store listing. Hosts that do not emit the event
  keep the periodic backfill path unchanged.
* **The platform's totals are read through its supported read face.** 0.3.0 replaced
* **An efficiency card answers "was that work worth it?"** Each day carries its turn and
* **A scan costs what changed, not what exists.** A live session is folded incrementally:
  the host keeps one fold state per session and feeds it only the events after the last
  seq it saw (`observation.data.readEvents`), instead of re-folding the whole log each
  time a message settles. A push frame is read as "look at the host's result again"; no
  duplicate scan is forced. A settlement with no panel attached starts no scan at all:
  it advances a dirty revision, and the next panel open or summary ignores a fresh TTL
  and scans immediately. For active sessions the host reconciles against the real-time
  `tokenUsage` total instead of waiting for the write-behind checkpoint (5s / 200
  events); a change arriving during a scan stays in the revision and gets its own
  follow-up round, and every successful scan (including background catch-up) broadcasts
  only after publishing. The 60-second tick performs a quiet forced reconcile; while the
  SSE stream is not OPEN or errors, the visible panel polls forcibly every 12s, and a
  reconnect forces one reconcile. Model display names may hold a scan for at most 1.5 s,
  and an unchanged rollup is not rewritten. The live path also avoids the deprecated
  `observation.events` array entirely: an older observation without `data.readEvents` is
  released and the scan falls back to a whole-log `readSession`, so older harnesses keep
  working without touching the deprecated surface.
* **An efficiency card answers "was that work worth it?"** Each day carries its turn and
    step counts and its model/tool wall time, folded from the same log read that produced
    its tokens. The card is its own settings section, with its own range, opening on today — 7 days,
    30, 90, this year, or everything also selectable — and shows four framed figures (usage per turn in the
    selected caliber, time per turn, tool share, steps per turn), two composition bars
    (model vs tools; cache read vs uncached input vs output) and a folded per-day table.
    It is between the daily and the model sections on purpose: it is about neither alone.
    `showEfficiency: false` removes the card and nothing else.
    Deliberately absent: a period-over-period figure. A window here holds five to
    seventeen turns, so a percentage change mostly measures which day a long task landed
    on — a number that cannot be trusted is worse than no number.
    The platform's own `sessionStats` unit cannot do this: it is whole-log, so it can say
    "this session took 40 minutes" but never "last Tuesday took 40 minutes". A day that
    cannot be divided — usage with no completed turn, or a placement that came from the
    platform total alone — is left out of the averages and reported, never averaged in as
    a zero. Measured here: a median day is 11 turns, 17.7M tokens per turn (97.5% of it
    cache-read context) and 42% of its wall time in tools.
* **The platform's totals are read only through its public read face.**
  `getProjectionsFromCache(header, keys, { acceptLowerFormatVersion })` returns the
  `tokenUsage` wire view, so the plugin gets the four totals in their published shape.
  The private `projectionCache.recordFor` and removed `viewCheckpoint` fallbacks are
  gone; a host without the public method falls back to log folding. The plugin does not
  pin an old DSH version or depend on undocumented storage internals.
* **The panel updates when usage is recorded, without waiting for the lagging checkpoint.**
  The host subscribes to `sessionProjections.onChanged` once the optional service is
  ready (`ctx.inject`, so startup order cannot silently disable push). Each `tokenUsage`
  change records that session's real-time totals and event seq and advances a dirty
  revision. After the 700ms coalescing window the scan folds active/dirty sessions from
  those live totals, so a persisted checkpoint that only flushes every 5s / 200 events
  can no longer make the scan take the "unchanged" exit. One scan runs at a time: a
  change arriving while it is in flight remains ahead in the revision, the aggregate
  stays `stale` / `pending`, and the client follows up automatically. Catch-up rounds
  broadcast after each successful publish; partial numbers may rise progressively while
  the UI shows "Updating…" only for an active click and "Background catch-up…" for upkeep.
  With no stream attached the change only
  advances the dirty revision; the next open or summary ignores a fresh TTL and scans.
  Foreground freshness and background maintenance are separate work queues:
  `foregroundPending`/`foregroundScanning` and
  `maintenancePending`/`maintenanceScanning` travel beside the legacy
  `pending`/`stale`/`scanning` aggregate. A click cancels an armed maintenance
  rest timer, runs foreground work first, and resumes upkeep afterwards. Each
  eligible round guarantees at least one decode even when a slow event-loop yield
  has already consumed the wall budget, so a starved host cannot loop with
  `read = 0`. Background rounds use a slower cadence, cap fast bursts at 40 and
  then rest for 30 seconds; remaining maintenance stays truthful without holding
  a click's "Updating…" state.
  Frames travel over `<channel>/events` (SSE, 20s heartbeat) and the payload carries
  `push: true` only after the subscription really succeeded, so the browser never opens
  one against a dead endpoint.
* **Host timers prefer the alpha.2 `std:timer` service.** When `ctx.std.timer` is
  available, the warm-up timeout and the change debounce are disposable timers
  and are cancelled on plugin unload (including a debounce that has not fired
  yet). Older harnesses without that service keep native timers with `unref` and
  the same explicit cleanup.
* **Known limit: a forked session can miss its platform row.** The projection cache binds a
  record to the session's lifecycle *including the inherited fork prefix length*, which is
  session state and not part of the header a listing carries. For a `isSeeded` session the
  identity therefore cannot be built from the header, the platform total is not found, and
  the fold falls back to the log's own events — which excludes the inherited prefix. On this
  profile that is one seeded session whose own events hold 22.5M against a platform row of
  58.0M. Counting the inherited prefix here would mean counting a parent's tokens twice, so
  the number is deliberately the session's own; changing that is a separate decision.
* **Every Refresh press is a real scan, and the press waits for it.** This replaced a
  600ms floor that answered a press from the scan that had just finished. That floor
  made the button look broken: it returned `stale: false, scanning: false`, so the panel
  showed no spinner, had nothing to poll, and the click changed nothing — measured in a
  live panel, the first of five presses was a complete no-op. A press now starts a scan
  (two overlapping presses still share one) and waits up to `DEFAULT_PRESS_WAIT_MS`
  (500ms) for it, so a warm scan comes back finished in one round trip: measured
  40–61ms per press, `stale: false`, no follow-up request.
* **Only an explicit click owns the button's updating feedback.** A press keeps
  "Updating…" and the disabled button only until its own foreground refresh has
  published (or errors). Background archive/legacy upkeep no longer extends that
  state. Once the click completes, the button is usable again and the same single
  header status slot shows "Background catch-up…" while maintenance remains.
  Quiet SSE updates, reconnect reconciles, the 60-second tick and degraded polling
  never set the button to "Updating…" or disable it. The status slot stays on one
  line and single-line ellipsis with a full-text tooltip protects narrow layouts;
  the button never shrinks and the title can yield space without wrapping.
* **The panel keeps itself current, and the client cannot be stranded by races.** While
  open and visible it performs a quiet forced reconcile every 60s; returning to the tab
  asks for a summary immediately (no 15s gate). While SSE is not OPEN or errors, the
  visible page forces a poll every 12s and forces one reconcile on reconnect. Every
  request carries an increasing ticket so only the newest may write state or schedule a
  follow-up — an older response cannot overwrite newer numbers. Automatic signals during
  a manual refresh are queued and flushed once it settles instead of being dropped, and
  at most one follow-up timer exists at a time.
* **A background refresh can never freeze the button.** Each load owns the spinner and the
  disabled state it turned on, and releases them even when a newer load superseded its
  answer; a background refresh also yields to a press instead of interrupting it. Without
  both, an auto-refresh landing mid-press discarded that press's answer *and* the code
  that would have cleared its spinner — leaving a spinning, unclickable button until the
  next press. Verified with 113 clicks across two auto-refresh boundaries: none refused,
  none stuck.
* **The last aggregate is persisted alongside the rollup**, so the first panel open
  after a host restart is answered from disk.

Measured end to end on that corpus, through the plugin's own route:
| | before | now |
|---|---|---|
| first refresh after boot, durable state missing | **blocked 4–9s** | **5ms**, warming, then placed in the background |
| **pressing Refresh again** | **4–5s every press**, later silently no-op | **40–61ms** with the scan's own answer, `read 0` |
| cold start, until every session is placed | ~20s of log reading | **~3s of bounded background rounds** |
| restart, rollup on disk | 31.4s | **3ms** |
| panel open, aggregate cached | 66–83ms | **5–47ms** |

A refresh in the steady state does **no log decodes at all** (`read 0, reused 36`); the
remainder is one `listSessions`. The displayed total is unchanged across presses, which
is expected: it only moves when a session log grows.

**What the background refresh costs.** The panel forces a reconcile every 60s while open and visible (or polls every 12s while SSE is not open), and reconciles on returning to the tab.
visible, and on returning to the tab. Measured on a corpus of 111 sessions / 25 days /
5 models, with two live logs being appended by another process (the worst case, because
those logs must be re-read):

| cost | measured |
|---|---|
| response payload | **3.4 KB** (25 days, 5 models) |
| server work per refresh | **133–175ms**, of which `listSessions` 20–30ms, rollup save 6–8ms, the rest is the changed logs |
| browser work per refresh | **~27ms** task time, 7.5ms script, 2 layouts, ~1MB heap |
| steady-state cadence | 2 scans/minute — a duty cycle under 1% |

Presses overlap safely: three simultaneous presses are answered by **one** scan (all three
return the same `generatedAt`), because `refresh` hands back the scan already in flight.
Clicks that arrive faster than a scan can finish therefore cost nothing extra; a slow scan
absorbs the burst. Presses spaced further apart each run their own scan (~35–45ms of work
when nothing changed), so mashing is bounded by how fast scans are, not by how fast the
button is clicked.

The totals are not an approximation of the platform's: a session's folded buckets are
reconciled against its `tokenUsage` total, and across the corpus the panel's grand total
matched the platform's to **0.000%**.

## What "exact" is checked against

The figure is verified against the platform's own stored totals, independently of this
plugin's bookkeeping. On the corpus measured here:

| check | result |
|---|---|
| each session's independent fold vs the platform's stored total | **37 of 37 match**, 0 mismatches |
| every session's fold, summed, vs the platform's store | 3381.151M vs 3381.263M |
| the payload's per-day sum vs its per-model sum | **identical** — nothing double-counted |
| `failed` / `pending` / `retired` | **0 / 0 / 0** — nothing unaccounted for |

The remaining 0.113M is a platform record for a session deleted **before this host ever
saw it**: the platform keeps its total, but no listing mentions it and no log exists to
say which days it was spent on. It is deliberately not invented onto a day — an
unattributable number placed on a guessed date would corrupt the calendar to flatter the
total. A session this plugin *has* seen keeps its per-day history for exactly this
reason, and that history is never merged, expired, or dropped:

* A session removed from the listing keeps its own per-day, per-model entry — including
  days over a year old. Nothing is folded into a lumped "deleted sessions" total, because
  a lumped total has no day to sit on: merging is what would make days vanish from the
  heatmap.
* A session whose log cannot be read keeps the contribution it was last known to have
  rather than being blanked. Blanking made the figure *shrink* on a failed re-read.
* A session that appears while the host is running is folded **at once**, whatever the
  decode budget says — a new session's log is tiny, and its days are the one thing that
  cannot be recovered later if it is deleted. Only a backlog that already existed when
  the host started is spread across rounds.
* The durable state has no expiry, and the rollup's layout version is not a delete
  button, so an upgrade cannot cost history.

A panel open is answered at once from one of three places: the 60-second aggregate
cache, the persisted aggregate, or a `stale: true` answer that is refreshed *behind*
the response while the panel revalidates and shows a quiet "Refreshing…" hint. An
explicit refresh differs in one way: the server holds that request for up to 500ms so
the scan it started can answer it, because a press is the one caller that asked for the
work. A round that could not list its sessions (a busy host) is *skipped*, not failed:
the held numbers are re-published with a quiet note and the round retries itself,
because nothing about a starved process says anything about the numbers.

The panel measures its chart slot from the ref callback that attaches it — not
from an effect, because on a cold open the slot does not exist yet when effects
run — and remembers that width across mounts. Both views are built from one
geometry — the same week count, column pitch, width and height — and the slot
reserves exactly that block, and only once a width has actually been measured.

The host also runs exactly one warm-up scan, ten seconds after boot and clear of
the first paint. There is no polling and no interval.

## Privacy

Everything is computed locally from session logs already on disk. Nothing leaves
the machine, and the plugin adds no model-visible content: no prompt section, no
tool, no model call of its own.

## Options

The host row accepts optional configuration:

```yaml
- id: token-stats
  name: dsh-token-stats
  config:
    maxModels: 8
    retainSessions: true
    sidebarOrder: 50
```

`sidebarOrder` moves the left-sidebar Usage row (default 50; see Entry points).
The Settings → Usage section keeps its own fixed `order: 40` and is unaffected.

## Tests

```bash
node --test test/
```

Layers: `load` (bundle contract, stylesheet and surface audit, official icon slots, pure
helpers, plus a smoke test that actually renders every chart and the panel
itself), `route` (trust fence, wire faults, envelopes) and `host-core` (the fold,
the payload builder, incremental scans, plus a cross-check against the platform
deriver on whatever real session logs the machine has). The real-log test finds
the installed `dsh-token-meter` through `DSH_INSTALL_DIR` /
`DSH_TOKEN_METER_DERIVER` or the executable-relative DSH installation and scans
all `.jsonl.zstd` format generations; it skips only when no installed deriver or
local logs exist.

## License

MIT
