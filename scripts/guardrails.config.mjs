/** @type {{ baseRef: string, exclude: RegExp[], commentExts: string[], designExts: string[], designInclude: RegExp, sizeExts: string[], tokenTables: RegExp, designRules: { pattern: RegExp, exts?: string[] }[], pinnedTools: string[] }} */
export default {
  baseRef: "origin/main",
  exclude: [/^node_modules\//, /^scripts\/baselines\//],
  commentExts: ["js", "mjs", "cjs", "ts"],
  designExts: ["js", "mjs"],
  designInclude: /^src\//,
  sizeExts: ["js", "mjs", "cjs", "ts", "sh"],
  tokenTables: /^PALETTES$/,
  designRules: [
    { pattern: /(?<![\w.&#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g },
    { pattern: /\b[34]8;[25];\d/g },
    { pattern: /\b(?:rgba?|hsla?|oklch|oklab|hwb)\(/g },
  ],
  pinnedTools: ["@biomejs/biome", "knip", "typescript"],
};
