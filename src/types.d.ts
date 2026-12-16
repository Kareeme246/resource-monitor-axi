export type Pressure = "normal" | "warn" | "critical";

export interface Sample {
  os: string;
  chip?: string;
  cores?: number;
  cpuPct?: number;
  cpuNowPct?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  memPct?: number;
  memPressure?: Pressure;
  swapMB?: number;
  diskPct?: number;
  diskFreeGB?: number;
  gpuPct?: number;
  sims?: number;
  xcodebuild?: number;
  simCeiling?: number;
}

export type MetricKey = "cpu" | "mem" | "gpu" | "disk";

export interface HistoryRecord {
  t: number;
  down?: 1;
  cpu?: number;
  mem?: number;
  gpu?: number;
  disk?: number;
}

export interface SshOptions {
  reuse?: boolean;
  sshConfig?: string | undefined;
  timeoutMs?: number;
  connectTimeoutS?: number;
}

export interface Metric {
  key: MetricKey;
  label: string;
  field: "cpuPct" | "memPct" | "gpuPct" | "diskPct";
  level: (value: number, sample: Sample | undefined) => Level;
}

export interface Column {
  v: number;
  kind: "value" | "gap" | "blank";
}

export interface Cut {
  busy: number;
  saturated: number;
}

export interface Thresholds {
  simCeiling: number;
  cpu: Cut;
  load: Cut;
  mem: Cut;
  gpu: Cut;
  diskFreeGB: Cut;
}

export type Level = 0 | 1 | 2;

export interface Verdict {
  level: Level;
  label: "free" | "busy" | "saturated";
  reasons: string[];
  simsFree?: number;
}

export interface HostConfig {
  host: string;
  label: string;
  simCeiling: number;
}

export interface LocalConfig {
  name: string;
  simCeiling: number;
}

export interface Config {
  hosts: HostConfig[];
  intervalS: number;
  window: string;
  local: LocalConfig | null;
}

export interface HostView {
  label: string;
  simCeiling?: number;
  sample?: Sample;
  sampledAt?: number;
  error?: string;
  points?: HistoryRecord[];
  panelOff?: { from: number; to: number };
  lastReadingAt?: number;
}

export type Sampler = (host: string) => Promise<Sample>;

export interface HostState extends HostView {
  host: string;
  simCeiling: number;
  local?: boolean;
  name?: string;
  sampleFn?: Sampler;
  cpuHistory?: number[];
  failedAt?: number;
  historyPath?: string;
}

export type Style =
  | "dim"
  | "dimmer"
  | "dimBold"
  | "label"
  | "ok"
  | "okBold"
  | "warn"
  | "warnBold"
  | "crit"
  | "critBold"
  | "track"
  | "border"
  | "borderDim"
  | "name";

export interface Seg {
  text: string;
  style?: Style | undefined;
}

export type Line = Seg[];

export interface Unit {
  segs: Seg[];
  gap?: number;
}

export type Depth = "none" | "16" | "256" | "truecolor";
export type Theme = "dark" | "light";
export type View = "charts" | "cards";
export type Shape = "full" | "tight" | "line";

export interface Frame {
  header: Line[];
  body: Line[];
}

export interface Composed {
  text: string;
  maxScroll: number;
  scroll: number;
}

export interface CardsOptions {
  columns?: number;
  rows?: number | undefined;
  now?: number;
  allStates?: HostView[] | undefined;
}

export interface ComposeOptions {
  rows?: number | undefined;
  scroll?: number;
  depth?: Depth;
  theme?: Theme;
  footer?: Line[];
}

export interface FrameOptions extends CardsOptions {
  view?: View;
  intervalS?: number;
  windowS?: number;
  depth?: Depth;
  theme?: Theme;
  scroll?: number;
  keys?: boolean;
  toggle?: string | undefined;
}

export type Switch = "tui" | "once" | "json" | "full";
export type Option = "interval" | "theme" | "config" | "view" | "fields";
export type Flags = { _: string[] } & Partial<Record<Switch, true>> & Partial<Record<Option, string>>;

export interface SnapshotRow {
  host: string;
  status: "ok" | "unreachable" | "waiting";
  verdict?: Verdict["label"] | null;
  simsFree?: number | null;
  cpuPct?: number | null;
  memPct?: number | null;
  memPressure?: Pressure | null;
  gpuPct?: number | null;
  load1?: number | null;
  load5?: number | null;
  cores?: number | null;
  diskFreeGB?: number | null;
  sims?: number | null;
  simCeiling?: number | null;
  xcodebuild?: number | null;
  reason?: string;
  error?: string | null;
  lastReadingAgeS?: number;
}

export interface PanelOut {
  columns?: number;
  rows?: number;
  write(text: string): unknown;
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

export interface PanelIn {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface Ui {
  view: View;
  windowS: number;
  intervalS: number;
  scroll: number;
  scope: "servers" | "local";
  canToggle: boolean;
  onRefresh?: () => void;
}
