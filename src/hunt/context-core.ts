// Pure context helpers shared by the server (GitHub API) and the CLI (local disk).
// They used to be copy-pasted in both places and had already started to drift.
// No I/O here: callers fetch file content however they can and pass it in.
import type { Hunk } from "../types";

/** Repo-rules files, read from the BASE branch on the server (a PR can't change its own rules). */
export const REPO_RULE_FILES = [".bughunter.md", "AGENTS.md", "CLAUDE.md", ".cursorrules"] as const;
/** Per-file cap for any rules file. */
export const BUGHUNTER_MAX = 2000;
/** Cap for all rules together. */
export const REPO_RULES_MAX = 6000;

export const MAX_CONTEXT_FILES = 12;
export const FULL_FILE_LINES = 400;
export const CONTEXT_WINDOW = 40;
export const MAX_IMPORTS = 8;
export const IMPORT_FILE_LINES = 300;

/** Join rules files into the prompt block, capped; "(none)" when empty. */
export function assembleRules(entries: Array<{ path: string; content: string }>): string {
  const parts: string[] = [];
  for (const { path, content } of entries) {
    const capped = content.slice(0, BUGHUNTER_MAX);
    if (!capped.trim()) continue;
    parts.push(`### From ${path}\n${capped}`);
    if (parts.join("\n\n").length >= REPO_RULES_MAX) break;
  }
  const out = parts.join("\n\n").slice(0, REPO_RULES_MAX);
  return out.trim() ? out : "(none)";
}

export function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = ranges.filter(([s, e]) => s <= e).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** Line windows (1-based, inclusive) covering every hunk plus CONTEXT_WINDOW lines around it. */
export function hunkWindows(hunks: Hunk[]): Array<[number, number]> {
  return mergeRanges(
    hunks.map((h) => {
      // Cover the whole hunk, not just its head.
      let end = h.newStart;
      for (const l of h.lines) {
        if (l.newLine !== undefined && l.newLine > end) end = l.newLine;
      }
      return [Math.max(1, h.newStart - CONTEXT_WINDOW), end + CONTEXT_WINDOW] as [number, number];
    }),
  );
}

/** Context blocks for one changed file: the whole file when small, hunk windows otherwise. */
export function fileContextParts(filename: string, content: string, hunks: Hunk[]): string[] {
  const lines = content.split("\n");
  if (lines.length <= FULL_FILE_LINES) return [`### [file] ${filename}\n${content}`];
  return hunkWindows(hunks).map(([s, e]) => {
    const slice = lines
      .slice(s - 1, e)
      .map((l, i) => `${s + i}: ${l}`)
      .join("\n");
    return `### [file] ${filename} (lines ${s}-${e})\n${slice}`;
  });
}

/** Context block for a 1-hop import, truncated to IMPORT_FILE_LINES. */
export function importContextPart(path: string, content: string): string {
  const lines = content.split("\n");
  const truncated = lines.length > IMPORT_FILE_LINES;
  const body = truncated ? lines.slice(0, IMPORT_FILE_LINES).join("\n") : content;
  return `### [import] ${path}${truncated ? ` (first ${IMPORT_FILE_LINES} lines)` : ""}\n${body}`;
}

const REL_IMPORT_RE = /(?:from\s*['"]|import\s*\(\s*['"]|require\s*\(\s*['"])(\.{1,2}\/[^'"]+)/g;

/** Normalise `imp` relative to the directory of `fromFile` (repo-relative, no leading slash). */
export function resolveImport(fromFile: string, imp: string): string | null {
  const base = fromFile.split("/").slice(0, -1).join("/");
  const raw = base ? `${base}/${imp}` : imp;
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") {
      if (parts.length === 0) return null; // escapes the repo root
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

/** Relative import targets of `content`, resolved against `fromFile`, deduped, capped. */
export function relativeImports(content: string, fromFile: string, max = MAX_IMPORTS): string[] {
  const targets = new Set<string>();
  for (const m of content.matchAll(REL_IMPORT_RE)) {
    const resolved = resolveImport(fromFile, m[1]);
    if (!resolved) continue;
    targets.add(resolved);
    if (targets.size >= max) break;
  }
  return [...targets];
}

const INDEX_FILES = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs"];

/**
 * Files an import specifier may refer to, most likely first. Handles TypeScript's
 * ESM convention (`./foo.js` written for `foo.ts`), `.mjs`/`.cjs` siblings,
 * extensionless specifiers and directory imports (`./dir` → `dir/index.ts`).
 */
export function importCandidates(resolved: string): string[] {
  const m = resolved.match(/^(.*)\.(js|jsx|mjs|cjs)$/);
  if (m) {
    const [, stem, ext] = m;
    const ts = { js: ["ts", "tsx"], jsx: ["tsx"], mjs: ["mts"], cjs: ["cts"] }[ext as "js" | "jsx" | "mjs" | "cjs"];
    return [resolved, ...ts.map((e) => `${stem}.${e}`)];
  }
  if (/\.(ts|tsx|mts|cts|json|css|scss|less|vue|svelte|astro|html|md)$/i.test(resolved)) return [resolved];
  return [
    resolved,
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs"].map((e) => `${resolved}${e}`),
    ...INDEX_FILES.map((f) => `${resolved}/${f}`),
  ];
}
