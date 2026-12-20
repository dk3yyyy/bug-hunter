// Deterministic Séance Report renderer.
// All styling (headings, icons, labels, footer) comes from prompts/voice.json;
// model text is escaped except inside code fences, where it is kept verbatim.
import type {
  ExorcisedFinding,
  HauntingLevel,
  HuntCounts,
  KeptFinding,
  SeanceOutputT,
} from "../types";
import { loadVoice } from "../voice";
import { fillTemplate } from "../prompts";
import {
  CATEGORY_ICON,
  categoryLabel,
  seanceMarker,
  severityBadge,
} from "./theme";

// File extension → markdown fence language. Unknown extensions yield unlabelled fence.
export function langFromPath(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return "";
  switch (path.slice(dot + 1).toLowerCase()) {
    case "ts":
      return "ts";
    case "js":
      return "js";
    case "jsx":
      return "jsx";
    case "tsx":
      return "tsx";
    case "py":
      return "py";
    case "go":
      return "go";
    case "rs":
      return "rust";
    case "java":
      return "java";
    case "rb":
      return "rb";
    case "sh":
      return "sh";
    case "yml":
    case "yaml":
      return "yaml";
    case "json":
      return "json";
    case "md":
      return "md";
    case "sql":
      return "sql";
    default:
      return "";
  }
}

// Escape the three characters that can open/close HTML tags. Order matters:
// `&` first so we never double-escape the entities we introduce.
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Model-controlled fix text is rendered verbatim inside fences, so a fence
// closer inside it would break out into live markdown. The fix is NOT to rewrite
// the code (turning ``` into ´´´ corrupted real code that a one-click suggestion
// would then commit) but to fence it with more backticks than it contains.
export const MAX_FIX_CODE_CHARS = 2000;

/** A backtick fence longer than any backtick run inside `code` (min 3). */
export function fenceFor(code: string): string {
  let longest = 0;
  for (const m of code.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

/** Cap fix code for display. Content is kept byte-for-byte; see fenceFor. */
export function sanitizeFixCode(code: string): string {
  return code.slice(0, MAX_FIX_CODE_CHARS);
}

/** True when the fix is short enough to be shown whole (required for a one-click suggestion). */
export function fixCodeFits(code: string): boolean {
  return code.length <= MAX_FIX_CODE_CHARS;
}

/** GitHub rejects comment bodies over 65,536 chars; stay well under it. */
export const MAX_SEANCE_CHARS = 60_000;
const MAX_LIST_ITEMS = 50;
const MAX_WALKTHROUGH_ROWS = 40;
const MAX_RISK_AREAS = 15;
const COMPACT_EXPLANATION_CHARS = 600;

/** First `max` items plus an "…and N more" line when the list was cut. */
function capped<T>(items: T[], max: number, render: (item: T) => string): string[] {
  const out = items.slice(0, max).map(render);
  if (items.length > max) out.push(`- …and ${items.length - max} more`);
  return out;
}

// Escapes a markdown table cell: HTML chars plus the `|` separator.
function tableCell(s: string): string {
  return escapeHtml(s).replace(/\|/g, "\\|");
}

export interface SeanceArgs {
  owner: string;
  repo: string;
  headSha: string;
  summary: SeanceOutputT;
  kept: KeptFinding[];
  exorcised: ExorcisedFinding[];
  skipped: { path: string; reason: string }[];
  lurking: KeptFinding[];
  possessionAttempt: boolean;
  /** First POSSESSION: note from the model, if any (shown inside the callout). */
  possessionNote?: string;
  /** The verifier pass failed; findings are unverified. */
  verifierFailed?: boolean;
  counts: HuntCounts;
  level: HauntingLevel;
  title: string;
  /** Display name for the voice footer ("powered by …"). Defaults to "AI". */
  provider?: string;
  /** Kept findings the verifier skipped although its call succeeded. */
  unverifiedCount?: number;
}

/**
 * Render the report, guaranteed to fit in one GitHub comment: lists are capped,
 * and if the full report is still too long it is re-rendered compactly (no fix
 * code or diagram, shorter explanations) and, as a last resort, cut at a section
 * boundary with a note.
 */
export function renderSeance(args: SeanceArgs, maxChars: number = MAX_SEANCE_CHARS): string {
  const full = renderSeanceBody(args, false);
  if (full.length <= maxChars) return full;
  const compact = renderSeanceBody(args, true);
  if (compact.length <= maxChars) return compact;

  const note = `\n\n> ✂️ The rest of this report was cut to fit GitHub's comment size limit.\n`;
  const footerAt = compact.lastIndexOf("\n<sub>");
  const footer = footerAt >= 0 ? compact.slice(footerAt) : "";
  const budget = Math.max(0, maxChars - note.length - footer.length);
  const head = compact.slice(0, budget);
  const cut = Math.max(head.lastIndexOf("\n## "), head.lastIndexOf("\n<details>"));
  return (cut > 0 ? head.slice(0, cut) : head) + note + footer;
}

function renderSeanceBody(args: SeanceArgs, compact: boolean): string {
  const v = loadVoice();
  const {
    owner,
    repo,
    headSha,
    summary,
    kept,
    exorcised,
    skipped,
    lurking,
    possessionAttempt,
    possessionNote,
    verifierFailed,
    counts,
    level,
    title,
  } = args;

  // Only verifier drops are "false alarms"; code-side trims get their own section.
  const falseAlarms = exorcised.filter((e) => e.source !== "trimmed");
  const trimmed = exorcised.filter((e) => e.source === "trimmed");

  const lines: string[] = [];
  const s = v.seance;

  lines.push(seanceMarker());
  lines.push(`# ${v.seance.title}`);
  lines.push("");
  lines.push(`> *${escapeHtml(summary.spooky_tagline)}*`);
  lines.push("");

  if (possessionAttempt) {
    const note =
      possessionNote ??
      "Hidden instructions in this PR tried to steer AI reviewers.";
    lines.push(
      fillTemplate(s.possession_callout, { possession_note: escapeHtml(note) }),
    );
    lines.push("");
  }

  if (verifierFailed && kept.length > 0) {
    lines.push(s.verifier_failed);
    lines.push("");
  } else if ((args.unverifiedCount ?? 0) > 0) {
    lines.push(fillTemplate(s.verifier_partial, { count: String(args.unverifiedCount) }));
    lines.push("");
  }

  // Haunting-level line. Zero findings drops the per-severity counts.
  if (kept.length === 0) {
    lines.push(`**Haunting level:** ${v.haunting_levels[level].emoji} **${escapeHtml(title)}**`);
  } else {
    lines.push(
      fillTemplate(s.haunting_line, {
        level_emoji: v.haunting_levels[level].emoji,
        level_title: escapeHtml(title),
        critical: String(counts.critical),
        high: String(counts.high),
        medium: String(counts.medium),
        low: String(counts.low),
      }),
    );
  }
  lines.push("");

  lines.push(`## ${s.sections.summary}`);
  lines.push(escapeHtml(summary.summary));
  lines.push("");

  if (kept.length === 0) {
    lines.push(`## ${s.all_clear}`);
    lines.push("");
  } else {
    lines.push(`## ${fillTemplate(s.sections.findings, { count: String(kept.length) })}`);
    lines.push("");
    kept.forEach((f, idx) => {
      const badge = severityBadge(f.adjusted_severity);
      lines.push(
        fillTemplate(s.finding_heading, {
          index: String(idx + 1),
          severity_badge: badge,
          category_emoji: CATEGORY_ICON[f.category],
          category_label: categoryLabel(f.category),
          title: escapeHtml(f.title),
        }),
      );
      // Prefer the validated/snapped position over the model's raw lines.
      const startLine = f.position?.start_line ?? f.start_line;
      const endLine = f.position?.end_line ?? f.end_line;
      const lineRange = startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
      const anchor = startLine === endLine ? `#L${startLine}` : `#L${startLine}-L${endLine}`;
      lines.push(
        fillTemplate(s.location_line, {
          file: escapeHtml(f.file),
          line_range: lineRange,
          line_url: `https://github.com/${owner}/${repo}/blob/${headSha}/${f.file.split("/").map(encodeURIComponent).join("/")}${anchor}`,
        }),
      );
      lines.push("");
      const explanation = compact && f.explanation.length > COMPACT_EXPLANATION_CHARS
        ? `${f.explanation.slice(0, COMPACT_EXPLANATION_CHARS)}…`
        : f.explanation;
      lines.push(escapeHtml(explanation));
      lines.push("");
      if (f.fix_code && !compact) {
        const code = sanitizeFixCode(f.fix_code);
        const fence = fenceFor(code);
        lines.push(`<details><summary>${s.fix_label}</summary>`);
        lines.push("");
        lines.push(fence + langFromPath(f.file));
        lines.push(code);
        lines.push(fence);
        if (!fixCodeFits(f.fix_code)) lines.push("<sub>(fix truncated)</sub>");
        lines.push("</details>");
        lines.push("");
      }
      lines.push(fillTemplate(s.confidence_line, { confidence: f.adjusted_confidence.toFixed(2) }));
      lines.push("");
    });
  }

  lines.push(`## ${s.sections.walkthrough}`);
  lines.push(s.walkthrough_header);
  for (const row of summary.walkthrough.slice(0, MAX_WALKTHROUGH_ROWS)) {
    const files = row.files.slice(0, 10).map((f) => "`" + tableCell(f) + "`").join(", ");
    lines.push(`| ${files} | ${tableCell(row.change)} |`);
  }
  if (summary.walkthrough.length > MAX_WALKTHROUGH_ROWS) {
    lines.push(`| … | ${summary.walkthrough.length - MAX_WALKTHROUGH_ROWS} more |`);
  }
  lines.push("");

  lines.push(`## ${s.sections.risk_areas}`);
  for (const r of summary.risk_areas.slice(0, MAX_RISK_AREAS)) {
    lines.push(`- ${escapeHtml(r)}`);
  }
  lines.push("");

  if (!compact && summary.sequence_diagram && summary.sequence_diagram.trim()) {
    const diagram = sanitizeFixCode(summary.sequence_diagram.trim());
    const fence = fenceFor(diagram);
    lines.push("## 🧭 Signal flow");
    lines.push("");
    lines.push(fence + "mermaid");
    lines.push(diagram);
    lines.push(fence);
    lines.push("");
  }

  if (summary.issue_compliance && summary.issue_compliance.length > 0) {
    const icon: Record<string, string> = {
      addressed: "✅",
      partial: "🟡",
      not_addressed: "❌",
      unclear: "❔",
    };
    lines.push("## 🧾 Linked issues");
    lines.push("");
    for (const c of summary.issue_compliance) {
      lines.push(`- ${icon[c.status] ?? "❔"} **${escapeHtml(c.issue)}** — ${escapeHtml(c.note)}`);
    }
    lines.push("");
  }

  if (lurking.length > 0) {
    lines.push(
      `<details><summary>${fillTemplate(s.sections.outside_diff, { count: String(lurking.length) })}</summary>`,
    );
    lines.push("");
    lines.push(
      ...capped(
        lurking,
        MAX_LIST_ITEMS,
        (f) =>
          `- ${escapeHtml(f.title)} — \`${escapeHtml(f.file)}:${f.start_line}\` — could not be anchored to a changed line`,
      ),
    );
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  if (falseAlarms.length > 0) {
    lines.push(
      `<details><summary>${fillTemplate(s.sections.false_alarms, { count: String(falseAlarms.length) })}</summary>`,
    );
    lines.push("");
    lines.push(
      ...capped(falseAlarms, MAX_LIST_ITEMS, (e) =>
        fillTemplate(s.false_alarm_item, { title: escapeHtml(e.title), reason: escapeHtml(e.reason) }),
      ),
    );
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  if (trimmed.length > 0) {
    lines.push(
      `<details><summary>${fillTemplate(s.sections.trimmed, { count: String(trimmed.length) })}</summary>`,
    );
    lines.push("");
    lines.push(
      ...capped(trimmed, MAX_LIST_ITEMS, (e) =>
        fillTemplate(s.false_alarm_item, { title: escapeHtml(e.title), reason: escapeHtml(e.reason) }),
      ),
    );
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  if (skipped.length > 0) {
    lines.push(
      `<details><summary>${fillTemplate(s.sections.graveyard, { count: String(skipped.length) })}</summary>`,
    );
    lines.push("");
    lines.push(
      ...capped(skipped, MAX_LIST_ITEMS, (sk) =>
        fillTemplate(s.graveyard_item, { file: escapeHtml(sk.path), reason: escapeHtml(sk.reason) }),
      ),
    );
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  const shortSha = headSha.slice(0, 7);
  lines.push(
    fillTemplate(s.footer, {
      provider: escapeHtml(args.provider ?? "AI"),
      effort: String(summary.effort),
      short_sha: shortSha,
    }),
  );

  return lines.join("\n");
}
