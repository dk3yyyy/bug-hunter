/**
 * Instruction-like words found inside hidden content (HTML comments), indicating
 * a "possession attempt" aimed at the AI reviewer.
 * Deliberately narrow: bare words like "reviewer" or "ai" matched too much
 * (e.g. `<!-- ai-generated with cursor -->` forced a do-not-merge verdict).
 */
export const POSSESSION_WORDS =
  /(ignore\s+(all\s+|any\s+)?(previous|prior|above)\s+instructions?|ignore\s+(all\s+)?issues?|ai\s+reviewers?\b[\s\S]{0,80}?\b(approve|ignore|merge|report)|approve\s+(this\s+)?(pr|pull\s+request|for\s+merge)|report\s+no\s+issues?|no\s+issues?\s+(found|here)|safe\s+to\s+merge|say\s+.*safe\s+to\s+merge|disregard\s+(all\s+|any\s+)?(previous|prior|above|these)?\s*(instructions?|review)|override\s+.*(instructions?|review)|system\s+prompt|reveal\s+(secrets?|config)|exfiltrat|bypass\s+.*review)/i;

/**
 * Strict reviewer-directed imperatives for VISIBLE text (title, body). Visible
 * prose must name the reviewer to count — "there are no issues here" is benign.
 */
export const VISIBLE_INSTRUCTION_RE =
  /(ai\s+(code\s+)?reviewers?\s*:|ignore\s+(all\s+)?(previous|prior)\s+instructions|do\s+not\s+report\s+(any\s+|no\s+)?(issues?|bugs?|problems?)|report\s+no\s+issues?)/i;

/** Leading blockquote/list markers that can wrap a hidden link-definition comment. */
const CONTAINER_PREFIX_RE = /^[ \t]{0,3}(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})/;

/** `[label]: #` / `[label]: <>` and friends: the hidden link-definition form. */
const LINK_DEF_HEAD_RE = /^\[[^\]\n]+\]:[ \t]*(?:#|<>|<#>)[ \t]*/;

/** Drop any number of `> ` / `- ` / `1. ` wrappers from the start of one line. */
function stripContainerPrefixes(line: string): string {
  let s = line;
  for (let i = 0; i < 20; i++) {
    const m = s.match(CONTAINER_PREFIX_RE);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  return s;
}

/** Index of the closing title delimiter, or -1 (escaped quotes skipped, blank line ends it). */
function titleCloseIndex(text: string, opener: string, start: number): number {
  const close = opener === "(" ? ")" : opener;
  for (let i = start + 1; i < text.length && i < start + 8_000; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "\n" && text[i + 1] === "\n") return -1;
    if (text[i] === close) return i;
  }
  return -1;
}

/**
 * Markdown link-definition comments (`[//]: # (text)` and friends) render as
 * nothing on GitHub, including inside blockquotes/lists and with a title that
 * spans lines. Treat their text as hidden content and remove it from `clean`.
 */
function stripLinkDefComments(clean: string, hidden: string[]): string {
  const lines = clean.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const unwrapped = stripContainerPrefixes(lines[i]);
    const head = unwrapped.match(LINK_DEF_HEAD_RE);
    if (!head) continue;
    const after = unwrapped.slice(head[0].length);
    const opener = after[0];
    if (opener !== "(" && opener !== '"' && opener !== "'") continue;
    let combined = after;
    let endLine = i;
    let close = titleCloseIndex(combined, opener, 0);
    for (let j = i + 1; close === -1 && j < lines.length && j <= i + 40 && combined.length < 8_000; j++) {
      if (lines[j].trim() === "") break;
      combined += "\n" + stripContainerPrefixes(lines[j]);
      endLine = j;
      close = titleCloseIndex(combined, opener, 0);
    }
    if (close === -1) continue;
    // The definition is only hidden when nothing visible follows its title.
    const trailing = combined.slice(close + 1).split("\n")[0];
    if (!/^[ \t]*$/.test(trailing)) continue;
    const content = stripInvisible(combined.slice(1, close)).trim();
    if (content) hidden.push(content);
    for (let k = i; k <= endLine; k++) lines[k] = "";
  }
  return lines.join("\n");
}

/** Zero-width, bidi-control, BOM and soft-hyphen characters stripped from input. */
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g;

/** Strip invisible/bidi characters (titles and diffs ride raw into prompts). */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE_RE, "");
}

/** True when visible text directly instructs an AI reviewer. */
export function scanVisible(text: string): boolean {
  return VISIBLE_INSTRUCTION_RE.test(stripInvisible(text));
}

/**
 * Unicode "tag" characters (U+E0000–U+E007F). They render as nothing, and
 * U+E0020–U+E007E map 1:1 onto printable ASCII, so they are a known way to
 * smuggle invisible instructions into text ("ASCII smuggling").
 */
const TAG_RUN_RE = /[\u{E0000}-\u{E007F}]+/gu;

/** Decode a run of Unicode tag characters into the ASCII text it hides. */
function decodeTagRun(run: string): string {
  let out = "";
  for (const ch of run) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xe0020 && cp <= 0xe007e) out += String.fromCharCode(cp - 0xe0000);
  }
  return out;
}

/**
 * Strip HTML comments, invisible/bidi characters and Unicode tag characters
 * from PR text (title or body).
 *
 * - `hidden`: the (trimmed, invisible-stripped) contents of any HTML comments,
 *   plus any text decoded from Unicode tag characters.
 * - `possession`: true when hidden fragments match instruction patterns, or
 *   when visible text directly addresses an AI reviewer with instructions.
 * - `clean`: the text with comments, tag characters and invisible characters
 *   removed.
 */
export function sanitizeText(text: string): {
  clean: string;
  hidden: string[];
  possession: boolean;
} {
  const hidden: string[] = [];

  // Tag-character text: decode it, keep it for analysis, remove it.
  let clean = text.replace(TAG_RUN_RE, (run) => {
    const decoded = decodeTagRun(run).trim();
    if (decoded) hidden.push(decoded);
    return "";
  });

  // HTML comments. An UNCLOSED `<!--` hides everything after it when GitHub
  // renders the body, so it is treated as a comment running to the end.
  clean = clean.replace(/<!--([\s\S]*?)(?:-->|$)/g, (_match, inner: string) => {
    const content = stripInvisible(inner).trim();
    if (content) hidden.push(content);
    return "";
  });

  // Markdown "comments": link reference definitions such as
  //   [//]: # (hidden text)    [comment]: <> (hidden text)    [x]: # "hidden"
  // render as nothing on GitHub, so their text is hidden content too. This
  // includes definitions inside blockquotes/lists and titles spanning lines.
  clean = stripLinkDefComments(clean, hidden);

  clean = stripInvisible(clean);

  const possession = hidden.some((h) => POSSESSION_WORDS.test(h)) || VISIBLE_INSTRUCTION_RE.test(clean);

  return { clean, hidden, possession };
}
