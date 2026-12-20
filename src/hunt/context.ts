// Context builder (server). Changed-file content at head, truncated, plus 1-hop
// local imports. Guidelines come from the BASE branch separately (repoRules).
//
// API budget: this used to cost hundreds of sequential GitHub calls per hunt —
// every changed file fetched twice, imports resolved for all files even after the
// import cap was reached, and up to six blind extension probes per import. Now
// each path is fetched at most once, import resolution stops at the cap, and one
// git-tree call tells us which candidate paths exist before anything is fetched.
import type { Octokit } from "@octokit/rest";
import type { ChangedFile } from "../types";
import { getFileContent } from "../github/api";
import {
  assembleRules,
  fileContextParts,
  importCandidates,
  importContextPart,
  MAX_CONTEXT_FILES,
  MAX_IMPORTS,
  relativeImports,
  REPO_RULE_FILES,
} from "./context-core";

export { REPO_RULE_FILES, BUGHUNTER_MAX, REPO_RULES_MAX } from "./context-core";

export async function buildRepoRules(
  octokit: Octokit,
  owner: string,
  repo: string,
  baseRef: string,
): Promise<string> {
  const entries: Array<{ path: string; content: string }> = [];
  for (const path of REPO_RULE_FILES) {
    const content = await getFileContent(octokit, owner, repo, path, baseRef);
    if (content) entries.push({ path, content });
  }
  return assembleRules(entries);
}

/** Every blob path at `ref`, or null when the tree is unavailable or truncated. */
async function treePaths(
  octokit: Octokit,
  owner: string,
  repo: string,
  ref: string,
): Promise<Set<string> | null> {
  try {
    // Throws (→ null) on a client without the git API too, e.g. a test double.
    const { data } = await octokit.rest.git.getTree({ owner, repo, tree_sha: ref, recursive: "1" });
    if (data.truncated || !Array.isArray(data.tree)) return null;
    return new Set(data.tree.filter((t) => t.type === "blob" && t.path).map((t) => t.path as string));
  } catch {
    return null;
  }
}

export async function buildContext(
  octokit: Octokit,
  owner: string,
  repo: string,
  headSha: string,
  files: ChangedFile[],
): Promise<string> {
  // One fetch per path, ever.
  const cache = new Map<string, Promise<string | null>>();
  const read = (path: string): Promise<string | null> => {
    let hit = cache.get(path);
    if (!hit) {
      hit = getFileContent(octokit, owner, repo, path, headSha);
      cache.set(path, hit);
    }
    return hit;
  };

  const parts: string[] = [];
  const seen = new Set<string>();
  const sources: Array<{ filename: string; content: string }> = [];

  for (const f of files.slice(0, MAX_CONTEXT_FILES)) {
    if (f.isBinary || !f.patch) continue;
    const content = await read(f.filename);
    if (content === null) continue;
    seen.add(f.filename);
    sources.push({ filename: f.filename, content });
    parts.push(...fileContextParts(f.filename, content, f.hunks));
  }

  // 1-hop local imports, stopping as soon as the cap is reached.
  let tree: Set<string> | null | undefined;
  let added = 0;
  outer: for (const src of sources) {
    for (const target of relativeImports(src.content, src.filename)) {
      if (added >= MAX_IMPORTS) break outer;
      const candidates = importCandidates(target).filter((c) => !seen.has(c));
      if (candidates.length === 0) continue;
      if (tree === undefined) tree = await treePaths(octokit, owner, repo, headSha);
      const ordered = tree ? candidates.filter((c) => tree!.has(c)) : candidates;
      for (const path of ordered) {
        const content = await read(path);
        if (content === null) continue;
        seen.add(path);
        added += 1;
        parts.push(importContextPart(path, content));
        break;
      }
    }
  }
  return parts.join("\n\n");
}
