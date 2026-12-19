import type { ChangedFile, Hunk } from "../types";
import { parsePatch } from "../diff/parse";

const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
]);

const BUILD_DIRS = new Set(["dist", "build", "vendor", "node_modules"]);

const GENERATED_RE = /(auto-?generated|@generated|DO NOT EDIT)/i;

/**
 * Filenames that toolchains generate. A header comment alone is not trusted for
 * NEW files: anyone can type "DO NOT EDIT" above malicious code.
 */
const GENERATED_NAME_RE =
  /(\.pb\.(go|cc|h|swift)|_pb2(_grpc)?\.pyi?|\.pb\.(js|ts)|_grpc_pb\.(js|ts|d\.ts)|\.g\.dart|\.freezed\.dart|\.generated\.[a-z]+|\.gen\.[a-z]+|_gen\.go|\.designer\.cs|(^|\/)__generated__\/|(^|\/)generated\/)/i;

/**
 * True only when the generated marker is pre-existing content at the top of the
 * file: a context or deleted line inside the file's first five lines. Lines the
 * PR ADDS never count — otherwise a PR could add "// DO NOT EDIT" above
 * `eval(userInput)` and get the whole file (and a green status) skipped.
 */
function hunksOf(f: ChangedFile): Hunk[] {
  return f.hunks.length > 0 ? f.hunks : f.patch ? parsePatch(f.patch) : [];
}

function hasExistingGeneratedHeader(f: ChangedFile): boolean {
  const first = hunksOf(f)[0];
  if (!first || (first.newStart > 1 && first.oldStart > 1)) return false;
  let seen = 0;
  for (const line of first.lines) {
    if (line.text.trim().length === 0) continue;
    const atTop = (line.newLine ?? Infinity) <= 5 || (line.oldLine ?? Infinity) <= 5;
    if (!atTop) break;
    seen += 1;
    if (line.type !== "add" && GENERATED_RE.test(line.text)) return true;
    if (seen >= 5) break;
  }
  return false;
}

function hasAddedGeneratedHeader(f: ChangedFile): boolean {
  const first = hunksOf(f)[0];
  if (!first || first.newStart > 1) return false;
  return first.lines
    .filter((l) => l.type === "add" && l.text.trim().length > 0)
    .slice(0, 5)
    .some((l) => GENERATED_RE.test(l.text));
}

/**
 * Priority used to sort eligible files before the 40-file cap:
 * source (1) > tests (2) > config (3) > docs (4).
 */
function priority(f: ChangedFile): number {
  const name = f.filename;
  const lower = name.toLowerCase();

  // docs
  if (/\.(md|mdx)$/i.test(name)) return 4;

  // config
  if (/\.(json|ya?ml|toml)$/i.test(name) || lower.endsWith(".config")) return 3;

  // tests (by directory segment or *.test.* / *.spec.* filename)
  const segments = name.split("/");
  if (
    segments.some((s) => ["test", "tests", "spec", "specs", "__tests__"].includes(s)) ||
    /\.(test|spec)\.[^.]+$/.test(lower)
  ) {
    return 2;
  }

  // everything else is source
  return 1;
}

/** Return a skip reason for a file, or null when it should be hunted. */
function skipReason(f: ChangedFile): string | null {
  const base = f.filename.split("/").pop() ?? f.filename;

  if (LOCKFILES.has(base)) return "lockfile";
  if (f.filename.split("/").some((s) => BUILD_DIRS.has(s))) return "build/vendor/dependency directory";
  if (/\.min\.[^.]+$/.test(base)) return "minified file";
  if (/\.map$/.test(base)) return "source map";
  if (f.isBinary) return "binary file";
  if (!f.patch) return "no patch (binary/large)";

  // Generated detection must not be steerable by the PR itself (see above).
  if (hasExistingGeneratedHeader(f)) return "generated file";
  if (f.status === "added" && GENERATED_NAME_RE.test(f.filename) && hasAddedGeneratedHeader(f)) {
    return "generated file";
  }

  return null;
}

/**
 * Filter changed files: drop lockfiles, build/vendor dirs, minified/source-map
 * files, binaries, and auto-generated files; then order the survivors by
 * priority and cap at 40.
 */
export function filterFiles(files: ChangedFile[]): {
  kept: ChangedFile[];
  skipped: { path: string; reason: string }[];
} {
  const eligible: ChangedFile[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const f of files) {
    const reason = skipReason(f);
    if (reason) skipped.push({ path: f.filename, reason });
    else eligible.push(f);
  }

  eligible.sort((a, b) => priority(a) - priority(b));

  const kept: ChangedFile[] = [];
  for (const f of eligible) {
    if (kept.length >= 40) {
      skipped.push({ path: f.filename, reason: "over 40-file limit" });
    } else {
      kept.push(f);
    }
  }

  return { kept, skipped };
}
