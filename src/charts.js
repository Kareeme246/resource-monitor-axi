/**
 * The chart view: block charts per host, in the card view's visual language.
 *
 * One character covers a slice of the window, aligned to the clock so columns
 * stay put between repaints. A closed slice draws its highest reading, so a
 * brief spike is never averaged away. The open slice on the right is live: it
 * draws the latest reading, and takes the slice's peak only when it closes.
 */
import { INTERVALS, WINDOWS } from "./config.js";
import {
  ago,
  CARD_WIDTH,
  cardsFrame,
  coalesce,
  composeFrame,
  fit,
  flow,
  formatHeaderLines,
  formatQueryTime,
  HEALTH,
  HEALTH_BOLD,
  lineWidth,
  MIN_CARD_WIDTH,
  maxLevel,
  PRESSURE_LEVEL,
  shortChip,
  width,
  words,
} from "./render.js";
import { loadPerCore, THRESHOLDS, usageLevel, verdict } from "./verdict.js";

/**
 * @import { CardsOptions, Column, Composed, Frame, FrameOptions, HistoryRecord, HostView, Level } from "./types.js"
 * @import { Line, Metric, MetricKey, Sample, Seg, Style, Unit, Verdict, View } from "./types.js"
 */

/** Below this width boxes stack; from it they pair up; from the next they sit four across. */
const TWO_ACROSS = 66;
const FOUR_ACROSS = 99;
const CHART_ROWS = 3;
/** The least a chart box shrinks to before the view scrolls: 4 lines, 20% under the roomy box. */
const MIN_CHART_ROWS = 2;
const BLOCKS = "▁▂▃▄▅▆▇█";
/** A quiet stretch shorter than this is the wait for the next sample, not a gap. */
const MIN_GAP_MS = 30_000;

/** @param {number} intervalS */
export const gapMsFor = (intervalS) => Math.max(MIN_GAP_MS, intervalS * 2500);

/**
 * @param {number | undefined} free
 * @returns {Level}
 */
const diskLevel = (free) =>
  free === undefined ? 0 : free < THRESHOLDS.diskFreeGB.saturated ? 2 : free < THRESHOLDS.diskFreeGB.busy ? 1 : 0;

/** @type {Metric[]} */
const METRICS = [
  { key: "cpu", label: "cpu", field: "cpuPct", level: (v) => usageLevel(v, THRESHOLDS.cpu) },
  { key: "mem", label: "memory", field: "memPct", level: (v) => usageLevel(v, THRESHOLDS.mem) },
  { key: "gpu", label: "gpu", field: "gpuPct", level: (v) => usageLevel(v, THRESHOLDS.gpu) },
  { key: "disk", label: "disk", field: "diskPct", level: (_v, s) => diskLevel(s?.diskFreeGB) },
];

/**
 * The columns of one chart: `{v, kind}` per character, oldest first, where kind
 * is "value", "gap" (known to have no reading) or "blank" (before any history).
 * A failed attempt in `points` ends a reading at once, so a dashed baseline
 * starts growing as soon as a host goes away.
 * @param {HistoryRecord[]} points
 * @param {MetricKey} key
 * @param {{ now: number, windowMs: number, n: number, gapMs: number }} span
 * @returns {Column[]}
 */
export function chartColumns(points, key, { now, windowMs, n, gapMs }) {
  const sliceMs = windowMs / n;
  const current = Math.floor(now / sliceMs);
  const first = current - n + 1;
  const start = first * sliceMs;

  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((points[mid]?.t ?? start) < start) lo = mid + 1;
    else hi = mid;
  }

  // What the chart knows from just before its first slice.
  /** @type {{ v: number, t: number } | undefined} */
  let last;
  let seen = false;
  for (let i = lo - 1, p = points[i]; p !== undefined; p = points[--i]) {
    if (p.down) {
      seen = seen || points.slice(0, i).some((q) => q[key] !== undefined);
      break;
    }
    const v = p[key];
    if (v !== undefined) {
      last = { v, t: p.t };
      seen = true;
      break;
    }
  }

  /** @type {Column[]} */
  const out = [];
  let at = lo;
  for (let slice = first; slice <= current; slice++) {
    const end = (slice + 1) * sliceMs;
    /** @type {number | undefined} */
    let peak;
    /** @type {number | undefined} */
    let latest;
    for (let p = points[at]; p !== undefined && p.t < end; p = points[++at]) {
      if (p.down) {
        last = undefined;
        continue;
      }
      const v = p[key];
      if (v === undefined) continue;
      peak = peak === undefined ? v : Math.max(peak, v);
      latest = v;
      last = { v, t: p.t };
      seen = true;
    }
    if (peak !== undefined) out.push({ v: slice === current ? (latest ?? peak) : peak, kind: "value" });
    else if (last && Math.min(end, now) - last.t <= gapMs) out.push({ v: last.v, kind: "value" });
    else out.push({ v: 0, kind: seen ? "gap" : "blank" });
  }
  return out;
}

/**
 * The highest reading inside the window, or undefined.
 * @param {HistoryRecord[]} points
 * @param {MetricKey} key
 * @param {number} now
 * @param {number} windowMs
 */
function windowPeak(points, key, now, windowMs) {
  /** @type {number | undefined} */
  let peak;
  for (let i = points.length - 1, p = points[i]; p !== undefined && p.t >= now - windowMs; p = points[--i]) {
    const v = p[key];
    if (v !== undefined && (peak === undefined || v > peak)) peak = v;
  }
  return peak;
}

/**
 * The glyph one column draws at chart row `row`, counted from the bottom.
 * @param {Column} column
 * @param {number} row
 * @param {number} rows
 */
function cell(column, row, rows) {
  if (column.kind === "blank") return " ";
  if (column.kind === "gap") return row === 0 ? "╌" : " ";
  const eighths = Math.round((Math.min(100, Math.max(0, column.v)) / 100) * rows * 8);
  const filled = Math.max(column.v > 0 ? 1 : 0, eighths);
  // A known zero keeps a baseline, so it never reads as missing data.
  if (filled === 0) return row === 0 ? "▁" : " ";
  const here = filled - row * 8;
  return here <= 0 ? " " : BLOCKS.charAt(Math.min(8, here) - 1);
}

/**
 * @param {Column[]} columns
 * @param {number} row
 * @param {number} rows
 * @param {{ dim: boolean, level: (v: number) => Level }} look
 */
function chartRow(columns, row, rows, { dim, level }) {
  return coalesce(
    columns.map(
      /** @returns {Seg} */
      (column) => {
        const text = cell(column, row, rows);
        if (text === " ") return { text };
        if (column.kind === "gap") return { text, style: dim ? "borderDim" : "dimmer" };
        if (dim) return { text, style: "dimmer" };
        if (column.v <= 0) return { text, style: "track" };
        return { text, style: HEALTH[level(column.v)] };
      },
    ),
  );
}

/**
 * @param {number} w
 * @param {[string, string]} corners
 * @param {Seg | undefined} left
 * @param {Seg | undefined} right
 * @param {Style} border
 * @returns {Line}
 */
function edge(w, [open, close], left, right, border) {
  const lw = left ? width(left.text) : 0;
  const rw = right ? width(right.text) : 0;
  return [
    { text: open, style: border },
    ...(left ? [left] : []),
    { text: "─".repeat(Math.max(1, w - 4 - lw - rw)), style: border },
    ...(right ? [right] : []),
    { text: close, style: border },
  ];
}

/**
 * @param {number} w
 * @param {Line} segs
 * @param {Style} border
 * @returns {Line}
 */
const rimmed = (w, segs, border) => [
  { text: "│ ", style: border },
  ...segs,
  { text: " ".repeat(Math.max(0, w - 4 - lineWidth(segs))) },
  { text: " │", style: border },
];

/**
 * What a box title says, longest first; the dim detail gives way first.
 * @param {Metric} metric
 * @param {number | undefined} value
 * @param {Sample | undefined} sample
 */
function titleChoices(metric, value, sample) {
  if (value === undefined) return ["?"];
  const pct = `${Math.round(value)}%`;
  if (metric.key === "mem" && sample?.memPressure) return [`${pct} ${sample.memPressure}`, pct];
  if (metric.key === "disk" && sample?.diskFreeGB !== undefined)
    return [`${pct} · ${sample.diskFreeGB}G free`, `${sample.diskFreeGB}G free`, pct];
  return [pct];
}

/**
 * @param {HistoryRecord[]} points
 * @param {MetricKey} key
 */
function latestValue(points, key) {
  return points.findLast((p) => p[key] !== undefined)?.[key];
}

/**
 * @param {HostView} state
 * @param {Metric} metric
 * @param {number} w
 * @param {number} rows
 * @param {{ now: number, windowS: number, label: string, intervalS: number, labels: boolean, dim: boolean }} opts
 * @returns {Line[]}
 */
function chartBox(state, metric, w, rows, { now, windowS, label, intervalS, labels, dim }) {
  const points = state.points ?? [];
  const windowMs = windowS * 1000;
  const border = dim ? "borderDim" : "border";
  const value = state.sample?.[metric.field] ?? latestValue(points, metric.key);
  /** @param {number} v */
  const level = (v) => metric.level(v, state.sample);
  let valueLevel = level(value ?? 0);
  const pressure = state.sample?.memPressure;
  if (metric.key === "mem" && pressure) valueLevel = maxLevel(valueLevel, PRESSURE_LEVEL[pressure]);
  /** @type {Seg} */
  const name = { text: ` ${metric.label} `, style: dim ? "dimmer" : "label" };
  const room = w - 5 - width(name.text);
  const choice =
    titleChoices(metric, value, state.sample).find((c) => width(c) + 2 <= room) ??
    titleChoices(metric, value, state.sample).at(-1) ??
    "?";
  /** @type {Seg} */
  const right = { text: ` ${fit(choice, Math.max(1, room - 2))} `, style: dim ? "dimmer" : HEALTH[valueLevel] };
  const lines = [edge(w, ["╭─", "─╮"], name, right, border)];
  const columns = chartColumns(points, metric.key, { now, windowMs, n: w - 4, gapMs: gapMsFor(intervalS) });
  for (let row = rows - 1; row >= 0; row--) lines.push(rimmed(w, chartRow(columns, row, rows, { dim, level }), border));
  if (labels) {
    const peak = windowPeak(points, metric.key, now, windowMs);
    const offFor =
      state.panelOff && now - state.panelOff.to < windowMs ? ago(state.panelOff.to - state.panelOff.from) : undefined;
    const choices = offFor
      ? [`panel off for ${offFor}`, `off ${offFor}`]
      : peak === undefined
        ? []
        : [`peak ${Math.round(peak)}%`];
    /** @type {Style} */
    const edgeStyle = dim ? "dimmer" : "border";
    const leftEdge = { text: ` ${label} `, style: edgeStyle };
    const text = choices.find((c) => width(c) + 2 + width(leftEdge.text) + 5 <= w);
    const rightEdge = text ? { text: ` ${text} `, style: edgeStyle } : undefined;
    lines.push(edge(w, ["╰─", "─╯"], leftEdge, rightEdge, border));
  } else {
    lines.push([{ text: `╰${"─".repeat(w - 2)}╯`, style: border }]);
  }
  return lines;
}

/** @param {number} n */
const statNumber = (n) => (n < 10 ? n.toFixed(1) : `${Math.round(n)}`);

/**
 * The summary row's numbers as flow units: load per core, simulators, xcodebuild.
 * @param {Sample} s
 * @param {number} simCeiling
 */
function statUnits(s, simCeiling) {
  /** @type {Unit[]} */
  const units = [];
  /**
   * @param {string} label
   * @param {string} text
   * @param {Style} style
   */
  const stat = (label, text, style) =>
    units.push({
      segs: [
        { text: `${label} `, style: "label" },
        { text, style },
      ],
      gap: 2,
    });
  const perCore = loadPerCore(s);
  if (perCore !== undefined) {
    const lvl = perCore >= THRESHOLDS.load.saturated ? 2 : perCore >= THRESHOLDS.load.busy ? 1 : 0;
    stat("load", `${statNumber(perCore)}x`, HEALTH[lvl]);
  }
  if (s.sims !== undefined) {
    const lvl = s.sims >= simCeiling ? 2 : s.sims > 0 ? 1 : 0;
    stat("sims", `${s.sims}/${simCeiling}`, HEALTH[lvl]);
  }
  if (s.xcodebuild !== undefined)
    stat("xcodebuild", s.xcodebuild ? `${s.xcodebuild}` : "idle", s.xcodebuild ? "warn" : "dim");
  return units;
}

/**
 * Everything the summary needs about one host, whatever its condition.
 * @param {HostView} state
 * @param {number} now
 * @returns {{ stale: true, status: string, reason: string, detail: string, reasonStyle: Style }
 *   | { stale: false, v: Verdict, why: string, stats: Unit[] }}
 */
function hostFacts(state, now) {
  const s = state.sample;
  const lastAt = state.sampledAt ?? state.lastReadingAt;
  if (state.error || !s) {
    const status = lastAt !== undefined ? `stale ${ago(now - lastAt)}` : state.error ? "unreachable" : "waiting";
    const reason = state.error ?? "waiting for first reading";
    const detail =
      lastAt !== undefined
        ? `last reading ${ago(now - lastAt)} ago${state.error ? ", excluded from totals" : ""}`
        : "no reading yet";
    return { stale: true, status, reason, detail, reasonStyle: state.error ? "crit" : "dim" };
  }
  const simCeiling = state.simCeiling ?? s.simCeiling ?? THRESHOLDS.simCeiling;
  const v = verdict({ ...s, simCeiling });
  const why = v.level === 0 ? "spare capacity" : v.reasons.join(" · ");
  return { stale: false, v, why, stats: statUnits(s, simCeiling) };
}

/**
 * The host's section header, unboxed: name, then chip and cores while they fit.
 * @param {HostView} state
 * @param {number} w
 * @param {number} now
 * @returns {Line}
 */
function hostHeader(state, w, now) {
  const f = hostFacts(state, now);
  /** @type {Style} */
  const style = f.stale ? "dimBold" : "name";
  const s = state.sample;
  const cores = s?.cores ? `${s.cores}c` : "";
  const facts = f.stale ? [[f.status]] : [[shortChip(s?.chip), cores].filter(Boolean), cores ? [cores] : [], []];
  const dot = `${f.stale ? "○" : "●"} `;
  const room = w - width(dot);
  /** @param {string[]} parts */
  const tail = (parts) => parts.map((part) => ` · ${part}`).join("");
  const parts = facts.find((p) => width(state.label) + width(tail(p)) <= room) ?? [];
  const rest = tail(parts);
  /** @type {Line} */
  const restSegs = rest ? [{ text: rest, style: "dim" }] : [];
  return [{ text: dot, style }, { text: fit(state.label, room - width(rest)), style }, ...restSegs];
}

/**
 * Two spaces before the first word, as between the verdict and its reasons.
 * @param {Unit[]} units
 */
const spaced = (units) => units.map((u, i) => (i ? u : { ...u, gap: 2 }));

/**
 * The status line of a host's section, plain and wrapped, never cut off: the
 * verdict and its reasons, then the short stats, on one row if they fit. It sits
 * under the host title, above the charts.
 * @param {HostView} state
 * @param {number} w
 * @param {number} now
 */
function hostDetails(state, w, now) {
  const f = hostFacts(state, now);
  const indent = 2;
  /** @type {Unit[]} */
  let first;
  /** @type {Unit[]} */
  let second;
  if (f.stale) {
    first = words(`● ${f.reason}`, f.reasonStyle);
    second = words(f.detail, "dimmer");
  } else {
    const level = HEALTH_BOLD[f.v.level];
    first = [
      {
        segs: [
          { text: "● ", style: level },
          { text: f.v.label, style: level },
        ],
        gap: 0,
      },
      ...spaced(words(f.why, "dim")),
    ];
    second = f.stats;
  }
  const [lead, ...rest] = second;
  if (!lead) return flow(first, w, { indent });
  const joined = [...first, { ...lead, gap: 3 }, ...rest];
  const oneRow = flow(joined, w, { indent });
  if (oneRow.length === 1) return oneRow;
  return [...flow(first, w, { indent }), ...flow(second, w, { indent })];
}

/**
 * Join boxes side by side, one space apart.
 * @param {Line[][]} boxes
 */
function sideBySide(boxes) {
  const height = boxes[0]?.length ?? 0;
  /** @type {Line[]} */
  const out = [];
  for (let r = 0; r < height; r++) {
    /** @type {Line} */
    const line = [];
    boxes.forEach((box, i) => {
      if (i) line.push({ text: " " });
      line.push(...(box[r] ?? []));
    });
    out.push(line);
  }
  return out;
}

/** @param {HostView} state */
const metricsOf = (state) =>
  METRICS.filter(
    (m) => state.sample?.[m.field] !== undefined || (state.points ?? []).some((p) => p[m.key] !== undefined),
  );

/**
 * @param {HostView[]} states
 * @param {{ columns: number, now: number, allStates: HostView[] | undefined }} options
 * @returns {Line[]}
 */
function chartHeader(states, { columns, now, allStates }) {
  const monitored = allStates ?? states;
  const live = monitored.filter((st) => st.sample && !st.error).length;
  const stale = monitored.filter((st) => st.error || !st.sample).length;
  const time = formatQueryTime(now);
  const lines = formatHeaderLines({ time, live, stale, columns });
  /**
   * @param {string} text
   * @returns {Line}
   */
  const toLine = (text) => [{ text: `  ${text}`, style: "dim" }];
  return [...lines.map(toLine), []];
}

/**
 * The chart view as a pinned header and a scrollable body. A host is a section:
 * an unboxed header, its status line, then its charts. A chart box gives up rows
 * only down to its least height, and hosts stack and scroll past it, so a box is
 * never squashed below that and a host is never hidden. Returns null only when
 * the pane is too narrow for a box, which is when the card view's shapes take over.
 * @param {HostView[]} states
 * @param {CardsOptions & { intervalS?: number, windowS?: number }} options
 * @returns {Frame | null}
 */
export function chartsFrame(
  states,
  { columns = 80, rows, intervalS = 15, windowS = 3600, now = Date.now(), allStates } = {},
) {
  if (columns < MIN_CARD_WIDTH) return null;
  const perRow = columns < TWO_ACROSS ? 1 : columns < FOUR_ACROSS ? 2 : 4;
  const w = perRow === 1 ? Math.min(CARD_WIDTH, columns) : Math.floor((columns - (perRow - 1)) / perRow);
  const label = WINDOWS.find((x) => x.seconds === windowS)?.label ?? `${windowS}s`;
  const metrics = METRICS;

  // Heights are per row of boxes: the disk box stays one row when boxes stack.
  /** @param {number} chartRows */
  const heightsFor = (chartRows) =>
    perRow === 1 ? [chartRows, chartRows, chartRows, 1] : perRow === 2 ? [chartRows, chartRows] : [chartRows];
  /** @param {number} index */
  const groupOf = (index) => (perRow === 1 ? index : perRow === 2 ? Math.floor(index / 2) : 0);

  /**
   * @param {HostView} state
   * @param {number[]} heights
   * @returns {Line[]}
   */
  const buildHost = (state, heights) => {
    const present = metricsOf(state);
    const dim = Boolean(state.error) || !state.sample;
    const textWidth = perRow === 1 ? w : columns;
    // The status line sits right under the host title, before its charts.
    const out = [hostHeader(state, textWidth, now), ...hostDetails(state, textWidth, now)];
    const opts = { now, windowS, label, intervalS, labels: true, dim };
    for (let i = 0; i < present.length; i += perRow) {
      if (i > 0) out.push([]);
      const group = present.slice(i, i + perRow);
      const lead = group[0];
      const h = (lead && heights[groupOf(metrics.indexOf(lead))]) ?? MIN_CHART_ROWS;
      out.push(...sideBySide(group.map((m) => chartBox(state, m, w, h, opts))));
    }
    return out;
  };

  const header = chartHeader(states, { columns, now, allStates });
  // The roomiest boxes the pane holds for one host, else its least boxes, and
  // only below those does the body scroll.
  const roomy = heightsFor(CHART_ROWS);
  const least = heightsFor(MIN_CHART_ROWS);
  /** @param {number[]} heights */
  const fits = (heights) =>
    rows === undefined ||
    header.length + Math.max(0, ...states.map((state) => buildHost(state, heights).length)) <= rows;
  const heights = fits(roomy) ? roomy : least;

  /** @type {Line[]} */
  const body = [];
  states.forEach((state, i) => {
    if (i) body.push([], []);
    body.push(...buildHost(state, heights));
  });
  return { header, body };
}

/**
 * The next stop on a cycle: the first value past `current`, or back to the start.
 * @param {number[]} cycle
 * @param {number} current
 */
export const nextInCycle = (cycle, current) => cycle.find((value) => value > current) ?? cycle[0] ?? current;

/**
 * The key of every shortcut, showing what `w` and `i` would change to next.
 * @param {View} view
 * @param {{ columns: number, intervalS: number, windowS: number, toggle: string | undefined }} options
 */
function keyFooter(view, { columns, intervalS, windowS, toggle }) {
  /** @param {number} seconds */
  const labelOf = (seconds) => WINDOWS.find((x) => x.seconds === seconds)?.label ?? `${seconds}s`;
  const nextWindow = nextInCycle(
    WINDOWS.map((x) => x.seconds),
    windowS,
  );
  const nextInterval = nextInCycle(INTERVALS, intervalS);
  /** @type {[string, string][]} */
  const keys = [];
  if (toggle) keys.push(["v", toggle]);
  keys.push(["c", view === "charts" ? "cards" : "charts"]);
  if (view === "charts") keys.push(["w", `window ${labelOf(windowS)} → ${labelOf(nextWindow)}`]);
  keys.push(
    ["i", `every ${intervalS}s → ${nextInterval}s`],
    ["r", "refresh"],
    ["j k", "scroll"],
    ["space", "page"],
    ["g G", "top/end"],
    ["q", "quit"],
  );
  /** @type {Unit[]} */
  const units = keys.map(([key, what]) => ({
    segs: [
      { text: key, style: "label" },
      { text: ` ${what}`, style: "dimmer" },
    ],
    gap: 2,
  }));
  return flow(units, Math.max(1, columns - 2)).map((line) => [{ text: "  " }, ...line]);
}

/**
 * One frame of either view. A chart view that cannot fit scrolls its body, or
 * falls back to cards when the pane is too narrow for a chart box. `keys` adds
 * the key of shortcuts under the panels, for a panel that is taking input, and
 * `toggle` names what `v` would switch to, when there is anything to switch to.
 * The key takes no rows of its own: a short pane scrolls down to it.
 * @param {HostView[]} states
 * @param {FrameOptions} options
 * @returns {Composed}
 */
export function renderFrame(
  states,
  {
    view = "charts",
    columns = 80,
    rows,
    intervalS = 15,
    windowS = 3600,
    now = Date.now(),
    depth = "none",
    theme = "dark",
    scroll = 0,
    keys = false,
    toggle,
    allStates,
  } = {},
) {
  const footer = keys ? keyFooter(view, { columns, intervalS, windowS, toggle }) : [];
  const charts = view === "charts" ? chartsFrame(states, { columns, rows, intervalS, windowS, now, allStates }) : null;
  const frame = charts ?? cardsFrame(states, { columns, rows, now, allStates });
  return composeFrame(frame, { rows, scroll, depth, theme, footer });
}
