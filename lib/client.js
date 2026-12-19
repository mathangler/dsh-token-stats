/**
 * dsh-token-stats — browser half.
 *
 * NOT an ES module. A DSH client bundle is a classic script registering one
 * lazy-CJS factory on the page-global facade:
 *   window.__ModuleLoader__.load({ id, factory: (require) => exports })
 * `id` must equal the package name. `require` resolves only against the
 * platform module table, this row's `dsh.client.external` suppliers, and other
 * registered bundles — which is why every chart below is hand-drawn inline SVG
 * rather than a charting library.
 *
 * The host half is reached over a plain same-origin POST; each answer is a
 * `{ok:true,value}` / `{ok:false,error}` envelope.
 *
 * @module dsh-token-stats/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-token-stats',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    /** Route prefix owned by the host half; must match lib/index.js. */
    const CHANNEL = '/token-stats';

    /** Locale namespace for this panel's dictionary. */
    const NS = 'dsh-token-stats';

    /** The panel's id in Settings and in the left sidebar / main area. */
    const PANEL_ID = 'token-stats';

    /**
     * Sidebar position when the row config does not say otherwise.
     *
     * The shipped entries sit at 0 (Plugins), 10 (Automations) and 20 (Review);
     * Skills and Archived sessions are at 40. This panel starts at 50: after
     * them, with 41–49 and 51+ still free for later entries. Override the row's
     * `sidebarOrder` config to move it without editing code.
     */
    const DEFAULT_SIDEBAR_ORDER = 50;

    /** Marker attribute this bundle puts on its own settings nav row. */
    const NAV_ATTR = 'data-dsh-token-stats-nav';

    /**
     * Backstop delay for re-checking the whole document for the settings nav row.
     *
     * The row is normally marked synchronously from the very mutation that
     * inserted it (see the observer in `apply`), which is what keeps the shell's
     * gear fallback from being painted at all. This timer only covers a row that
     * somehow arrives outside the subtree a mutation showed us, so it can afford
     * to be slow.
     */
    const NAV_SWEEP_MS = 400;

    /**
     * Bar-chart glyph for the settings nav row, as a percent-encoded SVG mask.
     *
     * Drawn to fill the 16x16 box to roughly the same extent as the shipped
     * outline icons, and painted with `background-color: currentColor` so it
     * follows the nav row's normal, hover and active colours for free.
     */
    const NAV_ICON_SVG =
      "%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none'"
      + " stroke='black' stroke-width='1.35' stroke-linecap='round' stroke-linejoin='round'%3E"
      + "%3Cpath d='M2 13.4h12'/%3E"
      + "%3Cpath d='M4.7 13.4V9.1'/%3E%3Cpath d='M8 13.4V4.6'/%3E%3Cpath d='M11.3 13.4V7.3'/%3E"
      + "%3C/svg%3E";

    /** Metric identifiers shared with the host payload's bucket order. */
const METRIC_INDEX = { input: 0, output: 1, cacheRead: 2, cacheWrite: 3 };

/**
 * How many days the folded efficiency detail lists.
 *
 * The daily window can be a year wide, and a table with three hundred rows is not a
 * detail anyone reads. The newest fortnight covers the question the table exists for —
 * "why is today's average odd?" — and the header says the list is a preview of the
 * window rather than a second scope.
 */
const EFF_DETAIL_DAYS = 14;

    /** Model keys the host reserves for folded slices. */
    const OTHER_KEY = '__other__';
    const UNKNOWN_KEY = '__unknown__';

    /** Everything the panel can say, in both locales. */
    const EN = {
      title: 'Usage',
      loading: 'Reading session logs…',
      refresh: 'Refresh',
      refreshing: 'Updating…',
      catchingUp: 'Still catching up…',
      notReverified: 'Not re-checked just now — the host was busy; using the last verified numbers.',
      updated: 'Updated',
      statLifetime: 'Lifetime tokens',
      statPeak: 'Peak day',
      statSessions: 'Sessions',
      statToday: 'Today',
      statWeek: 'Last 7 days',
      statDailyAvg: 'Daily average',
      statDailyAvgBasis: 'per active day',
      statCacheShare: 'Cache read share',
      statCacheShareBasis: 'of all tokens',
      metric: 'Metric',
      metricAll: 'Total',
      metricTotal: 'Input + output',
      metricInput: 'Input',
      metricOutput: 'Output',
      metricCacheRead: 'Cache read',
      metricCacheWrite: 'Cache write',
      scale: 'Scale',
      viewDaily: 'Daily',
      viewWeekly: 'Weekly',
      modelUsageTitle: 'Usage by model',
      granularityPrefix: 'Granularity',
      granularityDay: 'by day',
      granularityWeek: 'by week',
      granularityMonth: 'by month',
      granularityYear: 'by year',
      heatmapTitle: 'Daily usage',
      weeklyTitle: 'Weekly usage',
      donutTotal: 'Total',
      trendTitle: 'Trend',
      pieTitle: 'Share',
      range: 'Range',
      range7: '7 days',
      range30: '30 days',
      range90: '90 days',
      rangeYear: 'This year',
      rangeAll: 'All time',
      other: 'Other models',
      unknown: 'Unattributed',
      noData: 'No token usage recorded yet.',
      incomplete: 'sessions could not be read and were skipped',
      retained: 'retained after removal',
      olderUsage: 'Earlier period',
      periodLabel: 'Visible period',
      newerUsage: 'Later period',
      metricNote: 'Total = uncached input + output + cache read + cache write, matching the provider\u2019s own totalTokens. Input + output excludes cache reads, which on a warm session dominate by a wide margin.',
      metricNoteNoCacheWrite: 'Total = uncached input + output + cache read, matching the provider\u2019s own totalTokens. Input + output excludes cache reads, which on a warm session dominate by a wide margin. No cache-write usage is reported through this deployment, so that metric stays hidden.',
      dailyNote: 'Daily buckets use this machine\u2019s local timezone. Totals include sessions whose logs are no longer listed, so cleaning up history does not shrink them.',
      effAria: 'Efficiency for the period shown',
      effTitle: 'Efficiency',
      rangeToday: 'Today',
      effSteps: 'Steps per turn',
      effStepsBasis: 'average per turn',
      effTimeComposition: 'Time',
      effUsageComposition: 'Usage',
      effModelTime: 'model',
      effToolTime: 'tools',
      effCacheRead: 'cache read',
      effUncached: 'uncached input',
      effOutput: 'output',
      effCacheWrite: 'cache write',
      effGrowing: 'today is still growing',
      effOpenTurns: '{n} turn(s) running',
      effTodayRow: 'today',
      effPerTurnHintShort: 'total incl. cache',
      steps: 'steps',
      effPerTurn: 'Per turn',
      effPerTurnHint: 'Most of this is cache-read context: it measures how much context a turn carried, not how much new work it did.',
      effTurnTime: 'Turn time',
      effTurnTimeBasis: 'model + tool',
      effToolShare: 'Tool time',
      effToolShareBasis: 'of model + tool',
      effDetailTitle: 'Daily efficiency detail',
      effNoTurns: 'No completed turns in this period.',
      effNoTurnsToday: 'Nothing completed yet today.',
      effExcluded: '{n} day(s) could not be divided and are left out',
      effInFlight: 'includes a turn still running, so this day reads high',
      effCrossMidnight: 'A turn counts on the day it started; tokens count on the day the event landed.',
      effTurns: 'Turns',
      effTurnTimeCol: 'Turn time',
      effToolShareCol: 'Tool share',
      dayColumn: 'Day',
      effRunning: 'running',
      effDetailWindow: 'newest {n} days of this period',
      weekdays: ['M', 'T', 'W', 'T', 'F', 'S', 'S'],
      months: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
      tokens: 'tokens',
      // Largest-first so the first match wins; 1e3 is a unit here because the
      // request was explicit about 千 / 万 / 亿.
      units: [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']],
    };

    const ZH = {
      title: '用量统计',
      loading: '正在读取会话日志…',
      refresh: '刷新',
      refreshing: '更新中…',
      catchingUp: '仍在补齐…',
      notReverified: '本次未重新校验（宿主繁忙），显示的是上次校验过的数字。',
      updated: '更新于',
      statLifetime: '累计用量',
      statPeak: '单日峰值',
      statSessions: '会话数',
      statToday: '今日用量',
      statWeek: '近 7 天',
      statDailyAvg: '日均用量',
      statDailyAvgBasis: '按活跃天',
      statCacheShare: '缓存读占比',
      statCacheShareBasis: '占总量',
      metric: '计量口径',
      metricAll: '总量（含缓存）',
      metricTotal: '输入+输出',
      metricInput: '输入',
      metricOutput: '输出',
      metricCacheRead: '缓存读',
      metricCacheWrite: '缓存写',
      scale: '粒度',
      viewDaily: '每日',
      viewWeekly: '每周',
      modelUsageTitle: '分模型用量',
      granularityPrefix: '粒度',
      granularityDay: '按天',
      granularityWeek: '按周',
      granularityMonth: '按月',
      granularityYear: '按年',
      heatmapTitle: '每日用量',
      weeklyTitle: '每周用量',
      donutTotal: '合计',
      trendTitle: '趋势',
      pieTitle: '占比',
      range: '范围',
      range7: '近 7 天',
      range30: '近 30 天',
      range90: '近 90 天',
      rangeYear: '今年',
      rangeAll: '全部',
      other: '其他模型',
      unknown: '无归属',
      noData: '暂无用量记录。',
      incomplete: '个会话无法读取，已跳过',
      retained: '个已移除但保留计数',
      olderUsage: '更早一段',
      periodLabel: '显示的时间范围',
      newerUsage: '更晚一段',
      metricNote: '「总量（含缓存）」= 未缓存输入 + 输出 + 缓存读 + 缓存写，与提供方上报的 totalTokens 口径一致；「输入+输出」不含缓存读 —— 热会话里缓存读往往是它的几十倍。',
      metricNoteNoCacheWrite: '「总量」= 未缓存输入 + 输出 + 缓存读，与提供方上报的 totalTokens 口径一致；「输入+输出」不含缓存读 —— 热会话里缓存读往往是它的几十倍。本环境没有任何缓存写用量上报，因此该口径不显示。',
      dailyNote: '每日归属按本机本地时区切分。已从列表移除但日志仍在的会话继续计入，所以清理历史不会让累计数字变小。',
      effAria: '当前时段效率',
      effTitle: '效率',
      rangeToday: '今日',
      effSteps: '每轮步数',
      effStepsBasis: '平均每轮',
      effTimeComposition: '时间构成',
      effUsageComposition: '用量构成',
      effModelTime: '模型',
      effToolTime: '工具',
      effCacheRead: '缓存读',
      effUncached: '未缓存输入',
      effOutput: '输出',
      effCacheWrite: '缓存写',
      effGrowing: '当日数据仍在增长',
      effOpenTurns: '{n} 轮进行中',
      effTodayRow: '今日一行',
      effPerTurnHintShort: '总量（含缓存）',
      steps: '步',
      effPerTurn: '每轮用量',
      effPerTurnHint: '其中绝大部分是缓存读：它衡量一轮携带了多少上下文，而不是产生了多少新读写。',
      effTurnTime: '每轮耗时',
      effTurnTimeBasis: '模型+工具',
      effToolShare: '工具占比',
      effToolShareBasis: '占 模型+工具',
      effDetailTitle: '逐日效率明细',
      effNoTurns: '本段没有已完成的轮次。',
      effNoTurnsToday: '今天还没有已完成的轮次。',
      effExcluded: '已排除 {n} 天（无法相除）',
      effInFlight: '含进行中的轮次，本日数值偏高',
      effCrossMidnight: '轮次计入开始当天；token 计入事件当天。',
      effTurns: '轮次',
      effTurnTimeCol: '轮时长',
      effToolShareCol: '工具占比',
      dayColumn: '日期',
      effRunning: '进行中',
      effDetailWindow: '仅列出本段最近 {n} 天',
      weekdays: ['一', '二', '三', '四', '五', '六', '日'],
      months: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
      tokens: 'tokens',
      units: [[1e12, '万亿'], [1e8, '亿'], [1e4, '万'], [1e3, '千']],
    };

    /**
     * Stylesheet, assembled as an array so a unit test can assert single rules.
     * Every colour is a host alias token; every class carries the `dts-` prefix.
     */
    const CSS = [
      '.dts-root{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary);font:inherit}',
      '.dts-head{position:sticky;top:0;z-index:6;display:flex;align-items:center;gap:12px;padding:12px 0;background:var(--dsw-alias-bg-layer-2)}',
      '.dts-head-title{font-size:13px;line-height:20px;font-weight:600}',
      '.dts-head-right{margin-left:auto;display:flex;align-items:center;gap:8px}',
      // Standalone page opened from the left sidebar: the same panel as the
      // Settings section, in the host's 960px page column (Plugins /
      // Automations). It owns its scroll region; the top inset sits on the
      // column so the sticky header can pin flush while scrolling.
      '.dts-page{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}',
      '.dts-page-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}',
      '.dts-page-content{box-sizing:border-box;min-height:100%;max-width:calc(960px + 2 * clamp(24px, 4vw, 48px));margin:0 auto;padding:calc(28px + var(--dsh-frame-top-clearance, 0px)) clamp(24px, 4vw, 48px) 48px}',
      '.dts-page .dts-root{height:auto;min-height:100%}',
      '.dts-page .dts-head{background:var(--dsw-alias-bg-base);padding:12px 0}',
      '.dts-page .dts-head-title{font-size:20px;line-height:28px;font-weight:500}',
      '.dts-updated{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      // A quiet pulse instead of a spinner: the panel keeps showing the last
      // figures while the host rescans, so there is nothing to block on.
      '.dts-refreshing{display:inline-flex;align-items:center;gap:5px}',
      '.dts-refreshing::before{content:"";width:5px;height:5px;border-radius:50%;background-color:var(--dsw-static-blue-400);animation:dts-pulse 1.1s ease-in-out infinite}',
      '@keyframes dts-pulse{0%,100%{opacity:.2}50%{opacity:1}}',
      '.dts-body{display:flex;flex-direction:column;gap:10px;padding-bottom:24px}',
      '.dts-btn{font:inherit;font-size:12px;line-height:18px;height:28px;padding:0 12px;border-radius:14px;border:.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .16s,background .16s}',
      '.dts-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-btn[disabled]{opacity:.4;cursor:default}',
      '.dts-btn[disabled]:hover{background:transparent}',
      '.dts-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(148px,1fr));gap:12px}',
      // On the 960px main page the 148px minimum yields six 150px cards; the
      // seven-day range ("2026-12-11 → 2026-12-17", ~140px at 12px) then breaks
      // onto two lines. Give page cards a 200px minimum so auto-fit lays out
      // four columns there (4 + 2) and the range stays on one line; the
      // Settings dialog keeps its own grid (three 180px columns at its width,
      // where the range already fits).
      '.dts-page .dts-cards{grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}',
      '.dts-page .dts-card-sub{white-space:nowrap}',
      // Surfaces copied verbatim from the shell's own settings cards:
      // `.card{border:.5px solid var(--dsw-alias-border-l4);
      //        background:var(--dsw-alias-bg-layer-3);border-radius:16px}`
      // read out of dsh-client-ui-settings-plugins. A 12px radius, no outline, or
      // the module-platform surface each read as a different design next to the
      // shipped settings pages.
      '.dts-card{border:.5px solid var(--dsw-alias-border-l4);border-radius:16px;background:var(--dsw-alias-bg-layer-3);padding:14px 16px}',
      '.dts-card-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dts-card-value{font-size:20px;line-height:28px;font-variant-numeric:tabular-nums;margin-top:2px}',
      '.dts-card-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin-top:2px}',
      // The efficiency strip inside the daily card: three figures that explain the grid
      // above them, so they read as its summary rather than a fourth card of their own.
      '.dts-eff{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:12px}',
      '.dts-eff-cell{border-radius:12px;background:var(--dsw-alias-bg-layer-2);padding:10px 12px;min-width:0}',
      '.dts-eff-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dts-eff-value{font-size:16px;line-height:24px;font-variant-numeric:tabular-nums;margin-top:2px}',
      '.dts-eff-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dts-eff-details{margin-top:10px}',
      '.dts-eff-summary{display:flex;align-items:center;gap:6px;cursor:pointer;list-style:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dts-eff-summary::-webkit-details-marker{display:none}',
      '.dts-eff-summary::before{content:"\\25B8";font-size:10px;color:var(--dsw-alias-label-tertiary)}',
      '.dts-eff-details[open] .dts-eff-summary::before{content:"\\25BE"}',
      '.dts-eff-table{width:100%;border-collapse:collapse;font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;margin-top:8px}',
      '.dts-eff-table th{font-weight:400;text-align:left;color:var(--dsw-alias-label-tertiary);padding:4px 0;border-bottom:.5px solid var(--dsw-alias-border-l4)}',
      '.dts-eff-table td{padding:5px 0;border-bottom:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}',
      '.dts-eff-table tbody tr:last-child td{border-bottom:0}',
      // Scoped to the table so it wins over `.dts-eff-table th{text-align:left}`: a bare
      // `.dts-eff-num` (one class) lost to that (one class + one element), so every
      // numeric header sat at the left edge of its column while its numbers sat at the
      // right edge — same column box (measured left/right equal), opposite ends.
      '.dts-eff-table .dts-eff-num{text-align:right}',
      '.dts-eff-day{color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dts-eff-flag{font-size:10px;line-height:15px;padding:0 5px;border-radius:7px;margin-left:6px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary)}',
      // The efficiency card's own furniture: four framed figures and two composition
      // bars. The frames are the shell's card surface, so the section reads as part of
      // the same panel rather than a widget bolted on.
      '.dts-eff-boxes{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:12px;margin-top:12px}',
      '.dts-eff-box{padding:12px 14px}',
      '.dts-eff-box .dts-card-value{font-size:20px;line-height:28px}',
      '.dts-bar-block{margin-top:12px}',
      '.dts-bar{display:flex;align-items:center;gap:10px}',
      '.dts-bar-name{flex:none;width:56px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dts-bar-track{flex:1;display:flex;height:10px;border-radius:5px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}',
      '.dts-bar-track i{display:block;flex:none;height:100%}',
      '.dts-bar-legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:4px;padding-left:66px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dts-bar-legend i{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:5px}',
      // Fixed widths keep the header and the numbers in the same columns at any panel
      // width; auto layout let a long header name push its own numbers sideways.
      '.dts-eff-table{table-layout:fixed}',
      '.dts-eff-table col.dts-col-day{width:16%}',
      '.dts-eff-table col.dts-col-num{width:14%}',
      '.dts-eff-table col.dts-col-wide{width:28%}',
      '.dts-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dts-row-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);margin-right:2px}',
      '.dts-seg{display:inline-flex;border:.5px solid var(--dsw-alias-border-l3);border-radius:14px;overflow:hidden}',
      '.dts-seg-btn{font:inherit;font-size:12px;line-height:18px;height:28px;padding:0 12px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background .16s,color .16s}',
      '.dts-seg-btn:hover{color:var(--dsw-alias-label-secondary)}',
      '.dts-seg-btn[data-on="1"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dts-seg-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-border-l3)}',
      // Paging the day-scale views. The group echoes the segmented control's pill so
      // the two read as one control row, and the text between the arrows states which
      // stretch of history is on screen — without it, paging back would leave no way
      // to tell how far back you are.
      '.dts-pager{display:inline-flex;align-items:center;border:.5px solid var(--dsw-alias-border-l3);border-radius:14px;padding:2px}',
      '.dts-page-btn{font:inherit;font-size:14px;line-height:18px;width:24px;height:24px;padding:0;border:0;border-radius:12px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .16s,color .16s}',
      '.dts-page-btn:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dts-page-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-border-l3)}',
      // Dimmed rather than hidden: an arrow that vanishes would move the control under
      // the pointer and hide the very fact that history exists in that direction.
      '.dts-page-btn[disabled]{opacity:.32;cursor:default}',
      '.dts-page-range{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;padding:0 4px;white-space:nowrap}',
      '.dts-input{font:inherit;font-size:13px;line-height:20px;height:32px;padding:0 10px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);transition:border-color .16s,box-shadow .16s}',
      '.dts-input:focus-visible{outline:none;border-color:var(--dsw-alias-border-l3);box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-section{border:.5px solid var(--dsw-alias-border-l4);border-radius:16px;background:var(--dsw-alias-bg-layer-3);padding:14px 16px;display:flex;flex-direction:column;gap:14px}',
      '.dts-subsection{display:flex;flex-direction:column;gap:10px}',
      // The shell separates settings rows with a border-l2 hairline; the same
      // divider keeps the two model-scoped charts visibly distinct without a
      // second card.
      '.dts-subsection+.dts-subsection{border-top:.5px solid var(--dsw-alias-border-l2);padding-top:14px}',
      '.dts-section-title{font-size:13px;line-height:20px;font-weight:600}',
      '.dts-status{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);padding:8px 0}',
      '.dts-error{font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary);padding:8px 0}',
      '.dts-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin:0}',
      // The slot holds whichever day-scale view is selected. Its min-height is
      // set inline from viewSlotHeight(), so swapping the two views changes
      // nothing about the space they occupy.
      '.dts-viewslot{position:relative;width:100%}',
      '.dts-chart-wrap{position:relative;width:100%}',
      '.dts-chart{display:block;width:100%;overflow:visible}',
      // An instant tooltip, fixed to the viewport: SVG <title> is a native
      // browser tooltip with a ~1s delay that cannot be styled, and a tooltip
      // positioned inside the scroll container got clipped as soon as it reached
      // the panel edge, so it could not be read near the right border at all.
      '.dts-tip{position:fixed;z-index:40;pointer-events:none;transform:translate(-50%,calc(-100% - 10px));white-space:nowrap;padding:6px 8px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-size:12px;line-height:16px;box-shadow:0 2px 8px var(--dsw-alias-bg-mask-drop)}',
      '.dts-tip-head{color:var(--dsw-alias-label-secondary)}',
      '.dts-tip-row{display:flex;align-items:center;gap:6px}',
      '.dts-tip-value{margin-left:auto;font-variant-numeric:tabular-nums}',
      '.dts-axis{font-size:10px;fill:var(--dsw-alias-label-tertiary)}',
      '.dts-grid{stroke:var(--dsw-alias-border-l1);stroke-width:.5}',
      // A tick per labelled x, so every time-series chart shows the same
      // structure even where no data was recorded.
      '.dts-tick{stroke:var(--dsw-alias-border-l1);stroke-width:.5}',
      '.dts-dot-empty{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:1;opacity:.55}',
      '.dts-trend-bar,.dts-donut-slice,.dts-week-bar,.dts-dot,.dts-cell{transition:opacity .16s}',
      '.dts-trend-bar:hover,.dts-donut-slice:hover,.dts-week-bar:hover{opacity:.75}',
      '.dts-swatch{flex:none;width:8px;height:8px;border-radius:2px;background-color:currentColor}',
      '.dts-legend{display:flex;flex-direction:column;gap:6px;min-width:180px}',
      '.dts-legend-row{display:flex;align-items:center;gap:8px;font-size:12px;line-height:18px}',
      '.dts-legend-name{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dts-legend-value{margin-left:auto;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.dts-pie-wrap{display:flex;align-items:center;gap:20px;flex-wrap:wrap}',
      '.dts-donut-total{font-size:15px;line-height:20px;font-weight:600;fill:var(--dsw-alias-label-primary)}',
      '.dts-donut-total-label{font-size:10px;line-height:14px;fill:var(--dsw-alias-label-tertiary)}',
      '.dts-donut-slice{stroke:var(--dsw-alias-bg-layer-3);stroke-width:1.5;cursor:default}',
      '.dts-heat{display:flex;flex-direction:column;gap:4px}',
      // Both day-scale views are a fixed-width block: past the cell cap the
      // width stops growing with the card, so the block is centred in it. The
      // two views share this wrapper, which is also what keeps them aligned.
      '.dts-heat-center{display:flex;justify-content:center;width:100%}',
      '.dts-heat-months{display:flex;gap:3px;width:100%;font-size:10px;line-height:12px;color:var(--dsw-alias-label-tertiary)}',
      // The month row mirrors the grid exactly: one gutter column plus one cell
      // per week column, so labels cannot drift away from their columns.
      '.dts-heat-gutter,.dts-heat-weekdays{flex:none;width:16px;margin-right:2px}',
      '.dts-heat-month{flex:1 1 0;min-width:0;overflow:hidden;white-space:nowrap}',
      // Columns share the width evenly so the grid fills the card and the newest
      // day sits flush right; the cell size follows from that, which keeps a
      // 53-week window at roughly GitHub's own cell pitch.
      '.dts-heat-grid{display:flex;gap:3px;width:100%;align-items:stretch}',
      '.dts-heat-col{display:flex;flex-direction:column;gap:3px;flex:1 1 0;min-width:0}',
      // The weekday column divides the same height into the same 7 rows, so a
      // label lines up with its row at any cell size. Fixed-height labels were
      // the reason they drifted once the cells became square.
      '.dts-heat-weekdays{display:flex;flex-direction:column;gap:3px;font-size:10px;line-height:1;color:var(--dsw-alias-label-tertiary)}',
      '.dts-heat-weekdays span{flex:1 1 0;min-height:0;display:flex;align-items:center;justify-content:flex-end;padding-right:3px}',
      '.dts-heat-gutter{height:12px}',
      '.dts-cell{width:100%;aspect-ratio:1/1;box-sizing:border-box;border-radius:2px;background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2)}',
      // Days that have not happened yet keep their slot but are drawn as an
      // outline, so the grid reads as "calendar continues" rather than as
      // missing data.
      '.dts-cell[data-future="1"]{background:transparent;box-shadow:none;border:1px dashed var(--dsw-alias-border-l2);opacity:.75}',
      '.dts-cell:hover{opacity:.72}',
      // One hue family. Depth is an inline OKLab mix of this blue with the
      // cell surface (see heatColor); the rule is the fallback for engines
      // without color-mix().
      '.dts-cell-on{background:var(--dsw-static-blue-500);box-shadow:none}',
      // Categorical chart palette. These must NOT be the semantic alias tokens:
      // --dsw-alias-brand-primary resolves to a near-black neutral in the light
      // theme and a near-white one in the dark theme, so a chart built on it
      // reads as black-and-white. The shell also publishes fixed `--dsw-static-*`
      // ramps, which are stable across both themes and are what a data series
      // needs. The 400-level steps are used first because the 500s read as
      // over-saturated against the shell's own muted surfaces.
      '.dts-c0{fill:var(--dsw-static-blue-400);color:var(--dsw-static-blue-400)}',
      '.dts-c1{fill:var(--dsw-static-amber-400);color:var(--dsw-static-amber-400)}',
      '.dts-c2{fill:var(--dsw-static-green-400);color:var(--dsw-static-green-400)}',
      '.dts-c3{fill:var(--dsw-static-red-400);color:var(--dsw-static-red-400)}',
      '.dts-c4{fill:var(--dsw-static-deepseek-450);color:var(--dsw-static-deepseek-450)}',
      '.dts-c5{fill:var(--dsw-static-blue-300);color:var(--dsw-static-blue-300)}',
      '.dts-c6{fill:var(--dsw-static-amber-500);color:var(--dsw-static-amber-500)}',
      '.dts-c7{fill:var(--dsw-static-green-500);color:var(--dsw-static-green-500)}',
      '.dts-c8{fill:var(--dsw-static-neutral-400);color:var(--dsw-static-neutral-400)}',
      '.dts-donut-shadow-node{flood-color:var(--dsw-static-neutral-1000);flood-opacity:.16}',
      '.dts-line{fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}',
      '.dts-dot{stroke:var(--dsw-alias-bg-layer-3);stroke-width:1;fill:currentColor}',
      // Legacy fallback only, for a shell whose nav row still has no icon seat: hide
      // that shell's default glyph and paint ours in its place. The `:not()` keeps this
      // away from the glyph registered through `settings.section.icon`, which is a real
      // SVG the shell positions itself.
      'button[' + NAV_ATTR + '] > svg:not([data-dts-nav-icon]){display:none}',
      'button[' + NAV_ATTR + ']::before{content:"";flex:none;width:16px;height:16px;background-color:currentColor;'
        + "-webkit-mask:url(\"data:image/svg+xml;utf8," + NAV_ICON_SVG + "\") center/contain no-repeat;"
        + "mask:url(\"data:image/svg+xml;utf8," + NAV_ICON_SVG + "\") center/contain no-repeat}",
    ].join('');

    /**
     * Legacy: mark a settings nav row when it is this plugin's.
     *
     * Kept only for a shell without the `settings.section.icon` seat. On a shell that
     * has one, the row's first child is the icon *span* rather than a bare `<svg>`, so
     * this never matches — and when it does match, the shell has already drawn a glyph
     * of its own that needs replacing. The `data-dts-nav-icon` guard below means a
     * shell-rendered icon is never hidden by this path.
     *
     * The old `settings.section` contract carried only id, order and label, and the
     * shell chose the glyph from a hardcoded if-chain over section ids whose fallback
     * is the settings gear, so a third-party section could not be handed its own glyph
     * any other way. The rendered row carries no attribute naming its section either,
     * so the only reliable match is the label text, in both spellings so a locale
     * change cannot drop the mark.
     *
     * @param button - candidate element.
     * @returns the button when this call marked it, otherwise null.
     */
    function markNavButton(button) {
      if (button.hasAttribute(NAV_ATTR)) return null;
      if (typeof button.querySelector === 'function' && button.querySelector('[data-dts-nav-icon]') !== null) return null;
      const first = button.firstElementChild;
      if (first === null || first === undefined) return null;
      if (String(first.tagName).toLowerCase() !== 'svg') return null;
      const label = String(button.textContent || '').trim();
      if (label !== EN.title && label !== ZH.title) return null;
      button.setAttribute(NAV_ATTR, '');
      return button;
    }

    /**
     * Nearest enclosing `<button>`, for a label written into a mounted row.
     * @param node - the node that was inserted.
     * @returns the owning button, or null.
     */
    function enclosingButton(node) {
      let parent = node.parentNode;
      while (parent !== null && parent !== undefined && parent.nodeType === 1) {
        if (String(parent.tagName).toLowerCase() === 'button') return parent;
        parent = parent.parentNode;
      }
      return null;
    }

    /**
     * Mark this plugin's nav row anywhere inside `root`.
     * @param root - a Document or Element to search.
     * @returns the first button marked by this call, otherwise null.
     */
    function markNavRowIn(root) {
      let first = null;
      if (root.nodeType === 1 && String(root.tagName).toLowerCase() === 'button') {
        first = markNavButton(root);
      }
      if (typeof root.querySelectorAll !== 'function') return first;
      for (const button of root.querySelectorAll('button')) {
        const hit = markNavButton(button);
        if (hit !== null && first === null) first = hit;
      }
      return first;
    }

    /** Two-digit zero padding. */
    function pad2(value) {
      return value < 10 ? '0' + value : String(value);
    }

    /** `YYYY-MM-DD` for a Date, in local time. */
    function dayKeyOf(date) {
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }

    /** Local-midnight Date for a `YYYY-MM-DD` key. */
    function parseDay(key) {
      const parts = String(key).split('-');
      return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    }

    /** Every `YYYY-MM-DD` from `from` through `to`, inclusive. */
    function eachDay(from, to) {
      const out = [];
      const cursor = parseDay(from);
      const end = parseDay(to);
      // A malformed or inverted range must not spin: bound the walk.
      for (let guard = 0; guard < 4000 && cursor <= end; guard += 1) {
        out.push(dayKeyOf(cursor));
        cursor.setDate(cursor.getDate() + 1);
      }
      return out;
    }

    /** Monday-based day index (0 = Monday) for a Date. */
    function mondayIndex(date) {
      return (date.getDay() + 6) % 7;
    }

    /** Add days to a Date, returning a new Date at local midnight. */
    function addDays(date, days) {
      const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
      next.setDate(next.getDate() + days);
      return next;
    }

    /**
     * Whole days from one day key to another.
     *
     * Computed on a UTC-normalized calendar, so a daylight-saving change between the
     * two dates cannot produce a fractional day and shift a page boundary by one.
     *
     * @param fromKey - the earlier `YYYY-MM-DD`.
     * @param toKey - the later `YYYY-MM-DD` (may be earlier; the result is negative).
     * @returns the signed day count.
     */
    function dayDiff(fromKey, toKey) {
      const from = parseDay(fromKey);
      const to = parseDay(toKey);
      return Math.round(
        (Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
          - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86400000,
      );
    }

    /** Selected metric's token count for a four-bucket array. */
    function metricOf(buckets, metric) {
      if (metric === 'all') return buckets[0] + buckets[1] + buckets[2] + buckets[3];
      if (metric === 'total') return buckets[0] + buckets[1];
      const index = METRIC_INDEX[metric];
      return index === undefined ? buckets[0] + buckets[1] : buckets[index];
    }

    /**
     * Unit-scaled token count in the active locale: 1.23亿 / 4,567万 / 8.9千
     * for Chinese, 1.2B / 3.4M / 5.6K for English.
     *
     * The unit table lives in the dictionary, so a locale that has no unit
     * convention simply falls through to a plain grouped number.
     *
     * @param value - token count.
     * @param t - translate function, whose dictionary carries `units`.
     * @returns the scaled string.
     */
    function formatUnits(value, t) {
      const n = Math.round(Number(value) || 0);
      const table = t('units');
      if (Array.isArray(table)) {
        for (const entry of table) {
          const scale = entry[0];
          if (n >= scale) {
            const scaled = n / scale;
            const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
            return String(Number(scaled.toFixed(digits))) + entry[1];
          }
        }
      }
      return formatFull(n);
    }

    /** Unit form plus the exact count, for tooltips. */
    function formatUnitsExact(value, t) {
      const n = Math.round(Number(value) || 0);
      const units = formatUnits(n, t);
      return units === formatFull(n) ? units : units + '\uff08' + formatFull(n) + '\uff09';
    }

    /** Full token count with thousands separators. */
    function formatFull(value) {
      return Math.round(Number(value) || 0).toLocaleString();
    }

    /**
     * A duration as a person reads it: seconds, minutes, hours.
     *
     * Turns here run for tens of minutes (the median measured on this machine was 37
     * minutes), so a single unit would either be unreadable ("2259s") or lose the
     * detail that matters on a quick one ("0m"). The thresholds are chosen so the
     * number stays under three digits.
     */
    function formatDuration(ms) {
      const value = Number(ms);
      if (!Number.isFinite(value) || value < 0) return '\u2014';
      const seconds = Math.round(value / 1000);
      if (seconds < 90) return seconds + 's';
      const minutes = Math.round(value / 60000);
      if (minutes < 90) return minutes + 'm';
      const hours = value / 3600000;
      return (hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))) + 'h';
    }

    /**
     * Efficiency for one window, from the per-day counters.
     *
     * Every figure is derived from the same set of days, and a day is only used when it
     * has at least one completed turn: dividing a day's tokens by zero turns would be
     * inventing a number, and averaging it in would quietly move the whole window. Days
     * that had usage but cannot be divided are counted and reported instead of hidden.
     *
     * @param model - the prepared payload.
     * @param days - the window's day keys, oldest first.
     * @param metric - the selected token caliber.
     * @returns `{ turns, tokens, perTurn, turnMs, share, open, counted, excluded }`, with
     *   `null` for any figure that cannot be derived.
     */
    function summarizeEfficiency(model, days, metric) {
      let tokens = 0;
      let turns = 0;
      let steps = 0;
      let toolMs = 0;
      let llmMs = 0;
      let open = 0;
      let counted = 0;
      let excluded = 0;
      const buckets = [0, 0, 0, 0];
      for (const day of days) {
        const stats = model.stats.get(day);
        const value = dayValue(model.byDay.get(day), metric);
        if (stats === undefined || stats.turns <= 0) {
          // Nothing to divide. A silent day is just empty; a day with usage but no
          // completed turn is a real gap and is reported.
          if (value > 0) excluded += 1;
          continue;
        }
        counted += 1;
        turns += stats.turns;
        steps += stats.steps;
        toolMs += stats.toolMs;
        llmMs += stats.llmMs;
        open += stats.open;
        tokens += value;
        // The composition is measured over the same days the ratios use: a day that
        // cannot be divided must not tilt the mix either.
        const entry = model.byDay.get(day);
        if (entry !== undefined && Array.isArray(entry.b)) {
          for (let i = 0; i < 4; i += 1) buckets[i] += Number(entry.b[i]) || 0;
        }
      }
      const busy = toolMs + llmMs;
      return {
        turns,
        tokens,
        counted,
        excluded,
        open,
        toolMs,
        llmMs,
        steps,
        buckets,
        perTurn: turns > 0 ? tokens / turns : null,
        turnMs: turns > 0 ? busy / turns : null,
        share: busy > 0 ? (toolMs / busy) * 100 : null,
        stepsPerTurn: turns > 0 ? steps / turns : 0,
      };
    }

    /** Class name for the colour of one model index. */
    function colorClass(index) {
      return 'dts-c' + Math.max(0, Math.min(8, index));
    }

    /** Localized label for one model slice. */
    function modelLabel(model, t) {
      if (model === undefined || model === null) return t('unknown');
      if (model.key === OTHER_KEY) return t('other');
      if (model.key === UNKNOWN_KEY) return t('unknown');
      return model.name && model.name.length > 0 ? model.name : model.key;
    }

    /**
     * Prepare the payload for rendering: index every day and rank the models.
     * @param payload - the host payload.
     * @returns lookup tables, or null when there is nothing to draw.
     */
    function prepare(payload) {
      const models = Array.isArray(payload.models) ? payload.models : [];
      const days = Array.isArray(payload.days) ? payload.days : [];
      const byDay = new Map();
      // Per-day efficiency counters, absent for a day the host could not divide (a
      // session whose split came from the platform total alone).
      const stats = new Map();
      for (const day of days) {
        const slots = new Map();
        for (const entry of day.m) slots.set(entry[0], [entry[1], entry[2], entry[3], entry[4]]);
        byDay.set(day.d, { b: day.b, m: slots });
        if (day.s !== undefined && day.s !== null && typeof day.s === 'object') stats.set(day.d, day.s);
      }
      let lifetime = 0;
      let activeDays = 0;
      for (const day of days) {
        const value = day.b[0] + day.b[1];
        lifetime += value;
        if (value > 0) activeDays += 1;
      }
      return { models, days, byDay, stats, lifetime, activeDays, first: payload.range ? payload.range.first : null, last: payload.range ? payload.range.last : null };
    }

    /** Total for one day entry under the selected metric. */
    function dayValue(entry, metric) {
      return entry === undefined ? 0 : metricOf(entry.b, metric);
    }

    /** Total for one model slice inside one day entry. */
    function dayModelValue(entry, index, metric) {
      if (entry === undefined) return 0;
      const buckets = entry.m.get(index);
      return buckets === undefined ? 0 : metricOf(buckets, metric);
    }

    /** Peak day across all recorded days for the selected metric. */
    function peakDay(model, metric) {
      let best = null;
      for (const day of model.days) {
        const value = dayValue(model.byDay.get(day.d), metric);
        if (best === null || value > best.value) best = { day: day.d, value };
      }
      return best;
    }

    /** Sum one metric across a day list for a model index (-1 = all models). */
    function sumDays(model, dayKeys, metric, index) {
      let total = 0;
      for (const key of dayKeys) {
        const entry = model.byDay.get(key);
        if (entry === undefined) continue;
        total += index === undefined || index < 0 ? dayValue(entry, metric) : dayModelValue(entry, index, metric);
      }
      return total;
    }

    /**
     * How colour depth follows a day's usage.
     *
     * A floorless power law, `(value / max) ** 0.35`, anchored on the busiest
     * day in view. The previous curve was `0.15 + 0.85 * ratio ** 0.45`: its
     * 0.15 floor gave even a tiny day a clearly visible tint (525k against a
     * 914M peak sat at 18% opacity) and packed ordinary days together. A
     * soft-log `asinh` toe fixed the low end but flattened the busy range —
     * 100M landed at 67.5% of the ramp and 520M at 91.7%, leaving only the
     * last 8.3% for the 5.2x from 520M to the peak. Dropping the floor from
     * the power law and using 0.35 keeps the low end pale (525k is 7.3%) while
     * the busy end spans as wide a range as the old curve (100M 46.1%, 250M
     * 63.5%, 520M 82.1%): more distinguishable levels where the usage is
     * high, and a faint wash where it is low. One consequence is inherent to
     * any window-relative scale: an extreme outlier pushes the other days
     * toward the background.
     */
    const INTENSITY_EXPONENT = 0.35;

    /**
     * Colour depth for one day's usage.
     * @param value - the day's usage under the selected metric.
     * @param highest - the largest day in view (the ramp's anchor).
     * @returns a depth in `[0, 1]`; 0 means no usage.
     */
    function intensityOf(value, highest) {
      if (!(value > 0)) return 0;
      if (!(highest > 0)) return 0;
      return Math.pow(Math.min(1, value / highest), INTENSITY_EXPONENT);
    }

    /**
     * Paint for one day's cell.
     *
     * Mixing in OKLab keeps lightness steps perceptually even between the cell
     * surface (`--dsw-alias-bg-layer-2`, which follows the theme) and the deep
     * end (`--dsw-static-blue-500`), instead of stacking alpha on one blue.
     * The browser resolves both tokens, so light and dark themes each mix from
     * their own surface.
     * @param depth - `intensityOf` result in (0, 1].
     * @returns a CSS colour value.
     */
    function heatColor(depth) {
      const percent = (Math.max(0, Math.min(1, depth)) * 100).toFixed(2);
      return 'color-mix(in oklab, var(--dsw-static-blue-500) ' + percent + '%, var(--dsw-alias-bg-layer-2))';
    }

    /**
     * Read one row-config field from either config face.
     *
     * Current hosts hand the browser half a synced Config: every field is a
     * `{ get() }` reference reading the live value (the Host declares it
     * `.volatile()`). Older hosts and the test harness hand plain values.
     * @param options - the second argument of `apply`.
     * @param key - field name.
     * @returns the current value, or undefined when absent.
     */
    function configValue(options, key) {
      if (options === undefined || options === null) return undefined;
      const value = options[key];
      if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        try { return value.get(); } catch (e) { return undefined; }
      }
      return value;
    }

    /** SVG polyline/area path from a list of `[x, y]` points. */
    function linePath(points) {
      if (points.length === 0) return '';
      let d = 'M ' + points[0][0].toFixed(2) + ' ' + points[0][1].toFixed(2);
      for (let i = 1; i < points.length; i += 1) d += ' L ' + points[i][0].toFixed(2) + ' ' + points[i][1].toFixed(2);
      return d;
    }

    /**
     * Smooth path through `points` (Catmull-Rom control points as cubic beziers).
     *
     * The vertical control offsets are clamped into each segment, so the curve is
     * smooth without overshooting its own data — an unclamped spline can dip
     * below a value it interpolates, which on a monotone cumulative curve would
     * draw usage that never happened.
     *
     * @param points - `[x, y]` pairs in order.
     * @returns an SVG path string.
     */
    function smoothPath(points) {
      if (points.length < 3) return linePath(points);
      const tension = 0.2;
      let d = 'M ' + points[0][0].toFixed(2) + ' ' + points[0][1].toFixed(2);
      for (let i = 0; i < points.length - 1; i += 1) {
        const previous = points[i - 1] === undefined ? points[i] : points[i - 1];
        const from = points[i];
        const to = points[i + 1];
        const next = points[i + 2] === undefined ? to : points[i + 2];
        const low = Math.min(from[1], to[1]);
        const high = Math.max(from[1], to[1]);
        const clamp = (value) => Math.min(Math.max(value, low), high);
        const c1x = from[0] + (to[0] - previous[0]) * tension;
        const c1y = clamp(from[1] + (to[1] - previous[1]) * tension);
        const c2x = to[0] - (next[0] - from[0]) * tension;
        const c2y = clamp(to[1] - (next[1] - from[1]) * tension);
        d += ' C ' + c1x.toFixed(2) + ' ' + c1y.toFixed(2) + ' ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2)
          + ' ' + to[0].toFixed(2) + ' ' + to[1].toFixed(2);
      }
      return d;
    }

    /**
     * Resolve a range preset into concrete day keys.
     *
     * Presets are anchored on today rather than on the last recorded day, so
     * "7 days" means the last seven calendar days even when nothing ran today.
     * @param preset - `today` | `7` | `30` | `90` | `year` | `all`.
     * @param model - prepared payload.
     * @returns `{ from, to }` day keys.
     */
    function presetRange(preset, model) {
      const today = new Date();
      const todayKey = dayKeyOf(today);
      if (preset === 'today') return { from: todayKey, to: todayKey };
      if (preset === 'all') {
        return { from: model.first === null ? todayKey : model.first, to: model.last === null ? todayKey : model.last };
      }
      if (preset === 'year') return { from: today.getFullYear() + '-01-01', to: todayKey };
      const days = preset === '7' ? 7 : preset === '90' ? 90 : 30;
      return { from: dayKeyOf(addDays(today, -(days - 1))), to: todayKey };
    }

    /**
     * One segmented control.
     * @param props - `label`, `options` (`{value,label}`), `value`, `onChange`.
     * @returns the control element.
     */
    function Segmented(props) {
      return h('div', { className: 'dts-row' },
        props.label === undefined ? null : h('span', { className: 'dts-row-label' }, props.label),
        h('div', { className: 'dts-seg', role: 'group' },
          props.options.map((option) => h('button', {
            key: option.value,
            type: 'button',
            className: 'dts-seg-btn',
            'data-on': option.value === props.value ? '1' : '0',
            'aria-pressed': option.value === props.value,
            onClick: () => props.onChange(option.value),
          }, option.label))));
    }

    /** One statistic card. */
    function Card(props) {
      return h('div', { className: 'dts-card' },
        h('div', { className: 'dts-card-label' }, props.label),
        h('div', { className: 'dts-card-value', title: props.title }, props.value),
        props.sub === undefined ? null : h('div', { className: 'dts-card-sub' }, props.sub));
    }

    /**
     * The glyph for this section's row in the settings sidebar.
     *
     * Registered through the shell's own `settings.section.icon` seat, which is the
     * supported way for a third-party section to carry a glyph: the shell renders the
     * button and label itself and substitutes whatever is registered under a matching
     * id, falling back to the settings gear when nothing matches (which is why the row
     * used to show a gear).
     *
     * `size` and `active` come from the shell. The drawing is a bar chart — the shape
     * of the thing this plugin reports — as an outline at `stroke-width: 1.4` on a
     * 16-unit grid. The geometry is measured, not guessed: the shipped nav glyphs it
     * sits beside ink a 12.44 × 12.12 box starting at (1.79, 2.09) in the same units,
     * so this one spans x 1.7–14.3 and y 2.2–14.1 to weigh the same in the column.
     * Colour is `currentColor` throughout, so the row's normal, hover and selected
     * colours apply without the icon knowing about them.
     *
     * @param props - `{ size, active }` from the settings navigation row.
     * @returns an inline SVG.
     */
    function SectionIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16;
      return h('svg', {
        // Marks the element as ours, so the legacy fallback below can tell the
        // shell-rendered glyph from the shell's default one and leave it alone.
        'data-dts-nav-icon': '',
        xmlns: 'http://www.w3.org/2000/svg',
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      // Baseline plus three bars of unequal height: readable as "usage over time" at
      // 16px, where a contribution grid would collapse into indistinguishable dots.
      h('path', { d: 'M1.8 14.2h12.4' }),
      h('path', { d: 'M4.9 14.2V9.6' }),
      h('path', { d: 'M8 14.2V2.1' }),
      h('path', { d: 'M11.1 14.2V6.8' }));
    }

    /**
     * Instant hover tooltip state for one chart.
     *
     * SVG `<title>` produces a native tooltip with a browser-imposed delay that
     * cannot be shortened or styled, which is why hovering felt sluggish; this
     * renders an owned element at the cursor's column instead.
     *
     * @returns the wrapper ref, the current tip, and the handlers.
     */
    function useTip() {
      const wrap = React.useRef(null);
      const [tip, setTip] = React.useState(null);
      const show = (event, lines) => {
        const target = event.currentTarget.getBoundingClientRect();
        const viewport = typeof window === 'undefined' ? 1280 : window.innerWidth;
        const margin = 100;
        setTip({
          x: Math.min(Math.max(target.left + target.width / 2, margin), Math.max(margin, viewport - margin)),
          y: target.top,
          below: target.top < 72,
          lines,
        });
      };
      const hide = () => setTip(null);
      return { wrap, tip, show, hide };
    }

    /**
     * The last width the day-scale slot reported.
     *
     * It lives at module scope so a remount — the settings dialog unmounts the
     * panel on close — starts from the width the last mount measured instead of
     * re-deriving the whole grid from the 820px fallback.
     */
    let lastMeasuredWidth = 0;

    /**
     * Turn one measured element into the slot width.
     *
     * A width of 0 means the element is not laid out yet (a hidden dialog, or a
     * commit that has not been painted); it must never overwrite a good value,
     * or the grid would snap back to the fallback on every reopen.
     *
     * @param element - the slot element, or null when it detached.
     * @param apply - setter for the measured width.
     */
    function measureWidth(element, apply) {
      if (element === null || element === undefined) return;
      if (typeof element.getBoundingClientRect !== 'function') return;
      const rect = element.getBoundingClientRect();
      const next = rect !== undefined && rect !== null && rect.width > 0 ? rect.width : 0;
      if (next <= 0) return;
      lastMeasuredWidth = next;
      // A sub-pixel change is not worth a render: React bails out when the
      // updater returns the value it already holds.
      apply((prev) => (Math.abs(prev - next) < 0.5 ? prev : next));
    }

    /**
     * Render one tooltip. A plain string is a heading; a `[index, label, value]`
     * triple becomes a swatch row.
     * @param tip - the current tooltip state.
     * @returns the tooltip element, or null.
     */
    function renderTip(tip) {
      if (tip === null) return null;
      return h('div', {
        className: 'dts-tip',
        style: {
          left: tip.x + 'px',
          top: tip.y + 'px',
          // Flip below the cursor when there is no room above it.
          transform: tip.below === true ? 'translate(-50%,10px)' : undefined,
        },
      },
      tip.lines.map((line, i) => (Array.isArray(line)
        ? h('div', { key: i, className: 'dts-tip-row' },
          h('span', { className: 'dts-swatch ' + colorClass(line[0]) }),
          h('span', {}, line[1]),
          h('span', { className: 'dts-tip-value' }, line[2]))
        : h('div', { key: i, className: 'dts-tip-head' }, line))));
    }

    /** Wrap a chart body with its tooltip overlay. */
    function chartShell(tip, body, label) {
      return h('div', { className: 'dts-chart-wrap', ref: tip.wrap, onMouseLeave: tip.hide },
        body,
        renderTip(tip.tip));
    }

    /**
     * Geometry of the day-scale block, in CSS pixels.
     *
     * These are the numbers the stylesheet's heat grid also declares — a 16px
     * weekday column plus a 2px margin, a 3px gap between and inside columns —
     * so the block the two views are laid out in can be computed in JavaScript
     * and reserved before either of them renders.
     */
    const CELL_GAP = 3;
    const GUTTER = 18;
    /** Rows in the daily grid, and the month-label strip above them. */
    const HEAT_ROWS = 7;
    const HEAT_HEADER = 16;
    /**
     * The week window shown before a width has been measured, and the fallback
     * for callers with no measurement yet. A measured card takes as many whole
     * weeks as fit instead (see {@link heatmapWeeks}).
     */
    const DEFAULT_WEEKS = 18;
    /** Fewest week columns kept for an extremely narrow card. */
    const MIN_WEEKS = 6;
    /**
     * Edge of one day's square. Fixed rather than derived from the width, for
     * the same reason as the window; a card narrower than the resulting block
     * shrinks the cell just enough to fit.
     */
    const CELL_TARGET = 26;
    /**
     * Hard floor for the cell, so a card narrower than the fixed block still
     * holds the whole grid instead of overflowing it. Below this the squares are
     * a smear, which is the honest outcome for a card that narrow.
     */
    const CELL_MIN = 6;
    /** Side inset of a weekly bar inside its column, so bars stay distinct. */
    const BAR_INSET = 6;

    /**
     * Column count for the day-scale views at a measured width.
     *
     * Fill the slot with as many whole weeks as the fixed 26px cells and 3px
     * gaps allow: the wide sidebar page gets more weeks, a narrower dialog
     * fewer, while the cell size and the grid styling stay unchanged. Before a
     * width is measured (0) the former eighteen-week window is kept, so the
     * pre-measure frame and the pager agree. `MIN_WEEKS` keeps a tiny card a
     * readable calendar rather than an empty strip.
     * @param availableWidth - measured slot width in CSS pixels, 0 when unknown.
     * @returns the number of week columns.
     */
    function heatmapWeeks(availableWidth) {
      if (!(availableWidth > 0)) return DEFAULT_WEEKS;
      return Math.max(MIN_WEEKS, Math.floor((availableWidth - GUTTER) / (CELL_TARGET + CELL_GAP)));
    }

    /**
     * The geometry both day-scale views are built from.
     *
     * One block, shared by the grid and the bars: the same weeks, column pitch,
     * width and height, so the two views are the same object seen two ways and
     * switching between them moves nothing — and, because both place column i at
     * the same x, a week sits exactly under its seven days. The week count
     * follows the measured width (see {@link heatmapWeeks}) while the cell keeps
     * its 26px target, so a wider card gains columns and a narrower one loses
     * them; only a card below the minimum window shrinks the cell. The
     * stylesheet's heat grid is `gutter | column × weeks` with a 3px gap between
     * every pair, which is what the formula below mirrors.
     *
     * @param availableWidth - measured slot width in CSS pixels, 0 when unknown.
     * @returns `{ weeks, cell, pitch, barWidth, gutter, gap, gridWidth, height }`.
     */
    function gridGeometry(availableWidth) {
      const width = availableWidth > 0 ? availableWidth : 820;
      const weeks = heatmapWeeks(availableWidth);
      const fits = (width - GUTTER - CELL_GAP * weeks) / weeks;
      const cell = Math.max(CELL_MIN, Math.min(CELL_TARGET, fits));
      const gridWidth = GUTTER + CELL_GAP * weeks + weeks * cell;
      return {
        weeks,
        cell,
        pitch: cell + CELL_GAP,
        // Bars keep a gap of their own inside the column, so a week with usage
        // reads as a bar instead of a solid band of colour.
        barWidth: Math.max(3, cell - BAR_INSET),
        gutter: GUTTER,
        gap: CELL_GAP,
        gridWidth,
        // Month labels plus the grid: the block the weekly chart also occupies.
        height: HEAT_HEADER + HEAT_ROWS * cell + CELL_GAP * (HEAT_ROWS - 1),
      };
    }

    /**
     * Height reserved for the day-scale view slot.
     *
     * Both views are built from {@link gridGeometry}, so they are already the
     * same height; the slot states it as a minimum anyway, which is what keeps a
     * resize or a locale change from moving the sections below it.
     *
     * @param availableWidth - measured slot width in CSS pixels.
     * @returns the reserved height in CSS pixels.
     */
    function viewSlotHeight(availableWidth) {
      return Math.round(gridGeometry(availableWidth).height);
    }

    /**
     * Which windows of history hold usage, for the day-scale views' pager.
     *
     * The grid shows one window at a time, sized to the current measured width
     * (see {@link heatmapWeeks}). Anything older than that window is unreachable,
     * so the window can be moved: pages are numbered backwards from the newest
     * one, page 0 ending today and page `n` covering the same number of weeks
     * immediately before page `n - 1`.
     *
     * Only pages that actually contain a day with usage are listed. That is what makes
     * an arrow unavailable exactly when there is nothing to see in that direction —
     * a page that would be entirely empty is never offered, so paging can never land
     * the user on a blank grid.
     *
     * @param model - the prepared payload.
     * @param metric - the selected metric; a day with none of it under this metric does
     *   not justify a page.
     * @param weeks - week columns in one window; callers with a measured slot pass
     *   `heatmapWeeks(viewWidth)`. Defaults to the unmeasured window.
     * @returns `{ start, pageDays, pages }` — page 0's first day, the span of one page
     *   in days, and the ascending page numbers that hold usage.
     */
    function pagerFor(model, metric, weeks = heatmapWeeks()) {
      const pageDays = weeks * 7;
      const today = new Date();
      // Page 0's first day is the same grid start both views already use, so adding
      // the pager does not move the window the rest of the panel was built around.
      const start = addDays(today, -mondayIndex(today) - 7 * (weeks - 1));
      const startKey = dayKeyOf(start);
      const found = new Set();
      for (const [key, entry] of model.byDay) {
        if (dayValue(entry, metric) <= 0) continue;
        const back = dayDiff(startKey, key);
        found.add(back >= 0 ? 0 : Math.ceil(-back / pageDays));
      }
      const pages = [...found].sort((left, right) => left - right);
      // With no usage at all there is still exactly one window to draw; listing page 0
      // keeps the grid on screen instead of making the caller special-case emptiness.
      return { start, pageDays, pages: pages.length === 0 ? [0] : pages };
    }

    /**
     * The efficiency card: its own section, its own range.
     *
     * A section rather than a strip inside the daily card, for three reasons: it answers a
     * different question ("how much work per turn, and where did the wall time go?"), it
     * needs a range of its own — a single day is a first-class choice — and the whole block
     * can be dropped (`showEfficiency: false`) without touching the other two.
     *
     * Every figure comes from the host's per-day counters and the selected caliber, over
     * exactly the days the range names. There is deliberately no period-over-period badge:
     * on this corpus a window holds five to seventeen turns, so a percentage change would
     * mostly measure which day a long task landed on, and a number that cannot be trusted
     * is worse than no number.
     */
    function EfficiencySection(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const preset = props.preset === undefined ? '7' : props.preset;
      const onPreset = typeof props.onPreset === 'function' ? props.onPreset : () => {};
      const range = presetRange(preset, model);
      const days = eachDay(range.from, range.to);
      const total = summarizeEfficiency(model, days, metric);
      const todayKey = dayKeyOf(new Date());
      const includesToday = range.to >= todayKey;

      const box = (label, value, sub) => h('div', { className: 'dts-card dts-eff-box' },
        h('div', { className: 'dts-card-label' }, label),
        h('div', { className: 'dts-card-value' }, value),
        h('div', { className: 'dts-card-sub' }, sub));

      const bar = (name, segments, legend) => h('div', { className: 'dts-bar-block' },
        h('div', { className: 'dts-bar' },
          h('span', { className: 'dts-bar-name' }, name),
          h('span', { className: 'dts-bar-track' },
            segments.map((segment) => h('i', { style: { width: segment.width + '%', backgroundColor: segment.color } })))),
        h('div', { className: 'dts-bar-legend' },
          legend.map((entry) => h('span', null,
            h('i', { style: { backgroundColor: entry.color } }),
            entry.label))));

      const busy = total.toolMs + total.llmMs;
      const totalTokens = total.buckets[0] + total.buckets[1] + total.buckets[2] + total.buckets[3];
      const pct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
      const percent = (value) => value.toFixed(1) + '%';

      const notices = [];
      if (total.open > 0) notices.push(t('effOpenTurns').replace('{n}', formatFull(total.open)));
      // "Still growing" only means something once today has moved at all: on a day with
      // nothing recorded yet, saying it is growing would describe a number that is not
      // there. A day that has tokens but no completed turn still counts as started.
      const todayEntry = model.byDay.get(todayKey);
      const todayTokens = todayEntry === undefined
        ? 0
        : Number(todayEntry.b[0]) + Number(todayEntry.b[1]) + Number(todayEntry.b[2]) + Number(todayEntry.b[3]);
      const todayStats = model.stats.get(todayKey);
      const todayStarted = todayTokens > 0 || (todayStats !== undefined && todayStats.open > 0);
      if (includesToday && todayStarted) notices.push(t('effGrowing'));
      if (total.excluded > 0) notices.push(t('effExcluded').replace('{n}', formatFull(total.excluded)));

      const shown = days.slice(-EFF_DETAIL_DAYS);
      const rows = [...shown].reverse().map((day) => {
        const stats = model.stats.get(day);
        const value = dayValue(model.byDay.get(day), metric);
        const canDivide = stats !== undefined && stats.turns > 0;
        const dayBusy = stats === undefined ? 0 : stats.toolMs + stats.llmMs;
        const share = dayBusy > 0 ? (stats.toolMs / dayBusy) * 100 : null;
        return h('tr', { key: day },
          h('td', { className: 'dts-eff-day' }, day.slice(5),
            stats !== undefined && stats.open > 0 ? h('span', { className: 'dts-eff-flag' }, t('effRunning')) : null),
          h('td', { className: 'dts-eff-num' }, canDivide ? formatFull(stats.turns) : '\u2014'),
          h('td', { className: 'dts-eff-num' }, canDivide ? formatUnits(value / stats.turns, t) : '\u2014'),
          h('td', { className: 'dts-eff-num' }, canDivide ? formatDuration(dayBusy / stats.turns) : '\u2014'),
          h('td', { className: 'dts-eff-num' }, share === null ? '\u2014' : percent(share)));
      });

      return h('div', { className: 'dts-section', 'data-dts': 'efficiency' },
        h('div', { className: 'dts-row' },
          h('span', { className: 'dts-section-title' }, t('effTitle')),
          h('div', { style: { marginLeft: 'auto' } },
            h(Segmented, { label: undefined, options: props.rangeOptions, value: preset, onChange: onPreset }))),
        notices.length === 0
          ? null
          : h('p', { className: 'dts-note' }, notices.join(' \u00b7 ')),
        total.turns > 0
          ? h(React.Fragment, null,
            h('div', { className: 'dts-eff-boxes', role: 'group', 'aria-label': t('effAria') },
              box(t('effPerTurn'), formatUnits(total.perTurn, t), t('effPerTurnHintShort')),
              box(t('effTurnTime'), formatDuration(total.turnMs), t('effTurnTimeBasis')),
              box(t('effToolShare'), total.share === null ? '\u2014' : percent(total.share), t('effToolShareBasis')),
              box(t('effSteps'), formatFull(Math.round(total.stepsPerTurn)) + ' ' + t('steps'), t('effStepsBasis'))),
            busy > 0
              ? bar(t('effTimeComposition'), [
                { width: pct(total.llmMs, busy), color: 'var(--dsw-static-blue-400)' },
                { width: pct(total.toolMs, busy), color: 'var(--dsw-static-amber-400)' },
              ], [
                { color: 'var(--dsw-static-blue-400)', label: t('effModelTime') + ' ' + percent(pct(total.llmMs, busy)) },
                { color: 'var(--dsw-static-amber-400)', label: t('effToolTime') + ' ' + percent(pct(total.toolMs, busy)) },
              ])
              : null,
            totalTokens > 0
              ? bar(t('effUsageComposition'), [
                { width: pct(total.buckets[2], totalTokens), color: 'var(--dsw-static-blue-300)' },
                { width: pct(total.buckets[0], totalTokens), color: 'var(--dsw-static-blue-400)' },
                { width: pct(total.buckets[1], totalTokens), color: 'var(--dsw-static-green-400)' },
                ...(total.buckets[3] > 0 ? [{ width: pct(total.buckets[3], totalTokens), color: 'var(--dsw-static-red-400)' }] : []),
              ], [
                { color: 'var(--dsw-static-blue-300)', label: t('effCacheRead') + ' ' + percent(pct(total.buckets[2], totalTokens)) },
                { color: 'var(--dsw-static-blue-400)', label: t('effUncached') + ' ' + percent(pct(total.buckets[0], totalTokens)) },
                { color: 'var(--dsw-static-green-400)', label: t('effOutput') + ' ' + percent(pct(total.buckets[1], totalTokens)) },
                ...(total.buckets[3] > 0 ? [{ color: 'var(--dsw-static-red-400)', label: t('effCacheWrite') + ' ' + percent(pct(total.buckets[3], totalTokens)) }] : []),
              ])
              : null)
          : h('p', { className: 'dts-note', style: { marginTop: '12px' } },
            // Two different silences: "today has not started" and "this stretch has
            // nothing completed". The first is normal at the beginning of a day, the
            // second usually means failed or still-running turns.
            preset === 'today' ? t('effNoTurnsToday') : t('effNoTurns')),
        h('details', { className: 'dts-eff-details' },
          h('summary', { className: 'dts-eff-summary' }, t('effDetailTitle'),
            h('span', { className: 'dts-eff-sub' },
              preset === 'today' ? t('effTodayRow') : (days.length > EFF_DETAIL_DAYS
                ? t('effDetailWindow').replace('{n}', formatFull(EFF_DETAIL_DAYS))
                : ''))),
          h('table', { className: 'dts-eff-table' },
            h('colgroup', null,
              h('col', { className: 'dts-col-day' }),
              h('col', { className: 'dts-col-num' }),
              h('col', { className: 'dts-col-wide' }),
              h('col', { className: 'dts-col-num' }),
              h('col', { className: 'dts-col-wide' })),
            h('thead', null, h('tr', null,
              h('th', null, t('dayColumn')),
              h('th', { className: 'dts-eff-num' }, t('effTurns')),
              h('th', { className: 'dts-eff-num' }, t('effPerTurn')),
              h('th', { className: 'dts-eff-num' }, t('effTurnTimeCol')),
              h('th', { className: 'dts-eff-num' }, t('effToolShareCol')))),
            h('tbody', null, rows)),
          h('p', { className: 'dts-note' }, t('effCrossMidnight'))));
    }

    /**
     * Daily view: a GitHub-style contribution heatmap.
     *
     * The window length and the block size come from {@link gridGeometry}, so
     * this grid and the weekly bars are the same rectangle, column for column,
     * and always end today.
     */
    function Heatmap(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const tip = useTip();
      // The panel measures the shared view slot once and hands the width down,
      // so both views work off exactly one measurement and one column grid.
      const availableWidth = typeof props.width === 'number' ? props.width : 0;
      const geometry = gridGeometry(availableWidth);

      const today = new Date();
      const weeks = geometry.weeks;
      // The page's first day. Page 0 ends at today, and every other page is one whole
      // window earlier (see {@link pagerFor}), so each page has the same shape and
      // column i of one page lines up with column i of the next.
      const gridStart = props.startDate === undefined
        ? addDays(today, -mondayIndex(today) - 7 * (weeks - 1))
        : props.startDate;
      const columns = [];
      // Exactly `weeks` columns, whatever the page: on page 0 the trailing days past
      // today are marked `future` and left empty, which is what keeps the current week
      // present but unfinished rather than truncated.
      let cursor = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate());
      for (let c = 0; c < weeks; c += 1) {
        const column = [];
        for (let i = 0; i < 7; i += 1) {
          const key = dayKeyOf(cursor);
          column.push({ key, future: cursor > today });
          cursor = addDays(cursor, 1);
        }
        columns.push(column);
      }
      const values = [];
      for (const column of columns) {
        for (const cell of column) {
          if (cell.future) continue;
          const value = dayValue(model.byDay.get(cell.key), metric);
          if (value > 0) values.push(value);
        }
      }
      // The ramp is anchored on the busiest day in view, so the whole colour
      // range is used whatever the absolute magnitude happens to be.
      const highest = values.length === 0 ? 0 : Math.max.apply(null, values);
      // One label cell per grid column, so the month row shares the columns'
      // exact layout. A span-sized label drifted left by one gap per boundary
      // because it covered `span` columns but only one gap.
      const monthCells = [];
      let lastMonth = -1;
      for (let c = 0; c < columns.length; c += 1) {
        const month = parseDay(columns[c][0].key).getMonth();
        monthCells.push(month === lastMonth ? '' : t('months')[month]);
        lastMonth = month;
      }
      const monthRow = monthCells.map((label, i) => h('span', { key: i, className: 'dts-heat-month' }, label));
      const weekdayLabels = t('weekdays').map((label, i) => h('span', { key: i }, label));
      // The block is given an explicit width instead of filling the card: past
      // the cell cap that is what keeps the squares from becoming slabs, and the
      // weekly view uses the same width so the two stay column-aligned.
      return chartShell(tip, h('div', { className: 'dts-heat-center' },
        h('div', { className: 'dts-heat', style: { width: geometry.gridWidth + 'px' } },
          h('div', { className: 'dts-heat-months' },
            h('span', { className: 'dts-heat-gutter' }),
            monthRow),
          h('div', { className: 'dts-heat-grid' },
            h('div', { className: 'dts-heat-weekdays' }, weekdayLabels),
            columns.map((column, ci) => h('div', { key: ci, className: 'dts-heat-col' },
              column.map((cell) => {
                const value = cell.future ? 0 : dayValue(model.byDay.get(cell.key), metric);
                const depth = cell.future ? 0 : intensityOf(value, highest);
                return h('div', {
                  key: cell.key,
                  className: 'dts-cell' + (depth > 0 ? ' dts-cell-on' : ''),
                  'data-future': cell.future ? '1' : '0',
                  // Depth is continuous and painted as an OKLab mix, so a day
                  // several times busier reads as a visibly deeper block instead
                  // of landing in the same step.
                  style: depth > 0 ? { background: heatColor(depth) } : undefined,
                  onMouseEnter: cell.future
                    ? undefined
                    : (event) => tip.show(event, [cell.key, [0, t('tokens'), formatUnits(value, t)]]),
                });
              })))))), t('heatmapTitle'));
    }

    /**
     * Weekly view: one bar per week.
     *
     * Same window, same column pitch, same width and same height as the daily
     * grid (see {@link gridGeometry}), and the viewBox is expressed in CSS pixels
     * at a 1:1 scale, so week i sits exactly under heatmap column i. The previous
     * version hard-coded 53 weeks while the grid was adaptive, which both
     * misaligned the two views and squeezed every bar to ~10px.
     */
    function WeeklyBars(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const tip = useTip();
      const measured = typeof props.width === 'number' ? props.width : 0;
      const geometry = gridGeometry(measured);
      const weekCount = geometry.weeks;
      const today = new Date();
      // Same first day as the daily grid for the same page, which is what keeps week i
      // under heatmap column i on every page and not only on the newest one.
      const pageStart = props.startDate === undefined
        ? addDays(today, -mondayIndex(today) - 7 * (weekCount - 1))
        : props.startDate;
      const weeks = [];
      for (let w = 0; w < weekCount; w += 1) {
        const start = addDays(pageStart, 7 * w);
        const keys = [];
        for (let i = 0; i < 7; i += 1) {
          const day = addDays(start, i);
          if (day <= today) keys.push(dayKeyOf(day));
        }
        weeks.push({ start, keys, value: sumDays(model, keys, metric) });
      }
      const max = weeks.reduce((a, w) => Math.max(a, w.value), 0);
      const width = geometry.gridWidth;
      const height = geometry.height;
      // Column i sits where the heatmap's column i sits, at the same pitch: the
      // grid is `gutter | column × weeks` with a gap between every pair, so the
      // first column starts one gap after the gutter. The bar is inset inside its
      // column — narrower than a day square — so consecutive weeks read as
      // separate bars rather than one continuous band.
      const colLeft = (i) => geometry.gutter + geometry.gap + i * geometry.pitch;
      const barWidth = geometry.barWidth;
      const barX = (i) => colLeft(i) + (geometry.cell - barWidth) / 2;
      // The bars occupy the grid's own band: the same 16px header above them,
      // and a date strip of the same height as the month labels below.
      const top = HEAT_HEADER + 12;
      const bottom = height - HEAT_HEADER + 4;
      const plotHeight = bottom - top;
      const y = (value) => bottom - (max === 0 ? 0 : (value / max) * plotHeight);
      return chartShell(tip, h('div', { className: 'dts-heat-center' },
        h('svg', {
          className: 'dts-chart',
          // The block's own width, at a 1:1 scale, and never shrunk by the flex
          // row it sits in: a scaled SVG is exactly how the two views drifted
          // apart before. Until a width has been measured it stretches to the
          // card instead, so the bars stay on screen rather than being drawn
          // past the edge of a narrower dialog.
          style: { width: measured > 0 ? width + 'px' : '100%', flex: 'none' },
          viewBox: '0 0 ' + width + ' ' + height,
          role: 'img',
        },
        h('line', { className: 'dts-grid', x1: colLeft(0), y1: bottom, x2: colLeft(weeks.length - 1) + geometry.cell, y2: bottom }),
        // The scale reference sits above the plot rather than in a left gutter,
        // because a left gutter would break the alignment with the daily grid.
        h('text', { className: 'dts-axis', x: colLeft(0), y: 10 }, formatUnits(max, t)),
        // Every week gets a full-height hit target as well as its bar, so a week
        // with no usage is still hoverable and reports an explicit zero instead
        // of being an unclickable gap.
        weeks.map((week, i) => {
          const rectY = y(week.value);
          return h('g', { key: i },
            h('rect', {
              className: 'dts-week-bar dts-c0',
              x: barX(i),
              y: rectY,
              width: barWidth,
              height: Math.max(week.value > 0 ? 1 : 0, bottom - rectY),
              rx: 2,
            }),
            h('rect', {
              x: colLeft(i) - geometry.gap / 2,
              y: top,
              width: geometry.cell + geometry.gap,
              height: plotHeight,
              fill: 'transparent',
              onMouseEnter: (event) => tip.show(event, [
                dayKeyOf(week.start) + ' \u2192 ' + dayKeyOf(addDays(week.start, 6)),
                [0, t('tokens'), formatUnits(week.value, t)],
              ]),
            }));
        }),
        axisTicks({
          indices: tickIndices(weeks.length, 5),
          xOf: (i) => colLeft(i) + geometry.cell / 2,
          top,
          bottom,
          labelY: height - 4,
          width: width - geometry.gutter,
          label: (i) => dayKeyOf(weeks[i].start).slice(5),
        }))), t('weeklyTitle'));
    }

    /**
     * Bucketing granularity a range deserves.
     *
     * A wide range at daily resolution is an unreadable picket fence, and a
     * narrow range at monthly resolution is three points; the axes therefore
     * follow the range instead of a fixed rule.
     *
     * @param dayCount - number of calendar days in the range.
     * @returns `day` | `week` | `month` | `year`.
     */
    function granularityFor(dayCount) {
      if (dayCount <= 31) return 'day';
      if (dayCount <= 180) return 'week';
      if (dayCount <= 730) return 'month';
      return 'year';
    }

    /**
     * Group day keys into display buckets at the given granularity.
     *
     * Every calendar day of the range is represented, so an empty stretch still
     * occupies its real width on the axis rather than collapsing.
     *
     * @param days - every day key in the range, ascending.
     * @param granularity - `day` | `week` | `month` | `year`.
     * @returns `[{ key, label, keys }]`.
     */
    function bucketize(days, granularity) {
      if (granularity === 'day') return days.map((key) => ({ key, label: key, keys: [key] }));
      const buckets = new Map();
      for (const key of days) {
        let bucketKey;
        if (granularity === 'week') {
          const date = parseDay(key);
          bucketKey = dayKeyOf(addDays(date, -mondayIndex(date)));
        } else if (granularity === 'month') {
          bucketKey = key.slice(0, 7);
        } else {
          bucketKey = key.slice(0, 4);
        }
        const entry = buckets.get(bucketKey) === undefined ? { key: bucketKey, label: bucketKey, keys: [] } : buckets.get(bucketKey);
        entry.keys.push(key);
        buckets.set(bucketKey, entry);
      }
      return [...buckets.values()];
    }

    /**
     * Evenly spaced axis tick positions over `length` slots.
     * @param length - number of slots.
     * @param count - desired tick count.
     * @returns ascending slot indices, always including both ends.
     */
    function tickIndices(length, count) {
      if (length <= 0) return [];
      const wanted = Math.max(2, Math.min(count, length));
      const out = [];
      for (let i = 0; i < wanted; i += 1) out.push(Math.round((i / (wanted - 1)) * (length - 1)));
      return [...new Set(out)];
    }

    /** Axis label for one bucket at the active granularity. */
    function bucketLabel(label, granularity) {
      if (granularity === 'day') return label.slice(5);
      if (granularity === 'week') return label.slice(5);
      if (granularity === 'month') return label.slice(2);
      return label;
    }

    /** Axis tick marks plus labels, shared by every time-series chart. */
    function axisTicks(props) {
      return props.indices.map((index, i) => {
        const x = props.xOf(index);
        return h('g', { key: 'tick' + i },
          h('line', { className: 'dts-tick', x1: x, y1: props.top, x2: x, y2: props.bottom }),
          h('text', {
            className: 'dts-axis',
            x: Math.min(props.width - 4, Math.max(4, x)),
            y: props.labelY,
            textAnchor: i === 0 ? 'start' : i === props.indices.length - 1 ? 'end' : 'middle',
          }, props.label(index)));
      });
    }

    /**
     * Trend view: one smooth line per model.
     *
     * Lines only — comparing models across time is what this chart is for, and a
     * shape toggle asked the reader to choose a question before answering it.
     * The granularity follows the range, and empty buckets still carry a muted
     * marker so the axis reads as continuous instead of skipping gaps.
     */
    function TrendChart(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const days = props.days;
      const tip = useTip();
      const indices = model.models.map((m, i) => i);
      const width = 720;
      const height = 210;
      const padLeft = 44;
      const padBottom = 22;
      const plotWidth = width - padLeft - 4;
      const plotHeight = height - padBottom - 22;
      const baseline = 4 + plotHeight;

      const granularity = granularityFor(days.length);
      const buckets = bucketize(days, granularity).map((bucket) => {
        const parts = indices.map((index) => sumDays(model, bucket.keys, metric, index));
        return { key: bucket.key, label: bucket.label, parts, total: parts.reduce((a, b) => a + b, 0) };
      });
      if (buckets.length === 0) return h('div', { className: 'dts-status' }, t('noData'));
      const max = buckets.reduce((a, b) => Math.max(a, b.total === 0 ? 0 : Math.max.apply(null, b.parts)), 0);
      const scale = (value) => (max === 0 ? 0 : (value / max) * plotHeight);
      const step = plotWidth / Math.max(1, buckets.length);
      const xOfSlot = (i) => padLeft + i * step;
      const centreOf = (i) => xOfSlot(i) + step / 2;
      const seriesTotal = indices.map((index) => sumDays(model, days, metric, index));

      // One hover target per x, listing every series: naming only one model would
      // be strictly less useful than the chart itself.
      const tooltipFor = (bucket) => {
        const out = [bucket.label + ' · ' + formatUnits(bucket.total, t) + ' ' + t('tokens')];
        for (let s = 0; s < indices.length; s += 1) {
          if (bucket.parts[s] > 0) out.push([indices[s], modelLabel(model.models[indices[s]], t), formatUnits(bucket.parts[s], t)]);
        }
        return out;
      };

      const shapes = [];
      for (let s = 0; s < indices.length; s += 1) {
        if (seriesTotal[s] <= 0) continue;
        const points = buckets.map((bucket, i) => [centreOf(i), baseline - scale(bucket.parts[s])]);
        shapes.push(h('path', { key: 'line' + s, className: 'dts-line ' + colorClass(indices[s]), d: smoothPath(points) }));
        if (points.length <= 62 && points.length > 1) {
          for (let i = 0; i < points.length; i += 1) {
            const empty = buckets[i].parts[s] <= 0;
            // An empty bucket keeps a hollow, muted marker: the point is still
            // there on the axis, it just is not emphasised.
            shapes.push(h('circle', {
              key: 'dot' + s + ':' + i,
              className: empty ? 'dts-dot-empty' : 'dts-dot ' + colorClass(indices[s]),
              cx: points[i][0],
              cy: points[i][1],
              r: empty ? 1.7 : 2.3,
            }));
          }
        }
      }
      for (let i = 0; i < buckets.length; i += 1) {
        shapes.push(h('rect', {
          key: 'hit' + i,
          x: xOfSlot(i),
          y: 4,
          width: Math.max(step, 1),
          height: plotHeight,
          fill: 'transparent',
          onMouseEnter: (event) => tip.show(event, tooltipFor(buckets[i])),
        }));
      }

      const ticks = axisTicks({
        indices: tickIndices(buckets.length, 6),
        xOf: centreOf,
        top: 4,
        bottom: baseline,
        labelY: height - 6,
        width,
        label: (i) => bucketLabel(buckets[i].label, granularity),
      });
      return chartShell(tip, h('svg', { className: 'dts-chart', viewBox: '0 0 ' + width + ' ' + height, role: 'img' },
        h('line', { className: 'dts-grid', x1: padLeft, y1: baseline, x2: width - 4, y2: baseline }),
        h('text', { className: 'dts-axis', x: 0, y: 10 }, formatUnits(max, t)),
        h('text', { className: 'dts-axis', x: 0, y: baseline }, '0'),
        shapes,
        ticks), t('trendTitle'));
    }

    /**
     * Ring path between two angles: outer arc out, inner arc back.
     * @param cx - centre x.
     * @param cy - centre y.
     * @param outer - outer radius.
     * @param inner - inner radius.
     * @param start - start angle in radians.
     * @param end - end angle in radians.
     * @returns the path, or null when the span is a full circle.
     */
    function ringPath(cx, cy, outer, inner, start, end) {
      if (end - start >= Math.PI * 2 - 1e-6) return null;
      const large = end - start > Math.PI ? 1 : 0;
      const x1 = cx + outer * Math.cos(start);
      const y1 = cy + outer * Math.sin(start);
      const x2 = cx + outer * Math.cos(end);
      const y2 = cy + outer * Math.sin(end);
      const x3 = cx + inner * Math.cos(end);
      const y3 = cy + inner * Math.sin(end);
      const x4 = cx + inner * Math.cos(start);
      const y4 = cy + inner * Math.sin(start);
      return 'M ' + x1.toFixed(2) + ' ' + y1.toFixed(2)
        + ' A ' + outer + ' ' + outer + ' 0 ' + large + ' 1 ' + x2.toFixed(2) + ' ' + y2.toFixed(2)
        + ' L ' + x3.toFixed(2) + ' ' + y3.toFixed(2)
        + ' A ' + inner + ' ' + inner + ' 0 ' + large + ' 0 ' + x4.toFixed(2) + ' ' + y4.toFixed(2)
        + ' Z';
    }

    /**
     * Share view: a ring chart plus a legend that names every slice.
     *
     * A ring rather than a solid pie: the hole gives the total a place to live,
     * keeps the eye on the arcs instead of a centroid, and survives narrow
     * slices (a 1% sliver of a pie is an unreadable spike at the centre).
     */
    function DonutChart(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const days = props.days;
      const tip = useTip();
      const totals = model.models.map((entry, index) => ({ index, entry, value: sumDays(model, days, metric, index) }))
        .filter((slice) => slice.value > 0)
        .sort((a, b) => b.value - a.value);
      const sum = totals.reduce((a, slice) => a + slice.value, 0);
      if (sum <= 0) return h('div', { className: 'dts-status' }, t('noData'));
      const size = 196;
      const outer = 80;
      const inner = 52;
      const center = size / 2;
      const [hovered, setHovered] = React.useState(-1);
      // A small angular gap on both sides of every boundary. The previous
      // version instead displaced every slice along its mid-angle at rest, which
      // is what made the ring look randomly misaligned.
      const gap = 0.016;
      let angle = -Math.PI / 2;
      const slices = totals.map((slice) => {
        const sweep = (slice.value / sum) * Math.PI * 2;
        const start = angle;
        angle += sweep;
        const inset = Math.min(gap, sweep * 0.18);
        return {
          slice,
          share: slice.value / sum,
          path: ringPath(center, center, outer, inner, start + inset, angle - inset),
          mid: start + sweep / 2,
        };
      });
      const lines = (entry) => [
        modelLabel(entry.slice.entry, t) + ' · ' + (entry.share * 100).toFixed(1) + '%',
        [entry.slice.index, t('tokens'), formatUnits(entry.slice.value, t)],
      ];
      const hover = (event, entry) => {
        setHovered(entry.slice.index);
        tip.show(event, lines(entry));
      };
      return h('div', { className: 'dts-pie-wrap' },
        h('div', {
          className: 'dts-chart-wrap',
          ref: tip.wrap,
          style: { width: size + 'px', flex: 'none' },
          onMouseLeave: () => { setHovered(-1); tip.hide(); },
        },
          h('svg', {
            className: 'dts-chart',
            viewBox: '0 0 ' + size + ' ' + size,
            style: { width: size + 'px' },
            role: 'img',
          },
            h('defs', {},
              h('filter', { id: 'dts-donut-shadow', x: '-25%', y: '-25%', width: '150%', height: '150%' },
                h('feDropShadow', { dx: 0, dy: 2, stdDeviation: 3, className: 'dts-donut-shadow-node' }))),
            h('g', { filter: 'url(#dts-donut-shadow)' },
              slices.map((entry) => (entry.path === null
                ? h('circle', {
                  key: entry.slice.index,
                  className: 'dts-donut-slice ' + colorClass(entry.slice.index),
                  cx: center,
                  cy: center,
                  r: (outer + inner) / 2,
                  fill: 'none',
                  strokeWidth: outer - inner,
                  onMouseEnter: (event) => hover(event, entry),
                })
                : h('path', {
                  key: entry.slice.index,
                  className: 'dts-donut-slice ' + colorClass(entry.slice.index),
                  d: entry.path,
                  // Only the hovered slice lifts away from the centre, so the
                  // resting ring stays perfectly concentric.
                  style: { transition: 'transform .16s' },
                  transform: hovered === entry.slice.index
                    ? 'translate(' + (Math.cos(entry.mid) * 3).toFixed(2) + ' ' + (Math.sin(entry.mid) * 3).toFixed(2) + ')'
                    : undefined,
                  onMouseEnter: (event) => hover(event, entry),
                })))),
            h('text', { className: 'dts-donut-total', x: center, y: center, textAnchor: 'middle', dominantBaseline: 'middle' }, formatUnits(sum, t)),
            h('text', { className: 'dts-donut-total-label', x: center, y: center + 16, textAnchor: 'middle' }, t('donutTotal'))),
          renderTip(tip.tip)),
        h('div', { className: 'dts-legend' },
          slices.map((entry) => h('div', { key: entry.slice.index, className: 'dts-legend-row' },
            h('span', { className: 'dts-swatch ' + colorClass(entry.slice.index) }),
            h('span', { className: 'dts-legend-name', title: modelLabel(entry.slice.entry, t) }, modelLabel(entry.slice.entry, t)),
            h('span', { className: 'dts-legend-value', title: formatFull(entry.slice.value) },
              formatUnits(entry.slice.value, t) + ' · ' + (entry.share * 100).toFixed(1) + '%')))));
    }

    /**
     * Last payload successfully fetched in this page session.
     *
     * The settings dialog unmounts its section when the user leaves Settings, so
     * without this every re-entry showed a full-panel "reading session logs…"
     * state even though the numbers had just been computed. Holding the last
     * answer at module scope lets a remount paint immediately and revalidate
     * behind it, which is what removes the perceived wait.
     */
    let panelCache = null;

    /**
     * Follow-up schedule for one scan that is still running.
     *
     * A rescan is not a fixed cost: the first one after a boot reads every
     * session log, and the live session alone cost ~4.9s a scan before it stopped
     * being read twice. The host never makes a request wait for a scan now, so
     * this schedule is what turns its `stale` / `scanning` flags back into the
     * truth on screen: a follow-up that arrives while the scan is running joins
     * it and answers from the cache.
     *
     * The two cases get different budgets, because they mean different things:
     *
     * - `scanning` is reported by the host: the follow-ups start at 250ms and back
     *   off to 1.5s, bounded by a two-minute ceiling that covers a cold scan of a
     *   large history.
     * - a stale answer with nothing running behind it is a host between scans, so
     *   the original fast 0.7s start over twelve attempts is kept.
     */
    const STALE_RETRY_MS = 700;

    /** Ceiling for the wait between follow-ups while no scan is reported. */
    const STALE_RETRY_MAX_MS = 2500;

    /** How many follow-ups one stale answer may queue while no scan is running. */
    const STALE_MAX_TRIES = 12;

    /** Longest wait between follow-ups while the host reports a scan in flight. */
    const SCAN_RETRY_MS = 1500;

    /**
     * Waits between the first follow-ups of a running scan.
     *
     * A scan on a warm corpus finishes in 150-600ms, and a fixed 1.5s first follow-up
     * made every press take at least that long: measured in a live panel, presses showed
     * their new numbers after 1.5s, 3.5s, 4.5s and 5.0s. Starting fast and backing off
     * means the common case lands on the first or second look, while a slow scan still
     * settles into `SCAN_RETRY_MS` instead of hammering the host.
     */
    const SCAN_RETRY_RAMP = [250, 350, 500, 700, 1000, 1250, SCAN_RETRY_MS];

    /** How many times one running scan may be asked about. */
    const SCAN_MAX_TRIES = 80;

    /**
     * How often an open, visible panel reconciles with the host.
     *
     * This is a backstop, not the mechanism: the host pushes a frame when it records
     * usage, and the panel reads the fresh answer on that frame. The quiet forced
     * reconcile is still needed for the cases a push cannot cover — an EventSource
     * that dropped without the browser noticing, a second DSH process writing to the
     * same store, a host without the change feed at all — so it asks the host to run
     * its revision/TTL-gated scan instead of only reading the cache. Every 60 seconds.
     */
    const AUTO_REFRESH_MS = 60000;

    /**
     * While visible and the push stream is not OPEN, poll with a forced reconcile at
     * this cadence so a broken/absent stream cannot strand the panel on a stale cache.
     */
    const FALLBACK_POLL_MS = 12000;

    /**
     * Wait before the `tries`-th follow-up.
     * @param tries - how many follow-ups have already been queued (0-based).
     * @param scanning - whether the host reported a scan in flight.
     * @returns the delay in milliseconds.
     */
    function staleRetryDelay(tries, scanning) {
      if (scanning === true) return SCAN_RETRY_RAMP[Math.min(tries, SCAN_RETRY_RAMP.length - 1)];
      return Math.min(STALE_RETRY_MAX_MS, STALE_RETRY_MS * (tries + 1));
    }

    /**
     * Decide whether one host answer still needs a follow-up.
     *
     * The host tags an answer that is not the output of the latest completed scan
     * (`stale`) and one that arrives while it is scanning (`scanning`); both mean
     * the numbers on screen are about to change, so both are followed up. The
     * retries stay bounded, so a host that never finishes a scan cannot turn this
     * into an endless poll — the explicit refresh button remains.
     *
     * @param value - the value the host returned, or a failure envelope.
     * @param tries - how many follow-ups have already been queued.
     * @returns true when another request is due.
     */
    function staleFollowUp(value, tries) {
      if (value === null || typeof value !== 'object') return false;
      // `pending` means a follow-up scan or catch-up round is queued even if no scan is
      // executing at this instant; it earns the same long budget/cadence as scanning.
      const scanning = value.scanning === true || value.pending === true;
      if (value.stale !== true && !scanning) return false;
      return tries < (scanning ? SCAN_MAX_TRIES : STALE_MAX_TRIES);
    }

    /**
     * Build the panel component.
     * @param ctx - client Cordis context.
     * @param seams - `translate`, `subscribeLocale`.
     * @returns the component registered into `settings.section`.
     */
    function createPanel(ctx, seams) {
      const t = seams.translate;
      // One switch for the whole efficiency card: the section, its range, its bars and
      // its table all disappear together, and nothing else in the panel knows it existed.
      const showEfficiency = seams.showEfficiency !== false;

      return function Panel() {
        const [state, setState] = React.useState(panelCache === null
          ? { phase: 'loading', payload: null, error: '', note: '' }
          : { phase: 'ready', payload: panelCache, error: '', note: '' });
        const [busy, setBusy] = React.useState(false);
        const [refreshing, setRefreshing] = React.useState(false);
        const [metric, setMetric] = React.useState('all');
        const [view, setView] = React.useState('daily');
        // Which window of history the day-scale views show, counted back from the
        // newest one. Kept as state rather than derived, because it is the user's
        // position in history, not a function of the data.
        const [page, setPage] = React.useState(0);
        const [preset, setPreset] = React.useState('30');
        // The efficiency card opens on today: "how did the work I am doing right now pay
        // off" is the question this card exists for, and the wider ranges are one click
        // away. A day with nothing yet says so rather than showing an empty shell.
        const [effPreset, setEffPreset] = React.useState('today');
        const [, setTick] = React.useState(0);
        const [viewWidth, setViewWidth] = React.useState(lastMeasuredWidth);
        const slotNode = React.useRef(null);
        const alive = React.useRef(true);
        const timer = React.useRef(null);
        // Which load chain owns the panel. A press starts a new chain and abandons the
        // old one: without this, an older chain's follow-up can land after a newer one
        // and paint the older payload back over fresher numbers, which shows up as the
        // update time jumping backwards.
        const chain = React.useRef(0);
        // Every request gets its own ticket; only the newest request may write state or
        // schedule a follow-up, so overlapping quiet requests cannot let an older answer
        // overwrite a newer one.
        const requestSeq = React.useRef(0);
        // Newest aggregate generation painted, so a late response from an older scan
        // cannot move the panel back in time even inside the winning chain.
        const appliedAt = React.useRef(0);
        // A quiet refresh requested while a press owns the panel is not dropped: one
        // trailing quiet load runs as soon as the press settles.
        const queuedQuiet = React.useRef(false);
        // Which press owns the spinner and the disabled button. A press's answer can be
        // superseded — by the next press, or by the auto-refresh — and the feedback must
        // still be released exactly once, by the load that owns it.
        const pressSeq = React.useRef(0);
        const pressOwner = React.useRef(0);

        React.useEffect(() => {
          const off = seams.subscribeLocale(() => setTick((n) => n + 1));
          return () => { if (typeof off === 'function') off(); };
        }, []);

        /**
         * Measure the slot that both day-scale views are laid out in.
         *
         * This cannot be a plain effect: on a cold open the panel first renders
         * the loading state, so the slot element does not exist yet, and an
         * effect with no dependencies runs while the ref is still null and never
         * runs again. The panel then kept the 820px fallback geometry inside a
         * 530px dialog — 18px squares, a slot reserving 247px for a 162px grid,
         * and a weekly chart drawn off the right edge of the card. A callback ref
         * measures at the commit that actually attaches the element, whenever
         * that happens, and an effect keyed on the answer re-arms the observer.
         */
        const measureSlot = (element) => {
          measureWidth(element, setViewWidth);
        };

        // The slot's ref: React runs it at the commit that attaches the element,
        // so the width is known before the frame that shows the grid.
        const attachSlot = (element) => {
          slotNode.current = element;
          if (element !== null && element !== undefined) measureSlot(element);
        };

        // Re-arms when the dashboard replaces the loading state, which is when
        // the slot first exists.
        const showDashboard = state.payload !== null;
        React.useEffect(() => {
          measureSlot(slotNode.current);
          const element = slotNode.current;
          if (element === null || element === undefined) return undefined;
          if (typeof ResizeObserver === 'function') {
            const observer = new ResizeObserver(() => measureSlot(slotNode.current));
            observer.observe(element);
            return () => observer.disconnect();
          }
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            const onResize = () => measureSlot(slotNode.current);
            window.addEventListener('resize', onResize);
            return () => window.removeEventListener('resize', onResize);
          }
          return undefined;
        }, [showDashboard]);

        // A background revalidation must not outlive the panel: the settings
        // dialog unmounts it on close, and a late answer would set state on a
        // gone component.
        React.useEffect(() => () => {
          alive.current = false;
          if (timer.current !== null && typeof clearTimeout === 'function') clearTimeout(timer.current);
        }, []);

        /**
         * Ask the host for one aggregate.
         *
         * The host answers immediately from what it already has and rescans
         * behind the response — for an explicit refresh too — so a `stale` or
         * `scanning` answer is followed up until the numbers on screen are the
         * scan's own output. The already-painted figures stay on screen while
         * that happens; only the first ever load shows the loading state.
         *
         * @param force - ask for a rescan instead of whatever the host has.
         * @param attempt - how many follow-ups this load has already queued.
         * @param quiet - a background refresh: no spinner, and the Refresh button is
         *   left usable. Used by the auto-refresh, which must not look like a click.
         */
        const scheduleFollowUp = (fn, delay) => {
          if (timer.current !== null && typeof clearTimeout === 'function') clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            timer.current = null;
            fn();
          }, delay);
        };

        const load = (force, attempt, quiet) => {
          const tries = typeof attempt === 'number' ? attempt : 0;
          // A background refresh never interrupts a press: yielding is what keeps the
          // click's own answer — and the spinner it owns — intact. It is remembered and
          // run once the press settles rather than dropped, so a slow press cannot stall
          // automatic updates until the next event or tick.
          if (quiet === true && pressOwner.current !== 0) {
            queuedQuiet.current = true;
            return Promise.resolve();
          }
          // Any new load replaces a queued follow-up, and gets a fresh request ticket so
          // an in-flight answer from before it can never overwrite this one.
          if (timer.current !== null && typeof clearTimeout === 'function') {
            clearTimeout(timer.current);
            timer.current = null;
          }
          let ticket = 0;
          const owner = force ? chain.current + 1 : chain.current;
          if (force) {
            chain.current = owner;
            if (quiet !== true) {
              pressSeq.current += 1;
              ticket = pressSeq.current;
              pressOwner.current = ticket;
              setBusy(true);
              // Feedback starts with the click, not with the answer. The host now answers
              // a press with its own scan, so the request itself is often the wait;
              // leaving the marker off until it returns is what made a press look ignored.
              setRefreshing(true);
            }
          }
          const request = ++requestSeq.current;
          const current = () => alive.current !== false && chain.current === owner && requestSeq.current === request;
          return hostCall(force ? 'refresh' : 'summary', {}).then((result) => {
            if (alive.current === false) return;
            // Release the feedback this press owns even when a newer load superseded its
            // answer. Doing this only on the winning path left the button disabled and
            // the spinner on when a background refresh happened to land mid-press — the
            // panel then looked frozen with a click that could no longer be delivered.
            if (ticket !== 0 && pressOwner.current === ticket) {
              pressOwner.current = 0;
              setBusy(false);
              setRefreshing(false);
              if (queuedQuiet.current) {
                queuedQuiet.current = false;
                Promise.resolve().then(() => {
                  if (alive.current !== false) load(false, 0, true);
                });
              }
            }
            if (!current()) return;
            if (result && result.ok === false) {
              setRefreshing(false);
              setState((prev) => ({ phase: prev.payload === null ? 'error' : 'ready', payload: prev.payload, error: result.error, note: '' }));
              return;
            }
            if (result && result.warming === true) {
              // The host has nothing to serve yet: it answered "warming up" at once
              // instead of blocking the request for the whole first scan. Keep
              // whatever is already on screen and follow up — and do not cache this,
              // or the next open would paint an empty panel instead of the numbers.
              if (staleFollowUp(result, tries)) {
                setRefreshing(true);
                scheduleFollowUp(() => load(false, tries + 1), staleRetryDelay(tries, result.scanning === true || result.pending === true));
                return;
              }
              setRefreshing(false);
              setState((prev) => ({ phase: prev.payload === null ? 'error' : 'ready', payload: prev.payload, error: 'no data yet', note: '' }));
              return;
            }
            if (result && Array.isArray(result.days)) {
              // A payload-level `error` means the last scan attempt failed and these
              // are the previous numbers. They stay on screen, with the reason beside
              // them, instead of the panel going blank.
              //
              // A `warning` is different and must not look like a fault: it says this
              // round could not re-verify the numbers (the host was busy), and the
              // host retries by itself. Showing it in red over perfectly good figures
              // is what made a starved process look like a broken plugin.
              const generatedAt = typeof result.generatedAt === 'number' ? result.generatedAt : 0;
              if (generatedAt >= appliedAt.current) {
                appliedAt.current = generatedAt;
                panelCache = result;
                setState({
                  phase: 'ready',
                  payload: result,
                  error: typeof result.error === 'string' ? result.error : '',
                  note: typeof result.warning === 'string' ? result.warning : '',
                });
              }
              if (staleFollowUp(result, tries)) {
                setRefreshing(true);
                scheduleFollowUp(() => load(false, tries + 1), staleRetryDelay(tries, result.scanning === true || result.pending === true));
                return;
              }
              setRefreshing(false);
              return;
            }
            setRefreshing(false);
            setState((prev) => ({ phase: prev.payload === null ? 'error' : 'ready', payload: prev.payload, error: 'unexpected payload', note: '' }));
          });
        };

        React.useEffect(() => {
          // Re-armed on every setup: React StrictMode's development double-invoke runs
          // the cleanup below between two setups, and without this the second mount's
          // answers would all be discarded as belonging to a dead panel.
          alive.current = true;
          load(false);
        }, []);

        /**
         * Keep the numbers current while the panel is open and visible.
         *
         * Two quiet triggers (no spinner, button stays usable): coming back to the tab
         * asks for summary immediately — the host's dirty revision and TTL decide from
         * there, so no 15-second gate can strand a return on old numbers — and a slow
         * forced reconcile every minute is the guaranteed backstop even if a push frame
         * or the stream itself was lost.
         */
        React.useEffect(() => {
          if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
          const onVisible = () => {
            if (document.visibilityState !== 'visible') return;
            load(false, 0, true);
          };
          const tick = () => {
            if (document.visibilityState !== 'visible') return;
            load(true, 0, true);
          };
          document.addEventListener('visibilitychange', onVisible);
          const interval = typeof setInterval === 'function' ? setInterval(tick, AUTO_REFRESH_MS) : null;
          return () => {
            document.removeEventListener('visibilitychange', onVisible);
            if (interval !== null) clearInterval(interval);
          };
        }, []);

        /**
         * Listen for the host's push channel.
         *
         * The host reports every recording of usage as it happens, so an open panel can
         * update the moment the numbers change instead of waiting for the next poll. The
         * stream is opened only when the payload says the host has one — a host without
         * the projection change feed would otherwise make the browser retry an endpoint
         * that will never answer. A hidden panel ignores the signal: the visibility
         * handler refreshes when the user comes back, and scanning while nobody is
         * looking would only spend CPU. An error clears the open flag and the fallback
         * interval below polls with a forced reconcile until the browser reconnects;
         * an open/reconnect also reconciles once, since frames may have been missed.
         */
        const feed = React.useRef(null);
        const streamOpen = React.useRef(false);
        const pushReady = state.payload !== null && state.payload.push === true;
        React.useEffect(() => {
          streamOpen.current = false;
          if (!pushReady || typeof EventSource !== 'function') return undefined;
          if (feed.current !== null) return undefined;
          let source;
          try {
            source = new EventSource(CHANNEL + '/events');
          } catch (e) {
            return undefined;
          }
          feed.current = source;
          const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
          // The host broadcasts only after its own scan has published the new aggregate,
          // so this reads that answer. If a change happened while this panel was press-
          // blocked or the host is still dirty, summary's revision check starts the
          // follow-up scan; the push frame itself never forces a duplicate scan.
          const onChanged = () => {
            if (!visible()) return;
            load(false, 0, true);
          };
          // A reconnect may have missed frames. Reconcile once on every open — the initial
          // one included — so a dropped stream heals without waiting for the next change.
          const onOpen = () => {
            streamOpen.current = true;
            if (!visible()) return;
            load(true, 0, true);
          };
          const onError = () => { streamOpen.current = false; };
          source.addEventListener('changed', onChanged);
          source.addEventListener('open', onOpen);
          source.addEventListener('error', onError);
          return () => {
            source.removeEventListener('changed', onChanged);
            source.removeEventListener('open', onOpen);
            source.removeEventListener('error', onError);
            streamOpen.current = false;
            source.close();
            feed.current = null;
          };
        }, [pushReady]);
        React.useEffect(() => {
          if (typeof document === 'undefined' || typeof setInterval !== 'function') return undefined;
          const fallback = () => {
            if (document.visibilityState !== 'visible') return;
            // Only when the push stream is not open (missing, errored, unsupported or
            // reconnecting): keep updates coming with a forced host-side reconcile.
            if (pushReady !== true || streamOpen.current !== true) load(true, 0, true);
          };
          const interval = setInterval(fallback, FALLBACK_POLL_MS);
          return () => clearInterval(interval);
        }, [pushReady]);

        const payload = state.payload;
        const model = payload === null ? null : prepare(payload);
        // Cache writes are a real part of the platform's TokenUsage contract, but
        // a provider that does not bill them simply never reports the bucket — on
        // this deployment every sample has cacheWriteTokens absent, i.e. zero. An
        // always-zero choice is noise, so it appears only once some usage exists.
        const cacheWriteUsed = payload !== null && Array.isArray(payload.days)
          && payload.days.some((day) => Array.isArray(day.b) && day.b[3] > 0);

        React.useEffect(() => {
          if (!cacheWriteUsed && metric === 'cacheWrite') setMetric('all');
        }, [cacheWriteUsed]);

        const metricOptions = [
          { value: 'all', label: t('metricAll') },
          { value: 'total', label: t('metricTotal') },
          { value: 'input', label: t('metricInput') },
          { value: 'output', label: t('metricOutput') },
          { value: 'cacheRead', label: t('metricCacheRead') },
        ];
        if (cacheWriteUsed) metricOptions.push({ value: 'cacheWrite', label: t('metricCacheWrite') });
        const viewOptions = [
          { value: 'daily', label: t('viewDaily') },
          { value: 'weekly', label: t('viewWeekly') },
        ];
        const rangeOptions = [
          { value: '7', label: t('range7') },
          { value: '30', label: t('range30') },
          { value: '90', label: t('range90') },
          { value: 'year', label: t('rangeYear') },
          { value: 'all', label: t('rangeAll') },
        ];
        // The efficiency card adds "today" to the same choices: a single day is the
        // question people actually ask about efficiency ("how did today go?").
        const effRangeOptions = [{ value: 'today', label: t('rangeToday') }].concat(rangeOptions);

        let body = null;
        if (model !== null) {
          // Where the day-scale views are pointing. A page that the current data (or
          // the current metric) no longer supports falls back to the newest one that
          // does, so switching metric cannot strand the view on an empty window.
          const pager = pagerFor(model, metric, heatmapWeeks(viewWidth));
          const pageIndex = pager.pages.includes(page) ? page : pager.pages[0];
          // Pages that hold usage in each direction, so an arrow is offered only when
          // there is something to see — and jumps to the nearest such page rather than
          // stepping through stretches with no usage at all.
          const olderPages = pager.pages.filter((entry) => entry > pageIndex);
          const newerPages = pager.pages.filter((entry) => entry < pageIndex);
          const pageStart = addDays(pager.start, -pager.pageDays * pageIndex);
          const pageEndKey = pageIndex === 0
            ? dayKeyOf(new Date())
            : dayKeyOf(addDays(pageStart, pager.pageDays - 1));
          const peak = peakDay(model, metric);
          let lifetime = 0;
          for (const day of model.days) lifetime += dayValue(model.byDay.get(day.d), metric);
          const range = presetRange(preset, model);
          const rangeDays = eachDay(range.from, range.to);
          const rangeTotal = sumDays(model, rangeDays, metric);
          // Four more figures that are cheap to derive and actually answer
          // questions the first four do not: where today stands, how the current
          // week is going, the typical day, and how much of the total is served
          // from cache. Cost estimates were deliberately left out — the platform
          // exposes no token pricing, so any number here would be invented.
          const today = dayKeyOf(new Date());
          const todayValue = dayValue(model.byDay.get(today), metric);
          const weekDays = eachDay(dayKeyOf(addDays(new Date(), -6)), today);
          const weekValue = sumDays(model, weekDays, metric);
          const dailyAverage = model.activeDays > 0 ? lifetime / model.activeDays : 0;
          let allTokens = 0;
          let cacheReadTokens = 0;
          for (const day of model.days) {
            allTokens += day.b[0] + day.b[1] + day.b[2] + day.b[3];
            cacheReadTokens += day.b[2];
          }
          const cacheShare = allTokens > 0 ? (cacheReadTokens / allTokens) * 100 : 0;
          const granularityLabel = {
            day: t('granularityDay'), week: t('granularityWeek'), month: t('granularityMonth'), year: t('granularityYear'),
          }[granularityFor(rangeDays.length)];
          const failed = payload.scope && Array.isArray(payload.scope.failedSessions) ? payload.scope.failedSessions : [];

          body = h('div', { className: 'dts-body' },
            state.error === '' ? null : h('div', { className: 'dts-error' }, state.error),
            // A skipped round, not a fault: the host could not re-verify the numbers
            // this time (it was busy) and is retrying by itself. Shown as a quiet line
            // rather than the red error above, because the figures on screen are the
            // last ones it did verify and are still the best answer available.
            payload.warning === undefined || payload.warning === '' ? null
              : h('p', { className: 'dts-note' }, t('notReverified')),
            h('div', { className: 'dts-cards' },
              h(Card, { label: t('statLifetime'), value: formatUnits(lifetime, t), title: formatFull(lifetime) + ' ' + t('tokens') }),
              h(Card, {
                label: t('statPeak'),
                value: peak === null ? '0' : formatUnits(peak.value, t),
                title: peak === null ? '' : formatFull(peak.value) + ' ' + t('tokens'),
                sub: peak === null ? undefined : peak.day,
              }),
              h(Card, {
                label: t('statToday'),
                value: formatUnits(todayValue, t),
                title: formatFull(todayValue) + ' ' + t('tokens'),
                sub: today,
              }),
              h(Card, {
                label: t('statWeek'),
                value: formatUnits(weekValue, t),
                title: formatFull(weekValue) + ' ' + t('tokens'),
                sub: weekDays[0] + ' \u2192 ' + today,
              }),
              h(Card, {
                label: t('statDailyAvg'),
                value: formatUnits(dailyAverage, t),
                title: formatFull(Math.round(dailyAverage)) + ' ' + t('tokens'),
                sub: t('statDailyAvgBasis') + ' · ' + formatFull(model.activeDays),
              }),
              h(Card, {
                label: t('statCacheShare'),
                value: cacheShare.toFixed(1) + '%',
                title: formatUnits(cacheReadTokens, t),
                sub: t('statCacheShareBasis'),
              })),
            h('div', { className: 'dts-row' }, h(Segmented, { label: t('metric'), options: metricOptions, value: metric, onChange: setMetric })),
            h('div', { className: 'dts-section' },
              h('div', { className: 'dts-row' },
                h('span', { className: 'dts-section-title' }, view === 'daily' ? t('heatmapTitle') : t('weeklyTitle')),
                h('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  // Always visible, including when history fits one window and both
                  // arrows are dead. Two reasons: it makes the feature discoverable
                  // before there is anything to page through, and the label states which
                  // period the grid covers — which stops being obvious the moment the
                  // window can move at all. An arrow is dimmed, never removed, so the
                  // control cannot shift under the pointer and the dimming itself says
                  // "nothing that way".
                  h('div', { className: 'dts-pager', role: 'group', 'aria-label': t('periodLabel') },
                    h('button', {
                      type: 'button',
                      className: 'dts-page-btn',
                      disabled: olderPages.length === 0,
                      'aria-label': t('olderUsage'),
                      title: t('olderUsage'),
                      onClick: () => { if (olderPages.length > 0) setPage(olderPages[0]); },
                    }, '\u2039'),
                    h('span', { className: 'dts-page-range' }, dayKeyOf(pageStart) + ' \u2192 ' + pageEndKey),
                    h('button', {
                      type: 'button',
                      className: 'dts-page-btn',
                      disabled: newerPages.length === 0,
                      'aria-label': t('newerUsage'),
                      title: t('newerUsage'),
                      onClick: () => { if (newerPages.length > 0) setPage(newerPages[newerPages.length - 1]); },
                    }, '\u203a')),
                  h(Segmented, { label: t('scale'), options: viewOptions, value: view, onChange: setView }))),
              // One slot for both day-scale views: it carries the single
              // measurement they share and reserves the taller view's height, so
              // switching cannot re-measure from zero or move what is below it.
              h('div', {
                className: 'dts-viewslot',
                ref: attachSlot,
                // Reserved only once a width has actually been measured: a
                // reservation computed from the fallback is what left dead space
                // under the grid on a cold open.
                style: viewWidth > 0 ? { minHeight: viewSlotHeight(viewWidth) + 'px' } : undefined,
              },
              view === 'daily'
                ? h(Heatmap, { t, model, metric, width: viewWidth, startDate: pageStart })
                : h(WeeklyBars, { t, model, metric, width: viewWidth, startDate: pageStart }))),
            // The efficiency card sits between "when" and "what": it is about neither on
            // its own. It is its own section so it can be switched off as a whole.
            showEfficiency
              ? h(EfficiencySection, {
                t,
                model,
                metric,
                preset: effPreset,
                onPreset: setEffPreset,
                rangeOptions: effRangeOptions,
              })
              : null,
            // One section for everything model-scoped. The range control used to
            // sit inside the trend block while also driving the ring below it,
            // which made it ambiguous what it applied to; the shared header now
            // states the scope once.
            h('div', { className: 'dts-section' },
              h('div', { className: 'dts-row' },
                h('span', { className: 'dts-section-title' }, t('modelUsageTitle')),
                h('div', { style: { marginLeft: 'auto' } },
                  h(Segmented, { label: t('range'), options: rangeOptions, value: preset, onChange: setPreset }))),
              h('div', { className: 'dts-row' },
                h('span', { className: 'dts-updated' },
                  range.from + ' \u2192 ' + range.to + ' · ' + formatUnitsExact(rangeTotal, t) + ' ' + t('tokens')),
                h('span', { className: 'dts-updated', style: { marginLeft: 'auto' } },
                  t('granularityPrefix') + ': ' + granularityLabel)),
              h('div', { className: 'dts-subsection' },
                h('div', { className: 'dts-section-title' }, t('trendTitle')),
                h(TrendChart, { t, model, metric, days: rangeDays }),
                h('div', { className: 'dts-legend', style: { flexDirection: 'row', flexWrap: 'wrap' } },
                  model.models.map((entry, index) => (sumDays(model, rangeDays, metric, index) > 0
                    ? h('div', { key: entry.key, className: 'dts-legend-row' },
                      h('span', { className: 'dts-swatch ' + colorClass(index) }),
                      h('span', { className: 'dts-legend-name' }, modelLabel(entry, t)),
                      h('span', { className: 'dts-legend-value', title: formatFull(sumDays(model, rangeDays, metric, index)) },
                        formatUnits(sumDays(model, rangeDays, metric, index), t)))
                    : null)))),
              h('div', { className: 'dts-subsection' },
                h('div', { className: 'dts-section-title' }, t('pieTitle')),
                h(DonutChart, { t, model, metric, days: rangeDays }))),
            h('p', { className: 'dts-note' }, t(cacheWriteUsed ? 'metricNote' : 'metricNoteNoCacheWrite')),
            // The corpus itself, kept as a footnote rather than a headline: it
            // describes the data set, not the usage, and it is where a skipped
            // session has to stay visible because it shrinks every total.
            h('p', {
              className: 'dts-note',
              title: failed.length > 0
                ? failed.map((entry) => String(entry && entry.id) + ': ' + String(entry && entry.error)).join('\n')
                : undefined,
            }, [
              formatFull(payload.scope ? payload.scope.sessions : 0) + ' ' + t('statSessions'),
              failed.length > 0 ? String(failed.length) + ' ' + t('incomplete') : null,
              payload.scope && payload.scope.retired > 0 ? String(payload.scope.retired) + ' ' + t('retained') : null,
            ].filter(Boolean).join(' · ')),
            h('p', { className: 'dts-note' }, t('dailyNote')));
        } else {
          body = h('div', { className: 'dts-body' },
            state.phase === 'error'
              ? h('div', { className: 'dts-error' }, state.error === '' ? 'failed to load usage' : state.error)
              : h('div', { className: 'dts-status' }, t('loading')));
        }

        return h('div', { className: 'dts-root' },
          h('div', { className: 'dts-head' },
            h('div', { className: 'dts-head-title' }, t('title')),
            h('div', { className: 'dts-head-right' },
              payload === null ? null : h('span', { className: 'dts-updated' },
                t('updated') + ' ' + new Date(payload.generatedAt).toLocaleTimeString()),
              // Shown while the host reports a scan or catch-up round it has not
              // answered from yet; there is no loading state to look at, so this is
              // the whole indication that the numbers are still arriving.
              refreshing
                ? h('span', { className: 'dts-updated dts-refreshing' }, t('refreshing'))
                : payload !== null && payload.pending === true
                  ? h('span', { className: 'dts-updated' }, t('catchingUp'))
                  : null,
              h('button', {
                type: 'button',
                className: 'dts-btn',
                disabled: busy || refreshing,
                onClick: () => load(true),
              }, busy || refreshing ? t('refreshing') : t('refresh')))),
          body);
      };
    }

    /**
     * Wrap the panel as the standalone main-area page behind the sidebar row.
     *
     * The page and the Settings section share one Panel component, so data,
     * controls, locale and refresh behaviour are the same in both places. Only
     * the page column around it differs (960px, own scroll region, page-sized
     * title) — those rules live under `.dts-page` in the stylesheet.
     * @param Panel - component built by {@link createPanel}.
     * @returns a component registered into the `main` keyed slot.
     */
    function createStatsPage(Panel) {
      return function TokenStatsPage() {
        return h('div', { className: 'dts-page' },
          h('div', { className: 'dts-page-scroll' },
            h('div', { className: 'dts-page-content' },
              h(Panel))));
      };
    }

    /** Required client services: the slot registry and the locale. */
    const inject = ['slots', 'locale'];

    /**
     * Client plugin body.
     * @param ctx - Client Cordis context.
     */
    /**
     * @param ctx - the client context.
     * @param options - the row's config; `showEfficiency: false` drops the efficiency card
     *   (and only that card) from the panel; `sidebarOrder` moves the left-sidebar row
     *   (default 50).
     */
    function apply(ctx, options) {
      const showEfficiency = options === undefined || options === null || options.showEfficiency !== false;
      const requestedOrder = configValue(options, 'sidebarOrder');
      const sidebarOrder = typeof requestedOrder === 'number' && Number.isFinite(requestedOrder)
        ? requestedOrder : DEFAULT_SIDEBAR_ORDER;
      ctx.effect(() => {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-token-stats';
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => { tag.remove(); };
      }, 'dsh-token-stats: panel stylesheet');

      // The settings dialog mounts when the user opens it and unmounts on
      // close, so the nav row has to be marked whenever it appears rather than
      // once at load.
      //
      // The mark has to land before the browser paints the freshly mounted
      // dialog, or the shell's gear fallback is on screen for a moment and then
      // swaps to the bar chart. A MutationObserver callback already runs as a
      // microtask at the end of React's commit — after the nodes are in the
      // DOM, before the frame is painted — so the scan happens right there,
      // with no timer in between. The cost of being that hot is bounded two
      // ways: the callback inspects only the nodes just added, and it returns
      // immediately while our marker is still mounted, which is the state a
      // streaming conversation mutates through.
      ctx.effect(() => {
        let row = markNavRowIn(document);
        if (typeof MutationObserver !== 'function' || !document.body) return () => {};

        const isMarked = () => row !== null && row.isConnected && row.hasAttribute(NAV_ATTR);

        let sweep = 0;
        const backstop = () => {
          if (sweep !== 0) return;
          sweep = setTimeout(() => {
            sweep = 0;
            if (isMarked()) return;
            row = markNavRowIn(document) || row;
          }, NAV_SWEEP_MS);
        };

        const observer = new MutationObserver((records) => {
          if (isMarked()) return;
          for (const record of records) {
            for (const node of record.addedNodes) {
              // A label written into an already-mounted row arrives as a text
              // node, so resolve the enclosing button before giving up on it.
              if (node.nodeType === 3) {
                const owner = enclosingButton(node);
                if (owner !== null && markNavButton(owner) !== null) { row = owner; return; }
                continue;
              }
              if (node.nodeType !== 1) continue;
              const hit = markNavRowIn(node);
              if (hit !== null) { row = hit; return; }
            }
          }
          backstop();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return () => {
          observer.disconnect();
          if (sweep !== 0) clearTimeout(sweep);
        };
      }, 'dsh-token-stats: settings nav glyph');

      const locale = ctx.locale;
      const pickDict = (id) => (/^zh/i.test(String(id || '')) ? ZH : EN);
      const activeId = () => {
        try {
          const snapshot = locale.getSnapshot();
          return String((snapshot && snapshot.active) || '');
        } catch (e) { return ''; }
      };

      let bound = null;
      try {
        let ids = [];
        try {
          const snapshot = locale.getSnapshot();
          ids = Array.isArray(snapshot && snapshot.locales) ? snapshot.locales.map((d) => String(d.id)) : [];
        } catch (e) { /* fall back to the known pair */ }
        if (ids.length === 0) ids = ['en', 'zh'];
        for (const id of ids) {
          const off = locale.register(NS, id, pickDict(id));
          // The dictionary registration outlives the row, so tie it to the fiber.
          if (typeof off === 'function') ctx.effect(() => off);
        }
        bound = typeof locale.bind === 'function' ? locale.bind(NS) : null;
      } catch (e) { bound = null; }

      const translate = (key) => {
        if (bound !== null) {
          try {
            const value = bound(key);
            if (typeof value === 'string' && value !== key && value.length > 0) return value;
          } catch (e) { /* fall through to the literal dictionary */ }
        }
        const dict = pickDict(activeId());
        return dict[key] || EN[key] || key;
      };

      // The panel owns this subscription: the effect that creates it also
      // disposes it, so a remount cannot accumulate listeners.
      const subscribeLocale = (fn) => {
        try {
          return locale.subscribe(fn);
        } catch (e) { return undefined; }
      };

      const Panel = createPanel(ctx, { translate, subscribeLocale, showEfficiency });
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        { name: 'settings.section', id: PANEL_ID, order: 40, label: () => translate('title') },
        Panel,
      ));
      // The row's glyph. The registration id must equal the section id above; an
      // unmatched id simply never renders, so the two names have to stay in step.
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
        { name: 'settings.section.icon', id: PANEL_ID, order: 40 },
        SectionIcon,
      ));

      // The left-sidebar entry and the main page it selects. Both carry
      // PANEL_ID: the layout picks the page by the sidebar row's id, and the
      // glyph is the same bar chart the Settings row already uses. `order`
      // defaults to 50 so the Skills and Archived-sessions entries (order 40)
      // sit before it; `sidebarOrder` overrides it per profile without editing
      // this file.
      const TokenStatsPage = createStatsPage(Panel);
      ctx.slots.inject('main', () => ctx.slots.register(
        { name: 'main', key: PANEL_ID, locale: NS },
        TokenStatsPage,
      ));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: PANEL_ID, order: sidebarOrder, label: () => translate('title'), locale: NS },
        SectionIcon,
      ));
    }

    /**
     * One call into the host route.
     *
     * The route answers a JSON envelope and is same-origin, so the browser
     * attaches the platform's login cookie automatically. Transport faults and
     * failure envelopes are folded into the single `{ok:…}` shape the panel
     * speaks, so no caller has to tell them apart.
     *
     * @param method - endpoint name, matching a host-core method.
     * @param args - JSON payload.
     * @returns `{ok: true, …}` or `{ok: false, error}`.
     */
    function hostCall(method, args) {
      let pending;
      try {
        pending = fetch(CHANNEL + '/' + method, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args || {}),
        });
      } catch (e) {
        return Promise.resolve({ ok: false, error: String(e && e.message ? e.message : e) });
      }
      return Promise.resolve(pending).then(
        (res) =>
          res.json().then(
            (envelope) => {
              if (envelope && envelope.ok) return envelope.value;
              const message = envelope && envelope.error
                ? (envelope.error.message || envelope.error.code || 'host call failed')
                : 'HTTP ' + res.status;
              return { ok: false, error: String(message) };
            },
            () => ({ ok: false, error: 'HTTP ' + res.status + ' with a non-JSON body' }),
          ),
        (e) => ({ ok: false, error: String(e && e.message ? e.message : e) }),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.__test = {
      CSS,
      EN,
      ZH,
      NS,
      PANEL_ID,
      DEFAULT_SIDEBAR_ORDER,
      NAV_ATTR,
      CHANNEL,
      markNavButton,
      markNavRowIn,
      enclosingButton,
      formatFull,
      formatUnits,
      formatUnitsExact,
      formatDuration,
      summarizeEfficiency,
      metricOf,
      dayKeyOf,
      parseDay,
      eachDay,
      addDays,
      prepare,
      presetRange,
      intensityOf,
      heatColor,
      ringPath,
      smoothPath,
      granularityFor,
      bucketize,
      tickIndices,
      heatmapWeeks,
      gridGeometry,
      viewSlotHeight,
      dayDiff,
      pagerFor,
      staleFollowUp,
      staleRetryDelay,
      STALE_MAX_TRIES,
      SCAN_MAX_TRIES,
      SCAN_RETRY_MS,
      SCAN_RETRY_RAMP,
      AUTO_REFRESH_MS,
      FALLBACK_POLL_MS,
      modelLabel,
      colorClass,
      components: { Segmented, Card, SectionIcon, Heatmap, WeeklyBars, TrendChart, DonutChart, EfficiencySection },
      createPanel,
      seedPayload: (value) => { panelCache = value; },
      // The shim never runs effects, so a measured width cannot be produced by
      // rendering. Seeding it is how a test proves a remount starts from the
      // last real width instead of from zero.
      seedMeasuredWidth: (value) => { lastMeasuredWidth = typeof value === 'number' ? value : 0; },
      measuredWidth: () => lastMeasuredWidth,
    };
    return module.exports;
  },
});
