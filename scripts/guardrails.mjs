#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import config from "./guardrails.config.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_DIR = join(ROOT, "scripts", "baselines");
const SIZE_WARN = 900;
const SIZE_FAIL = 1200;
const EDITORCONFIG = [
  "root = true",
  "",
  "[*]",
  "charset = utf-8",
  "end_of_line = lf",
  "insert_final_newline = true",
  "trim_trailing_whitespace = true",
  "indent_style = space",
  "indent_size = 2",
  "",
  "[*.{swift,py,rs}]",
  "indent_size = 4",
  "",
  "[{*.go,go.mod,go.sum,Makefile,*.pbxproj}]",
  "indent_style = tab",
  "",
].join("\n");

const SUPPRESSION =
  /biome-ignore|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|knip-ignore|c8 ignore|istanbul ignore/;
const DIRECTIVE = /^(#!|\/\/\/\s*<reference\b|\/\/\s*@ts-check\b|\/\*\s*@vite-ignore\s*\*\/$)/;
const IMPORT_TAG = /^@import\s+\{[^}]*\}\s+from\s+["'][^"']+["']\s*$/;
const TYPE_TAG =
  /^@(param|arg|argument|returns?|type|typedef|property|prop|template|import|satisfies|callback|overload|this|enum|readonly|override)\b\s*(\{.*\})?\s*\[?[\w$.[\]="'-]*\]?\s*$/;

/** @typedef {Map<string, number>} Counts */
/** @typedef {"comments" | "suppressions" | "design" | "size"} RatchetName */

/** @param {string[]} args */
const git = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });

function trackedFiles() {
  return git("ls-files", "--cached", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(ROOT, path)));
}

/** @param {string} path */
const extOf = (path) => path.slice(path.lastIndexOf(".") + 1);
/**
 * @param {string} path
 * @param {string[]} exts
 */
const matches = (path, exts) => exts.includes(extOf(path)) && !config.exclude.some((re) => re.test(path));

/** @param {string} path */
function scriptKind(path) {
  const ext = extOf(path);
  if (ext === "tsx") return ts.ScriptKind.TSX;
  if (ext === "jsx") return ts.ScriptKind.JSX;
  if (ext === "js" || ext === "mjs" || ext === "cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * @param {string} text
 * @param {ts.ScriptKind} kind
 */
function scriptComments(text, kind) {
  const source = ts.createSourceFile("file", text, ts.ScriptTarget.Latest, true, kind);
  /** @type {Map<number, string>} */
  const found = new Map();
  /** @param {ts.CommentRange[] | undefined} ranges */
  const take = (ranges) => {
    for (const range of ranges ?? []) found.set(range.pos, text.slice(range.pos, range.end));
  };
  /** @param {ts.Node} node */
  const visit = (node) => {
    take(ts.getLeadingCommentRanges(text, node.getFullStart()));
    take(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  return [...found.values()];
}

/** @param {string} text */
function stripCssStrings(text) {
  return text.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (s) => " ".repeat(s.length));
}

/** @param {string} text */
const cssComments = (text) => stripCssStrings(text).match(/\/\*[\s\S]*?\*\//g) ?? [];

/** @param {string} text */
function astroParts(text) {
  /** @type {{ scripts: string[], styles: string[], template: string }} */
  const parts = { scripts: [], styles: [], template: text };
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  let rest = text;
  if (front) {
    parts.scripts.push(front[1] ?? "");
    rest = text.slice(front[0].length);
  }
  rest = rest.replace(
    /<script\b[^>]*>([\s\S]*?)<\/script>/g,
    (/** @type {string} */ _m, /** @type {string} */ body) => {
      parts.scripts.push(body);
      return "";
    },
  );
  rest = rest.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/g, (/** @type {string} */ _m, /** @type {string} */ body) => {
    parts.styles.push(body);
    return "";
  });
  parts.template = rest;
  return parts;
}

/**
 * @param {string} path
 * @param {string} text
 * @returns {string[]}
 */
function commentsOf(path, text) {
  const ext = extOf(path);
  if (ext === "css") return cssComments(text);
  if (ext === "astro") {
    const parts = astroParts(text);
    return [
      ...parts.scripts.flatMap((body) => scriptComments(body, ts.ScriptKind.TS)),
      ...parts.styles.flatMap(cssComments),
      ...(parts.template.match(/<!--[\s\S]*?-->/g) ?? []),
      ...(parts.template.match(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g) ?? []),
    ];
  }
  return scriptComments(text, scriptKind(path));
}

/** @param {string} comment */
function isTypeOnlyJsdoc(comment) {
  if (!comment.startsWith("/**")) return false;
  const lines = comment
    .replace(/^\/\*\*|\*\/$/g, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*?\s?/, "").trim())
    .filter((line) => line !== "");
  return lines.length > 0 && lines.every((line) => TYPE_TAG.test(line) || IMPORT_TAG.test(line));
}

/** @param {string} comment */
function classify(comment) {
  const body = comment.trim();
  if (SUPPRESSION.test(body)) return "suppression";
  if (DIRECTIVE.test(body) || isTypeOnlyJsdoc(body)) return "directive";
  return "comment";
}

/** @param {string} path */
const read = (path) => readFileSync(join(ROOT, path), "utf8");

/**
 * @param {string[]} files
 * @returns {Counts}
 */
function countComments(files) {
  const counts = new Map();
  for (const path of files.filter((p) => matches(p, config.commentExts))) {
    const n = commentsOf(path, read(path)).filter((c) => classify(c) === "comment").length;
    if (n > 0) counts.set(path, n);
  }
  return counts;
}

/**
 * @param {string[]} files
 * @returns {Counts}
 */
function countSuppressions(files) {
  const counts = new Map();
  for (const path of files.filter((p) => matches(p, config.commentExts))) {
    const n = commentsOf(path, read(path)).filter((c) => classify(c) === "suppression").length;
    if (n > 0) counts.set(path, n);
  }
  return counts;
}

/**
 * @param {string} path
 * @param {string} text
 */
function tokenRanges(path, text) {
  const ext = extOf(path);
  /** @type {[number, number][]} */
  const ranges = [];
  if (["js", "mjs", "cjs", "ts", "tsx", "jsx"].includes(ext)) {
    const source = ts.createSourceFile("file", text, ts.ScriptTarget.Latest, true, scriptKind(path));
    /** @param {ts.Node} node */
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && config.tokenTables.test(node.name.text)) {
        ranges.push([node.getStart(source), node.getEnd()]);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return ranges;
}

/**
 * @param {string} text
 * @param {[number, number][]} ranges
 */
function blankRanges(text, ranges) {
  let out = text;
  for (const [start, end] of ranges)
    out = out.slice(0, start) + out.slice(start, end).replace(/[^\n]/g, " ") + out.slice(end);
  return out;
}

/**
 * @param {string} path
 * @param {string} text
 */
function withoutComments(path, text) {
  let out = text;
  for (const comment of commentsOf(path, text)) out = out.replace(comment, comment.replace(/[^\n]/g, " "));
  return out;
}

/**
 * @param {string} path
 * @param {string} text
 */
function designLeaks(path, text) {
  const ext = extOf(path);
  const code = blankRanges(withoutComments(path, text), tokenRanges(path, text));
  let leaks = 0;
  for (const line of code.split("\n")) {
    if (ext === "css" || ext === "astro") {
      if (/^\s*--[\w-]+\s*:/.test(line)) continue;
    }
    for (const rule of config.designRules) {
      if (rule.exts && !rule.exts.includes(ext)) continue;
      leaks += (line.match(rule.pattern) ?? []).length;
    }
  }
  return leaks;
}

/**
 * @param {string[]} files
 * @returns {Counts}
 */
function countDesign(files) {
  const counts = new Map();
  for (const path of files.filter((p) => matches(p, config.designExts) && config.designInclude.test(p))) {
    const n = designLeaks(path, read(path));
    if (n > 0) counts.set(path, n);
  }
  return counts;
}

/**
 * @param {string[]} files
 * @returns {Counts}
 */
function countSizes(files) {
  const counts = new Map();
  for (const path of files.filter((p) => matches(p, config.sizeExts))) {
    const text = read(path);
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    if (lines > SIZE_WARN) counts.set(path, lines);
  }
  return counts;
}

/** @param {string} name */
function baselinePath(name) {
  return join(BASELINE_DIR, `${name}.txt`);
}

/**
 * @param {string} text
 * @returns {Counts}
 */
function parseBaseline(text) {
  const map = new Map();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const [path = "", count] = line.split("\t");
    map.set(path, Number(count));
  }
  return map;
}

/** @param {string} name */
function readBaseline(name) {
  const file = baselinePath(name);
  return existsSync(file) ? parseBaseline(readFileSync(file, "utf8")) : new Map();
}

/**
 * @param {string} name
 * @param {Counts} counts
 */
function writeBaseline(name, counts) {
  const lines = [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, n]) => `${path}\t${n}`);
  writeFileSync(baselinePath(name), lines.length === 0 ? "" : `${lines.join("\n")}\n`);
}

/** @type {Record<RatchetName, { count: (files: string[]) => Counts, what: string, exact?: boolean }>} */
const RATCHETS = {
  comments: { count: countComments, what: "code comments (decisions belong in docs)" },
  suppressions: { count: countSuppressions, what: "lint suppressions" },
  design: { count: countDesign, what: "raw design values (use design tokens)" },
  size: { count: countSizes, what: "lines", exact: true },
};

/**
 * @param {RatchetName} name
 * @param {string[]} files
 * @param {boolean} write
 * @returns {string[]}
 */
function checkRatchet(name, files, write) {
  const { count, what, exact } = RATCHETS[name];
  const current = count(files);
  const tracked = name === "size" ? new Map([...current].filter(([, n]) => n > SIZE_FAIL)) : current;
  if (write) {
    writeBaseline(name, tracked);
    console.log(`${name}: baseline written (${tracked.size} files)`);
    return [];
  }
  const baseline = readBaseline(name);
  /** @type {string[]} */
  const errors = [];
  for (const [path, n] of tracked) {
    const allowed = baseline.get(path);
    if (allowed === undefined) {
      errors.push(
        name === "size" ? `${path}: ${n} lines, over the ${SIZE_FAIL}-line cap` : `${path}: ${n} ${what}, none allowed`,
      );
    } else if (n > allowed) {
      errors.push(`${path}: ${n} ${what}, baseline allows ${allowed}`);
    } else if (n < allowed) {
      errors.push(
        path +
          ": " +
          n +
          " " +
          what +
          ", baseline says " +
          allowed +
          (exact ? "" : " (stale entry)") +
          "; run with --write-baseline",
      );
    }
  }
  for (const [path, allowed] of baseline) {
    if (!tracked.has(path)) errors.push(`${path}: stale baseline entry (${allowed}); run with --write-baseline`);
  }
  if (name === "size") {
    for (const [path, n] of current)
      if (n <= SIZE_FAIL)
        console.warn(`warning: ${path} has ${n} lines (warns over ${SIZE_WARN}, fails over ${SIZE_FAIL})`);
  }
  return errors.map((e) => `${name}: ${e}`);
}

function mergeBase() {
  try {
    return git("merge-base", "HEAD", config.baseRef).trim();
  } catch {
    return undefined;
  }
}

function checkShrinkOnly() {
  const base = mergeBase();
  if (base === undefined) return [`baselines: cannot find the merge base with ${config.baseRef}; fetch it first`];
  /** @type {string[]} */
  const errors = [];
  for (const name of Object.keys(RATCHETS)) {
    /** @type {Counts} */
    let before;
    try {
      before = parseBaseline(git("show", `${base}:scripts/baselines/${name}.txt`));
    } catch {
      continue;
    }
    for (const [path, n] of readBaseline(name)) {
      const was = before.get(path);
      if (was === undefined) errors.push(`baselines: ${name} gained a new entry for ${path}; fix the code instead`);
      else if (n > was) errors.push(`baselines: ${name} grew for ${path} (${was} -> ${n}); baselines may only shrink`);
    }
  }
  return errors;
}

function checkTools() {
  const pkg = JSON.parse(read("package.json"));
  /** @type {string[]} */
  const errors = [];
  for (const name of config.pinnedTools) {
    const wanted = pkg.devDependencies?.[name] ?? pkg.dependencies?.[name];
    if (wanted === undefined) {
      errors.push(`tools: ${name} is not a dependency`);
      continue;
    }
    if (!/^\d+\.\d+\.\d+$/.test(wanted))
      errors.push(`tools: ${name} must be pinned to an exact version, found ${wanted}`);
    const manifest = join(ROOT, "node_modules", name, "package.json");
    const installed = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : "missing";
    if (installed !== wanted)
      errors.push(`tools: ${name} ${wanted} is pinned but ${installed} is installed; run pnpm install`);
  }
  return errors;
}

function checkEditorconfig() {
  const path = join(ROOT, ".editorconfig");
  if (!existsSync(path) || readFileSync(path, "utf8") !== EDITORCONFIG)
    return [".editorconfig: must match the fleet standard file byte for byte"];
  return [];
}

/**
 * @param {string} name
 * @returns {name is RatchetName}
 */
const isRatchet = (name) => Object.hasOwn(RATCHETS, name);

const ALL = ["comments", "suppressions", "design", "size", "baselines", "tools", "editorconfig"];

function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write-baseline");
  const names = args.filter((a) => !a.startsWith("--"));
  const selected = names.length === 0 || names.includes("all") ? ALL : names;
  const unknown = selected.filter((n) => !ALL.includes(n));
  if (unknown.length > 0) {
    console.error(
      `unknown check: ${unknown.join(", ")}\nusage: guardrails.mjs [${ALL.join("|")}|all] [--write-baseline]`,
    );
    process.exit(2);
  }
  const files = trackedFiles();
  /** @type {string[]} */
  const errors = [];
  for (const name of selected) {
    if (isRatchet(name)) errors.push(...checkRatchet(name, files, write));
    else if (write) continue;
    else if (name === "baselines") errors.push(...checkShrinkOnly());
    else if (name === "tools") errors.push(...checkTools());
    else if (name === "editorconfig") errors.push(...checkEditorconfig());
  }
  for (const error of errors) console.error(error);
  if (errors.length > 0) {
    console.error(`guardrails: ${errors.length} problem(s)`);
    process.exit(1);
  }
  if (!write) console.log(`guardrails: ${selected.join(", ")} ok`);
}

main();
