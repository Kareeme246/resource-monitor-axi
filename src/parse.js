/** Turn the remote script's `key=value` lines into one typed sample. */
/** @import { Pressure, Sample } from "./types.js" */

/** @param {string | undefined} value */
const num = (value) => {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

/** @param {number} n */
const round = (n, places = 0) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

/** @param {number} n */
const clampPct = (n) => Math.min(100, Math.max(0, n));

/**
 * macOS levels from kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical.
 * @param {number | undefined} level
 * @param {number | undefined} freePct
 * @returns {Pressure | undefined}
 */
function macPressure(level, freePct) {
  if (level === 4) return "critical";
  if (level === 2) return "warn";
  if (level === 1) return "normal";
  if (freePct === undefined) return undefined;
  return freePct < 10 ? "critical" : freePct < 25 ? "warn" : "normal";
}

/**
 * Linux has no level; use PSI stall time when the kernel exposes it, else available memory.
 * @param {number | undefined} psi
 * @param {number | undefined} freePct
 * @returns {Pressure | undefined}
 */
function linuxPressure(psi, freePct) {
  if (psi !== undefined) return psi >= 20 ? "critical" : psi >= 5 ? "warn" : "normal";
  if (freePct === undefined) return undefined;
  return freePct < 5 ? "critical" : freePct < 15 ? "warn" : "normal";
}

/**
 * @param {string} text
 * @returns {Sample}
 */
export function parseSample(text) {
  /** @type {Map<string, string>} */
  const kv = new Map();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) kv.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const os = kv.get("os");
  if (!os || kv.get("end") !== "1") {
    throw new Error("incomplete reading from host");
  }

  const cores = num(kv.get("cores"));
  const [load1, load5, load15] = (kv.get("load") ?? "")
    .split(/\s+/)
    .map(num)
    .filter((n) => n !== undefined);
  const freePct = num(kv.get("memfree"));
  const [diskTotalK, diskFreeK] = (kv.get("disk") ?? "").split(/\s+/).map(num);
  const mac = os === "Darwin";
  const gpuRaw = num(kv.get("gpu"));
  const cpuRaw = num(kv.get("cpu"));

  /** @type {Sample} */
  const sample = { os };
  /**
   * @template {keyof Sample} K
   * @param {K} key
   * @param {Sample[K] | undefined} value
   */
  const put = (key, value) => {
    if (value !== undefined) sample[key] = value;
  };
  put("chip", kv.get("chip") || kv.get("model") || undefined);
  put("cores", cores);
  put("cpuPct", cpuRaw === undefined ? undefined : round(clampPct(cpuRaw)));
  put("load1", load1);
  put("load5", load5);
  put("load15", load15);
  put("memPct", freePct === undefined ? undefined : round(clampPct(100 - freePct)));
  put("memPressure", mac ? macPressure(num(kv.get("pressure")), freePct) : linuxPressure(num(kv.get("psi")), freePct));
  put("swapMB", num((kv.get("swap") ?? "").replace(/M$/, "")));
  put(
    "diskPct",
    diskTotalK && diskFreeK !== undefined ? round(clampPct(100 - (diskFreeK * 100) / diskTotalK)) : undefined,
  );
  put("diskFreeGB", diskFreeK === undefined ? undefined : round(diskFreeK / 1024 / 1024));
  put("gpuPct", gpuRaw === undefined ? undefined : round(clampPct(gpuRaw)));
  put("sims", mac ? num(kv.get("sims")) : undefined);
  put("xcodebuild", mac ? num(kv.get("xcodebuild")) : undefined);
  return sample;
}
