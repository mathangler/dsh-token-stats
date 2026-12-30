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
    // The test shim intentionally implements only the classic hooks. Keep the
    // memoization/stable-callback paths safe there while using the real hooks in the
    // browser; a missing React.memo simply degrades to the plain component.
    const useMemo = typeof React.useMemo === 'function' ? (fn, deps) => React.useMemo(fn, deps) : (fn) => fn();
    const useCallback = typeof React.useCallback === 'function' ? (fn, deps) => React.useCallback(fn, deps) : (fn) => fn;
    const memoComponent = typeof React.memo === 'function' ? (component) => React.memo(component) : (component) => component;
    // Synced Config refs expose getSnapshot/subscribe; read them through React's store
    // hook so a runtime config change (not just the initial apply) reaches the panel.
    const useStoreHook = typeof React.useSyncExternalStore === 'function'
      ? (subscribe, getSnapshot) => React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      : null;

    /**
     * Read a synced config field without losing runtime changes.
     * @param options - the row's Config object or plain options object.
     * @param key - field name.
     * @param fallback - value when the field is absent/undefined.
     * @returns current field value.
     */
    function useSyncedConfigValue(options, key, fallback) {
      let source;
      try {
        source = options === undefined || options === null ? undefined : options[key];
      } catch (e) {
        source = undefined;
      }
      if (source !== undefined && source !== null && typeof source === 'object' && typeof source.get === 'function') {
        const read = () => {
          try {
            const value = source.get();
            return value === undefined ? fallback : value;
          } catch (e) {
            return fallback;
          }
        };
        if (useStoreHook !== null && typeof source.subscribe === 'function') {
          return useStoreHook((listener) => source.subscribe(listener), read);
        }
        return read();
      }
      return source === undefined ? fallback : source;
    }

    /** Route prefix owned by the host half; must match lib/index.js. */
    const CHANNEL = '/token-stats';

    /** Locale namespace for this panel's dictionary. */
    const NS = 'dsh-token-stats';

    /** The panel's id in Settings and in the left sidebar / main area. */
    const PANEL_ID = 'token-stats';

    /**
     * Sidebar position when the row config does not say otherwise.
     *
     * Shipped entries sit below 50. This panel starts at 50, leaving room on both
     * sides for other entries. Override the row's `sidebarOrder` config to move it
     * without editing code.
     */
    const DEFAULT_SIDEBAR_ORDER = 50;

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

/** One request may not hang the panel forever; the press wait itself is 500ms. */
const REQUEST_TIMEOUT_MS = 12000;

/** SSE change frames are coalesced into one quiet summary in this window. */
const QUIET_COALESCE_MS = 275;

/** Distinct color slots for named models; slot 8 is reserved for folded/unattributed. */
const MODEL_COLOR_SLOTS = 8;

/** Versioned browser-local preference storage; UI choices never leave this browser. */
const PREF_STORAGE_KEY = 'dsh-token-stats.preferences';
const PREF_VERSION = 1;

/** Matches the client-side calendar guard in eachDay(). */
const MAX_CUSTOM_RANGE_DAYS = 4000;

const PREF_METRICS = ['all', 'total', 'input', 'output', 'cacheRead', 'cacheWrite'];
const PREF_VIEWS = ['daily', 'weekly'];
const PREF_MODEL_RANGES = ['7', '30', '90', 'year', 'all', 'custom'];
const PREF_EFF_RANGES = ['today', '7', '30', '90', 'year', 'all', 'custom'];

    /** Model keys the host reserves for folded slices. */
    const OTHER_KEY = '__other__';
    const UNKNOWN_KEY = '__unknown__';

    /** Everything the panel can say, in both locales. */
    const EN = {
      title: 'Usage',
      loading: 'Reading session logs…',
      refresh: 'Refresh',
      refreshing: 'Updating…',
      catchingUp: 'Background catch-up…',
      errTimeout: 'Request timed out. Showing the last verified numbers.',
      errNetwork: 'Network error. Showing the last verified numbers.',
      errBadResponse: 'The host returned a response that could not be read.',
      errUnexpected: 'Unexpected response from the host.',
      errHost: 'Host error: {message}',
      localeTag: 'en-US',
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
      rangeCustom: 'Custom',
      rangeFrom: 'From',
      rangeTo: 'To',
      rangeErrIncomplete: 'Pick both a start and an end date.',
      rangeErrOrder: 'The start date cannot be after the end date.',
      rangeErrFuture: 'The end date cannot be later than today.',
      rangeErrLong: 'The range cannot exceed 4000 days.',
      rangeStill: 'Still showing {from} → {to}',
      datePlaceholder: 'Pick date',
      prevMonth: 'Previous month',
      nextMonth: 'Next month',
      filterBarAria: 'Token metric and model filters',
      modelFilter: 'Models',
      allModels: 'All models',
      modelsSelected: '{n} models selected',
      modelFilterHint: 'Applies to token KPIs and charts. Efficiency stays global.',
      hideModel: 'Remove {name} from the model filter',
      modelMenuTitle: 'Choose models ({n}/{total})',
      selectAll: 'Select all',
      onlyModel: 'Only {name}',
      onlyModelShort: 'Only',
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
      effPerTurnCaliber: 'caliber: {metric}',
      effUsageCompositionNote: 'All tokens, independent of the metric selected above.',
      effModelScope: 'Efficiency covers all models, independent of the model filter.',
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
      heatLegendLess: 'Less',
      heatLegendMore: 'More',
      heatLegendAria: 'Darker cells mean higher daily usage',
      emptyTitle: 'No token usage yet',
      emptyBody: 'Start using DSH and token usage from local session logs will be summarized here automatically.',
      emptyHint: 'Everything is calculated locally; no prompt or usage content leaves this machine.',
      chartPointAria: '{label}: {value} tokens',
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
      catchingUp: '后台补齐中…',
      errTimeout: '请求超时，仍显示上次校验过的数字。',
      errNetwork: '网络错误，仍显示上次校验过的数字。',
      errBadResponse: '宿主返回了无法解析的响应。',
      errUnexpected: '宿主返回了无法识别的响应。',
      errHost: '宿主错误：{message}',
      localeTag: 'zh-CN',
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
      rangeCustom: '自定义',
      rangeFrom: '开始',
      rangeTo: '结束',
      rangeErrIncomplete: '请选择完整的起止日期。',
      rangeErrOrder: '开始日期不能晚于结束日期。',
      rangeErrFuture: '结束日期不能晚于今天。',
      rangeErrLong: '日期范围不能超过 4000 天。',
      rangeStill: '当前仍按 {from} → {to} 统计',
      datePlaceholder: '选择日期',
      prevMonth: '上个月',
      nextMonth: '下个月',
      filterBarAria: '计量口径与模型筛选',
      modelFilter: '模型',
      allModels: '全部模型',
      modelsSelected: '已选 {n} 个模型',
      modelFilterHint: '作用于 Token 指标与图表；效率卡仍按全部模型统计。',
      hideModel: '从模型筛选中移除 {name}',
      modelMenuTitle: '选择模型（{n}/{total}）',
      selectAll: '全选',
      onlyModel: '仅看 {name}',
      onlyModelShort: '仅看',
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
      effPerTurnCaliber: '口径：{metric}',
      effUsageCompositionNote: '全部 token 构成，不随顶部计量口径变化。',
      effModelScope: '效率按全部模型统计，不受模型筛选影响。',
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
      heatLegendLess: '少',
      heatLegendMore: '多',
      heatLegendAria: '颜色越深，当日用量越高',
      emptyTitle: '还没有用量记录',
      emptyBody: '开始使用 DSH 后，本地会话日志中的 Token 用量会自动汇总到这里。',
      emptyHint: '所有统计都在本机计算，不会上传提示词或用量内容。',
      chartPointAria: '{label}：{value} tokens',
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
      // One shared type scale for every surface this plugin draws (including a
      // tooltip portaled out of the root): relative to the host content size,
      // clamped so the layout never collapses or runs away. Line heights grow
      // with their own step and keep the shipped pixels at the 14px default.
      '.dts-root,.dts-tip{--dts-fs-12:clamp(12px,calc(var(--dsh-content-font-size,14px) - 2px),17px);--dts-fs-13:clamp(13px,calc(var(--dsh-content-font-size,14px) - 1px),19px);--dts-fs-14:clamp(13px,var(--dsh-content-font-size,14px),22px);--dts-fs-15:clamp(14px,calc(var(--dsh-content-font-size,14px) + 1px),23px);--dts-fs-16:clamp(15px,calc(var(--dsh-content-font-size,14px) + 2px),24px);--dts-fs-20:clamp(18px,calc(var(--dsh-content-font-size,14px) + 6px),28px);--dts-lh-12:calc(var(--dts-fs-12) + 6px);--dts-lh-13:calc(var(--dts-fs-13) + 7px);--dts-lh-14:calc(var(--dts-fs-14) + 4px);--dts-lh-15:calc(var(--dts-fs-15) + 5px);--dts-lh-16:calc(var(--dts-fs-16) + 8px);--dts-lh-20:calc(var(--dts-fs-20) + 8px);--dts-bar-name-width:calc(var(--dts-fs-12) * 4 + 8px);--dts-bar-indent:calc(var(--dts-bar-name-width) + 10px)}',
      '.dts-root{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary);font:inherit;--dts-surface-fill:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-3));--dts-surface-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4))}',
      '.dts-head{position:sticky;top:0;z-index:6;display:flex;align-items:center;gap:12px;padding:12px 0;background:var(--dsw-alias-bg-layer-2)}',
      '.dts-head-title{font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);font-weight:600;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dts-head-right{margin-left:auto;display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:nowrap}',
      '.dts-topbar{min-width:0}',
      '.dts-filterbar{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;padding:2px 0 10px}',
      '.dts-filter-group{display:inline-flex;align-items:center;gap:6px;min-width:0}',
      '.dts-model-filter{position:relative}',
      '.dts-model-trigger{display:inline-flex;align-items:center;gap:6px;height:28px;box-sizing:border-box;max-width:260px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-primary);background:transparent;cursor:pointer;white-space:nowrap}',
      '.dts-model-trigger::after{content:"\\25BE";font-size:10px;color:var(--dsw-alias-label-tertiary);flex:none}',
      '.dts-model-filter[data-open="1"] .dts-model-trigger::after{content:"\\25B4"}',
      '.dts-model-trigger:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-model-trigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-model-menu{position:absolute;left:0;top:calc(100% + 6px);z-index:20;width:280px;max-width:min(320px,calc(100vw - 32px));padding:8px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay));backdrop-filter:var(--dsw-menu-backdrop-filter,none);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,0 4px 16px var(--dsw-alias-bg-mask-drop));display:flex;flex-direction:column;gap:6px}',
      '.dts-model-menu-head{display:flex;align-items:center;gap:8px;padding:0 4px 4px;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dts-model-menu-title{flex:1;min-width:0;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.dts-model-selectall{flex:none;border:0;background:transparent;font:inherit;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-primary);cursor:pointer;padding:2px 4px;border-radius:var(--dsw-radius-sm);text-decoration:underline;text-underline-offset:2px}',
      '.dts-model-selectall:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-model-selectall:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-model-selectall[disabled]{opacity:.4;cursor:default;text-decoration:none}',
      '.dts-model-options{display:flex;flex-direction:column;gap:1px;max-height:248px;overflow:auto}',
      '.dts-model-row{display:flex;align-items:center;gap:4px;border-radius:var(--dsw-radius-md)}',
      '.dts-model-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-model-option{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:6px 8px;border-radius:var(--dsw-radius-md);font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.dts-model-option input{flex:none;margin:0;accent-color:var(--dsw-static-blue-500)}',
      '.dts-model-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dts-model-only{flex:none;border:0;background:transparent;font:inherit;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary);padding:4px 6px;border-radius:var(--dsw-radius-sm);cursor:pointer;opacity:0;transition:opacity .16s,color .16s,background .16s}',
      '.dts-model-row:hover .dts-model-only,.dts-model-row:focus-within .dts-model-only{opacity:1}',
      '.dts-model-only:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-model-only:focus-visible{opacity:1;outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '@media (hover:none){.dts-model-only{opacity:1}}',
      '.dts-model-foot{display:flex;align-items:center;gap:8px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.dts-model-hint{flex:1;min-width:0;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary)}',
      '@media (max-width:560px){.dts-model-menu{left:auto;right:0}}',
      // Standalone page opened from the left sidebar: the same panel as the
      // Settings section, in the host's 960px page column (Plugins /
      // Automations). It owns its scroll region; the top inset sits on the
      // column so the sticky header can pin flush while scrolling.
      '.dts-page{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}',
      '.dts-page-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}',
      '.dts-page-content{box-sizing:border-box;min-height:100%;max-width:calc(960px + 2 * clamp(24px, 4vw, 48px));margin:0 auto;padding:calc(28px + var(--dsh-frame-top-clearance, 0px)) clamp(24px, 4vw, 48px) 48px}',
      '.dts-page .dts-root{height:auto;min-height:100%;--dts-surface-fill:var(--dsw-alias-bg-layer-3);--dts-surface-stroke:var(--dsw-alias-border-l4)}',
      '.dts-page .dts-topbar{position:sticky;top:0;z-index:6;background:var(--dsw-alias-bg-base)}',
      '.dts-page .dts-head{position:static;z-index:auto;background:var(--dsw-alias-bg-base);padding:12px 0}',
      '.dts-page .dts-head-title{font-size:var(--dts-fs-20);line-height:var(--dts-lh-20);font-weight:500}',
      '.dts-updated{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-tertiary);min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dts-status-slot{display:inline-flex;align-items:center;min-width:0}',
      // A quiet pulse instead of a spinner: the panel keeps showing the last
      // figures while the host rescans, so there is nothing to block on.
      '.dts-refreshing{display:inline-flex;align-items:center;gap:5px}',
      '.dts-refreshing::before{content:"";width:5px;height:5px;border-radius:50%;background-color:var(--dsw-static-blue-400);animation:dts-pulse 1.1s ease-in-out infinite}',
      '@keyframes dts-pulse{0%,100%{opacity:.2}50%{opacity:1}}',
      '@media (prefers-reduced-motion:reduce){.dts-root,.dts-root *,.dts-root *::before,.dts-root *::after,.dts-tip{animation:none!important;transition:none!important;scroll-behavior:auto!important}}',
      '.dts-body{display:flex;flex-direction:column;gap:10px;padding-bottom:24px}',
      '.dts-btn{flex:none;font:inherit;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);height:28px;padding:0 12px;border-radius:var(--dsw-radius-xl);border:.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .16s,background .16s}',
      '.dts-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-btn[aria-disabled="true"]{opacity:.4;cursor:default}',
      '.dts-btn[aria-disabled="true"]:hover{background:transparent}',
      '.dts-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(148px,1fr));gap:12px}',
      // The standalone page has room for a balanced 3x2 grid; narrower
      // viewports step down to 2 and then 1 column. The Settings dialog keeps
      // its own compact auto-fit grid.
      '.dts-page .dts-cards{grid-template-columns:repeat(3,minmax(0,1fr))}',
      '@media (max-width:720px){.dts-page .dts-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media (max-width:480px){.dts-page .dts-cards{grid-template-columns:minmax(0,1fr)}}',
      '.dts-page .dts-card-sub{white-space:nowrap}',
      // Surfaces follow the shell's settings-card material: the root supplies
      // the settings-card tokens (page view overrides them to the main page
      // surface), and the radius comes from the host's corner scale.
      '.dts-card{border:.5px solid var(--dts-surface-stroke);border-radius:var(--dsw-radius-xl);background:var(--dts-surface-fill);padding:14px 16px}',
      '.dts-card-label{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-secondary)}',
      '.dts-card-value{font-size:var(--dts-fs-20);line-height:var(--dts-lh-20);font-variant-numeric:tabular-nums;margin-top:2px}',
      '.dts-card-sub{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-tertiary);margin-top:2px}',
      '.dts-card-exact{cursor:default}',
      '.dts-card-exact:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-eff-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dts-eff-details{margin-top:10px}',
      '.dts-eff-summary{display:flex;align-items:center;gap:6px;cursor:pointer;list-style:none;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-secondary)}',
      '.dts-eff-summary::-webkit-details-marker{display:none}',
      '.dts-eff-summary::before{content:"\\25B8";font-size:10px;color:var(--dsw-alias-label-tertiary)}',
      '.dts-eff-details[open] .dts-eff-summary::before{content:"\\25BE"}',
      '.dts-eff-table{width:100%;border-collapse:collapse;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);font-variant-numeric:tabular-nums;margin-top:8px}',
      '.dts-eff-table th{font-weight:400;text-align:left;color:var(--dsw-alias-label-tertiary);padding:4px 0;border-bottom:.5px solid var(--dsw-alias-border-l4)}',
      '.dts-eff-table td{padding:5px 0;border-bottom:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}',
      '.dts-eff-table tbody tr:last-child td{border-bottom:0}',
      // Scoped to the table so it wins over `.dts-eff-table th{text-align:left}`: a bare
      // `.dts-eff-num` (one class) lost to that (one class + one element), so every
      // numeric header sat at the left edge of its column while its numbers sat at the
      // right edge — same column box (measured left/right equal), opposite ends.
      '.dts-eff-table .dts-eff-num{text-align:right}',
      '.dts-eff-day{color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dts-eff-flag{font-size:10px;line-height:15px;padding:0 5px;border-radius:var(--dsw-radius-sm);margin-left:6px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary)}',
      // The efficiency card's own furniture: four framed figures and two composition
      // bars. The frames are the shell's card surface, so the section reads as part of
      // the same panel rather than a widget bolted on.
      '.dts-eff-boxes{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:12px;margin-top:12px}',
      '.dts-eff-box{padding:12px 14px}',
      '.dts-eff-box .dts-card-value{font-size:var(--dts-fs-20);line-height:var(--dts-lh-20)}',
      '.dts-bar-block{margin-top:12px}',
      '.dts-bar{display:flex;align-items:center;gap:10px}',
      '.dts-bar-name{flex:none;width:var(--dts-bar-name-width);font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-secondary)}',
      '.dts-bar-track{flex:1;display:flex;height:10px;border-radius:var(--dsw-radius-sm);overflow:hidden;background:var(--dsw-alias-bg-layer-1)}',
      '.dts-bar-track i{display:block;flex:none;height:100%}',
      '.dts-bar-legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:4px;padding-left:var(--dts-bar-indent);font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dts-bar-legend i{display:inline-block;width:8px;height:8px;border-radius:var(--dsw-radius-xs);margin-right:5px}',
      '.dts-bar-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin:2px 0 0;padding-left:var(--dts-bar-indent)}',
      // Fixed widths keep the header and the numbers in the same columns at any panel
      // width; auto layout let a long header name push its own numbers sideways.
      '.dts-eff-table{table-layout:fixed}',
      '.dts-eff-table col.dts-col-day{width:16%}',
      '.dts-eff-table col.dts-col-num{width:14%}',
      '.dts-eff-table col.dts-col-wide{width:28%}',
      '.dts-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dts-row-label{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-secondary);margin-right:2px}',
      '.dts-seg{display:inline-flex;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);overflow:hidden}',
      '.dts-seg-btn{font:inherit;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);height:28px;padding:0 12px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background .16s,color .16s}',
      '.dts-seg-btn:hover{color:var(--dsw-alias-label-secondary)}',
      '.dts-seg-btn[data-on="1"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dts-seg-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-border-l3)}',
      // Paging the day-scale views. The group echoes the segmented control's pill so
      // the two read as one control row, and the text between the arrows states which
      // stretch of history is on screen — without it, paging back would leave no way
      // to tell how far back you are.
      '.dts-pager{display:inline-flex;align-items:center;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);padding:2px}',
      '.dts-page-btn{font:inherit;font-size:var(--dts-fs-14);line-height:var(--dts-lh-14);min-width:24px;min-height:24px;width:calc(var(--dts-fs-14) + 10px);height:calc(var(--dts-fs-14) + 10px);padding:0;border:0;border-radius:var(--dsw-radius-lg);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .16s,color .16s}',
      '.dts-page-btn:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dts-page-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-border-l3)}',
      // Dimmed rather than hidden: an arrow that vanishes would move the control under
      // the pointer and hide the very fact that history exists in that direction.
      '.dts-page-btn[disabled]{opacity:.32;cursor:default}',
      '.dts-page-range{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;padding:0 4px;white-space:nowrap}',
      '.dts-range-controls{display:flex;align-items:center;justify-content:flex-end;gap:6px 8px;flex-wrap:wrap;min-width:0}',
      '.dts-custom-range{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}',
      '.dts-date-field{position:relative;display:inline-flex;align-items:center;gap:4px;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-secondary)}',
      '.dts-date-trigger{display:inline-flex;align-items:center;gap:6px;height:28px;box-sizing:border-box;padding:0 6px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap}',
      '.dts-date-trigger:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-date-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dts-date-trigger svg{flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.dts-date-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:40;width:232px;padding:8px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay));backdrop-filter:var(--dsw-menu-backdrop-filter,none);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,0 4px 16px var(--dsw-alias-bg-mask-drop));display:flex;flex-direction:column;gap:4px}',
      '.dts-date-head{display:flex;align-items:center;justify-content:space-between;gap:4px}',
      '.dts-date-title{flex:1;min-width:0;font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);text-align:center;color:var(--dsw-alias-label-primary)}',
      '.dts-date-nav{display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dts-date-nav:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-date-nav[disabled]{opacity:.35;cursor:default}',
      '.dts-date-nav:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dts-date-grid{display:flex;flex-direction:column;gap:2px}',
      '.dts-date-week{display:grid;grid-template-columns:repeat(7,1fr);gap:2px}',
      '.dts-date-weekday{display:flex;align-items:center;justify-content:center;height:22px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dts-date-cell{display:flex;align-items:center;justify-content:center;height:28px;border-radius:var(--dsw-radius-sm);font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);cursor:pointer;outline:none}',
      '.dts-date-cell:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-date-cell:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dts-date-cell[aria-current="date"]{box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l3)}',
      '.dts-date-cell-selected{background:var(--dsw-alias-button-ghost-active-fill);box-shadow:inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border)}',
      '.dts-date-cell-disabled{color:var(--dsw-alias-label-tertiary);opacity:.45;cursor:default}',
      '.dts-date-cell-disabled:hover{background:transparent}',
      '.dts-date-blank{height:28px}',
      '.dts-custom-sep{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-tertiary)}',
      '.dts-range-msg{flex-basis:100%;font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary);text-align:right}',
      '.dts-section{border:.5px solid var(--dts-surface-stroke);border-radius:var(--dsw-radius-xl);background:var(--dts-surface-fill);padding:14px 16px;display:flex;flex-direction:column;gap:14px}',
      '.dts-subsection{display:flex;flex-direction:column;gap:10px}',
      // The shell separates settings rows with a border-l2 hairline; the same
      // divider keeps the two model-scoped charts visibly distinct without a
      // second card.
      '.dts-subsection+.dts-subsection{border-top:.5px solid var(--dsw-alias-border-l2);padding-top:14px}',
      '.dts-section-title{font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);font-weight:600}',
      '.dts-status{font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);color:var(--dsw-alias-label-secondary);padding:8px 0}',
      '.dts-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:44px 20px;border:.5px solid var(--dts-surface-stroke);border-radius:var(--dsw-radius-xl);background:var(--dts-surface-fill);text-align:center}',
      '.dts-empty-title{font-size:var(--dts-fs-15);line-height:var(--dts-lh-15);font-weight:600}',
      '.dts-empty-body{font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);color:var(--dsw-alias-label-secondary);max-width:44em}',
      '.dts-empty-hint{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-tertiary);max-width:44em}',
      '.dts-error{font-size:var(--dts-fs-13);line-height:var(--dts-lh-13);color:var(--dsw-alias-state-error-primary);padding:8px 0}',
      '.dts-note{font-size:var(--dts-fs-12);line-height:var(--dts-lh-12);color:var(--dsw-alias-label-tertiary);margin:0}',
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
      // The tooltip can be portaled to the document body, outside `.dts-root`, so
      // it states its own font and uses the shared scale variables above.
      '.dts-tip{position:fixed;z-index:1100;pointer-events:none;max-width:320px;white-space:normal;overflow-wrap:anywhere;padding:6px 8px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,inherit);font-size:var(--dts-fs-12);line-height:calc(var(--dts-fs-12) + 4px);box-shadow:0 2px 8px var(--dsw-alias-bg-mask-drop)}',
      '.dts-tip-head{color:var(--dsw-alias-label-secondary)}',
      '.dts-tip-row{display:flex;align-items:center;gap:6px}',
      '.dts-tip-value{margin-left:auto;padding-left:10px;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.dts-axis{font-size:10px;fill:var(--dsw-alias-label-tertiary)}',
      '.dts-grid{stroke:var(--dsw-alias-border-l1);stroke-width:.5}',
      // A tick per labelled x, so every time-series chart shows the same
      // structure even where no data was recorded.
      '.dts-tick{stroke:var(--dsw-alias-border-l1);stroke-width:.5}',
      '.dts-dot-empty{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:1;opacity:.55}',
      '.dts-donut-slice,.dts-week-bar,.dts-dot,.dts-cell{transition:opacity .16s}',
      '.dts-donut-slice:hover,.dts-week-bar:hover{opacity:.75}',
      '.dts-swatch{flex:none;width:8px;height:8px;border-radius:var(--dsw-radius-xs);background-color:currentColor}',
      '.dts-legend{display:flex;flex-direction:column;gap:6px;min-width:180px}',
      '.dts-legend-row{display:flex;align-items:center;gap:8px;font-size:var(--dts-fs-12);line-height:var(--dts-lh-12)}',
      '.dts-legend-btn{border:0;background:transparent;font:inherit;color:inherit;padding:0;text-align:left;cursor:pointer;border-radius:var(--dsw-radius-md)}',
      '.dts-legend-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dts-legend-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
      '.dts-legend-name{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dts-legend-value{margin-left:auto;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.dts-pie-wrap{display:flex;align-items:center;gap:20px;flex-wrap:wrap}',
      '.dts-donut-total{font-size:var(--dts-fs-15);line-height:var(--dts-lh-15);font-weight:600;fill:var(--dsw-alias-label-primary)}',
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
      '.dts-cell{width:100%;aspect-ratio:1/1;box-sizing:border-box;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2)}',
      '.dts-cell:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:1px}',
      '.dts-week-hit:focus-visible,.dts-trend-hit:focus-visible{outline:none;stroke:var(--dsw-alias-border-l3);stroke-width:1.5}',
      '.dts-heat-legend{display:inline-flex;align-items:center;gap:4px;font-size:10px;line-height:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.dts-heat-legend i{display:inline-block;width:8px;height:8px;border-radius:var(--dsw-radius-xs)}',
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
    ].join('');

    /** Two-digit zero padding. */
    function pad2(value) {
      return value < 10 ? '0' + value : String(value);
    }

    /** `YYYY-MM-DD` for a Date, in local time. */
    function dayKeyOf(date) {
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }

    /** Whether a value is a literal `YYYY-MM-DD` day key. */
    function isDayKey(value) {
      return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    }

    /**
     * The day the host calls "today", falling back to this browser's local day.
     *
     * The host buckets days by its own local clock and is the only party that knows
     * which date its newest bucket belongs to. A remote browser in another timezone
     * must not anchor presets on a different calendar day.
     * @param candidate - `payload.today`, possibly absent on older hosts.
     * @returns a valid day key.
     */
    function resolveTodayKey(candidate) {
      return isDayKey(candidate) ? candidate : dayKeyOf(new Date());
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

    /** A fresh, valid default preference record. */
    function defaultPreferences() {
      return {
        metric: 'all',
        view: 'daily',
        preset: '30',
        effPreset: 'today',
        customModel: { from: '', to: '' },
        customEff: { from: '', to: '' },
        models: null,
      };
    }

    /** Keep only complete, ordered, bounded custom ranges. */
    function sanitizeCustomRange(value) {
      const empty = { from: '', to: '' };
      if (value === null || typeof value !== 'object') return empty;
      const from = typeof value.from === 'string' ? value.from : '';
      const to = typeof value.to === 'string' ? value.to : '';
      if (!isDayKey(from) || !isDayKey(to)) return empty;
      if (from > to || dayDiff(from, to) + 1 > MAX_CUSTOM_RANGE_DAYS) return empty;
      return { from, to };
    }

    /** Validate one stored preference document without trusting any field. */
    function sanitizePreferences(raw) {
      const defaults = defaultPreferences();
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
      if (raw.version !== PREF_VERSION) return defaults;
      const metric = PREF_METRICS.includes(raw.metric) ? raw.metric : defaults.metric;
      const view = PREF_VIEWS.includes(raw.view) ? raw.view : defaults.view;
      const customModel = sanitizeCustomRange(raw.customModel);
      const customEff = sanitizeCustomRange(raw.customEff);
      let preset = PREF_MODEL_RANGES.includes(raw.preset) ? raw.preset : defaults.preset;
      let effPreset = PREF_EFF_RANGES.includes(raw.effPreset) ? raw.effPreset : defaults.effPreset;
      if (preset === 'custom' && customModel.from === '') preset = defaults.preset;
      if (effPreset === 'custom' && customEff.from === '') effPreset = defaults.effPreset;
      let models = null;
      if (Array.isArray(raw.models)) {
        const unique = [...new Set(raw.models.filter((key) => typeof key === 'string' && key.length > 0))];
        models = unique.length > 0 ? unique : null;
      }
      return { metric, view, preset, effPreset, customModel, customEff, models };
    }

    /** Resolve the browser storage without making unit tests depend on a real one. */
    function preferenceStorage(explicit) {
      if (explicit !== undefined) return explicit;
      try {
        return typeof window !== 'undefined' && window !== null ? window.localStorage : undefined;
      } catch (e) {
        return undefined;
      }
    }

    /** Read UI preferences; malformed, absent or blocked storage falls back cleanly. */
    function readPreferences(storage) {
      try {
        const store = preferenceStorage(storage);
        if (store === undefined || store === null || typeof store.getItem !== 'function') return defaultPreferences();
        const text = store.getItem(PREF_STORAGE_KEY);
        if (typeof text !== 'string' || text.length === 0) return defaultPreferences();
        return sanitizePreferences(JSON.parse(text));
      } catch (e) {
        return defaultPreferences();
      }
    }

    /** Persist UI preferences; storage failures are deliberately silent. */
    function savePreferences(prefs, storage) {
      try {
        const store = preferenceStorage(storage);
        if (store === undefined || store === null || typeof store.setItem !== 'function') return false;
        store.setItem(PREF_STORAGE_KEY, JSON.stringify(Object.assign({}, sanitizePreferences(Object.assign({}, prefs, { version: PREF_VERSION })), { version: PREF_VERSION })));
        return true;
      } catch (e) {
        return false;
      }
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
        for (let i = 0; i < table.length; i += 1) {
          const entry = table[i];
          const scale = entry[0];
          if (n >= scale) {
            const scaled = n / scale;
            const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
            const rounded = Number(scaled.toFixed(digits));
            // Rounding 999.5K to 1000K is not a valid reading: promote it to the next
            // larger unit and format there, so the value and the suffix agree.
            const larger = i > 0 ? table[i - 1] : undefined;
            if (larger !== undefined && rounded * scale >= larger[0]) {
              const nextScaled = n / larger[0];
              const nextDigits = nextScaled >= 100 ? 0 : nextScaled >= 10 ? 1 : 2;
              return String(Number(nextScaled.toFixed(nextDigits))) + larger[1];
            }
            return String(rounded) + entry[1];
          }
        }
      }
      return formatFull(n, t('localeTag'));
    }

    /**
     * Unit form plus the exact count, for tooltips.
     *
     * The separator follows the UI locale rather than the browser's: Chinese
     * uses full-width parentheses, English the ordinary spaced pair.
     */
    function formatUnitsExact(value, t) {
      const n = Math.round(Number(value) || 0);
      const localeTag = t('localeTag');
      const units = formatUnits(n, t);
      const full = formatFull(n, localeTag);
      if (units === full) return units;
      const chinese = typeof localeTag === 'string' && /^zh/i.test(localeTag);
      return chinese ? units + '\uff08' + full + '\uff09' : units + ' (' + full + ')';
    }

    /** Full token count with thousands separators, grouped in the UI locale when given. */
    function formatFull(value, localeTag) {
      return Math.round(Number(value) || 0).toLocaleString(localeTag || undefined);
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

    /** Stable 32-bit FNV-1a hash of a model key. */
    function hashModelKey(key) {
      const text = String(key);
      let hash = 2166136261;
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return hash >>> 0;
    }

    /**
     * Give every model a stable color slot.
     *
     * `prior` is the previous key → slot map: a model that was already on screen keeps
     * its slot when the host reorders it by usage, and a newly seen model takes the first
     * free slot after its hash preference. Without a prior map the assignment is still
     * deterministic (keys are hashed in sorted order). Unattributed/folded slices always
     * use the neutral slot 8.
     * @param keys - model keys, in whatever order the payload carries.
     * @param prior - optional Map from a previous assignment.
     * @returns a Map key → slot.
     */
    function assignModelColors(keys, prior) {
      const list = Array.isArray(keys) ? keys : [];
      const out = new Map();
      const used = new Set();
      const special = (key) => key === OTHER_KEY || key === UNKNOWN_KEY;
      if (prior !== undefined && prior !== null && typeof prior.get === 'function') {
        for (const key of list) {
          if (special(key)) continue;
          const slot = prior.get(key);
          if (Number.isInteger(slot) && slot >= 0 && slot < MODEL_COLOR_SLOTS && !used.has(slot)) {
            out.set(key, slot);
            used.add(slot);
          }
        }
      }
      const remaining = list.filter((key) => !out.has(key) && !special(key)).sort();
      for (const key of remaining) {
        let slot = -1;
        if (used.size < MODEL_COLOR_SLOTS) {
          let candidate = hashModelKey(key) % MODEL_COLOR_SLOTS;
          for (let step = 0; step < MODEL_COLOR_SLOTS; step += 1) {
            if (!used.has(candidate)) { slot = candidate; break; }
            candidate = (candidate + 1) % MODEL_COLOR_SLOTS;
          }
        }
        if (slot < 0) slot = 8;
        out.set(key, slot);
        if (slot < MODEL_COLOR_SLOTS) used.add(slot);
      }
      for (const key of list) if (special(key) && !out.has(key)) out.set(key, 8);
      return out;
    }

    /** Decorate a prepared model with its color slot without mutating shared tables. */
    function colorModel(prepared, colors) {
      const map = colors !== undefined && colors !== null ? colors : new Map();
      return Object.assign({}, prepared, {
        models: prepared.models.map((entry, index) => Object.assign({}, entry, {
          color: map.has(entry.key) ? map.get(entry.key) : Math.min(8, index),
        })),
      });
    }

    /**
     * Place a viewport-fixed tooltip near an anchor.
     *
     * Prefers above the anchor, flips below when there is no room, and clamps both axes
     * so a long model name or a chart at the edge of the viewport can never push the
     * tooltip off-screen. Returned coordinates are the top-left corner.
     * @param anchor - `{ x, y }` in viewport (client) pixels.
     * @param size - estimated `{ width, height }` of the tooltip.
     * @param viewport - `{ width, height }` of the viewport.
     * @returns `{ left, top, placement, horizontal }`.
     */
    function placeTooltip(anchor, size, viewport) {
      const margin = 8;
      const gap = 10;
      const vw = viewport !== undefined && viewport !== null && viewport.width > 0 ? viewport.width : 1280;
      const vh = viewport !== undefined && viewport !== null && viewport.height > 0 ? viewport.height : 800;
      const rawWidth = size !== undefined && size !== null && size.width > 0 ? size.width : 160;
      const rawHeight = size !== undefined && size !== null && size.height > 0 ? size.height : 48;
      const width = Math.max(0, Math.min(rawWidth, Math.max(0, vw - margin * 2)));
      const height = Math.max(0, Math.min(rawHeight, Math.max(0, vh - margin * 2)));
      const ax = anchor !== undefined && anchor !== null && Number.isFinite(anchor.x) ? anchor.x : vw / 2;
      const ay = anchor !== undefined && anchor !== null && Number.isFinite(anchor.y) ? anchor.y : vh / 2;
      let placement = 'above';
      let top = ay - gap - height;
      if (top < margin) {
        if (ay + gap + height <= vh - margin) {
          placement = 'below';
          top = ay + gap;
        } else {
          placement = 'clamped';
          top = Math.max(margin, Math.min(vh - margin - height, ay - gap - height));
        }
      }
      let horizontal = 'center';
      let left = ax - width / 2;
      if (left < margin) {
        horizontal = 'right';
        left = ax;
      } else if (left + width > vw - margin) {
        horizontal = 'left';
        left = ax - width;
      }
      left = Math.max(margin, Math.min(vw - margin - width, left));
      top = Math.max(margin, Math.min(vh - margin - height, top));
      return { left: Math.round(left), top: Math.round(top), placement, horizontal };
    }

    /** Short clock in the active locale (used for "updated at"). */
    function formatClock(ms, localeTag) {
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return '';
      try {
        return date.toLocaleTimeString(localeTag || undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } catch (e) {
        return date.toLocaleTimeString();
      }
    }

    /** Full date and time in the active locale (tooltip on "updated at"). */
    function formatDateTime(ms, localeTag) {
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return '';
      try {
        return date.toLocaleString(localeTag || undefined, {
          year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
      } catch (e) {
        return date.toLocaleString();
      }
    }

    /** Localized label for one model slice. */
    function modelLabel(model, t) {
      if (model === undefined || model === null) return t('unknown');
      if (model.key === OTHER_KEY) return t('other');
      if (model.key === UNKNOWN_KEY) return t('unknown');
      return model.name && model.name.length > 0 ? model.name : model.key;
    }

    /**
     * Why one custom date range cannot be used, or an empty string when it can.
     * Endpoints are inclusive and the Host's `today` is the upper bound.
     */
    function customRangeIssue(from, to, todayKey) {
      if (!isDayKey(from) || !isDayKey(to)) return 'incomplete';
      if (from > to) return 'order';
      if (isDayKey(todayKey) && to > todayKey) return 'future';
      if (dayDiff(from, to) + 1 > MAX_CUSTOM_RANGE_DAYS) return 'tooLong';
      return '';
    }

    /** Localized explanation for one custom-range issue code. */
    function customRangeMessage(code, t) {
      if (code === 'incomplete') return t('rangeErrIncomplete');
      if (code === 'order') return t('rangeErrOrder');
      if (code === 'future') return t('rangeErrFuture');
      if (code === 'tooLong') return t('rangeErrLong');
      return '';
    }

    /** Return a valid custom range if one exists, otherwise null. */
    function effectiveCustomRange(custom, todayKey) {
      if (custom === null || typeof custom !== 'object') return null;
      const from = typeof custom.from === 'string' ? custom.from : '';
      const to = typeof custom.to === 'string' ? custom.to : '';
      return customRangeIssue(from, to, todayKey) === '' ? { from, to } : null;
    }

    /** Clamp a range's end to the Host day without inventing an inverted range. */
    function clampRangeToToday(range, todayKey) {
      const from = range !== null && range !== undefined && isDayKey(range.from) ? range.from : todayKey;
      let to = range !== null && range !== undefined && isDayKey(range.to) ? range.to : todayKey;
      if (to > todayKey) to = todayKey;
      return from > to ? { from: to, to } : { from, to };
    }

    /** Official date rows show slash-separated dates while keeping ISO on the wire. */
    function formatDateDisplay(value) {
      return isDayKey(value) ? String(value).replace(/-/g, '/') : '';
    }

    /** Calendar month/day to show for one ISO value, falling back to the Host day. */
    function calendarViewOf(value, todayKey) {
      const key = isDayKey(value) ? value : (isDayKey(todayKey) ? todayKey : dayKeyOf(new Date()));
      const date = parseDay(key);
      return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate() };
    }

    /** Number of days in a zero-based month. */
    function daysInMonth(year, month) {
      return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    }

    /** ISO day key for one shown month/day. */
    function isoDayKey(year, month, day) {
      return String(year).padStart(4, '0') + '-' + pad2(month + 1) + '-' + pad2(day);
    }

    /** Move a calendar view by whole months, clamping its day to the month length. */
    function shiftCalendarMonth(view, step) {
      const months = view.year * 12 + view.month + step;
      const moved = { year: Math.floor(months / 12), month: ((months % 12) + 12) % 12 };
      return { ...moved, day: Math.min(view.day, daysInMonth(moved.year, moved.month)) };
    }

    /** Monday-first calendar rows for one month; null marks a padding cell. */
    function calendarRows(view) {
      const total = daysInMonth(view.year, view.month);
      const offset = (new Date(Date.UTC(view.year, view.month, 1)).getUTCDay() + 6) % 7;
      const count = Math.ceil((offset + total) / 7) * 7;
      const rows = [];
      for (let index = 0; index < count; index += 1) {
        if (index % 7 === 0) rows.push([]);
        const day = index - offset + 1;
        rows[rows.length - 1].push(day < 1 || day > total ? null : { day, iso: isoDayKey(view.year, view.month, day) });
      }
      return rows;
    }

    /**
     * Keep only model keys that exist in the payload; all or none means "all".
     * The result is ordered like the payload so the same selection compares equal.
     */
    function normalizeModelSelection(selection, availableKeys) {
      const keys = Array.isArray(availableKeys) ? availableKeys : [];
      if (keys.length === 0 || !Array.isArray(selection) || selection.length === 0) return null;
      const wanted = new Set(selection);
      const kept = keys.filter((key) => wanted.has(key));
      if (kept.length === 0 || kept.length === keys.length) return null;
      return kept;
    }

    /** The next multi-select value after toggling one model; zero or all collapses to null. */
    function nextModelSelection(selection, availableKeys, key, checked) {
      const keys = Array.isArray(availableKeys) ? availableKeys : [];
      if (keys.length === 0 || !keys.includes(key)) return normalizeModelSelection(selection, keys);
      const base = new Set(selection === null ? keys : normalizeModelSelection(selection, keys) ?? keys);
      if (checked === true) base.add(key); else base.delete(key);
      if (base.size === 0 || base.size === keys.length) return null;
      return keys.filter((entry) => base.has(entry));
    }

    /**
     * Build the token-scoped view of a prepared payload for a model selection.
     * The day grid and efficiency counters stay untouched; only models, per-model
     * day maps and the corresponding day totals shrink to the selected slices.
     */
    function filterModelByKeys(source, selectedKeys) {
      if (source === null || source === undefined) return source;
      const selection = normalizeModelSelection(selectedKeys, source.models.map((entry) => entry.key));
      if (selection === null) return source;
      const wanted = new Set(selection);
      const kept = [];
      source.models.forEach((entry, index) => { if (wanted.has(entry.key)) kept.push({ entry, index }); });
      if (kept.length === 0 || kept.length === source.models.length) return source;
      const indexMap = new Map(kept.map((item, nextIndex) => [item.index, nextIndex]));
      const byDay = new Map();
      for (const [day, entry] of source.byDay) {
        const models = new Map();
        const buckets = [0, 0, 0, 0];
        for (const [oldIndex, values] of entry.m) {
          const nextIndex = indexMap.get(oldIndex);
          if (nextIndex === undefined) continue;
          models.set(nextIndex, values);
          for (let i = 0; i < 4; i += 1) buckets[i] += Number(values[i]) || 0;
        }
        byDay.set(day, { b: buckets, m: models });
      }
      return Object.assign({}, source, { models: kept.map((item) => item.entry), byDay });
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
      return {
        models,
        days,
        byDay,
        stats,
        lifetime,
        activeDays,
        first: payload.range ? payload.range.first : null,
        last: payload.range ? payload.range.last : null,
        // The host's calendar day, when it sends one. Older hosts omit it and the
        // panel falls back to the browser's local day.
        today: isDayKey(payload.today) ? payload.today : null,
      };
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

    /** Number of days holding usage under the selected metric (daily-average denominator). */
    function activeDaysFor(model, metric) {
      let count = 0;
      for (const day of model.days) {
        if (dayValue(model.byDay.get(day.d), metric) > 0) count += 1;
      }
      return count;
    }

    /** Daily average under the selected metric: its own total over its own active days. */
    function dailyAverageFor(model, metric) {
      const activeDays = activeDaysFor(model, metric);
      if (activeDays === 0) return 0;
      let total = 0;
      for (const day of model.days) total += dayValue(model.byDay.get(day.d), metric);
      return total / activeDays;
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

    /**
     * Read one config field as handed in by a host, without resolving a getter.
     * @param options - the second argument of `apply`.
     * @param key - field name.
     * @returns the raw field value (an observable reference on current hosts).
     */
    function configField(options, key) {
      if (options === undefined || options === null) return undefined;
      try { return options[key]; } catch (e) { return undefined; }
    }

    /**
     * Whether a config value is a HostObservable source. The slot renderer
     * turns such a source into a `use<Name>` selector hook through `inject`.
     * @param value - raw config field value.
     * @returns true when it exposes the getSnapshot/subscribe pair.
     */
    function isHostObservable(value) {
      return value !== null && typeof value === 'object'
        && typeof value.getSnapshot === 'function'
        && typeof value.subscribe === 'function';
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
    function presetRange(preset, model, todayOverride, custom) {
      const todayKey = isDayKey(todayOverride) ? todayOverride : dayKeyOf(new Date());
      if (preset === 'today') return { from: todayKey, to: todayKey };
      if (preset === 'custom') {
        const valid = effectiveCustomRange(custom, todayKey);
        if (valid !== null) return valid;
        // A defensive fallback for callers with an invalid in-memory range. The
        // panel itself keeps the last valid range while a draft is invalid.
        return { from: dayKeyOf(addDays(parseDay(todayKey), -29)), to: todayKey };
      }
      if (preset === 'all') {
        return { from: model.first === null ? todayKey : model.first, to: model.last === null ? todayKey : model.last };
      }
      if (preset === 'year') {
        return { from: todayKey.slice(0, 4) + '-01-01', to: todayKey };
      }
      const days = preset === '7' ? 7 : preset === '90' ? 90 : 30;
      return { from: dayKeyOf(addDays(parseDay(todayKey), -(days - 1))), to: todayKey };
    }

    /**
     * The enabled option a walk key lands on, following the host segmented
     * control's roving-tab logic: arrows step over disabled options and wrap,
     * Home and End jump to the first and last enabled option.
     * @param options - options in display order.
     * @param from - index of the currently selected option.
     * @param key - one of the six walk keys.
     * @returns the target option, or undefined when none is enabled.
     */
    function walkSegmented(options, from, key) {
      const list = Array.isArray(options) ? options : [];
      const enabled = list.filter((option) => option.disabled !== true);
      if (key === 'Home') return enabled[0];
      if (key === 'End') return enabled[enabled.length - 1];
      const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
      const count = list.length;
      for (let offset = 1; offset < count; offset += 1) {
        const candidate = list[((from + step * offset) % count + count) % count];
        if (candidate !== undefined && candidate.disabled !== true) return candidate;
      }
      return undefined;
    }

    /**
     * One segmented control, exposed as a host-style tablist.
     * @param props - `label`, optional `ariaLabel`, `options` (`{value,label,disabled?}`),
     *   `value`, `onChange`.
     * @returns the control element.
     */
    function Segmented(props) {
      const options = Array.isArray(props.options) ? props.options : [];
      const change = typeof props.onChange === 'function' ? props.onChange : () => {};
      const selected = options.findIndex((option) => option.value === props.value);
      const onKeyDown = (event) => {
        if (event === null || event === undefined) return;
        const key = event.key;
        if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown'
          && key !== 'Home' && key !== 'End') return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const target = walkSegmented(options, selected, key);
        if (target === undefined || target.value === props.value) return;
        change(target.value);
        // Follow the new selection with focus so the roving tab stop and the
        // focused control stay on the same option. DOM access is guarded for
        // the non-browser test shim.
        const current = event.currentTarget;
        const list = current !== null && current !== undefined ? current.parentNode : null;
        const buttons = list !== null && list !== undefined ? list.children : null;
        if (buttons === null || buttons === undefined) return;
        const targetIndex = options.indexOf(target);
        const next = targetIndex >= 0 ? buttons[targetIndex] : null;
        if (next !== null && next !== undefined && typeof next.focus === 'function') next.focus();
      };
      const ariaLabel = props.label === undefined ? props.ariaLabel : props.label;
      return h('div', { className: 'dts-row' },
        props.label === undefined ? null : h('span', { className: 'dts-row-label' }, props.label),
        h('div', { className: 'dts-seg', role: 'tablist', 'aria-label': ariaLabel },
          options.map((option) => {
            const active = option.value === props.value;
            return h('button', {
              key: option.value,
              type: 'button',
              role: 'tab',
              className: 'dts-seg-btn',
              'data-on': active ? '1' : '0',
              'aria-selected': active,
              tabIndex: active ? 0 : -1,
              disabled: option.disabled === true ? true : undefined,
              onClick: () => { if (!active && option.disabled !== true) change(option.value); },
              onKeyDown,
            }, option.label);
          })));
    }

    /** The official 14px calendar outline used by DSH's own date rows. */
    function CalendarGlyph() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth: 1,
      },
      h('rect', { x: 1.4, y: 2.6, width: 11.2, height: 10, rx: 1.6, stroke: 'currentColor' }),
      h('path', { d: 'M1.4 5.6H12.6', stroke: 'currentColor' }),
      h('path', { d: 'M4.4 1.4V3.6M9.6 1.4V3.6', stroke: 'currentColor' }));
    }

    /**
     * One read-only date trigger plus the DSH-style month calendar panel.
     *
     * The trigger shows `YYYY/MM/DD` with a calendar glyph; the panel is a
     * 232px month grid on the shared menu surface. Picking a day applies it,
     * closes the panel and returns focus to the trigger; Escape, an outside
     * press or focus moving elsewhere closes it without changing the value.
     */
    function DateField(props) {
      const t = props.t;
      const value = isDayKey(props.value) ? props.value : '';
      const today = isDayKey(props.today) ? props.today : dayKeyOf(new Date());
      const [open, setOpen] = React.useState(false);
      const [view, setView] = React.useState(calendarViewOf(value, today));
      const wrapRef = React.useRef(null);
      const triggerRef = React.useRef(null);
      const cellRefs = React.useRef(new Map());

      React.useEffect(() => {
        if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
        const inside = (event) => {
          const container = wrapRef.current;
          if (container === null || container === undefined || typeof container.contains !== 'function') return false;
          const target = event !== null && event !== undefined ? event.target : null;
          if (target === null || target === undefined) return false;
          try { return container.contains(target); } catch (e) { return false; }
        };
        const closeOutside = (event) => { if (!inside(event)) setOpen(false); };
        const closeOnEscape = (event) => {
          if (event === null || event === undefined || event.key !== 'Escape') return;
          if (typeof event.preventDefault === 'function') event.preventDefault();
          setOpen(false);
          const trigger = triggerRef.current;
          if (trigger !== null && trigger !== undefined && typeof trigger.focus === 'function') trigger.focus();
        };
        document.addEventListener('mousedown', closeOutside, true);
        document.addEventListener('touchstart', closeOutside, true);
        document.addEventListener('focusin', closeOutside, true);
        document.addEventListener('keydown', closeOnEscape);
        return () => {
          document.removeEventListener('mousedown', closeOutside, true);
          document.removeEventListener('touchstart', closeOutside, true);
          document.removeEventListener('focusin', closeOutside, true);
          document.removeEventListener('keydown', closeOnEscape);
        };
      }, [open]);

      React.useEffect(() => {
        if (!open) return;
        const node = cellRefs.current.get(String(view.day));
        if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus();
      }, [open, view.year, view.month, view.day]);

      const pick = (day) => {
        const iso = isoDayKey(view.year, view.month, day);
        if (iso > today) return;
        setOpen(false);
        if (typeof props.onChange === 'function') props.onChange(iso);
        const trigger = triggerRef.current;
        if (trigger !== null && trigger !== undefined && typeof trigger.focus === 'function') trigger.focus();
      };

      const onCellKeyDown = (event, cell) => {
        if (event === null || event === undefined) return;
        if (cell.iso > today) return;
        if (event.key === 'Enter' || event.key === ' ') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          pick(cell.day);
          return;
        }
        const step = event.key === 'ArrowLeft' ? -1
          : event.key === 'ArrowRight' ? 1
            : event.key === 'ArrowUp' ? -7
              : event.key === 'ArrowDown' ? 7 : 0;
        if (step === 0) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const nextDay = Math.min(Math.max(cell.day + step, 1), daysInMonth(view.year, view.month));
        setView((current) => Object.assign({}, current, { day: nextDay }));
      };

      let monthTitle;
      try {
        monthTitle = new Intl.DateTimeFormat(t('localeTag') || undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })
          .format(new Date(Date.UTC(view.year, view.month, 1)));
      } catch (e) {
        monthTitle = String(view.year) + '-' + pad2(view.month + 1);
      }
      const display = value === '' ? t('datePlaceholder') : formatDateDisplay(value);
      const weekdays = Array.isArray(t('weekdays')) ? t('weekdays') : [];
      const rows = calendarRows(view);
      const todayView = calendarViewOf(today, today);
      const atTodayMonth = view.year > todayView.year || (view.year === todayView.year && view.month >= todayView.month);
      const toggle = () => {
        if (open) { setOpen(false); return; }
        setView(calendarViewOf(value, today));
        setOpen(true);
      };

      return h('div', { className: 'dts-date-field', ref: wrapRef },
        h('span', { className: 'dts-custom-label' }, props.label),
        h('button', {
          ref: triggerRef,
          type: 'button',
          className: 'dts-date-trigger',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': String(props.label) + ': ' + display,
          title: display,
          onClick: toggle,
        }, h('span', { className: 'dts-date-text' }, display), h(CalendarGlyph, null)),
        open ? h('div', { className: 'dts-date-menu', role: 'dialog', 'aria-label': props.label },
          h('div', { className: 'dts-date-head' },
            h('button', {
              type: 'button', className: 'dts-date-nav', 'aria-label': t('prevMonth'), title: t('prevMonth'),
              onClick: () => setView((current) => shiftCalendarMonth(current, -1)),
            }, h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'M8.5 3.2L4.7 7l3.8 3.8', stroke: 'currentColor' }))),
            h('span', { className: 'dts-date-title', 'aria-live': 'polite' }, monthTitle),
            h('button', {
              type: 'button', className: 'dts-date-nav', 'aria-label': t('nextMonth'), title: t('nextMonth'),
              disabled: atTodayMonth,
              onClick: () => { if (!atTodayMonth) setView((current) => shiftCalendarMonth(current, 1)); },
            }, h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'M5.5 3.2L9.3 7l-3.8 3.8', stroke: 'currentColor' })))),
          h('div', { className: 'dts-date-grid', role: 'grid', 'aria-label': monthTitle },
            h('div', { className: 'dts-date-week', role: 'row' },
              weekdays.map((label, index) => h('div', { key: 'wd' + index, role: 'columnheader', className: 'dts-date-weekday' }, label))),
            rows.map((row, rowIndex) => h('div', { key: 'row' + rowIndex, className: 'dts-date-week', role: 'row' },
              row.map((cell, column) => {
                if (cell === null) return h('div', { key: 'blank' + column, role: 'gridcell', 'aria-hidden': 'true', className: 'dts-date-blank' });
                const selected = cell.iso === value;
                const disabled = cell.iso > today;
                return h('div', {
                  key: cell.iso,
                  ref: (element) => { if (element === null || element === undefined) cellRefs.current.delete(String(cell.day)); else cellRefs.current.set(String(cell.day), element); },
                  role: 'gridcell',
                  'aria-selected': selected,
                  'aria-current': cell.iso === today ? 'date' : undefined,
                  'aria-disabled': disabled ? 'true' : undefined,
                  tabIndex: disabled ? -1 : (cell.day === view.day ? 0 : -1),
                  className: 'dts-date-cell' + (selected ? ' dts-date-cell-selected' : '') + (disabled ? ' dts-date-cell-disabled' : ''),
                  onClick: disabled ? undefined : () => pick(cell.day),
                  onKeyDown: (event) => onCellKeyDown(event, cell),
                }, String(cell.day));
              })))))
        : null);
    }

    /**
     * A range selector plus optional custom start/end pickers.
     *
     * The pickers use the same compact calendar panel as the rest of DSH. An
     * invalid draft leaves the last valid applied range in place, and the
     * inline alert says which range the figures still use.
     */
    function RangeControls(props) {
      const t = props.t;
      const options = Array.isArray(props.options) ? props.options : [];
      const draft = props.draft === undefined || props.draft === null ? { from: '', to: '' } : props.draft;
      const applied = props.applied === undefined || props.applied === null ? { from: '', to: '' } : props.applied;
      const error = typeof props.error === 'string' ? props.error : '';
      const changeDraft = (patch) => {
        if (typeof props.onDraftChange === 'function') props.onDraftChange(Object.assign({}, draft, patch));
      };
      return h('div', { className: 'dts-range-controls' },
        h(Segmented, {
          label: props.label,
          ariaLabel: props.ariaLabel,
          options,
          value: props.value,
          onChange: props.onChange,
        }),
        props.value === 'custom'
          ? h('div', { className: 'dts-custom-range' },
            h(DateField, {
              t,
              label: t('rangeFrom'),
              value: draft.from,
              today: props.today,
              onChange: (next) => changeDraft({ from: next }),
            }),
            h('span', { className: 'dts-custom-sep', 'aria-hidden': 'true' }, '\u2192'),
            h(DateField, {
              t,
              label: t('rangeTo'),
              value: draft.to,
              today: props.today,
              onChange: (next) => changeDraft({ to: next }),
            }))
          : null,
        error === '' ? null : h('span', { className: 'dts-range-msg', role: 'alert' },
          error + ' \u00b7 ' + t('rangeStill').replace('{from}', applied.from).replace('{to}', applied.to)));
    }

    /**
     * The controlled model-filter panel. Stateless: the Panel owns open/selection
     * state, so toggling a checkbox only updates the filter and never closes this
     * surface. "Select all" restores every model and "Only" isolates one row.
     */
    function ModelMenu(props) {
      const t = props.t;
      const models = Array.isArray(props.models) ? props.models : [];
      const selectedKeys = Array.isArray(props.selectedKeys) ? props.selectedKeys : null;
      const selectedCount = selectedKeys === null ? models.length : selectedKeys.length;
      const call = (handler, ...args) => { if (typeof handler === 'function') handler(...args); };
      return h('div', { className: 'dts-model-menu', role: 'group', 'aria-label': t('modelFilter') },
        h('div', { className: 'dts-model-menu-head' },
          h('span', { className: 'dts-model-menu-title' },
            t('modelMenuTitle').replace('{n}', String(selectedCount)).replace('{total}', String(models.length))),
          h('button', {
            type: 'button',
            className: 'dts-model-selectall',
            disabled: selectedKeys === null,
            onClick: () => call(props.onSelectAll),
          }, t('selectAll'))),
        h('div', { className: 'dts-model-options' },
          models.map((entry) => {
            const checked = selectedKeys === null || selectedKeys.includes(entry.key);
            const color = typeof entry.color === 'number' ? entry.color : 0;
            const label = modelLabel(entry, t);
            return h('div', { key: entry.key, className: 'dts-model-row' },
              h('label', { className: 'dts-model-option' },
                h('input', {
                  type: 'checkbox',
                  checked,
                  onChange: (event) => call(
                    props.onToggle,
                    entry.key,
                    event !== null && event !== undefined && event.target !== undefined ? event.target.checked === true : !checked,
                  ),
                }),
                h('span', { className: 'dts-swatch ' + colorClass(color) }),
                h('span', { className: 'dts-model-name', title: label }, label)),
              h('button', {
                type: 'button',
                className: 'dts-model-only',
                'aria-label': t('onlyModel').replace('{name}', label),
                title: t('onlyModel').replace('{name}', label),
                onClick: () => call(props.onOnly, entry.key),
              }, t('onlyModelShort')));
          })),
        h('div', { className: 'dts-model-foot' },
          h('span', { className: 'dts-model-hint' }, t('modelFilterHint'))));
    }

    /**
     * One statistic card with exact-value access on hover, focus and tap.
     *
     * The abbreviated value stays the headline; the full count sits in a portaled
     * tooltip and in the accessible name so it is not mouse-only information.
     */
    function Card(props) {
      const hasExact = typeof props.title === 'string' && props.title.length > 0;
      const tip = useTip(props.Portal);
      const label = hasExact
        ? String(props.label) + ': ' + String(props.value) + ' (' + props.title + ')'
        : undefined;
      const show = hasExact ? (event) => tip.show(event, [props.title]) : undefined;
      const move = hasExact ? (event) => tip.move(event) : undefined;
      const hide = hasExact ? tip.hide : undefined;
      return h('div', {
        className: 'dts-card' + (hasExact ? ' dts-card-exact' : ''),
        role: hasExact ? 'group' : undefined,
        'aria-label': label,
        tabIndex: hasExact ? 0 : undefined,
        onMouseEnter: show,
        onMouseMove: move,
        onMouseLeave: hide,
        onFocus: show,
        onBlur: hide,
        onClick: show,
      },
        h('div', { className: 'dts-card-label' }, props.label),
        h('div', { className: 'dts-card-value' }, props.value),
        props.sub === undefined ? null : h('div', { className: 'dts-card-sub' }, props.sub),
        hasExact ? renderTip(tip.tip, tip.measure, tip.portal) : null);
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
     * Instant hover/focus tooltip state for one chart.
     *
     * The callbacks are stable so a tooltip update only re-renders the small wrapper
     * (and its memoized plot child does not re-render the grid). Positioning uses the
     * pointer for mouse/touch and the focused element's rect for keyboard focus;
     * `placeTooltip` flips/clamps against the viewport. A scroll, resize or Escape
     * dismisses the tip so it cannot float over a moved chart.
     *
     * @param portal - document portal component from the slot props, or null.
     * @returns the wrapper ref, the current tip, the handlers and the portal.
     */
    function useTip(portal) {
      const wrap = React.useRef(null);
      const [tip, setTip] = React.useState(null);
      const viewportNow = () => ({
        width: typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280,
        height: typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800,
      });
      const show = useCallback((event, lines) => {
        if (event === undefined || event === null) return;
        const current = event.currentTarget;
        let rect = null;
        if (current !== null && current !== undefined && typeof current.getBoundingClientRect === 'function') {
          try { rect = current.getBoundingClientRect(); } catch (e) { rect = null; }
        }
        const eventType = typeof event.type === 'string' ? event.type : '';
        const hasPointer = typeof event.clientX === 'number' && typeof event.clientY === 'number'
          && (event.clientX !== 0 || event.clientY !== 0) && eventType !== 'focus';
        const anchor = hasPointer
          ? { x: event.clientX, y: event.clientY }
          : rect !== null
            ? { x: rect.left + rect.width / 2, y: rect.top }
            : { x: 0, y: 0 };
        const viewport = viewportNow();
        const text = (Array.isArray(lines) ? lines : []).map((line) => (
          Array.isArray(line) ? String(line[1]) + ' ' + String(line[2]) : String(line)
        ));
        const longest = text.reduce((max, value) => Math.max(max, value.length), 0);
        const width = Math.max(120, Math.min(320, longest * 7 + 28));
        const height = 14 + (Array.isArray(lines) ? lines.length : 0) * 16 + 4;
        const size = { width, height };
        const placed = placeTooltip(anchor, size, viewport);
        setTip({ left: placed.left, top: placed.top, placement: placed.placement, lines, anchor, viewport, size, measured: false });
      }, []);
      // Hovering a large target (a KPI card, a trend bucket, a weekly column) can
      // begin at its border. Keep the tooltip beside the pointer as it moves inside
      // that target instead of pinning it to the first edge pixel. The 6px threshold
      // avoids a state update for every sub-pixel pointer event.
      const move = useCallback((event) => {
        if (event === null || event === undefined) return;
        if (typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return;
        if ((event.clientX === 0 && event.clientY === 0) || event.type === 'focus') return;
        setTip((previous) => {
          if (previous === null || previous.size === undefined) return previous;
          if (previous.anchor !== undefined
            && Math.abs(event.clientX - previous.anchor.x) < 6
            && Math.abs(event.clientY - previous.anchor.y) < 6) return previous;
          const anchor = { x: event.clientX, y: event.clientY };
          const viewport = viewportNow();
          const placed = placeTooltip(anchor, previous.size, viewport);
          return { ...previous, left: placed.left, top: placed.top, placement: placed.placement, anchor, viewport };
        });
      }, []);
      const hide = useCallback(() => {
        setTip((previous) => (previous === null ? previous : null));
      }, []);
      // The first position uses estimated text metrics. Once the element exists, measure
      // its real box (CJK glyphs, wrapped rows) and reposition once so flipping/clamping
      // does not trust a 7px-per-character guess.
      const measure = useCallback((element) => {
        if (element === null || element === undefined || typeof element.getBoundingClientRect !== 'function') return;
        setTip((previous) => {
          if (previous === null || previous.measured === true || previous.anchor === undefined) return previous;
          let rect;
          try { rect = element.getBoundingClientRect(); } catch (e) { return previous; }
          if (!(rect.width > 0) || !(rect.height > 0)) return previous;
          const size = { width: rect.width, height: rect.height };
          const placed = placeTooltip(previous.anchor, size, previous.viewport);
          return { ...previous, left: placed.left, top: placed.top, placement: placed.placement, size, measured: true };
        });
      }, []);
      React.useEffect(() => {
        if (tip === null) return undefined;
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        const dismiss = () => hide();
        const onKey = (event) => { if (event !== null && event !== undefined && event.key === 'Escape') hide(); };
        window.addEventListener('scroll', dismiss, true);
        window.addEventListener('resize', dismiss);
        window.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('scroll', dismiss, true);
          window.removeEventListener('resize', dismiss);
          window.removeEventListener('keydown', onKey);
        };
      }, [tip !== null, hide]);
      return { wrap, tip, show, move, hide, measure, portal: portal === undefined ? null : portal };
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
     * @param onMeasure - callback receiving the mounted tooltip element for a real-size
     *   reposition.
     * @param Portal - document portal component; when absent the tip renders inline.
     * @returns the tooltip element, or null.
     */
    function renderTip(tip, onMeasure, Portal) {
      if (tip === null) return null;
      const tipNode = h('div', {
        className: 'dts-tip',
        role: 'tooltip',
        ref: onMeasure === undefined ? undefined : (element) => onMeasure(element),
        style: {
          left: tip.left + 'px',
          top: tip.top + 'px',
        },
      },
      tip.lines.map((line, i) => (Array.isArray(line)
        ? h('div', { key: i, className: 'dts-tip-row' },
          h('span', { className: 'dts-swatch ' + colorClass(line[0]) }),
          h('span', {}, line[1]),
          h('span', { className: 'dts-tip-value' }, line[2]))
        : h('div', { key: i, className: 'dts-tip-head' }, line))));
      return Portal ? h(Portal, null, tipNode) : tipNode;
    }

    /** Wrap a chart body with its tooltip overlay. */
    function chartShell(tip, body, label) {
      // Tapping an empty corner of the chart (touch/pen) dismisses the tip; tapping a
      // data point keeps it because that target carries one of the data attributes.
      const dismissOutsidePoint = (event) => {
        const target = event !== null && event !== undefined ? event.target : null;
        if (target !== null && target !== undefined && typeof target.closest === 'function'
          && target.closest('[data-dts-idx],[data-dts-week],[data-dts-bucket]') !== null) return;
        tip.hide();
      };
      return h('div', {
        className: 'dts-chart-wrap',
        ref: tip.wrap,
        role: 'group',
        'aria-label': label,
        onMouseLeave: tip.hide,
        onClick: dismissOutsidePoint,
      },
        body,
        renderTip(tip.tip, tip.measure, tip.portal));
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
    function pagerFor(model, metric, weeks = heatmapWeeks(), todayOverride) {
      const pageDays = weeks * 7;
      const today = parseDay(isDayKey(todayOverride) ? todayOverride : dayKeyOf(new Date()));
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
      const localeTag = t('localeTag');
      const model = props.model;
      const metric = props.metric;
      const preset = props.preset === undefined ? '7' : props.preset;
      const onPreset = typeof props.onPreset === 'function' ? props.onPreset : () => {};
      const locale = props.locale;
      const todayKey = resolveTodayKey(props.today !== undefined ? props.today : model.today);
      const range = useMemo(() => presetRange(preset, model, todayKey, props.customRange), [preset, model, todayKey, props.customRange]);
      const days = useMemo(() => eachDay(range.from, range.to), [range]);
      const total = useMemo(() => summarizeEfficiency(model, days, metric), [model, days, metric]);
      const includesToday = range.to >= todayKey;
      const metricLabel = {
        all: t('metricAll'),
        total: t('metricTotal'),
        input: t('metricInput'),
        output: t('metricOutput'),
        cacheRead: t('metricCacheRead'),
        cacheWrite: t('metricCacheWrite'),
      }[metric] || t('metricAll');

      const box = (label, value, sub) => h('div', { className: 'dts-card dts-eff-box' },
        h('div', { className: 'dts-card-label' }, label),
        h('div', { className: 'dts-card-value' }, value),
        h('div', { className: 'dts-card-sub' }, sub));

      const bar = (name, segments, legend, note) => h('div', { className: 'dts-bar-block' },
        h('div', { className: 'dts-bar' },
          h('span', { className: 'dts-bar-name' }, name),
          h('span', { className: 'dts-bar-track' },
            segments.map((segment, index) => h('i', { key: 'seg' + index, style: { width: segment.width + '%', backgroundColor: segment.color } })))),
        h('div', { className: 'dts-bar-legend' },
          legend.map((entry, index) => h('span', { key: 'leg' + index },
            h('i', { style: { backgroundColor: entry.color } }),
            entry.label))),
        note === undefined ? null : h('div', { className: 'dts-bar-note' }, note));

      const busy = total.toolMs + total.llmMs;
      const totalTokens = total.buckets[0] + total.buckets[1] + total.buckets[2] + total.buckets[3];
      const pct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
      const percent = (value) => value.toFixed(1) + '%';

      const notices = useMemo(() => {
        const out = [];
        if (props.modelFilterActive === true) out.push(t('effModelScope'));
        if (total.open > 0) out.push(t('effOpenTurns').replace('{n}', formatFull(total.open, localeTag)));
        // "Still growing" only means something once today has moved at all: on a day with
        // nothing recorded yet, saying it is growing would describe a number that is not
        // there. A day that has tokens but no completed turn still counts as started.
        const todayEntry = model.byDay.get(todayKey);
        const todayTokens = todayEntry === undefined
          ? 0
          : Number(todayEntry.b[0]) + Number(todayEntry.b[1]) + Number(todayEntry.b[2]) + Number(todayEntry.b[3]);
        const todayStats = model.stats.get(todayKey);
        const todayStarted = todayTokens > 0 || (todayStats !== undefined && todayStats.open > 0);
        if (includesToday && todayStarted) out.push(t('effGrowing'));
        if (total.excluded > 0) out.push(t('effExcluded').replace('{n}', formatFull(total.excluded, localeTag)));
        return out;
      }, [model, total, todayKey, includesToday, t, locale, props.modelFilterActive]);

      const shown = useMemo(() => days.slice(-EFF_DETAIL_DAYS), [days]);
      const rows = useMemo(() => [...shown].reverse().map((day) => {
        const stats = model.stats.get(day);
        const value = dayValue(model.byDay.get(day), metric);
        const canDivide = stats !== undefined && stats.turns > 0;
        const dayBusy = stats === undefined ? 0 : stats.toolMs + stats.llmMs;
        const share = dayBusy > 0 ? (stats.toolMs / dayBusy) * 100 : null;
        return h('tr', { key: day },
          h('td', { className: 'dts-eff-day' }, day.slice(5),
            stats !== undefined && stats.open > 0 ? h('span', { className: 'dts-eff-flag' }, t('effRunning')) : null),
          h('td', { className: 'dts-eff-num' }, canDivide ? formatFull(stats.turns, localeTag) : '\u2014'),
          h('td', { className: 'dts-eff-num' }, canDivide ? formatUnits(value / stats.turns, t) : '\u2014'),
          h('td', { className: 'dts-eff-num' }, canDivide ? formatDuration(dayBusy / stats.turns) : '\u2014'),
          h('td', { className: 'dts-eff-num' }, share === null ? '\u2014' : percent(share)));
      }), [shown, model, metric, t, locale]);

      return h('div', { className: 'dts-section', 'data-dts': 'efficiency' },
        h('div', { className: 'dts-row' },
          h('span', { className: 'dts-section-title' }, t('effTitle')),
          h('span', { className: 'dts-updated' }, range.from + ' \u2192 ' + range.to),
          h('div', { style: { marginLeft: 'auto' } },
            h(RangeControls, {
              t,
              label: undefined,
              ariaLabel: t('effAria'),
              options: props.rangeOptions,
              value: preset,
              onChange: onPreset,
              today: todayKey,
              draft: props.customDraft,
              error: props.customError,
              applied: range,
              onDraftChange: props.onCustomDraft,
            }))),
        notices.length === 0
          ? null
          : h('p', { className: 'dts-note' }, notices.join(' \u00b7 ')),
        total.turns > 0
          ? h(React.Fragment, null,
            h('div', { className: 'dts-eff-boxes', role: 'group', 'aria-label': t('effAria') },
              box(t('effPerTurn'), formatUnits(total.perTurn, t), t('effPerTurnCaliber').replace('{metric}', metricLabel)),
              box(t('effTurnTime'), formatDuration(total.turnMs), t('effTurnTimeBasis')),
              box(t('effToolShare'), total.share === null ? '\u2014' : percent(total.share), t('effToolShareBasis')),
              box(t('effSteps'), formatFull(Math.round(total.stepsPerTurn), localeTag) + ' ' + t('steps'), t('effStepsBasis'))),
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
              ], t('effUsageCompositionNote'))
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
                ? t('effDetailWindow').replace('{n}', formatFull(EFF_DETAIL_DAYS, localeTag))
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
    /** Resolve a chart start date from a Date, a day key, or the newest window. */
    function resolveGridStart(value, today, weeks) {
      if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return new Date(value.getFullYear(), value.getMonth(), value.getDate());
      }
      if (isDayKey(value)) return parseDay(value);
      return addDays(today, -mondayIndex(today) - 7 * (weeks - 1));
    }

    /**
     * The heat grid itself.
     *
     * Memoized and split from the tooltip wrapper: hovering a cell only re-renders the
     * wrapper, so a 300-cell grid is not rebuilt for every pointer move. Cells are
     * focusable through one roving tab stop and arrow keys move by day/week, which
     * gives keyboard and screen-reader readers the same date/value pairs as the tooltip.
     */
    const HeatGrid = memoComponent(function HeatGrid(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const onShow = typeof props.onShow === 'function' ? props.onShow : () => {};
      const onHide = typeof props.onHide === 'function' ? props.onHide : () => {};
      const onMove = typeof props.onMove === 'function' ? props.onMove : () => {};
      const availableWidth = typeof props.width === 'number' ? props.width : 0;
      const geometry = useMemo(() => gridGeometry(availableWidth), [availableWidth]);
      const todayKey = resolveTodayKey(props.today);
      const weeks = geometry.weeks;
      const startInput = props.startDate;
      const locale = props.locale;
      const data = useMemo(() => {
        const today = parseDay(todayKey);
        const gridStart = resolveGridStart(startInput, today, weeks);
        const columns = [];
        const values = [];
        let cursor = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate());
        for (let c = 0; c < weeks; c += 1) {
          const column = [];
          for (let i = 0; i < 7; i += 1) {
            const future = cursor > today;
            const key = dayKeyOf(cursor);
            const value = future ? 0 : dayValue(model.byDay.get(key), metric);
            if (value > 0) values.push(value);
            column.push({ key, future, value });
            cursor = addDays(cursor, 1);
          }
          columns.push(column);
        }
        // The ramp is anchored on the busiest day in view, so the whole colour range
        // is used whatever the absolute magnitude happens to be.
        const highest = values.length === 0 ? 0 : Math.max.apply(null, values);
        // One label cell per grid column, so the month row shares the columns' exact
        // layout. A span-sized label drifted left by one gap per boundary.
        const monthCells = [];
        let lastMonth = -1;
        for (let c = 0; c < columns.length; c += 1) {
          const month = parseDay(columns[c][0].key).getMonth();
          monthCells.push(month === lastMonth ? '' : t('months')[month]);
          lastMonth = month;
        }
        return { columns, highest, monthCells, flat: columns.reduce((all, column) => all.concat(column), []) };
      }, [startInput, todayKey, weeks, model, metric, t, locale]);
      const [active, setActive] = React.useState(0);
      const gridRef = React.useRef(null);
      const flat = data.flat;
      const focusable = useMemo(() => {
        const out = [];
        for (let i = 0; i < flat.length; i += 1) if (!flat[i].future) out.push(i);
        return out;
      }, [flat]);
      const activeIndex = focusable.includes(active) ? active : (focusable.length > 0 ? focusable[0] : 0);
      const focusAt = (index) => {
        setActive(index);
        const node = gridRef.current !== null && gridRef.current !== undefined && typeof gridRef.current.querySelector === 'function'
          ? gridRef.current.querySelector('[data-dts-idx="' + index + '"]')
          : null;
        if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus();
      };
      const onKeyDown = (event) => {
        if (event === null || event === undefined) return;
        let target = -1;
        if (event.key === 'Home') target = focusable.length > 0 ? focusable[0] : -1;
        else if (event.key === 'End') target = focusable.length > 0 ? focusable[focusable.length - 1] : -1;
        else {
          const delta = event.key === 'ArrowLeft' ? -7
            : event.key === 'ArrowRight' ? 7
              : event.key === 'ArrowUp' ? -1
                : event.key === 'ArrowDown' ? 1 : 0;
          if (delta === 0) return;
          const candidate = activeIndex + delta;
          if (focusable.includes(candidate)) target = candidate;
        }
        if (target < 0) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        focusAt(target);
      };
      const linesFor = (cell) => [cell.key, [0, t('tokens'), formatUnits(cell.value, t)]];
      const labelFor = (cell) => t('chartPointAria').replace('{label}', cell.key).replace('{value}', formatUnits(cell.value, t));
      const monthRow = data.monthCells.map((label, i) => h('span', { key: i, className: 'dts-heat-month' }, label));
      const weekdayLabels = t('weekdays').map((label, i) => h('span', { key: i }, label));
      // The block is given an explicit width instead of filling the card: past the cell
      // cap that is what keeps the squares from becoming slabs, and the weekly view uses
      // the same width so the two stay column-aligned.
      return h('div', { className: 'dts-heat-center' },
        h('div', { className: 'dts-heat', style: { width: geometry.gridWidth + 'px' } },
          h('div', { className: 'dts-heat-months', 'aria-hidden': 'true' },
            h('span', { className: 'dts-heat-gutter' }),
            monthRow),
          h('div', { className: 'dts-heat-grid', ref: gridRef, role: 'group', onKeyDown },
            h('div', { className: 'dts-heat-weekdays', 'aria-hidden': 'true' }, weekdayLabels),
            data.columns.map((column, ci) => h('div', { key: ci, className: 'dts-heat-col' },
              column.map((cell, ri) => {
                const index = ci * 7 + ri;
                const depth = cell.future ? 0 : intensityOf(cell.value, data.highest);
                return h('div', {
                  key: cell.key,
                  className: 'dts-cell' + (depth > 0 ? ' dts-cell-on' : ''),
                  'data-future': cell.future ? '1' : '0',
                  'data-dts-idx': cell.future ? undefined : index,
                  role: cell.future ? undefined : 'img',
                  'aria-label': cell.future ? undefined : labelFor(cell),
                  tabIndex: cell.future ? -1 : (index === activeIndex ? 0 : -1),
                  // Depth is continuous and painted as an OKLab mix, so a day several
                  // times busier reads as a visibly deeper block.
                  style: depth > 0 ? { background: heatColor(depth) } : undefined,
                  onMouseEnter: cell.future ? undefined : (event) => onShow(event, linesFor(cell)),
                  onMouseMove: cell.future ? undefined : (event) => onMove(event),
                  onFocus: cell.future ? undefined : (event) => { setActive(index); onShow(event, linesFor(cell)); },
                  onBlur: cell.future ? undefined : onHide,
                  onClick: cell.future ? undefined : (event) => onShow(event, linesFor(cell)),
                });
              }))))));
    });

    /**
     * Daily view: a GitHub-style contribution heatmap.
     *
     * This wrapper owns only the tooltip. The memoized grid above is untouched when the
     * pointer moves, and its keyboard focus state stays local to the grid.
     */
    const Heatmap = memoComponent(function HeatmapView(props) {
      const tip = useTip(props.Portal);
      const t = props.t;
      return chartShell(tip, h(HeatGrid, {
        t,
        model: props.model,
        metric: props.metric,
        width: props.width,
        startDate: props.startDate,
        today: props.today,
        locale: props.locale,
        onShow: tip.show,
        onMove: tip.move,
        onHide: tip.hide,
      }), t('heatmapTitle'));
    });

    /**
     * Weekly view: one bar per week.
     *
     * Same window, same column pitch, same width and same height as the daily
     * grid (see {@link gridGeometry}), and the viewBox is expressed in CSS pixels
     * at a 1:1 scale, so week i sits exactly under heatmap column i. The previous
     * version hard-coded 53 weeks while the grid was adaptive, which both
     * misaligned the two views and squeezed every bar to ~10px.
     */
    const WeeklyPlot = memoComponent(function WeeklyPlot(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const onShow = typeof props.onShow === 'function' ? props.onShow : () => {};
      const onHide = typeof props.onHide === 'function' ? props.onHide : () => {};
      const onMove = typeof props.onMove === 'function' ? props.onMove : () => {};
      const measured = typeof props.width === 'number' ? props.width : 0;
      const geometry = useMemo(() => gridGeometry(measured), [measured]);
      const weekCount = geometry.weeks;
      const todayKey = resolveTodayKey(props.today);
      const startInput = props.startDate;
      const data = useMemo(() => {
        const today = parseDay(todayKey);
        // Same first day as the daily grid for the same page, which is what keeps week i
        // under heatmap column i on every page and not only on the newest one.
        const pageStart = resolveGridStart(startInput, today, weekCount);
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
        return { weeks, max };
      }, [startInput, todayKey, weekCount, model, metric]);
      const [active, setActive] = React.useState(0);
      const svgRef = React.useRef(null);
      const weeks = data.weeks;
      const activeIndex = active >= 0 && active < weeks.length ? active : 0;
      const focusWeek = (index) => {
        setActive(index);
        const node = svgRef.current !== null && svgRef.current !== undefined && typeof svgRef.current.querySelector === 'function'
          ? svgRef.current.querySelector('[data-dts-week="' + index + '"]')
          : null;
        if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus();
      };
      const onKeyDown = (event) => {
        if (event === null || event === undefined) return;
        let target = -1;
        if (event.key === 'Home') target = 0;
        else if (event.key === 'End') target = weeks.length - 1;
        else if (event.key === 'ArrowLeft') target = activeIndex - 1;
        else if (event.key === 'ArrowRight') target = activeIndex + 1;
        else return;
        if (target < 0 || target >= weeks.length) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        focusWeek(target);
      };
      const weekLabel = (week) => dayKeyOf(week.start) + ' \u2192 ' + (week.keys.length > 0 ? week.keys[week.keys.length - 1] : dayKeyOf(addDays(week.start, 6)));
      const linesFor = (week) => [weekLabel(week), [0, t('tokens'), formatUnits(week.value, t)]];
      const labelFor = (week) => t('chartPointAria').replace('{label}', weekLabel(week)).replace('{value}', formatUnits(week.value, t));
      const width = geometry.gridWidth;
      const height = geometry.height;
      // Column i sits where the heatmap's column i sits, at the same pitch: the grid is
      // `gutter | column × weeks` with a gap between every pair. The bar is inset inside
      // its column so consecutive weeks read as separate bars.
      const colLeft = (i) => geometry.gutter + geometry.gap + i * geometry.pitch;
      const barWidth = geometry.barWidth;
      const barX = (i) => colLeft(i) + (geometry.cell - barWidth) / 2;
      // The bars occupy the grid's own band: the same 16px header above them, and a
      // date strip of the same height as the month labels below.
      const top = HEAT_HEADER + 12;
      const bottom = height - HEAT_HEADER + 4;
      const plotHeight = bottom - top;
      const y = (value) => bottom - (data.max === 0 ? 0 : (value / data.max) * plotHeight);
      return h('div', { className: 'dts-heat-center' },
        h('svg', {
          className: 'dts-chart',
          // The block's own width, at a 1:1 scale, and never shrunk by the flex row it
          // sits in: a scaled SVG is how the two views drifted apart before.
          style: { width: measured > 0 ? width + 'px' : '100%', flex: 'none' },
          viewBox: '0 0 ' + width + ' ' + height,
          role: 'group',
          'aria-label': t('weeklyTitle'),
          ref: svgRef,
          onKeyDown,
        },
        h('line', { className: 'dts-grid', x1: colLeft(0), y1: bottom, x2: colLeft(weeks.length - 1) + geometry.cell, y2: bottom }),
        // The scale reference sits above the plot rather than in a left gutter,
        // because a left gutter would break the alignment with the daily grid.
        h('text', { className: 'dts-axis', x: colLeft(0), y: 10 }, formatUnits(data.max, t)),
        // Every week gets a full-height focusable hit target as well as its bar, so a
        // week with no usage still reports an explicit zero and is keyboard reachable.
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
              className: 'dts-week-hit',
              x: colLeft(i) - geometry.gap / 2,
              y: top,
              width: geometry.cell + geometry.gap,
              height: plotHeight,
              fill: 'transparent',
              role: 'img',
              'aria-label': labelFor(week),
              'data-dts-week': String(i),
              tabIndex: i === activeIndex ? 0 : -1,
              onMouseEnter: (event) => onShow(event, linesFor(week)),
              onMouseMove: (event) => onMove(event),
              onFocus: (event) => { setActive(i); onShow(event, linesFor(week)); },
              onBlur: onHide,
              onClick: (event) => onShow(event, linesFor(week)),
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
        })));
    });

    /**
     * Weekly view: one bar per week.
     *
     * Same window, same column pitch, same width and same height as the daily grid, and
     * the viewBox is expressed in CSS pixels at a 1:1 scale, so week i sits exactly under
     * heatmap column i.
     */
    const WeeklyBars = memoComponent(function WeeklyBarsView(props) {
      const tip = useTip(props.Portal);
      const t = props.t;
      return chartShell(tip, h(WeeklyPlot, {
        t,
        model: props.model,
        metric: props.metric,
        width: props.width,
        startDate: props.startDate,
        today: props.today,
        locale: props.locale,
        onShow: tip.show,
        onMove: tip.move,
        onHide: tip.hide,
      }), t('weeklyTitle'));
    });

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
     * @returns `[{ key, label, keys, first, last }]`; `first`/`last` are the
     *   actual boundary day keys, so a tooltip can name the whole week, month
     *   or year instead of mislabelling the bucket as its first day.
     */
    function bucketize(days, granularity) {
      if (granularity === 'day') return days.map((key) => ({ key, label: key, keys: [key], first: key, last: key }));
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
        const entry = buckets.get(bucketKey) === undefined
          ? { key: bucketKey, label: bucketKey, keys: [], first: key, last: key }
          : buckets.get(bucketKey);
        entry.keys.push(key);
        entry.last = key;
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

    /** Range name for one trend bucket: a single day stays a day, wider buckets name their span. */
    function bucketRangeLabel(bucket) {
      const first = bucket.first === undefined ? bucket.label : bucket.first;
      const last = bucket.last === undefined ? bucket.label : bucket.last;
      return first === last ? first : first + ' \u2192 ' + last;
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
    const TrendPlot = memoComponent(function TrendPlot(props) {
      const t = props.t;
      const model = props.model;
      const metric = props.metric;
      const days = props.days;
      const onShow = typeof props.onShow === 'function' ? props.onShow : () => {};
      const onHide = typeof props.onHide === 'function' ? props.onHide : () => {};
      const onMove = typeof props.onMove === 'function' ? props.onMove : () => {};
      const indices = useMemo(() => model.models.map((m, i) => i), [model]);
      const width = 720;
      const height = 210;
      const padLeft = 44;
      const padBottom = 22;
      const plotWidth = width - padLeft - 4;
      const plotHeight = height - padBottom - 22;
      const baseline = 4 + plotHeight;
      const granularity = useMemo(() => granularityFor(days.length), [days.length]);
      const data = useMemo(() => {
        const made = bucketize(days, granularity).map((bucket) => {
          const parts = indices.map((index) => sumDays(model, bucket.keys, metric, index));
          return {
            key: bucket.key, label: bucket.label, first: bucket.first, last: bucket.last,
            parts, total: parts.reduce((a, b) => a + b, 0),
          };
        });
        const max = made.reduce((a, b) => Math.max(a, b.total === 0 ? 0 : Math.max.apply(null, b.parts)), 0);
        const seriesTotal = indices.map((index) => sumDays(model, days, metric, index));
        return { buckets: made, max, seriesTotal };
      }, [days, granularity, metric, model, indices]);
      const [active, setActive] = React.useState(0);
      const svgRef = React.useRef(null);
      const buckets = data.buckets;
      const max = data.max;
      const activeIndex = active >= 0 && active < buckets.length ? active : 0;
      const focusBucket = (index) => {
        setActive(index);
        const node = svgRef.current !== null && svgRef.current !== undefined && typeof svgRef.current.querySelector === 'function'
          ? svgRef.current.querySelector('[data-dts-bucket="' + index + '"]')
          : null;
        if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus();
      };
      const onKeyDown = (event) => {
        if (event === null || event === undefined) return;
        let target = -1;
        if (event.key === 'Home') target = 0;
        else if (event.key === 'End') target = buckets.length - 1;
        else if (event.key === 'ArrowLeft') target = activeIndex - 1;
        else if (event.key === 'ArrowRight') target = activeIndex + 1;
        else return;
        if (target < 0 || target >= buckets.length) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        focusBucket(target);
      };
      if (buckets.length === 0) return h('div', { className: 'dts-status' }, t('noData'));
      const scale = (value) => (max === 0 ? 0 : (value / max) * plotHeight);
      const step = plotWidth / Math.max(1, buckets.length);
      const xOfSlot = (i) => padLeft + i * step;
      const centreOf = (i) => xOfSlot(i) + step / 2;
      // One hover target per x, listing every series: naming only one model would be
      // strictly less useful than the chart itself.
      const tooltipFor = (bucket) => {
        const out = [bucketRangeLabel(bucket) + ' · ' + formatUnits(bucket.total, t) + ' ' + t('tokens')];
        for (let s = 0; s < indices.length; s += 1) {
          if (bucket.parts[s] > 0) {
            const entry = model.models[indices[s]];
            const slot = entry !== undefined && typeof entry.color === 'number' ? entry.color : indices[s];
            out.push([slot, modelLabel(entry, t), formatUnits(bucket.parts[s], t)]);
          }
        }
        return out;
      };
      const shapes = [];
      for (let s = 0; s < indices.length; s += 1) {
        if (data.seriesTotal[s] <= 0) continue;
        const entry = model.models[indices[s]];
        const slot = entry !== undefined && typeof entry.color === 'number' ? entry.color : indices[s];
        const points = buckets.map((bucket, i) => [centreOf(i), baseline - scale(bucket.parts[s])]);
        shapes.push(h('path', { key: 'line' + s, className: 'dts-line ' + colorClass(slot), d: smoothPath(points) }));
        if (points.length <= 62 && points.length > 1) {
          for (let i = 0; i < points.length; i += 1) {
            const empty = buckets[i].parts[s] <= 0;
            // An empty bucket keeps a hollow, muted marker: the point is still there on
            // the axis, it just is not emphasised.
            shapes.push(h('circle', {
              key: 'dot' + s + ':' + i,
              className: empty ? 'dts-dot-empty' : 'dts-dot ' + colorClass(slot),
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
          className: 'dts-trend-hit',
          x: xOfSlot(i),
          y: 4,
          width: Math.max(step, 1),
          height: plotHeight,
          fill: 'transparent',
          role: 'img',
          'aria-label': t('chartPointAria').replace('{label}', bucketRangeLabel(buckets[i])).replace('{value}', formatUnits(buckets[i].total, t)),
          'data-dts-bucket': String(i),
          tabIndex: i === activeIndex ? 0 : -1,
          onMouseEnter: (event) => onShow(event, tooltipFor(buckets[i])),
          onMouseMove: (event) => onMove(event),
          onFocus: (event) => { setActive(i); onShow(event, tooltipFor(buckets[i])); },
          onBlur: onHide,
          onClick: (event) => onShow(event, tooltipFor(buckets[i])),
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
      return h('svg', {
        className: 'dts-chart',
        viewBox: '0 0 ' + width + ' ' + height,
        role: 'group',
        'aria-label': t('trendTitle'),
        ref: svgRef,
        onKeyDown,
      },
      h('line', { className: 'dts-grid', x1: padLeft, y1: baseline, x2: width - 4, y2: baseline }),
      h('text', { className: 'dts-axis', x: 0, y: 10 }, formatUnits(max, t)),
      h('text', { className: 'dts-axis', x: 0, y: baseline }, '0'),
      shapes,
      ticks);
    });

    /**
     * Trend view: one smooth line per model.
     *
     * Lines only — comparing models across time is what this chart is for. The wrapper
     * owns the tooltip so pointer movement never re-renders the plot.
     */
    const TrendChart = memoComponent(function TrendChartView(props) {
      const tip = useTip(props.Portal);
      const t = props.t;
      return chartShell(tip, h(TrendPlot, {
        t,
        model: props.model,
        metric: props.metric,
        days: props.days,
        locale: props.locale,
        onShow: tip.show,
        onMove: tip.move,
        onHide: tip.hide,
      }), t('trendTitle'));
    });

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
      const localeTag = t('localeTag');
      const model = props.model;
      const metric = props.metric;
      const days = props.days;
      const tip = useTip(props.Portal);
      const totals = useMemo(() => model.models.map((entry, index) => ({ index, entry, value: sumDays(model, days, metric, index) }))
        .filter((slice) => slice.value > 0)
        .sort((a, b) => b.value - a.value), [model, days, metric]);
      const sum = totals.reduce((a, slice) => a + slice.value, 0);
      // Hooks must run in the same order on every render: the ring can go from slices
      // to the empty status when a refresh changes the range, and early-returning
      // before this state was what could crash that transition.
      const [hovered, setHovered] = React.useState(-1);
      if (sum <= 0) return h('div', { className: 'dts-status' }, t('noData'));
      const size = 196;
      const outer = 80;
      const inner = 52;
      const center = size / 2;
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
      const slotOf = (entry) => (entry.entry !== undefined && typeof entry.entry.color === 'number' ? entry.entry.color : entry.index);
      const lines = (entry) => [
        modelLabel(entry.slice.entry, t) + ' · ' + (entry.share * 100).toFixed(1) + '%',
        [slotOf(entry.slice), t('tokens'), formatUnits(entry.slice.value, t)],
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
            'aria-label': t('pieTitle'),
          },
            h('defs', {},
              h('filter', { id: 'dts-donut-shadow', x: '-25%', y: '-25%', width: '150%', height: '150%' },
                h('feDropShadow', { dx: 0, dy: 2, stdDeviation: 3, className: 'dts-donut-shadow-node' }))),
            h('g', { filter: 'url(#dts-donut-shadow)' },
              slices.map((entry) => (entry.path === null
                ? h('circle', {
                  key: entry.slice.index,
                  className: 'dts-donut-slice ' + colorClass(slotOf(entry.slice)),
                  cx: center,
                  cy: center,
                  r: (outer + inner) / 2,
                  fill: 'none',
                  strokeWidth: outer - inner,
                  onMouseEnter: (event) => hover(event, entry),
                  onMouseMove: (event) => tip.move(event),
                })
                : h('path', {
                  key: entry.slice.index,
                  className: 'dts-donut-slice ' + colorClass(slotOf(entry.slice)),
                  d: entry.path,
                  // Only the hovered slice lifts away from the centre, so the
                  // resting ring stays perfectly concentric. The transition lives in
                  // CSS so the reduced-motion rule can disable it without !important
                  // fighting an inline style.
                  transform: hovered === entry.slice.index
                    ? 'translate(' + (Math.cos(entry.mid) * 3).toFixed(2) + ' ' + (Math.sin(entry.mid) * 3).toFixed(2) + ')'
                    : undefined,
                  onMouseEnter: (event) => hover(event, entry),
                  onMouseMove: (event) => tip.move(event),
                })))),
            h('text', { className: 'dts-donut-total', x: center, y: center, textAnchor: 'middle', dominantBaseline: 'middle' }, formatUnits(sum, t)),
            h('text', { className: 'dts-donut-total-label', x: center, y: center + 16, textAnchor: 'middle' }, t('donutTotal'))),
          renderTip(tip.tip, tip.measure, tip.portal)),
        h('div', { className: 'dts-legend' },
          slices.map((entry) => {
            const interactive = typeof props.onToggleModel === 'function';
            const label = modelLabel(entry.slice.entry, t);
            const action = interactive ? t('hideModel').replace('{name}', label) : undefined;
            return h(interactive ? 'button' : 'div', {
              key: entry.slice.index,
              type: interactive ? 'button' : undefined,
              className: 'dts-legend-row' + (interactive ? ' dts-legend-btn' : ''),
              'aria-pressed': interactive ? true : undefined,
              'aria-label': action,
              title: action,
              onClick: interactive ? () => props.onToggleModel(entry.slice.entry.key) : undefined,
            },
              h('span', { className: 'dts-swatch ' + colorClass(slotOf(entry.slice)) }),
              h('span', { className: 'dts-legend-name', title: label }, label),
              h('span', { className: 'dts-legend-value', title: formatFull(entry.slice.value, localeTag) },
                formatUnits(entry.slice.value, t) + ' · ' + (entry.share * 100).toFixed(1) + '%'));
          })));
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
      // New hosts split foreground freshness from background upkeep. A click's
      // chain follows only the former; "后台补齐中…" is shown without polling the
      // button back into "更新中…". Older hosts lack these fields and keep the
      // previous stale/pending treatment.
      const hasWorkSplit = typeof value.foregroundPending === 'boolean'
        || typeof value.foregroundScanning === 'boolean';
      if (hasWorkSplit) {
        const active = value.foregroundScanning === true || value.foregroundPending === true;
        if (!active) return false;
        return tries < SCAN_MAX_TRIES;
      }
      const scanning = value.scanning === true || value.pending === true;
      if (value.stale !== true && !scanning) return false;
      return tries < (scanning ? SCAN_MAX_TRIES : STALE_MAX_TRIES);
    }

    /**
     * The refresh/auto-refresh state machine, independent of React.
     *
     * Every request is owned by either the explicit click chain (`refresh` for the first
     * request, `summary` for its follow-ups) or the quiet chain (`summary` only). Only a
     * click owns the button's busy/refreshing state and releases it exactly once, when
     * its own foreground pass is final or has failed. A quiet trigger during a click is
     * remembered as one boolean and runs once after the click settles. Quiet work never
     * interrupts the click's follow-up chain: while a click is active, quiet triggers
     * are queued; while a quiet summary is in flight, new triggers coalesce into one
     * pending summary that runs when it finishes.
     *
     * Timers, abort controllers and callbacks are injectable so the tests can execute this
     * with fake timers and deferred responses rather than pinning strings.
     * @param options - call/timers/localizers and callbacks.
     * @returns the controller API.
     */
    function createRefreshController(options) {
      const opts = options !== null && typeof options === 'object' ? options : {};
      const call = typeof opts.call === 'function'
        ? opts.call
        : (method, args, callOptions) => hostCall(method, args, callOptions);
      const isVisible = typeof opts.isVisible === 'function'
        ? opts.isVisible
        : () => (typeof document === 'undefined' || document.visibilityState === 'visible');
      const localizeFailure = typeof opts.localizeFailure === 'function'
        ? opts.localizeFailure
        : (result) => String(result !== null && result !== undefined && result.error !== undefined ? result.error : 'request failed');
      const onState = typeof opts.onState === 'function' ? opts.onState : () => {};
      const onPress = typeof opts.onPress === 'function' ? opts.onPress : () => {};
      const setT = typeof opts.setTimeout === 'function' ? opts.setTimeout : (fn, ms) => setTimeout(fn, ms);
      const clearT = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : (id) => clearTimeout(id);
      const setI = typeof opts.setInterval === 'function' ? opts.setInterval : (fn, ms) => setInterval(fn, ms);
      const clearI = typeof opts.clearInterval === 'function' ? opts.clearInterval : (id) => clearInterval(id);
      const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : REQUEST_TIMEOUT_MS;
      const coalesceMs = typeof opts.coalesceMs === 'number' ? opts.coalesceMs : QUIET_COALESCE_MS;
      const autoMs = typeof opts.autoRefreshMs === 'number' ? opts.autoRefreshMs : AUTO_REFRESH_MS;
      const fallbackMs = typeof opts.fallbackPollMs === 'number' ? opts.fallbackPollMs : FALLBACK_POLL_MS;

      let alive = false;
      let state = opts.initialPayload !== undefined && opts.initialPayload !== null
        ? { phase: 'ready', payload: opts.initialPayload, error: '' }
        : { phase: 'loading', payload: null, error: '' };
      let appliedAt = 0;
      let pressOwner = 0;
      let pressSeq = 0;
      let pressTries = 0;
      let pressTimer = null;
      let pressAbort = null;
      let pressReq = 0;
      let quietInFlight = false;
      let quietPending = false;
      let quietTimer = null;
      let quietDebounce = null;
      let quietAbort = null;
      let quietReq = 0;
      let queuedQuiet = false;
      let streamOpen = false;
      let pollTimer = null;

      const newAbort = () => (typeof AbortController === 'function' ? new AbortController() : null);
      const abort = (controller) => {
        if (controller === null || controller === undefined) return;
        try { controller.abort(); } catch (e) { /* ignore */ }
      };
      const sameState = (left, right) => left.phase === right.phase && left.payload === right.payload && left.error === right.error;
      const publishState = (next) => {
        if (sameState(state, next)) return;
        state = next;
        onState(state);
      };
      const emitPress = () => onPress({ busy: pressOwner !== 0, refreshing: pressOwner !== 0 });
      const clearPressTimer = () => { if (pressTimer !== null) { clearT(pressTimer); pressTimer = null; } };
      const clearQuietTimer = () => { if (quietTimer !== null) { clearT(quietTimer); quietTimer = null; } };
      const clearQuietDebounce = () => { if (quietDebounce !== null) { clearT(quietDebounce); quietDebounce = null; } };
      const abortPress = () => { abort(pressAbort); pressAbort = null; };
      const abortQuiet = () => { abort(quietAbort); quietAbort = null; };

      const applyError = (result) => {
        publishState({
          phase: state.payload === null ? 'error' : 'ready',
          payload: state.payload,
          error: localizeFailure(result),
        });
      };

      const applyPayload = (result) => {
        const generatedAt = typeof result.generatedAt === 'number' && Number.isFinite(result.generatedAt) ? result.generatedAt : 0;
        // A late answer from an older scan must not move the painted numbers backwards.
        if (generatedAt < appliedAt) return;
        appliedAt = generatedAt;
        const embedded = typeof result.error === 'string' && result.error !== ''
          ? localizeFailure({ code: 'host', error: result.error })
          : '';
        publishState({ phase: 'ready', payload: result, error: embedded });
      };

      /**
       * Whether another quiet/click follow-up is due.
       *
       * Normal answers use the existing foreground/legacy split. Warming answers have no
       * aggregate at all: the host may report `stale: true` with every foreground flag
       * false, so stale alone keeps the follow-up alive; a real host error is handled
       * before this is called.
       */
      const followUpFor = (result, tries, warming) => {
        if (result === null || typeof result !== 'object') return { follow: false, scanning: false };
        const scanning = result.foregroundScanning === true || result.foregroundPending === true
          || result.scanning === true || result.pending === true;
        if (warming === true) {
          const hasSplit = typeof result.foregroundPending === 'boolean' || typeof result.foregroundScanning === 'boolean';
          const active = hasSplit
            ? (result.foregroundPending === true || result.foregroundScanning === true)
            : (result.scanning === true || result.pending === true);
          return { follow: tries < SCAN_MAX_TRIES && (result.stale === true || active), scanning };
        }
        return { follow: staleFollowUp(result, tries), scanning };
      };

      const schedulePress = (ticket, delay) => {
        clearPressTimer();
        pressTimer = setT(() => {
          pressTimer = null;
          if (alive && pressOwner === ticket) startPressRequest(false, ticket);
        }, delay);
      };

      const releasePress = (ticket) => {
        if (ticket === 0 || pressOwner !== ticket) return;
        pressOwner = 0;
        clearPressTimer();
        abortPress();
        emitPress();
        if (alive && queuedQuiet) {
          queuedQuiet = false;
          startQuiet('after-press');
        }
      };

      const handlePressResult = (result, ticket, tries) => {
        if (!alive || pressOwner !== ticket) return;
        if (result !== null && typeof result === 'object' && result.ok === false) {
          if (result.code === 'aborted') return;
          applyError(result);
          releasePress(ticket);
          return;
        }
        if (result !== null && typeof result === 'object' && result.warming === true) {
          if (typeof result.error === 'string' && result.error !== '') {
            applyError({ code: 'host', error: result.error });
            releasePress(ticket);
            return;
          }
          const decision = followUpFor(result, tries, true);
          if (decision.follow) {
            pressTries = tries + 1;
            schedulePress(ticket, staleRetryDelay(tries, decision.scanning));
            return;
          }
          applyError({ code: 'noData' });
          releasePress(ticket);
          return;
        }
        if (result !== null && typeof result === 'object' && Array.isArray(result.days)) {
          applyPayload(result);
          const decision = followUpFor(result, tries, false);
          if (decision.follow) {
            pressTries = tries + 1;
            schedulePress(ticket, staleRetryDelay(tries, decision.scanning));
            return;
          }
          releasePress(ticket);
          return;
        }
        applyError({ code: 'unexpected' });
        releasePress(ticket);
      };

      function startPressRequest(force, ticket) {
        if (!alive || pressOwner !== ticket) return;
        clearPressTimer();
        abortPress();
        const controller = newAbort();
        pressAbort = controller;
        const requestId = ++pressReq;
        const tries = pressTries;
        const method = force === true ? 'refresh' : 'summary';
        let pending;
        try {
          pending = call(method, {}, { signal: controller !== null ? controller.signal : undefined, timeoutMs });
        } catch (e) {
          pending = Promise.resolve({ ok: false, code: 'network', error: e !== null && e !== undefined && e.message !== undefined ? e.message : String(e) });
        }
        Promise.resolve(pending).then((result) => {
          if (pressAbort === controller) pressAbort = null;
          if (!alive || pressOwner !== ticket || pressReq !== requestId) return;
          handlePressResult(result, ticket, tries);
        });
      }

      function click() {
        if (!alive) return;
        clearQuietDebounce();
        clearQuietTimer();
        // A press supersedes any quiet read already in flight: abort it and bump the
        // generation so its late failure (or stale value) cannot land after the
        // click's own answer. queuedQuiet is left alone so a trigger received
        // during the press still runs once after release.
        abortQuiet();
        quietReq += 1;
        quietInFlight = false;
        quietPending = false;
        pressSeq += 1;
        pressTries = 0;
        pressOwner = pressSeq;
        emitPress();
        startPressRequest(true, pressOwner);
      }

      const scheduleQuietFollowUp = (tries, delay) => {
        clearQuietTimer();
        quietTimer = setT(() => {
          quietTimer = null;
          if (!alive) return;
          // A hidden tab stops automatic follow-ups; becoming visible reads again.
          if (!isVisible()) return;
          if (pressOwner !== 0) { queuedQuiet = true; return; }
          if (quietInFlight) { quietPending = true; return; }
          sendQuiet(tries);
        }, delay);
      };

      const handleQuietResult = (result, tries) => {
        if (result !== null && typeof result === 'object' && result.ok === false) {
          if (result.code !== 'aborted') applyError(result);
          return;
        }
        if (result !== null && typeof result === 'object' && result.warming === true) {
          if (typeof result.error === 'string' && result.error !== '') {
            applyError({ code: 'host', error: result.error });
            return;
          }
          const decision = followUpFor(result, tries, true);
          if (decision.follow) {
            if (pressOwner !== 0) queuedQuiet = true;
            else scheduleQuietFollowUp(tries + 1, staleRetryDelay(tries, decision.scanning));
            return;
          }
          applyError({ code: 'noData' });
          return;
        }
        if (result !== null && typeof result === 'object' && Array.isArray(result.days)) {
          applyPayload(result);
          const decision = followUpFor(result, tries, false);
          if (decision.follow) {
            if (pressOwner !== 0) queuedQuiet = true;
            else scheduleQuietFollowUp(tries + 1, staleRetryDelay(tries, decision.scanning));
          }
          return;
        }
        applyError({ code: 'unexpected' });
      };

      function sendQuiet(tries) {
        if (!alive) return;
        if (!isVisible()) { quietPending = false; return; }
        if (pressOwner !== 0) { queuedQuiet = true; return; }
        if (quietInFlight) { quietPending = true; return; }
        clearQuietDebounce();
        clearQuietTimer();
        quietInFlight = true;
        const requestId = ++quietReq;
        const controller = newAbort();
        quietAbort = controller;
        let pending;
        try {
          pending = call('summary', {}, { signal: controller !== null ? controller.signal : undefined, timeoutMs });
        } catch (e) {
          pending = Promise.resolve({ ok: false, code: 'network', error: e !== null && e !== undefined && e.message !== undefined ? e.message : String(e) });
        }
        Promise.resolve(pending).then((result) => {
          if (quietAbort === controller) quietAbort = null;
          if (!alive || !quietInFlight || quietReq !== requestId) return;
          handleQuietResult(result, tries);
          quietInFlight = false;
          if (quietPending) {
            quietPending = false;
            if (pressOwner !== 0) queuedQuiet = true;
            else if (quietTimer === null) sendQuiet(0);
            // When a follow-up timer is already armed, that bounded chain is the next
            // read; starting a tries=0 chain here would reset the budget.
          }
        });
      }

      function startQuiet() {
        if (!alive || !isVisible()) return;
        if (pressOwner !== 0) { queuedQuiet = true; return; }
        // A follow-up chain is already scheduled. A heartbeat or another background
        // trigger must not discard it and start a fresh tries=0 chain, which would make
        // a long scan poll forever. Let the bounded chain finish.
        if (quietTimer !== null) return;
        clearQuietDebounce();
        if (quietInFlight) { quietPending = true; return; }
        sendQuiet(0);
      }

      /** Quiet coalescing window for SSE change frames; never resets while frames arrive. */
      function changed() {
        if (!alive) return;
        // A hidden tab ignores push frames; visibilitychange reads once when it returns.
        if (!isVisible()) return;
        if (pressOwner !== 0) { queuedQuiet = true; return; }
        if (quietDebounce !== null) return;
        quietDebounce = setT(() => {
          quietDebounce = null;
          if (!alive) return;
          startQuiet();
        }, coalesceMs);
      }

      /** A background trigger that should read now (visibility, SSE open, poll tick). */
      function quietNow() {
        startQuiet();
      }

      /** The tab became visible: read once, only if the page is actually visible. */
      function visible() {
        if (!alive || !isVisible()) return;
        quietNow();
      }

      function schedulePoll() {
        if (pollTimer !== null) { clearI(pollTimer); pollTimer = null; }
        if (!alive) return;
        pollTimer = setI(() => {
          if (!alive) return;
          if (!isVisible()) return;
          // Auto refresh is always a read (`summary`), never a forced scan; the host's
          // revision/TTL decides whether a scan is due.
          startQuiet();
        }, streamOpen ? autoMs : fallbackMs);
      }

      /**
       * Tell the controller whether the SSE stream is connected. The poll cadence is
       * one timer, switched between the healthy 60s backstop and the 12s fallback, so
       * the two can never fire for the same instant.
       */
      function setStreamOpen(open) {
        const next = open === true;
        if (streamOpen === next) return;
        streamOpen = next;
        schedulePoll();
      }

      function open() {
        if (!alive) return;
        setStreamOpen(true);
        if (isVisible()) quietNow();
      }

      function streamError() {
        if (!alive) return;
        setStreamOpen(false);
      }

      function start(startOptions) {
        const settings = startOptions !== null && typeof startOptions === 'object' ? startOptions : {};
        if (!alive) alive = true;
        schedulePoll();
        if (settings.initial !== false) startQuiet();
      }

      function stop() {
        alive = false;
        if (pollTimer !== null) { clearI(pollTimer); pollTimer = null; }
        clearPressTimer();
        clearQuietTimer();
        clearQuietDebounce();
        abortPress();
        abortQuiet();
        pressReq += 1;
        quietReq += 1;
        quietInFlight = false;
        quietPending = false;
        queuedQuiet = false;
        pressTries = 0;
        if (pressOwner !== 0) {
          pressOwner = 0;
          emitPress();
        }
      }

      return {
        start,
        stop,
        click,
        changed,
        quietNow,
        visible,
        open,
        streamError,
        setStreamOpen,
        getState: () => state,
        getPress: () => ({ busy: pressOwner !== 0, refreshing: pressOwner !== 0 }),
        isAlive: () => alive,
        isStreamOpen: () => streamOpen,
      };
    }

    /**
     * Build the panel component.
     * @param ctx - client Cordis context.
     * @param seams - `translate`, `subscribeLocale`.
     * @returns the component registered into `settings.section`.
     */
    function createPanel(ctx, seams) {
      const t = seams.translate;

      /** Turn a client/host failure into localized, actionable text. */
      const errorText = (result) => {
        if (result === null || result === undefined) return t('errUnexpected');
        const code = result.code;
        if (code === 'timeout') return t('errTimeout');
        if (code === 'network') return t('errNetwork');
        if (code === 'badResponse') return t('errBadResponse');
        if (code === 'unexpected') return t('errUnexpected');
        if (code === 'noData') return t('noData');
        const message = result.error === undefined || result.error === null ? '' : String(result.error);
        return message === '' ? t('errUnexpected') : t('errHost').replace('{message}', message);
      };

      return function Panel(props) {
        const input = props === null || props === undefined ? {} : props;
        const localeTag = t('localeTag');
        // Renderer standard prop: a factory returning the stable document
        // portal component a tooltip is mounted through.
        const Portal = typeof input.useDocumentPortal === 'function' ? input.useDocumentPortal() : null;
        // One switch for the whole efficiency card: the section, its range, its bars and
        // its table all disappear together, and nothing else in the panel knows it
        // existed. A HostObservable reaches us as the slot-injected selector hook;
        // older hosts and plain options keep the synced Config fallback.
        const showEfficiency = typeof input.useShowEfficiency === 'function'
          ? input.useShowEfficiency((value) => value) !== false
          : useSyncedConfigValue(seams.config, 'showEfficiency', seams.showEfficiency !== false) !== false;
        // View choices survive an unmount (sidebar navigation or closing Settings).
        // The storage reader is defensive: blocked or malformed storage means defaults.
        const bootPrefs = readPreferences();
        const [state, setState] = React.useState(panelCache === null
          ? { phase: 'loading', payload: null, error: '' }
          : { phase: 'ready', payload: panelCache, error: '' });
        const [busy, setBusy] = React.useState(false);
        const [refreshing, setRefreshing] = React.useState(false);
        const [metric, setMetric] = React.useState(bootPrefs.metric);
        const [view, setView] = React.useState(bootPrefs.view);
        // Which window of history the day-scale views show, counted back from the newest
        // one. Kept as state rather than derived, because it is the user's position in
        // history, not a function of the data.
        const [page, setPage] = React.useState(0);
        const [preset, setPreset] = React.useState(bootPrefs.preset);
        // The efficiency card opens on today. A day with nothing yet says so.
        const [effPreset, setEffPreset] = React.useState(bootPrefs.effPreset);
        // Custom ranges keep the last valid applied value separate from the draft
        // in the two date inputs, so an invalid edit never moves the figures.
        const [customModel, setCustomModel] = React.useState(bootPrefs.customModel);
        const [modelDraft, setModelDraft] = React.useState(bootPrefs.customModel);
        const [modelRangeIssue, setModelRangeIssue] = React.useState('');
        const [customEff, setCustomEff] = React.useState(bootPrefs.customEff);
        const [effDraft, setEffDraft] = React.useState(bootPrefs.customEff);
        const [effRangeIssue, setEffRangeIssue] = React.useState('');
        // null means all models; an array is a subset of stable model keys.
        const [modelSelection, setModelSelection] = React.useState(bootPrefs.models);
        const [modelMenuOpen, setModelMenuOpen] = React.useState(false);
        // A locale switch changes t's output without changing its function identity, so
        // memoized charts take this version as a prop (HeatGrid also in its data deps).
        const [localeTick, setTick] = React.useState(0);
        const [viewWidth, setViewWidth] = React.useState(lastMeasuredWidth);
        const slotNode = React.useRef(null);
        const controllerRef = React.useRef(null);
        if (controllerRef.current === null) {
          controllerRef.current = createRefreshController({
            initialPayload: panelCache,
            call: (method, args, callOptions) => hostCall(method, args, callOptions),
            localizeFailure: errorText,
            onState: (next) => {
              if (next.payload !== null) panelCache = next.payload;
              setState(next);
            },
            onPress: (press) => {
              setBusy(press.busy);
              setRefreshing(press.refreshing);
            },
          });
        }
        const controller = controllerRef.current;
        const colorSlots = React.useRef(null);
        const modelMenuRef = React.useRef(null);
        const modelTriggerRef = React.useRef(null);

        React.useEffect(() => {
          const off = seams.subscribeLocale(() => setTick((n) => n + 1));
          return () => { if (typeof off === 'function') off(); };
        }, []);

        React.useEffect(() => {
          savePreferences({ metric, view, preset, effPreset, customModel, customEff, models: modelSelection });
        }, [metric, view, preset, effPreset, customModel, customEff, modelSelection]);

        // A click anywhere outside, a focus move out of the popover, or Escape closes
        // the model menu. Selection happens inside it and never runs this path, so
        // toggling a checkbox cannot collapse the panel underneath the pointer.
        React.useEffect(() => {
          if (!modelMenuOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
          const inside = (event) => {
            const container = modelMenuRef.current;
            if (container === null || container === undefined || typeof container.contains !== 'function') return false;
            const target = event !== null && event !== undefined ? event.target : null;
            if (target === null || target === undefined) return false;
            try { return container.contains(target); } catch (e) { return false; }
          };
          const closeOutside = (event) => {
            if (!inside(event)) setModelMenuOpen(false);
          };
          const closeOnEscape = (event) => {
            if (event === null || event === undefined || event.key !== 'Escape') return;
            if (typeof event.preventDefault === 'function') event.preventDefault();
            setModelMenuOpen(false);
            const trigger = modelTriggerRef.current;
            if (trigger !== null && trigger !== undefined && typeof trigger.focus === 'function') trigger.focus();
          };
          document.addEventListener('mousedown', closeOutside, true);
          document.addEventListener('touchstart', closeOutside, true);
          document.addEventListener('focusin', closeOutside, true);
          document.addEventListener('keydown', closeOnEscape);
          return () => {
            document.removeEventListener('mousedown', closeOutside, true);
            document.removeEventListener('touchstart', closeOutside, true);
            document.removeEventListener('focusin', closeOutside, true);
            document.removeEventListener('keydown', closeOnEscape);
          };
        }, [modelMenuOpen]);

        // Measure the slot both day-scale views are laid out in. The callback is stable so
        // React does not detach/re-attach the ref (and pay a layout read) on every render.
        const measureSlot = useCallback((element) => {
          measureWidth(element, setViewWidth);
        }, []);
        const attachSlot = useCallback((element) => {
          slotNode.current = element;
          if (element !== null && element !== undefined) measureSlot(element);
        }, [measureSlot]);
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
        }, [showDashboard, measureSlot]);

        // Own the request/auto-refresh lifecycle for exactly as long as this panel is
        // mounted. The controller is stable across StrictMode's setup/cleanup/setup, so
        // the second mount gets a fresh alive flag, new timers and a new quiet read.
        React.useEffect(() => {
          controller.start();
          return () => controller.stop();
        }, [controller]);

        // Returning to the tab reads once (summary); the controller ignores it while the
        // page is hidden. The 60s/12s cadence is owned by the controller as one timer.
        React.useEffect(() => {
          if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
          const onVisibility = () => {
            if (document.visibilityState === 'visible') controller.visible();
          };
          document.addEventListener('visibilitychange', onVisibility);
          return () => document.removeEventListener('visibilitychange', onVisibility);
        }, [controller]);

        const feed = React.useRef(null);
        const pushReady = state.payload !== null && state.payload.push === true;
        React.useEffect(() => {
          // The stream is opened only once a payload reports that this host can push.
          // All automatic events are reads; none of them can turn the button busy.
          if (!pushReady || typeof EventSource !== 'function') {
            controller.setStreamOpen(false);
            return undefined;
          }
          if (feed.current !== null) return undefined;
          let source;
          try {
            source = new EventSource(CHANNEL + '/events');
          } catch (e) {
            controller.setStreamOpen(false);
            return undefined;
          }
          feed.current = source;
          const onChanged = () => controller.changed();
          const onOpen = () => controller.open();
          const onError = () => controller.streamError();
          source.addEventListener('changed', onChanged);
          source.addEventListener('open', onOpen);
          source.addEventListener('error', onError);
          return () => {
            source.removeEventListener('changed', onChanged);
            source.removeEventListener('open', onOpen);
            source.removeEventListener('error', onError);
            source.close();
            feed.current = null;
            controller.setStreamOpen(false);
          };
        }, [pushReady, controller]);

        const payload = state.payload;
        const modelBase = useMemo(() => (payload === null ? null : prepare(payload)), [payload]);
        const todayKey = useMemo(() => (payload === null ? null : resolveTodayKey(payload.today)), [payload]);
        // Stable colors: carry the previous key→slot map across payloads so a rank swap
        // does not recolor every series; deterministic hashing covers a cold start.
        const model = useMemo(() => {
          if (modelBase === null) return null;
          const keys = modelBase.models.map((entry) => entry.key);
          const colors = assignModelColors(keys, colorSlots.current);
          // Remember a bounded set of colors for models temporarily folded into "Other"
          // so a model returning to the top slice keeps its old color when free.
          const remembered = new Map(colors);
          const usedSlots = new Set([...colors.values()].filter((slot) => slot < MODEL_COLOR_SLOTS));
          if (colorSlots.current !== null) {
            let kept = 0;
            for (const [key, slot] of colorSlots.current) {
              if (kept >= 24) break;
              if (remembered.has(key) || slot >= MODEL_COLOR_SLOTS || usedSlots.has(slot)) continue;
              remembered.set(key, slot);
              usedSlots.add(slot);
              kept += 1;
            }
          }
          colorSlots.current = remembered;
          return colorModel(modelBase, colors);
        }, [modelBase]);
        const modelKeys = useMemo(() => (model === null ? [] : model.models.map((entry) => entry.key)), [model]);
        const selectedKeys = useMemo(
          () => (model === null ? null : normalizeModelSelection(modelSelection, modelKeys)),
          [model, modelKeys, modelSelection],
        );
        // Token KPIs and charts read this scoped projection; the efficiency card
        // deliberately keeps reading the full model so its workload counters stay global.
        const tokenModel = useMemo(
          () => (model === null ? null : filterModelByKeys(model, selectedKeys)),
          [model, selectedKeys],
        );
        const modelFilterActive = selectedKeys !== null;
        const allModelKeys = modelKeys;
        const modelSummary = model === null
          ? ''
          : selectedKeys === null
            ? t('allModels')
            : selectedKeys.length === 1
              ? modelLabel(model.models.find((entry) => entry.key === selectedKeys[0]), t)
              : t('modelsSelected').replace('{n}', String(selectedKeys.length));
        const selectedModelEntries = model === null
          ? []
          : selectedKeys === null
            ? model.models
            : selectedKeys.map((key) => model.models.find((entry) => entry.key === key)).filter(Boolean);
        const modelSummaryNames = selectedModelEntries
          .map((entry) => modelLabel(entry, t))
          .join(/^zh/i.test(String(t('localeTag'))) ? '\u3001' : ', ');

        React.useEffect(() => {
          if (model === null || modelSelection === null) return;
          const normalized = normalizeModelSelection(modelSelection, modelKeys);
          if (normalized === null) { setModelSelection(null); return; }
          if (modelSelection.length !== normalized.length
            || modelSelection.some((key, index) => key !== normalized[index])) {
            setModelSelection(normalized);
          }
        }, [model, modelKeys, modelSelection]);

        // Cache writes are a real part of the platform's TokenUsage contract, but a
        // provider that does not bill them simply never reports the bucket; hide the
        // metric until some usage exists so it is not an always-zero choice.
        const cacheWriteUsed = tokenModel !== null
          && tokenModel.days.some((day) => {
            const entry = tokenModel.byDay.get(day.d);
            return entry !== undefined && Array.isArray(entry.b) && entry.b[3] > 0;
          });

        React.useEffect(() => {
          if (!cacheWriteUsed && metric === 'cacheWrite') setMetric('all');
        }, [cacheWriteUsed, metric]);

        // Everything the dashboard derives from the payload/selection is memoized on the
        // values it actually reads. Repeated renders (locale tick, resize, tooltips) no
        // longer redo day walks, pager scans or model sums.
        const derived = useMemo(() => {
          if (tokenModel === null) return null;
          const pager = pagerFor(tokenModel, metric, heatmapWeeks(viewWidth), todayKey);
          const pageIndex = pager.pages.includes(page) ? page : pager.pages[0];
          // Pages that hold usage in each direction, so an arrow is offered only when
          // there is something to see — and jumps to the nearest such page rather than
          // stepping through stretches with no usage at all.
          const olderPages = pager.pages.filter((entry) => entry > pageIndex);
          const newerPages = pager.pages.filter((entry) => entry < pageIndex);
          const pageStart = addDays(pager.start, -pager.pageDays * pageIndex);
          const pageEndKey = pageIndex === 0
            ? todayKey
            : dayKeyOf(addDays(pageStart, pager.pageDays - 1));
          const peak = peakDay(tokenModel, metric);
          let lifetime = 0;
          for (const day of tokenModel.days) lifetime += dayValue(tokenModel.byDay.get(day.d), metric);
          const range = presetRange(preset, tokenModel, todayKey, customModel);
          const rangeDays = eachDay(range.from, range.to);
          const rangeTotal = sumDays(tokenModel, rangeDays, metric);
          const weekDays = eachDay(dayKeyOf(addDays(parseDay(todayKey), -6)), todayKey);
          const weekValue = sumDays(tokenModel, weekDays, metric);
          const todayValue = dayValue(tokenModel.byDay.get(todayKey), metric);
          // The daily average divides by days that hold usage under the selected metric,
          // not by a fixed input+output definition: switching the caliber must switch
          // both the numerator and the denominator.
          const activeDays = activeDaysFor(tokenModel, metric);
          const dailyAverage = dailyAverageFor(tokenModel, metric);
          let allTokens = 0;
          let cacheReadTokens = 0;
          for (const day of tokenModel.days) {
            allTokens += day.b[0] + day.b[1] + day.b[2] + day.b[3];
            cacheReadTokens += day.b[2];
          }
          const cacheShare = allTokens > 0 ? (cacheReadTokens / allTokens) * 100 : 0;
          const granularity = granularityFor(rangeDays.length);
          const failed = payload.scope && Array.isArray(payload.scope.failedSessions) ? payload.scope.failedSessions : [];
          const modelTotals = tokenModel.models.map((entry, index) => sumDays(tokenModel, rangeDays, metric, index));
          return {
            pager,
            pageIndex,
            olderPages,
            newerPages,
            pageStartKey: dayKeyOf(pageStart),
            pageEndKey,
            peak,
            lifetime,
            range,
            rangeDays,
            rangeTotal,
            weekDays,
            weekValue,
            todayValue,
            activeDays,
            dailyAverage,
            cacheShare,
            cacheReadTokens,
            granularity,
            failed,
            modelTotals,
          };
        }, [tokenModel, metric, preset, customModel, viewWidth, todayKey, page, payload]);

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
          { value: 'custom', label: t('rangeCustom') },
        ];
        // The efficiency card adds "today" to the same choices: a single day is the
        // question people actually ask about efficiency.
        const effRangeOptions = [{ value: 'today', label: t('rangeToday') }].concat(rangeOptions);

        const modelAppliedRange = derived !== null
          ? derived.range
          : (model === null ? { from: '', to: '' } : presetRange(preset, model, todayKey, customModel));
        const effAppliedRange = model === null
          ? { from: '', to: '' }
          : presetRange(effPreset, model, todayKey, customEff);
        const modelRangeError = modelRangeIssue === '' ? '' : customRangeMessage(modelRangeIssue, t);
        const effRangeError = effRangeIssue === '' ? '' : customRangeMessage(effRangeIssue, t);

        const changeModelPreset = (next) => {
          if (model === null) { setPreset(next); return; }
          if (next === 'custom') {
            const valid = effectiveCustomRange(customModel, todayKey);
            const base = valid !== null
              ? valid
              : clampRangeToToday(derived !== null ? derived.range : presetRange(preset, model, todayKey, customModel), todayKey);
            setCustomModel(base);
            setModelDraft(base);
          } else {
            const valid = effectiveCustomRange(customModel, todayKey);
            if (valid !== null) { setCustomModel(valid); setModelDraft(valid); }
          }
          setModelRangeIssue('');
          setPreset(next);
        };

        const changeEffPreset = (next) => {
          if (model === null) { setEffPreset(next); return; }
          if (next === 'custom') {
            const valid = effectiveCustomRange(customEff, todayKey);
            const base = valid !== null
              ? valid
              : clampRangeToToday(presetRange(effPreset, model, todayKey, customEff), todayKey);
            setCustomEff(base);
            setEffDraft(base);
          } else {
            const valid = effectiveCustomRange(customEff, todayKey);
            if (valid !== null) { setCustomEff(valid); setEffDraft(valid); }
          }
          setEffRangeIssue('');
          setEffPreset(next);
        };

        const changeModelDraft = (next) => {
          setModelDraft(next);
          const issue = customRangeIssue(next.from, next.to, todayKey);
          setModelRangeIssue(issue);
          if (issue === '') setCustomModel(next);
        };

        const changeEffDraft = (next) => {
          setEffDraft(next);
          const issue = customRangeIssue(next.from, next.to, todayKey);
          setEffRangeIssue(issue);
          if (issue === '') setCustomEff(next);
        };

        const toggleModel = (key, checked) => {
          setModelSelection(nextModelSelection(selectedKeys, allModelKeys, key, checked));
        };

        let body = null;
        if (model !== null && derived !== null) {
          const d = derived;
          // Localized at render time, not inside the memoized derivation, so a locale
          // switch cannot leave a stale granularity word behind.
          const granularityLabel = {
            day: t('granularityDay'), week: t('granularityWeek'), month: t('granularityMonth'), year: t('granularityYear'),
          }[d.granularity];
          body = h('div', { className: 'dts-body' },
            state.error === '' ? null : h('div', { className: 'dts-error', role: 'alert' }, state.error),
            // A skipped round, not a fault: the host could not re-verify the numbers this
            // time (it was busy) and is retrying by itself. Shown as a quiet line rather
            // than the red error above, because the figures are still the best answer.
            payload.warning === undefined || payload.warning === '' ? null
              : h('p', { className: 'dts-note' }, t('notReverified')),
            model.days.length === 0
              ? h('div', { className: 'dts-empty', role: 'status' },
                h('div', { className: 'dts-empty-title' }, t('emptyTitle')),
                h('p', { className: 'dts-empty-body' }, t('emptyBody')),
                h('p', { className: 'dts-empty-hint' }, t('emptyHint')))
              : h(React.Fragment, null,
            h('div', { className: 'dts-cards' },
              h(Card, { label: t('statLifetime'), value: formatUnits(d.lifetime, t), title: formatFull(d.lifetime, localeTag) + ' ' + t('tokens'), Portal }),
              h(Card, {
                label: t('statPeak'),
                value: d.peak === null ? '0' : formatUnits(d.peak.value, t),
                title: d.peak === null ? '' : formatFull(d.peak.value, localeTag) + ' ' + t('tokens'),
                sub: d.peak === null ? undefined : d.peak.day,
                Portal,
              }),
              h(Card, {
                label: t('statToday'),
                value: formatUnits(d.todayValue, t),
                title: formatFull(d.todayValue, localeTag) + ' ' + t('tokens'),
                sub: todayKey,
                Portal,
              }),
              h(Card, {
                label: t('statWeek'),
                value: formatUnits(d.weekValue, t),
                title: formatFull(d.weekValue, localeTag) + ' ' + t('tokens'),
                sub: d.weekDays[0] + ' \u2192 ' + todayKey,
                Portal,
              }),
              h(Card, {
                label: t('statDailyAvg'),
                value: formatUnits(d.dailyAverage, t),
                title: formatFull(Math.round(d.dailyAverage), localeTag) + ' ' + t('tokens'),
                sub: t('statDailyAvgBasis') + ' \u00b7 ' + formatFull(d.activeDays, localeTag),
                Portal,
              }),
              h(Card, {
                label: t('statCacheShare'),
                value: d.cacheShare.toFixed(1) + '%',
                title: formatFull(d.cacheReadTokens, localeTag) + ' ' + t('tokens'),
                sub: t('statCacheShareBasis'),
                Portal,
              })),
            h('div', { className: 'dts-section' },
              h('div', { className: 'dts-row' },
                h('span', { className: 'dts-section-title' }, view === 'daily' ? t('heatmapTitle') : t('weeklyTitle')),
                h('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  view === 'daily'
                    ? h('span', { className: 'dts-heat-legend', role: 'img', 'aria-label': t('heatLegendAria') },
                      t('heatLegendLess'),
                      [0.15, 0.4, 0.65, 0.85, 1].map((depth, index) => h('i', {
                        key: 'legend' + index,
                        style: { background: heatColor(depth) },
                      })),
                      t('heatLegendMore'))
                    : null,
                  // Always visible, including when history fits one window and both
                  // arrows are dead: it makes the feature discoverable and states which
                  // period the grid covers. An arrow is dimmed, never removed.
                  h('div', { className: 'dts-pager', role: 'group', 'aria-label': t('periodLabel') },
                    h('button', {
                      type: 'button',
                      className: 'dts-page-btn',
                      disabled: d.olderPages.length === 0,
                      'aria-label': t('olderUsage'),
                      title: t('olderUsage'),
                      onClick: () => { if (d.olderPages.length > 0) setPage(d.olderPages[0]); },
                    }, '\u2039'),
                    h('span', { className: 'dts-page-range' }, d.pageStartKey + ' \u2192 ' + d.pageEndKey),
                    h('button', {
                      type: 'button',
                      className: 'dts-page-btn',
                      disabled: d.newerPages.length === 0,
                      'aria-label': t('newerUsage'),
                      title: t('newerUsage'),
                      onClick: () => { if (d.newerPages.length > 0) setPage(d.newerPages[d.newerPages.length - 1]); },
                    }, '\u203a')),
                  h(Segmented, { label: t('scale'), options: viewOptions, value: view, onChange: setView }))),
              // One slot for both day-scale views: it carries the single measurement they
              // share and reserves the taller view's height, so switching cannot move
              // what is below it. The legend lives in this header, outside the slot, so
              // showing it never changes the reserved block height.
              h('div', {
                className: 'dts-viewslot',
                ref: attachSlot,
                style: viewWidth > 0 ? { minHeight: viewSlotHeight(viewWidth) + 'px' } : undefined,
              },
              view === 'daily'
                ? h(Heatmap, { t, model: tokenModel, metric, width: viewWidth, startDate: d.pageStartKey, today: todayKey, locale: localeTick, Portal })
                : h(WeeklyBars, { t, model: tokenModel, metric, width: viewWidth, startDate: d.pageStartKey, today: todayKey, locale: localeTick, Portal }))),
            // The efficiency card sits between "when" and "what": it is about neither on
            // its own. It is its own section so it can be switched off as a whole.
            showEfficiency
              ? h(EfficiencySection, {
                t,
                model,
                metric,
                preset: effPreset,
                onPreset: changeEffPreset,
                rangeOptions: effRangeOptions,
                today: todayKey,
                locale: localeTick,
                customRange: customEff,
                customDraft: effDraft,
                customError: effRangeError,
                onCustomDraft: changeEffDraft,
                modelFilterActive,
              })
              : null,
            // One section for everything model-scoped. The shared header states the scope
            // once; the range control drives both the trend and the ring.
            h('div', { className: 'dts-section' },
              h('div', { className: 'dts-row' },
                h('span', { className: 'dts-section-title' }, t('modelUsageTitle')),
                h('div', { style: { marginLeft: 'auto' } },
                  h(RangeControls, {
                    t,
                    label: undefined,
                    ariaLabel: t('range'),
                    options: rangeOptions,
                    value: preset,
                    onChange: changeModelPreset,
                    today: todayKey,
                    draft: modelDraft,
                    error: modelRangeError,
                    applied: modelAppliedRange,
                    onDraftChange: changeModelDraft,
                  }))),
              h('div', { className: 'dts-row' },
                h('span', { className: 'dts-updated' },
                  d.range.from + ' \u2192 ' + d.range.to + ' \u00b7 ' + formatUnitsExact(d.rangeTotal, t) + ' ' + t('tokens')),
                h('span', { className: 'dts-updated', style: { marginLeft: 'auto' } },
                  t('granularityPrefix') + ': ' + granularityLabel)),
              h('div', { className: 'dts-subsection' },
                h('div', { className: 'dts-section-title' }, t('trendTitle')),
                h(TrendChart, { t, model: tokenModel, metric, days: d.rangeDays, locale: localeTick, Portal }),
                h('div', { className: 'dts-legend', style: { flexDirection: 'row', flexWrap: 'wrap' } },
                  tokenModel.models.map((entry, index) => (d.modelTotals[index] > 0
                    ? h('button', {
                      key: entry.key,
                      type: 'button',
                      className: 'dts-legend-row dts-legend-btn',
                      'aria-pressed': true,
                      'aria-label': t('hideModel').replace('{name}', modelLabel(entry, t)),
                      title: t('hideModel').replace('{name}', modelLabel(entry, t)),
                      onClick: () => toggleModel(entry.key, false),
                    },
                      h('span', { className: 'dts-swatch ' + colorClass(typeof entry.color === 'number' ? entry.color : index) }),
                      h('span', { className: 'dts-legend-name' }, modelLabel(entry, t)),
                      h('span', { className: 'dts-legend-value', title: formatFull(d.modelTotals[index], localeTag) },
                        formatUnits(d.modelTotals[index], t)))
                    : null)))),
              h('div', { className: 'dts-subsection' },
                h('div', { className: 'dts-section-title' }, t('pieTitle')),
                h(DonutChart, {
                  t,
                  model: tokenModel,
                  metric,
                  days: d.rangeDays,
                  Portal,
                  onToggleModel: (key) => toggleModel(key, false),
                }))),
            h('p', { className: 'dts-note' }, t(cacheWriteUsed ? 'metricNote' : 'metricNoteNoCacheWrite')),
            // The corpus itself, kept as a footnote rather than a headline: it describes
            // the data set, not the usage, and it is where a skipped session stays visible
            // because it shrinks every total.
            h('p', {
              className: 'dts-note',
              title: d.failed.length > 0
                ? d.failed.map((entry) => String(entry && entry.id) + ': ' + String(entry && entry.error)).join('\n')
                : undefined,
            }, [
              formatFull(payload.scope ? payload.scope.sessions : 0, localeTag) + ' ' + t('statSessions'),
              d.failed.length > 0 ? String(d.failed.length) + ' ' + t('incomplete') : null,
              payload.scope && payload.scope.retired > 0 ? String(payload.scope.retired) + ' ' + t('retained') : null,
            ].filter(Boolean).join(' \u00b7 ')),
            h('p', { className: 'dts-note' }, t('dailyNote'))));
        } else {
          body = h('div', { className: 'dts-body' },
            state.phase === 'error'
              ? h('div', { className: 'dts-error', role: 'alert' }, state.error === '' ? t('errUnexpected') : state.error)
              : h('div', { className: 'dts-status', role: 'status' }, t('loading')));
        }

        const pressing = busy || refreshing;
        const maintenance = payload !== null
          && (typeof payload.maintenancePending === 'boolean'
            ? payload.maintenancePending === true
            : payload.pending === true);
        return h('div', { className: 'dts-root' },
          h('div', { className: 'dts-topbar' },
            h('div', { className: 'dts-head' },
            h('div', { className: 'dts-head-title' }, t('title')),
            h('div', { className: 'dts-head-right' },
              payload === null ? null : h('span', {
                className: 'dts-updated',
                title: formatDateTime(payload.generatedAt, localeTag),
              }, t('updated') + ' ' + formatClock(payload.generatedAt, localeTag)),
              // A persistent live region: screen readers hear the press start/finish and
              // the background catch-up indicator even though the button is not disabled
              // and focus stays where it was.
              h('span', { className: 'dts-status-slot', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
                refreshing
                  ? h('span', { className: 'dts-updated dts-refreshing', title: t('refreshing') }, t('refreshing'))
                  : maintenance
                    ? h('span', { className: 'dts-updated', title: t('catchingUp') }, t('catchingUp'))
                    : null),
              h('button', {
                type: 'button',
                className: 'dts-btn',
                // Keep the accessible name stable; the live status region announces
                // "Updating…" once instead of the button and the region saying it twice.
                'aria-label': t('refresh'),
                'aria-disabled': pressing ? 'true' : undefined,
                'aria-busy': pressing ? 'true' : undefined,
                onClick: () => { if (!pressing) controller.click(); },
              }, pressing ? t('refreshing') : t('refresh')))),
            payload !== null && model !== null && model.days.length > 0
              ? h('div', { className: 'dts-filterbar', role: 'group', 'aria-label': t('filterBarAria') },
                h(Segmented, { label: t('metric'), options: metricOptions, value: metric, onChange: setMetric }),
                model.models.length > 1
                  ? h('div', { className: 'dts-filter-group' },
                    h('span', { className: 'dts-row-label' }, t('modelFilter')),
                    h('div', {
                      ref: modelMenuRef,
                      className: 'dts-model-filter',
                      'data-open': modelMenuOpen ? '1' : '0',
                    },
                      h('button', {
                        ref: modelTriggerRef,
                        type: 'button',
                        className: 'dts-model-trigger',
                        'aria-haspopup': 'true',
                        'aria-expanded': modelMenuOpen,
                        'aria-label': t('modelFilter') + ': ' + modelSummaryNames,
                        title: modelSummaryNames,
                        onClick: () => setModelMenuOpen((open) => !open),
                      }, h('span', { className: 'dts-model-name' }, modelSummary)),
                      modelMenuOpen
                        ? h(ModelMenu, {
                          t,
                          models: model.models,
                          selectedKeys,
                          onSelectAll: () => setModelSelection(null),
                          onToggle: toggleModel,
                          onOnly: (key) => setModelSelection([key]),
                        })
                        : null))
                  : null)
              : null),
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
      return function TokenStatsPage(props) {
        return h('div', { className: 'dts-page' },
          h('div', { className: 'dts-page-scroll' },
            h('div', { className: 'dts-page-content' },
              h(Panel, props))));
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
      // A synced Config hands a `{ get() }` reference; plain options still work for old
      // hosts and tests. Only an explicit false hides the card.
      const showEfficiency = configValue(options, 'showEfficiency') !== false;
      // A HostObservable config field is forwarded through slot inject hooks, which
      // is how the current renderer hands components reactive host state. Only
      // the rendered slots that can observe it receive the hook; a plain boolean
      // never becomes a hook prop of the wrong shape.
      const showEfficiencyField = configField(options, 'showEfficiency');
      const showEfficiencyInject = isHostObservable(showEfficiencyField)
        ? () => ({ hooks: { showEfficiency: showEfficiencyField } })
        : null;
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

      const Panel = createPanel(ctx, { translate, subscribeLocale, config: options, showEfficiency });
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        {
          name: 'settings.section', id: PANEL_ID, order: 40, label: () => translate('title'),
          ...(showEfficiencyInject === null ? {} : { inject: showEfficiencyInject }),
        },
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
      // defaults to 50; `sidebarOrder` overrides it per profile without editing
      // this file.
      const TokenStatsPage = createStatsPage(Panel);
      ctx.slots.inject('main', () => ctx.slots.register(
        {
          name: 'main', key: PANEL_ID, locale: NS,
          ...(showEfficiencyInject === null ? {} : { inject: showEfficiencyInject }),
        },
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
     * Each request gets its own AbortController and timeout (12s by default): a wedged
     * host or half-open connection can then never leave the button "Updating…" forever.
     * Timeout, abort, transport, non-JSON and failure envelopes all fold into the single
     * `{ok:…}` shape, with a code the controller turns into a localized message. The
     * timeout is per request, never per follow-up chain.
     *
     * @param method - endpoint name, matching a host-core method.
     * @param args - JSON payload.
     * @param options - optional `{ signal, timeoutMs, fetchImpl, setTimeoutImpl, clearTimeoutImpl }`.
     * @returns `{ok: true, …}` or `{ok: false, code, error}`.
     */
    function hostCall(method, args, options) {
      const opts = options !== null && typeof options === 'object' ? options : {};
      const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : REQUEST_TIMEOUT_MS;
      const fetchImpl = typeof opts.fetchImpl === 'function'
        ? opts.fetchImpl
        : (typeof fetch === 'function' ? fetch : null);
      const setT = typeof opts.setTimeoutImpl === 'function'
        ? opts.setTimeoutImpl
        : (typeof setTimeout === 'function' ? setTimeout : null);
      const clearT = typeof opts.clearTimeoutImpl === 'function'
        ? opts.clearTimeoutImpl
        : (typeof clearTimeout === 'function' ? clearTimeout : null);
      const outer = opts.signal !== undefined && opts.signal !== null ? opts.signal : null;
      if (fetchImpl === null) return Promise.resolve({ ok: false, code: 'network', error: 'fetch unavailable' });
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timedOut = false;
      let aborted = false;
      let timer = null;
      const onAbort = () => {
        aborted = true;
        if (controller !== null) {
          try { controller.abort(); } catch (e) { /* ignore */ }
        }
      };
      if (outer !== null) {
        if (outer.aborted === true) onAbort();
        else if (typeof outer.addEventListener === 'function') outer.addEventListener('abort', onAbort);
      }
      if (controller !== null && timeoutMs > 0 && setT !== null) {
        timer = setT(() => {
          timedOut = true;
          try { controller.abort(); } catch (e) { /* ignore */ }
        }, timeoutMs);
        if (timer !== null && timer !== undefined && typeof timer.unref === 'function') timer.unref();
      }
      const cleanup = () => {
        if (timer !== null && clearT !== null) { clearT(timer); timer = null; }
        if (outer !== null && typeof outer.removeEventListener === 'function') outer.removeEventListener('abort', onAbort);
      };
      const failure = (error) => {
        if (timedOut) return { ok: false, code: 'timeout', error: 'timeout' };
        if (aborted || (controller !== null && controller.signal !== undefined && controller.signal.aborted === true)) {
          return { ok: false, code: 'aborted', error: 'aborted' };
        }
        return {
          ok: false,
          code: 'network',
          error: error !== null && error !== undefined && error.message !== undefined ? String(error.message) : String(error),
        };
      };
      const jsonFailure = (error, status) => {
        if (timedOut || aborted || (controller !== null && controller.signal !== undefined && controller.signal.aborted === true)) {
          return failure(error);
        }
        return { ok: false, code: 'badResponse', error: 'non-JSON response', status };
      };
      let pending;
      try {
        const init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args || {}),
        };
        if (controller !== null) init.signal = controller.signal;
        pending = fetchImpl(CHANNEL + '/' + method, init);
      } catch (e) {
        cleanup();
        return Promise.resolve(failure(e));
      }
      return Promise.resolve(pending).then((res) => {
        if (res === null || res === undefined || typeof res.json !== 'function') {
          return { ok: false, code: 'badResponse', error: 'bad response', status: res !== null && res !== undefined ? res.status : 0 };
        }
        return Promise.resolve(res.json()).then(
          (envelope) => {
            if (timedOut) return { ok: false, code: 'timeout', error: 'timeout' };
            if (envelope && envelope.ok) return envelope.value;
            const err = envelope && envelope.error;
            let message = '';
            if (typeof err === 'string') message = err;
            else if (err !== null && err !== undefined && typeof err === 'object') message = err.message || err.code || '';
            if (message === '') message = 'HTTP ' + (res.status !== undefined ? res.status : 'error');
            return { ok: false, code: 'host', error: String(message), status: res.status };
          },
          (e) => jsonFailure(e, res.status),
        );
      }).catch((e) => failure(e)).then((value) => { cleanup(); return value; });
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
      CHANNEL,
      PREF_STORAGE_KEY,
      PREF_VERSION,
      formatFull,
      formatUnits,
      formatUnitsExact,
      formatDuration,
      formatClock,
      formatDateTime,
      summarizeEfficiency,
      metricOf,
      activeDaysFor,
      dailyAverageFor,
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
      hashModelKey,
      assignModelColors,
      colorModel,
      placeTooltip,
      renderTip,
      walkSegmented,
      resolveTodayKey,
      isDayKey,
      defaultPreferences,
      sanitizePreferences,
      readPreferences,
      savePreferences,
      customRangeIssue,
      customRangeMessage,
      effectiveCustomRange,
      clampRangeToToday,
      formatDateDisplay,
      calendarViewOf,
      daysInMonth,
      shiftCalendarMonth,
      calendarRows,
      normalizeModelSelection,
      nextModelSelection,
      filterModelByKeys,
      createRefreshController,
      hostCall,
      REQUEST_TIMEOUT_MS,
      QUIET_COALESCE_MS,
      MODEL_COLOR_SLOTS,
      components: {
        Segmented, RangeControls, DateField, CalendarGlyph, ModelMenu, Card, SectionIcon, Heatmap, HeatGrid, WeeklyBars, WeeklyPlot, TrendChart, TrendPlot,
        DonutChart, EfficiencySection,
      },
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
