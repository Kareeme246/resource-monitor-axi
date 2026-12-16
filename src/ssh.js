import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { messageOf } from "./errors.js";
import { parseSample } from "./parse.js";
import { REMOTE_SCRIPT } from "./remote-script.js";

/** @import { Sample, SshOptions } from "./types.js" */

/** Short on purpose: unix socket paths top out near 104 bytes. */
const CONTROL_DIR = `/tmp/resource-monitor-axi-${process.getuid?.() ?? "u"}`;
const CONNECT_TIMEOUT_S = 5;
const HARD_TIMEOUT_MS = 15_000;
/**
 * The master belongs to this process. Sharing one between runs would let any
 * one-shot that exits close the connection a running panel is sampling over.
 */
const controlPath = () => join(CONTROL_DIR, `%C-${process.pid}`);

/**
 * @param {string} host
 * @param {SshOptions} options
 */
function sshArgs(host, { reuse = true, sshConfig = process.env.RESOURCE_MONITOR_AXI_SSH_CONFIG } = {}) {
  /** @type {string[]} */
  const args = [];
  if (sshConfig) args.push("-F", sshConfig);
  args.push(
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "LogLevel=ERROR",
  );
  if (reuse) {
    mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
    // %C hashes host, port and user, so one master serves every tick.
    args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${controlPath()}`, "-o", "ControlPersist=120");
  }
  args.push(host, "sh", "-s");
  return args;
}

/**
 * Ask each reused master to exit, so a quit panel leaves no ssh behind.
 * @param {string[]} hosts
 * @param {SshOptions} options
 */
export async function closeConnections(hosts, options = {}) {
  const config = options.sshConfig ?? process.env.RESOURCE_MONITOR_AXI_SSH_CONFIG;
  await Promise.all(
    hosts.map(
      (host) =>
        new Promise((resolve) => {
          const args = [...(config ? ["-F", config] : []), "-o", `ControlPath=${controlPath()}`, "-O", "exit", host];
          const child = spawn("ssh", args, { stdio: "ignore" });
          child.on("error", resolve);
          child.on("close", resolve);
        }),
    ),
  );
}

/**
 * One sample. A connection that drops without saying why, as when a reused
 * master dies mid-sample, gets one fresh try, so a blip never reads as a host
 * going away. A reason ssh does give is final: retrying would only add its wait.
 * @param {string} host
 * @param {SshOptions} options
 * @returns {Promise<Sample>}
 */
export async function sampleHost(host, options = {}) {
  try {
    return await sampleOnce(host, options);
  } catch (error) {
    if (messageOf(error) !== CONNECTION_LOST) throw error;
    return sampleOnce(host, options);
  }
}

/**
 * One ssh round trip; resolves to a sample or rejects with a short reason.
 * @param {string} host
 * @param {SshOptions} options
 */
function sampleOnce(host, options) {
  return runScript("ssh", sshArgs(host, options), options);
}

/**
 * This machine, through the same script and parser as any host, with no ssh.
 * @param {string} _host
 * @param {SshOptions} options
 */
export function sampleLocal(_host, options = {}) {
  return runScript("sh", ["-s"], options);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {SshOptions} options
 * @returns {Promise<Sample>}
 */
function runScript(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("timed out"));
    }, options.timeoutMs ?? HARD_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(notFound(error) ? `${command} not found` : error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(shortReason(stderr, code)));
      try {
        resolve(parseSample(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(REMOTE_SCRIPT);
  });
}

const CONNECTION_LOST = "connection lost";

/** @param {Error} error */
const notFound = (error) => "code" in error && error.code === "ENOENT";

/**
 * Boil ssh's stderr down to one line a card can show.
 * @param {string} stderr
 * @param {number | null} code
 */
function shortReason(stderr, code) {
  const line = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (!line) return code === 255 ? CONNECTION_LOST : `ssh exited ${code}`;
  const lower = line.toLowerCase();
  if (lower.includes("timed out")) return "connection timed out";
  if (lower.includes("refused")) return "connection refused";
  if (lower.includes("could not resolve")) return "host not found";
  if (lower.includes("no route")) return "no route to host";
  if (lower.includes("permission denied")) return "ssh auth failed";
  if (lower.includes("host key")) return "host key problem";
  if (
    lower.includes("broken pipe") ||
    lower.includes("closed by") ||
    lower.includes("reset by") ||
    lower.includes("not responding")
  )
    return CONNECTION_LOST;
  return line.replace(/^ssh: /, "").slice(0, 60);
}

/**
 * Check ssh configuration for an alias using ssh -G to inspect resolved hostname, user and port.
 * @param {string} host
 * @param {SshOptions} options
 * @returns {Promise<{ host: string, hostname: string, user?: string | null, port?: number, error?: string }>}
 */
export function inspectSshHost(host, options = {}) {
  const sshConfig = options.sshConfig ?? process.env.RESOURCE_MONITOR_AXI_SSH_CONFIG;
  /** @type {string[]} */
  const args = [];
  if (sshConfig) args.push("-F", sshConfig);
  args.push("-G", host);
  return new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ host, hostname: host, error: "timed out" });
    }, options.timeoutMs ?? 5000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ host, hostname: host, error: notFound(error) ? "ssh not found" : error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ host, hostname: host, error: shortReason(stderr, code) });
        return;
      }
      /** @type {Record<string, string>} */
      const parsed = {};
      for (const line of stdout.split("\n")) {
        const match = line.match(/^(\S+)\s+(.*)$/);
        if (match) {
          const [, key = "", value = ""] = match;
          parsed[key.toLowerCase()] = value;
        }
      }
      resolve({
        host,
        hostname: parsed.hostname || host,
        user: parsed.user || null,
        port: parsed.port ? Number(parsed.port) : 22,
      });
    });
  });
}

/**
 * Test if an ssh host alias is reachable.
 * @param {string} host
 * @param {SshOptions} options
 * @returns {Promise<{ reachable: boolean, error?: string }>}
 */
export function checkReachability(host, options = {}) {
  const sshConfig = options.sshConfig ?? process.env.RESOURCE_MONITOR_AXI_SSH_CONFIG;
  const timeoutS = options.connectTimeoutS ?? CONNECT_TIMEOUT_S;
  /** @type {string[]} */
  const args = [];
  if (sshConfig) args.push("-F", sshConfig);
  args.push("-o", "BatchMode=yes", "-o", `ConnectTimeout=${timeoutS}`, "-o", "LogLevel=ERROR", host, "true");
  return new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(
      () => {
        child.kill("SIGKILL");
        resolve({ reachable: false, error: "connection timed out" });
      },
      options.timeoutMs ?? (timeoutS + 2) * 1000,
    );
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ reachable: false, error: notFound(error) ? "ssh not found" : error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ reachable: true });
      } else {
        resolve({ reachable: false, error: shortReason(stderr, code) });
      }
    });
  });
}
