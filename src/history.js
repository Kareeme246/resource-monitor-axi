/**
 * A small local history per host, so a restarted panel opens with its charts
 * already drawn. One JSON line per sample attempt, on this machine only:
 * `{"t":ms,"cpu":16,"mem":33,"gpu":20,"disk":49}`, or `{"t":ms,"down":1}` for a
 * failed attempt. Nothing here ever fails the panel: a history that cannot be
 * read or written just means emptier charts.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { bestEffort } from "./best-effort.js";

/** @import { HistoryRecord, HostState, Sample } from "./types.js" */

export const HISTORY_MS = 24 * 3600 * 1000;
/** Files and memory are trimmed once this much has expired, not on every sample. */
const TRIM_SLACK_MS = 3600 * 1000;

function historyDir(env = process.env) {
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "resource-monitor-axi");
}

/** @param {string} host */
export function historyPath(host, env = process.env) {
  return join(historyDir(env), `${encodeURIComponent(host)}.jsonl`);
}

/** This machine's history file; the underscore keeps it clear of any ssh alias in practice. */
export const LOCAL_ID = "_local";

/**
 * The chart values of one sample. CPU is the raw reading, not the smoothed title number.
 * @param {Sample} sample
 * @param {number} t
 */
export function recordOf(sample, t) {
  /** @type {HistoryRecord} */
  const rec = { t };
  const cpu = sample.cpuNowPct ?? sample.cpuPct;
  if (cpu !== undefined) rec.cpu = cpu;
  if (sample.memPct !== undefined) rec.mem = sample.memPct;
  if (sample.gpuPct !== undefined) rec.gpu = sample.gpuPct;
  if (sample.diskPct !== undefined) rec.disk = sample.diskPct;
  return rec;
}

/**
 * @param {string} path
 * @param {HistoryRecord[]} records
 */
function writeAll(path, records) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  renameSync(tmp, path);
}

/**
 * Read one host's records, oldest first, and rewrite the file if any have expired.
 * @param {string} path
 * @returns {HistoryRecord[]}
 */
export function loadHistory(path, now = Date.now()) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const cutoff = now - HISTORY_MS;
  /** @type {HistoryRecord[]} */
  const records = [];
  let dropped = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      dropped = true;
      continue;
    }
    if (typeof rec?.t !== "number" || rec.t < cutoff) dropped = true;
    else records.push(rec);
  }
  records.sort((a, b) => a.t - b.t);
  if (dropped) {
    bestEffort(() => writeAll(path, records));
  }
  return records;
}

/**
 * Add one record to memory and disk, trimming both once enough has expired.
 * @param {Pick<HostState, "points" | "historyPath">} state
 * @param {HistoryRecord} rec
 */
export function addRecord(state, rec) {
  let points = state.points ?? [];
  points.push(rec);
  const oldest = points[0]?.t ?? rec.t;
  const expired = oldest < rec.t - HISTORY_MS - TRIM_SLACK_MS;
  if (expired) {
    const cutoff = rec.t - HISTORY_MS;
    points = points.filter((p) => p.t >= cutoff);
  }
  state.points = points;
  if (!state.historyPath) return;
  const path = state.historyPath;
  bestEffort(() => {
    if (expired) writeAll(path, points);
    else {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify(rec)}\n`);
    }
  });
}
