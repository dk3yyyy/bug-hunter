// Bug Hunter server — Hono app, webhook ingress, manual trigger, in-process queue.
import { serve } from "@hono/node-server";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { Octokit } from "@octokit/rest";
import { Webhooks } from "@octokit/webhooks";
import PQueue from "p-queue";
import { bootWarnings, env, envFlag } from "./env";
import {
  buildAuthorizeUrl,
  exchangeCode,
  fetchUser,
  refreshAccessToken,
  OAUTH_SCOPES,
} from "./auth";
import { openSession, sealSession, SESSION_TTL_MS, type Session } from "./session";
import { forgetRepoConnection, recallRepoConnection, rememberRepoConnection, repoConnectionCount } from "./tenancy";
import { getOctokit } from "./github/client";
import { store } from "./store";
import { installUrl, addRepo, removeRepo, listRepos, connectUrlFor, installationIdForRepo } from "./github/app";
import { webhookUrlFor } from "./connect";
import * as api from "./github/api";
import {
  isSelfEvent,
  isSkippedAuthor,
  isTrustedCommander,
  parseCommand,
  prTarget,
  shouldHunt,
  type PrWebhookPayload,
} from "./github/webhooks";
import { runHunt, type HuntDeps } from "./hunt/pipeline";
import { buildContext, buildRepoRules } from "./hunt/context";
import { filterFiles } from "./hunt/filters";
import { formatLinkedIssues, parseIssueRefs } from "./hunt/issues";
import {
  formatLearnings,
  parseLearningCommand,
  MAX_LEARNING_CHARS,
  type Learning,
} from "./learnings";
import { BoundedSet, HuntRateLimiter, planBudget, trimContext } from "./hunt/budget";
import { annotateDiff } from "./diff/annotate";
import { renderSeance, escapeHtml } from "./render/seance";
import { renderInline, renderReviewBody } from "./render/inline";
import { errorStatus, hauntingToStatus, nothingToHuntStatus, pendingStatus } from "./render/status";
import {
  renderLanding,
  renderDashboard,
  renderSummoned,
  renderConnect,
  renderNotFound,
  renderPrivacy,
  renderSignIn,
} from "./render/pages";
import { readFileSync as readAsset } from "node:fs";
import { scrubSecrets } from "./security";
import { notifyHunt, type HuntNotifyPayload } from "./n8n";
import { getModel, resolveModelConfig } from "./llm/models";
import { costForCap, capMessage, overCap, type TokenUsage } from "./cost";
import { sanitizeText } from "./hunt/sanitize";
import { providerDisplayName, supportsNativeStructuredOutput } from "./llm/config";
import { generateStructured } from "./llm/structured";
import { loadAllPrompts } from "./prompts";
import {
  ReviewOutput,
  Verdict,
  SeanceOutput,
  type HuntRecord,
} from "./types";

const app = new Hono();
export { app };
const webhooks = new Webhooks({ secret: env.GITHUB_WEBHOOK_SECRET });
const queue = new PQueue({ concurrency: 2 });
// Comment commands (replies, reactions, learnings) run here, off the webhook
// request, so GitHub's 10-second delivery timeout is never at risk and a slow
// hunt queue never delays a reply.
const commentQueue = new PQueue({ concurrency: 4 });

/** Test helper: wait until every queued hunt and comment job has finished. */
export async function drainQueuesForTests(): Promise<void> {
  await Promise.all([queue.onIdle(), commentQueue.onIdle()]);
}

const seenDeliveries = new BoundedSet(5000);
const rateLimiter = new HuntRateLimiter(10, 60 * 60 * 1000); // max 10 hunts per PR per hour

/** Thrown when a PR has used up its hunts for the hour. */
export class HuntRateLimitedError extends Error {
  override name = "HuntRateLimitedError";
}

/** Month-to-date spend reached the configured cap; no model calls are made. */
export class HuntBudgetError extends Error {
  override name = "HuntBudgetError";
  constructor(
    message: string,
    readonly spendUsd: number,
    readonly capUsd: number,
  ) {
    super(message);
  }
}
const debounceTimers = new Map<string, NodeJS.Timeout>();
const HUNT_DEBOUNCE_MS = 60_000;
// One in-flight hunt per PR (duplicate runs = duplicate comments + spend).
const runningHunts = new Set<string>();

function rememberDelivery(id: string): boolean {
  if (seenDeliveries.has(id)) return false;
  seenDeliveries.add(id);
  return true;
}
// Per-PR cooldown for @bot command hunts (spend protection).
const commandCooldown = new Map<string, number>();
const COMMAND_COOLDOWN_MS = 5 * 60_000;

// The same process-wide store tenancy/app.ts use: one Postgres pool, not two.
const hunts = store();

function logFailure(repo: string, pr: number, err: unknown): void {
  const name = err instanceof Error ? err.name : "UnknownError";
  if (name === "HuntRateLimitedError") {
    console.warn("hunt skipped: rate limited", { repo, pr });
    return;
  }
  // The name alone ("Error") hides the actual cause -- an LLM call that failed
  // with "Insufficient account funds" looked identical to a template bug. Include a
  // scrubbed, truncated message so failures are diagnosable from the logs.
  const detail =
    err instanceof Error && err.message ? `: ${scrubSecrets(err.message).slice(0, 200)}` : "";
  console.error("hunt failed", { repo, pr, error: name + detail });
}

/** Constant-time compare on hashes so secret length isn't leaked by timing. */
function secretMatches(given: string): boolean {
  if (given.length === 0) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(env.N8N_SHARED_SECRET).digest();
  return timingSafeEqual(a, b);
}

/**
 * The shared secret, from the X-BugHunter-Secret header or HTTP Basic auth (the
 * password; any user name). Basic auth lets a browser open /dashboard on a
 * secret-only deployment without exposing the secret in a URL.
 */
function authSecret(c: { req: { header: (n: string) => string | undefined } }): boolean {
  if (secretMatches(c.req.header("x-bughunter-secret") ?? "")) return true;
  const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  if (!basic) return false;
  const decoded = Buffer.from(basic[1], "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon >= 0 && secretMatches(decoded.slice(colon + 1));
}

// ---------------------------------------------------------------------------
// "Connect with GitHub" — OAuth login (replaces pasting the shared secret).
//
// The shared secret stays supported for scripts, n8n and the existing tests; the
// browser flow now prefers a session cookie. Everything is opt-in: with no OAuth
// App configured the login button is hidden and nothing changes.
// ---------------------------------------------------------------------------

const SESSION_COOKIE = "bh_session";
const STATE_COOKIE = "bh_oauth_state";

/** True when an OAuth App is configured well enough to offer a login button. */
export function oauthEnabled(): boolean {
  return Boolean(env.GITHUB_OAUTH_CLIENT_ID.trim() && env.GITHUB_OAUTH_CLIENT_SECRET.trim());
}

/** Key for sealing sessions; falls back so a deployment without SESSION_SECRET still works. */
function sessionKey(): string {
  return env.SESSION_SECRET.trim() || `bh-session:${env.N8N_SHARED_SECRET}`;
}

/** The callback URL registered on the OAuth App. Explicit setting wins. */
function redirectUriFor(): string {
  const explicit = env.GITHUB_OAUTH_REDIRECT_URI.trim();
  if (explicit) return explicit;
  const base = (env.PUBLIC_URL.trim() || env.APP_URL.trim()).replace(/\/+$/, "");
  return base ? `${base}/auth/github/callback` : "";
}

function cookieOptions(): { httpOnly: true; path: string; sameSite: "Lax"; secure: boolean } {
  // Secure is required for the cookie to come back over HTTPS, but would break
  // local http://localhost dev, so it follows the configured public scheme.
  return { httpOnly: true, path: "/", sameSite: "Lax", secure: redirectUriFor().startsWith("https://") };
}

/**
 * The signed-in user, or null. Treats every malformed cookie as logged out, and
 * re-checks the allowlist on EVERY request: removing someone from
 * ALLOWED_GITHUB_LOGINS used to leave their 30-day cookie working.
 */
export function currentSession(c: Context): Session | null {
  const raw = getCookie(c, SESSION_COOKIE);
  if (!raw) return null;
  const session = openSession(raw, sessionKey());
  if (!session || !loginAllowed(session.login)) return null;
  return session;
}

/** The allowlist, lowercased. */
function allowedLogins(): Set<string> {
  return new Set(
    env.ALLOWED_GITHUB_LOGINS.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Who may sign in. Fails closed: an empty allowlist admits nobody unless the
 * operator explicitly opts in with ALLOW_ANY_GITHUB_LOGIN=true (an open instance
 * lets any GitHub account spend this server's model key).
 */
export function loginAllowed(login: string): boolean {
  const allow = allowedLogins();
  if (allow.size > 0) return allow.has(login.toLowerCase());
  return envFlag(env.ALLOW_ANY_GITHUB_LOGIN);
}

/**
 * Operators see everything (all repos, spend, traffic): the shared secret, or a
 * signed-in login that is explicitly on the allowlist. Anyone else who signed in
 * (ALLOW_ANY_GITHUB_LOGIN) only sees repos their own GitHub token can access.
 */
export function isOperator(c: Context): boolean {
  if (authSecret(c)) return true;
  const session = currentSession(c);
  return Boolean(session && allowedLogins().has(session.login.toLowerCase()));
}

// --- Per-repo permission for signed-in, non-operator users --------------------
type RepoPermission = "none" | "read" | "write";
const permissionCache = new Map<string, { at: number; perm: RepoPermission }>();
const PERMISSION_TTL_MS = 5 * 60_000;

/** What the signed-in user's own token can do on `repo` (cached for 5 minutes). */
async function repoPermission(c: Context, session: Session, repo: string): Promise<RepoPermission> {
  const key = `${session.login}|${repo.toLowerCase()}`;
  const hit = permissionCache.get(key);
  if (hit && Date.now() - hit.at < PERMISSION_TTL_MS) return hit.perm;
  const [owner, name] = repo.split("/");
  let perm: RepoPermission = "none";
  if (owner && name) {
    try {
      const token = await tokenForSession(c, session);
      const { data } = await new Octokit({ auth: token }).rest.repos.get({ owner, repo: name });
      const p = data.permissions;
      perm = p && (p.admin || p.maintain || p.push) ? "write" : "read";
    } catch {
      perm = "none";
    }
  }
  if (permissionCache.size > 2000) permissionCache.clear();
  permissionCache.set(key, { at: Date.now(), perm });
  return perm;
}

/**
 * Whether the caller may see (or, with `need: "write"`, change) data for `repo`.
 * Operators always may; other signed-in users need that access on GitHub.
 */
async function callerCanAccessRepo(
  c: Context,
  repo: string,
  need: "read" | "write" = "read",
): Promise<boolean> {
  if (isOperator(c)) return true;
  const session = currentSession(c);
  if (!session) return false;
  const perm = await repoPermission(c, session, repo);
  return need === "read" ? perm !== "none" : perm === "write";
}

// --- Which repos may use the SERVER token --------------------------------------
let serverLoginPromise: Promise<string | null> | null = null;

/** The login behind GITHUB_TOKEN (PAT mode), cached; null when unknown. */
function serverTokenLogin(): Promise<string | null> {
  if (env.GITHUB_MODE !== "pat") return Promise.resolve(null);
  if (!serverLoginPromise) {
    serverLoginPromise = api
      .authenticatedLogin(new Octokit({ auth: env.GITHUB_TOKEN }))
      .then((login) => {
        if (!login) serverLoginPromise = null; // retry next time
        return login;
      });
  }
  return serverLoginPromise;
}

/** `owner/name` matched against comma-separated `owner/name` or `owner/*` patterns. */
export function matchesRepoPatterns(repo: string, patterns: string): boolean {
  const r = repo.trim().toLowerCase();
  return patterns
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .some((p) => (p.endsWith("/*") ? r.startsWith(p.slice(0, -1)) : r === p));
}

/**
 * The operator's own repos may be hunted with the server token: repos owned by
 * the GITHUB_TOKEN account, plus anything listed in OPERATOR_REPOS. A stranger's
 * repo whose connection is missing or lapsed must NOT fall back to it — that made
 * the operator's account post reviews on other people's public PRs, on the
 * operator's model bill.
 */
async function mayUseServerToken(repo: string): Promise<boolean> {
  if (env.GITHUB_MODE === "app") return true; // installation tokens are scoped by GitHub
  if (matchesRepoPatterns(repo, env.OPERATOR_REPOS)) return true;
  const login = await serverTokenLogin();
  return Boolean(login && repo.toLowerCase().startsWith(`${login}/`));
}

/**
 * Who may call /api/*. A logged-in session OR the legacy shared secret — so the
 * existing header-based callers (n8n, scripts, tests) keep working.
 */
export function isAuthorized(c: Context): boolean {
  return currentSession(c) !== null || authSecret(c);
}

/** Human-readable outcome of the login redirect, keyed by the ?login= value. */
const LOGIN_NOTICES: Record<string, string> = {
  ok: "Signed in with GitHub.",
  out: "Signed out.",
  cancelled: "GitHub login was cancelled.",
  state: "That login link expired or did not match this browser. Please try again.",
  code: "GitHub did not return a login code. Please try again.",
  exchange: "GitHub rejected the login exchange — check the OAuth App's client ID and secret.",
  user: "Signed in, but your GitHub profile could not be read. Please try again.",
  denied: "That GitHub account is not allowed to sign in to this instance.",
  closed:
    "This instance only admits listed GitHub accounts, and none are listed yet. The operator must set ALLOWED_GITHUB_LOGINS (or ALLOW_ANY_GITHUB_LOGIN=true).",
  disabled: "GitHub login is not configured on this server.",
};

/** The OAuth client config, as the settings above resolve it. */
function oauthCfg() {
  return {
    clientId: env.GITHUB_OAUTH_CLIENT_ID.trim(),
    clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET.trim(),
    redirectUri: redirectUriFor(),
  };
}

/** Refresh slightly before real expiry so a request never races the deadline. */
/** Refresh a stored per-repo token shortly before it expires, re-sealing it. */
const REPO_REFRESH_SKEW_MS = 60_000;

/** Who a webhook-triggered hunt acts as. */
export type HuntAuth =
  | { kind: "user"; token: string; login: string }
  | { kind: "server" }
  | { kind: "skip"; reason: string };

/**
 * The identity to act as for this repo: the user who connected it (refreshing
 * their token when needed), else the server token ONLY for the operator's own
 * repos, else skip. App mode always uses the installation token.
 */
async function huntAuthFor(repo: string): Promise<HuntAuth> {
  if (env.GITHUB_MODE === "app") return { kind: "server" };
  let conn = await recallRepoConnection(repo, sessionKey());
  // Removing a login from ALLOWED_GITHUB_LOGINS must also retire the repo
  // connections they authorised; otherwise the 180-day sealed token keeps
  // running hunts as a user who is no longer admitted.
  if (conn && !loginAllowed(conn.login)) {
    await forgetRepoConnection(repo).catch(() => undefined);
    console.warn("repo connection revoked", { repo, login: conn.login });
    conn = null;
  }
  if (conn) return { kind: "user", token: await freshRepoToken(repo, conn), login: conn.login };
  if (await mayUseServerToken(repo)) return { kind: "server" };
  return {
    kind: "skip",
    reason:
      "no connected user for this repo (connection missing or expired) and it is not an operator repo — reconnect it, or add it to OPERATOR_REPOS",
  };
}

/** Refresh a stored per-repo token shortly before it expires, re-sealing it. */
async function freshRepoToken(
  repo: string,
  conn: { login: string; token: string; expiresAt?: number; refreshToken?: string },
): Promise<string> {
  const expiring = typeof conn.expiresAt === "number";
  if (!expiring || conn.expiresAt! - Date.now() > REPO_REFRESH_SKEW_MS) return conn.token;
  if (!conn.refreshToken || !oauthEnabled()) return conn.token;

  const refreshed = await refreshAccessToken(oauthCfg(), conn.refreshToken);
  if (!refreshed.ok) {
    console.error("repo token refresh failed:", refreshed.reason);
    return conn.token;
  }
  const next = {
    login: conn.login,
    token: refreshed.accessToken,
    ...(refreshed.expiresIn ? { expiresAt: Date.now() + refreshed.expiresIn * 1000 } : {}),
    ...(refreshed.refreshToken
      ? { refreshToken: refreshed.refreshToken }
      : conn.refreshToken
        ? { refreshToken: conn.refreshToken }
        : {}),
  };
  await rememberRepoConnection(repo, next, sessionKey());
  return next.token;
}

const REFRESH_SKEW_MS = 60_000;

/**
 * A usable access token for this session, refreshed first when it is about to
 * expire. OAuth Apps created since Aug 2026 hand out 8-hour access tokens, so a
 * 30-day session cookie would otherwise look signed in while every GitHub call
 * returned 401. If the refresh fails the stale token is returned, letting GitHub's
 * own 401 surface instead of pretending the call succeeded.
 */
async function tokenForSession(c: Context, session: Session): Promise<string> {
  const expiresAt = session.expiresAt;
  if (typeof expiresAt !== "number" || expiresAt - Date.now() > REFRESH_SKEW_MS) {
    return session.token;
  }
  if (!session.refreshToken || !oauthEnabled()) return session.token;

  const refreshed = await refreshAccessToken(oauthCfg(), session.refreshToken);
  if (!refreshed.ok) {
    console.error("session refresh failed:", refreshed.reason);
    return session.token;
  }

  const next: Session = {
    login: session.login,
    token: refreshed.accessToken,
    exp: session.exp,
    ...(session.name ? { name: session.name } : {}),
    ...(session.avatar ? { avatar: session.avatar } : {}),
    ...(refreshed.expiresIn ? { expiresAt: Date.now() + refreshed.expiresIn * 1000 } : {}),
    // GitHub can rotate the refresh token; always keep the newest one.
    ...(refreshed.refreshToken
      ? { refreshToken: refreshed.refreshToken }
      : session.refreshToken
        ? { refreshToken: session.refreshToken }
        : {}),
  };
  setCookie(c, SESSION_COOKIE, sealSession(next, sessionKey()), {
    ...cookieOptions(),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
  return next.token;
}

/**
 * Turn a hunt exception into something a user can act on. The raw message usually
 * carries the real cause (provider credit, auth, network), so it is scrubbed of
 * secrets and truncated rather than replaced by the error's name.
 */
export function huntErrorDetail(e: unknown): { message: string; code: string; hint?: string } {
  const code = e instanceof Error ? e.name : "UnknownError";
  const raw = e instanceof Error ? e.message : "";
  const message = scrubSecrets(raw).replace(/\s+/g, " ").trim().slice(0, 400);

  if (/insufficient (account )?funds|quota|billing|payment required/i.test(message)) {
    return {
      message: message || "The model provider rejected the request.",
      code,
      hint: "The model provider account is out of credit or over quota. Top it up, or set a different LLM_PROVIDER/key.",
    };
  }
  if (code === "LlmTimeoutError" || /timed out after/i.test(message)) {
    return {
      message,
      code,
      hint: "The model provider did not answer in time. Retry, pick a faster model, or raise LLM_TIMEOUT_MS.",
    };
  }
  if (/unauthorized|bad credentials|invalid (x-)?api[ -]?key|api key not valid|401/i.test(message) || errStatus(e) === 401) {
    if (isModelProviderError(e)) {
      return {
        message: message || "The model provider rejected the API key.",
        code,
        hint: "The model provider rejected the key — check LLM_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY for Gemini) and LLM_PROVIDER.",
      };
    }
    return {
      message: message || "GitHub rejected the token.",
      code,
      hint: "GITHUB_TOKEN is missing, expired, or missing scopes (repo, repo:status, admin:repo_hook).",
    };
  }
  if (/rate limit|secondary rate/i.test(message)) {
    return { message, code, hint: "GitHub rate limit — retry in a minute." };
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|socket hang up/i.test(message)) {
    return { message, code, hint: "Could not reach an upstream service. Check the server logs." };
  }
  return {
    message: message || `The hunt failed (${code}) without an error message.`,
    code,
    hint: "Check the server logs for the full trace.",
  };
}

/** HTTP status from either an Octokit error (status) or an AI SDK error (statusCode). */
function errStatus(e: unknown): number | undefined {
  const o = e as { status?: unknown; statusCode?: unknown } | null;
  if (typeof o?.status === "number") return o.status;
  if (typeof o?.statusCode === "number") return o.statusCode;
  return undefined;
}

/**
 * True for errors raised by the model provider (AI SDK), not GitHub: they carry
 * `statusCode`/`url` or an "AI_" name, and their messages talk about API keys.
 * A provider 401 used to be shown with the GITHUB_TOKEN hint.
 */
export function isModelProviderError(e: unknown): boolean {
  const o = e as { statusCode?: unknown; url?: unknown; name?: unknown; message?: unknown } | null;
  if (!o) return false;
  if (typeof o.statusCode === "number") return true;
  if (typeof o.name === "string" && o.name.startsWith("AI_")) return true;
  if (typeof o.url === "string" && !/github\.com/i.test(o.url)) return true;
  if (typeof o.message === "string") {
    if (/generateStructured|api[ -]?key|anthropic|openai|gemini|openrouter|deepseek|ollama/i.test(o.message)) return true;
  }
  return false;
}

function githubStatus(e: unknown): number | undefined {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Turn Octokit's terse error names into something the Connect button can show.
 * "HttpError" alone leaves people guessing whether the repo, token or URL is wrong.
 */
function connectErrorMessage(e: unknown): string {
  const status = githubStatus(e);
  if (status === 401) return "GitHub rejected the token — check GITHUB_TOKEN.";
  if (status === 403)
    return "The token can't manage webhooks. Fine-grained tokens need Webhooks: Read & write; classic tokens need admin:repo_hook.";
  if (status === 404)
    return "Repo not found, or the token can't see it. Check owner/name and the token's repository access.";
  if (status === 422)
    return "GitHub rejected the webhook (422) — the URL may be unreachable or the repo hit its webhook limit.";
  return e instanceof Error ? `${e.name} while creating the webhook` : "Webhook creation failed";
}

async function readGuidelines(
  octokit: Awaited<ReturnType<typeof getOctokit>>,
  owner: string,
  repo: string,
  baseRef: string,
): Promise<string> {
  // Repo rules come from the BASE branch (never head): a PR can't change its own rules.
  return buildRepoRules(octokit, owner, repo, baseRef);
}

// Prompts + voice are loaded once at startup and cached (never send {{...}} to Gemini).
const PROMPTS = loadAllPrompts();

async function runHuntForPr(
  owner: string,
  repo: string,
  prNumber: number,
  expectedHeadSha?: string,
  installationId?: number,
  /** Token of the user who connected this repo; null/undefined = server token. */
  userToken?: string | null,
  /** Pre-generated id for async callers that return it before the hunt finishes. */
  huntId?: string,
  /** GitHub login that requested this hunt through the API/UI (scopes /api/hunts). */
  requestedBy?: string,
  /** Caller already added the per-PR key (async route reserves it before its pre-check). */
  alreadyRunning = false,
): Promise<HuntRecord | null> {
  // Per-PR mutual exclusion: a debounced synchronize hunt and a manual @bot
  // hunt must not run concurrently (duplicate inline comments + double spend).
  const huntKey = `${owner}/${repo}#${prNumber}`;
  if (alreadyRunning) {
    // The async route added the key before awaiting its pre-check.
  } else {
    if (runningHunts.has(huntKey)) return null;
    runningHunts.add(huntKey);
  }
  try {
    return await runHuntForPrInner(
      owner,
      repo,
      prNumber,
      expectedHeadSha,
      installationId,
      userToken,
      huntId,
      requestedBy,
    );
  } finally {
    runningHunts.delete(huntKey);
  }
}

async function runHuntForPrInner(
  owner: string,
  repo: string,
  prNumber: number,
  expectedHeadSha?: string,
  installationId?: number,
  userToken?: string | null,
  huntId?: string,
  requestedBy?: string,
): Promise<HuntRecord | null> {
  // Act as the user who connected this repo when we know them, so the review is
  // attributed to them and constrained by their own permissions. Callers only
  // pass no token when the server token is allowed for this repo (huntAuthFor).
  const octokit = await octokitFor(installationId, userToken);

  // Re-fetch current state; drop closed/draft/stale before spending.
  const pr = await api.getPr(octokit, owner, repo, prNumber);
  if (pr.state !== "open" || pr.draft) return null;
  // Stale event: the head moved since this webhook fired. The newer
  // push has its own (debounced) synchronize event, so skip this one.
  if (expectedHeadSha && expectedHeadSha !== pr.headSha) return null;

  if (!rateLimiter.tryAcquire(`${owner}/${repo}#${prNumber}`)) {
    throw new HuntRateLimitedError("max hunts per PR per hour reached");
  }

  const pending = pendingStatus();
  await api.setCommitStatus(octokit, owner, repo, pr.headSha, {
    context: pending.context,
    state: "pending",
    description: pending.description,
  });

  try {
    // Spend protection: refuse before any model call when the month is over
    // budget. Inside the try so the refusal reaches the PR as a status instead of
    // vanishing into the server log.
    await assertWithinBudget();
    // Who "we" are on GitHub, so our markers can't be spoofed by other commenters.
    const botLogin = await api.authenticatedLogin(
      octokit,
      env.GITHUB_MODE === "app" && !userToken ? `${env.GITHUB_APP_SLUG}[bot]` : undefined,
    );
    return await huntOpenPr(octokit, owner, repo, prNumber, pr, huntId, botLogin, requestedBy);
  } catch (e) {
    // Never leave the PR stuck on "pending". Budget refusals say why; everything
    // else uses the voice-flavored error copy.
    const err =
      e instanceof HuntBudgetError
        ? { context: pendingStatus().context, state: "error" as const, description: e.message.slice(0, 140) }
        : errorStatus();
    await api.setCommitStatus(octokit, owner, repo, pr.headSha, err);
    throw e;
  }
}

/** The client a hunt uses: the connecting user's token, else the server/installation token. */
async function octokitFor(installationId?: number, userToken?: string | null): Promise<Octokit> {
  return userToken ? new Octokit({ auth: userToken }) : getOctokit(installationId);
}

/** Throws HuntBudgetError when month-to-date spend has reached MONTHLY_COST_CAP_USD. */
async function assertWithinBudget(): Promise<void> {
  const capUsd = env.MONTHLY_COST_CAP_USD;
  if (!(capUsd > 0)) return;
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const spend = await hunts.spendSince(monthStart.toISOString());
  if (overCap(spend, capUsd)) throw new HuntBudgetError(capMessage(spend, capUsd), spend, capUsd);
}

/**
 * Post an honest "nothing to hunt" result instead of a fabricated all-clear.
 * No model call, no findings, and a status that says why rather than implying the
 * diff passed review.
 */
async function nothingToHunt(
  octokit: Awaited<ReturnType<typeof getOctokit>>,
  owner: string,
  repo: string,
  prNumber: number,
  pr: Awaited<ReturnType<typeof api.getPr>>,
  skipped: Array<{ path: string; reason: string }>,
  huntId?: string,
  botLogin?: string | null,
  requestedBy?: string,
): Promise<HuntRecord> {
  const byReason = new Map<string, number>();
  for (const s of skipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
  const summary =
    [...byReason.entries()].map(([reason, n]) => `${n} × ${reason}`).join(", ") || "no files changed";

  await api.withRetry(() =>
    api.upsertSeance(
      octokit,
      owner,
      repo,
      prNumber,
      scrubSecrets(
        `## Nothing to hunt\n\nThis PR has **no reviewable files**, so no review was run. ` +
          `Skipped: ${summary}.\n\nIf this looks wrong, check that the changes are not all ` +
          "lockfiles, generated or vendored code, binaries, or pure renames — those are skipped by design.",
      ),
      botLogin,
    ),
  );
  await api.setCommitStatus(octokit, owner, repo, pr.headSha, nothingToHuntStatus());

  const zero = { critical: 0, high: 0, medium: 0, low: 0, nitpick: 0 };
  const record: HuntRecord = {
    id: huntId ?? `h_${Math.random().toString(36).slice(2, 10)}`,
    repo: `${owner}/${repo}`,
    prNumber,
    prTitle: pr.title,
    prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
    hauntingLevel: "clear",
    counts: zero,
    possessionAttempt: false,
    exorcised: 0,
    keptCount: 0,
    topFindings: [],
    finishedAt: new Date().toISOString(),
    ...(requestedBy ? { requestedBy } : {}),
  };
  await hunts.save(record);
  return record;
}

async function huntOpenPr(
  octokit: Awaited<ReturnType<typeof getOctokit>>,
  owner: string,
  repo: string,
  prNumber: number,
  pr: Awaited<ReturnType<typeof api.getPr>>,
  huntId?: string,
  botLogin?: string | null,
  requestedBy?: string,
): Promise<HuntRecord> {
  const files = await api.listFiles(octokit, owner, repo, prNumber);
  const repoRules = await readGuidelines(octokit, owner, repo, pr.baseRef);

  // Only hunted files reach the model: lockfiles, generated, vendored, minified,
  // binary and over-limit files are filtered out here. The
  // pipeline still receives every file so it can list skips in the Graveyard.
  const { kept: huntedFiles, skipped: skippedFiles } = filterFiles(files);

  // Nothing reviewable (lockfile-only, generated, binary, pure rename, >40 files all
  // filtered). Running the model here would burn calls and then post a green
  // "All clear — the hunter searched every changed line" over a PR it never read.
  if (huntedFiles.length === 0) {
    return nothingToHunt(octokit, owner, repo, prNumber, pr, skippedFiles, huntId, botLogin, requestedBy);
  }

  // Input budget (~30k tokens, step 5): the diff gets priority,
  // context is trimmed to whatever is left.
  const fullDiff = annotateDiff(huntedFiles).text;
  const { diffMaxChars, contextMaxChars } = planBudget(fullDiff.length);
  const annotated = annotateDiff(huntedFiles, { maxChars: diffMaxChars }).text;
  const context = trimContext(
    await buildContext(octokit, owner, repo, pr.headSha, huntedFiles),
    contextMaxChars,
  );

  const prompts = PROMPTS;

  // One conversation id for the whole hunt: OpenCode Go requires it and uses it to
  // route and cache across the review/verify/seance passes.
  const sessionId = `bh-${randomUUID()}`;
  // Token usage accumulates across all passes (retries and the repair call included).
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  const addUsage = (u: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }): void => {
    usage.inputTokens += u.inputTokens;
    usage.outputTokens += u.outputTokens;
    if (u.cachedInputTokens) usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + u.cachedInputTokens;
  };
  const deps: HuntDeps = {
    review: ({ system, user }) =>
      generateStructured({
        model: getModel("review", { sessionId }),
        schema: ReviewOutput,
        system,
        prompt: user,
        timeoutMs: env.LLM_TIMEOUT_MS,
        nativeStructuredOutput: supportsNativeStructuredOutput(env.LLM_PROVIDER),
        onUsage: addUsage,
      }),
    verify: ({ system, user }) =>
      generateStructured({
        model: getModel("verify", { sessionId }),
        schema: Verdict,
        system,
        prompt: user,
        timeoutMs: env.LLM_TIMEOUT_MS,
        nativeStructuredOutput: supportsNativeStructuredOutput(env.LLM_PROVIDER),
        onUsage: addUsage,
      }),
    seance: ({ system, user }) =>
      generateStructured({
        model: getModel("fast", { sessionId }),
        schema: SeanceOutput,
        system,
        prompt: user,
        timeoutMs: env.LLM_TIMEOUT_MS,
        nativeStructuredOutput: supportsNativeStructuredOutput(env.LLM_PROVIDER),
        onUsage: addUsage,
      }),
  };
  const modelCfg = resolveModelConfig(env, "review");

  // Linked issues: fetch the GitHub issues named in the PR, and surface any
  // tracker keys (Jira/Linear) as plain text. Untrusted; the prompts delimit it.
  // `other/repo#7` is only fetched when it names THIS repo: fetching #7 here used
  // the wrong issue, and fetching from the named repo could copy a private issue
  // the token can read into a public report.
  const refs = parseIssueRefs(`${pr.title}\n${pr.body}`);
  const thisRepo = `${owner}/${repo}`.toLowerCase();
  const localNumbers = [
    ...refs.github,
    ...refs.crossRepo.filter((r) => r.repo.toLowerCase() === thisRepo).map((r) => r.number),
  ];
  const elsewhere = refs.crossRepo
    .filter((r) => r.repo.toLowerCase() !== thisRepo)
    .map((r) => `${r.repo}#${r.number}`);
  const fetchedIssues: Array<{ ref: string; title: string; body?: string }> = [];
  for (const n of [...new Set(localNumbers)].slice(0, 5)) {
    const issue = await api.getIssue(octokit, owner, repo, n);
    // Issue text is untrusted too: drop hidden comments/invisible characters.
    if (issue) {
      fetchedIssues.push({
        ref: `#${n}`,
        title: sanitizeText(issue.title).clean.trim(),
        body: sanitizeText(issue.body).clean,
      });
    }
  }
  const linkedParts: string[] = [];
  if (fetchedIssues.length > 0) linkedParts.push(formatLinkedIssues(fetchedIssues));
  const textRefs = [...elsewhere, ...refs.keys].slice(0, 10);
  if (textRefs.length > 0) linkedParts.push(`Referenced tickets (not fetched): ${textRefs.join(", ")}`);
  const linkedIssues = linkedParts.length > 0 ? linkedParts.join("\n") : "(none)";

  // Reviewer corrections for this repo: injected as extra review rules.
  const repoLearnings = await hunts.listLearnings(`${owner}/${repo}`, 20);
  const learnings = formatLearnings(repoLearnings);

  const result = await runHunt(
    {
      owner,
      repo,
      prNumber,
      headSha: pr.headSha,
      prTitle: pr.title,
      prBody: pr.body,
      linkedIssues,
      learnings,
      files,
      repoRules,
      context,
      annotatedDiff: annotated,
      prompts,
      maxFindings: env.MAX_FINDINGS,
      confidenceThreshold: env.CONFIDENCE_THRESHOLD,
    },
    deps,
  );

  await api.withRetry(() =>
    api.upsertSeance(
      octokit,
      owner,
      repo,
      prNumber,
      scrubSecrets(
        renderSeance({
          owner,
          repo,
          headSha: pr.headSha,
          summary: result.summary,
          kept: result.kept,
          exorcised: result.exorcised,
          skipped: result.skipped,
          lurking: result.lurking,
          verifierFailed: result.verifierFailed,
          unverifiedCount: result.unverifiedCount ?? 0,
          possessionAttempt: result.possessionAttempt,
          possessionNote: result.notes.find((n) => n.startsWith("POSSESSION:"))?.slice("POSSESSION:".length).trim(),
          counts: result.counts,
          level: result.haunting.level,
          title: result.haunting.title,
          provider: providerDisplayName(env.LLM_PROVIDER),
        }),
      ),
      botLogin,
    ),
  );

  // Inline comments (Step 3): kept findings are all anchored; deduped against
  // both the fingerprint AND the path:line already commented, so a re-worded
  // finding on the same line can't post a second comment on a re-run.
  try {
    const existing = await api.listExistingInline(octokit, owner, repo, prNumber, botLogin);
    const fresh = result.kept.filter((f) => {
      if (existing.fingerprints.has(f.fingerprint)) return false;
      if (f.position && api.hasNearbyComment(existing.positions, f.position.file, f.position.end_line)) {
        return false;
      }
      return true;
    });
    const anchored = fresh.filter((f) => f.position);
    if (anchored.length > 0) {
      await api.postInlineReview(
        octokit,
        owner,
        repo,
        prNumber,
        pr.headSha,
        anchored.map((f) => ({
          path: f.file,
          body: scrubSecrets(renderInline(f)),
          side: "RIGHT" as const,
          line: f.position!.end_line,
          ...(f.position!.start_line < f.position!.end_line
            ? { start_line: f.position!.start_line, start_side: "RIGHT" as const }
            : {}),
        })),
        scrubSecrets(renderReviewBody(anchored.length)),
      );
    }
  } catch (e) {
    console.warn("inline review skipped", {
      repo: `${owner}/${repo}`,
      pr: prNumber,
      error: e instanceof Error ? `${e.name}: ${scrubSecrets(e.message).slice(0, 200)}` : "Error",
    });
  }

  const status = hauntingToStatus(result.haunting.level, result.counts);
  await api.setCommitStatus(octokit, owner, repo, pr.headSha, {
    context: status.context,
    state: status.state,
    description: status.description,
  });

  // Unpriced models are charged at a conservative fallback (not $0), so the
  // monthly cap still trips; LLM_PRICE_*_PER_M sets exact prices.
  const cost = costForCap(usage, modelCfg.provider, modelCfg.model, {
    inputPerM: env.LLM_PRICE_INPUT_PER_M,
    outputPerM: env.LLM_PRICE_OUTPUT_PER_M,
  });

  // Only verifier drops count as "false alarms exorcised" (code-side trims don't).
  const falseAlarms = result.exorcised.filter((e) => e.source !== "trimmed").length;

  const record: HuntRecord = {
    id: huntId ?? `h_${Math.random().toString(36).slice(2, 10)}`,
    repo: `${owner}/${repo}`,
    prNumber,
    prTitle: pr.title,
    prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
    hauntingLevel: result.haunting.level,
    counts: result.counts,
    possessionAttempt: result.possessionAttempt,
    exorcised: falseAlarms,
    keptCount: result.kept.length,
    // Dashboard points at the validated position (resolved), not the raw model line.
    topFindings: result.kept.slice(0, 3).map((f) => ({
      severity: f.adjusted_severity,
      title: f.title,
      file: f.file,
      line: f.position?.start_line ?? f.start_line,
    })),
    finishedAt: new Date().toISOString(),
    ...(usage.inputTokens + usage.outputTokens > 0
      ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } }
      : {}),
    costUsd: cost.usd,
    ...(cost.estimated ? { costEstimated: true } : {}),
    model: modelCfg.model,
    ...(requestedBy ? { requestedBy } : {}),
  };
  await hunts.save(record);

  const n8n: HuntNotifyPayload = {
    event: "hunt.completed",
    hunt_id: record.id,
    repo: record.repo,
    pr_number: prNumber,
    pr_title: pr.title,
    pr_url: record.prUrl,
    haunting_level: result.haunting.level,
    counts: result.counts,
    top_findings: record.topFindings,
    possession_attempt: result.possessionAttempt,
    false_alarms_exorcised: falseAlarms,
    finished_at: record.finishedAt,
  };
  await notifyHunt(n8n);

  return record;
}

// ---------------------------------------------------------------------------
// Webhook routing: enqueue only, respond fast. synchronize debounced.
// ---------------------------------------------------------------------------
webhooks.on(
  [
    "pull_request.opened",
    "pull_request.reopened",
    "pull_request.ready_for_review",
    "pull_request.synchronize",
  ],
  async ({ id, payload }) => {
    const p = payload as PrWebhookPayload;
    if (!rememberDelivery(id)) return;
    if (isSelfEvent(p) || isSkippedAuthor(p)) return;
    const gate = shouldHunt(p);
    if (!gate.ok) return;
    const target = prTarget(p);
    if (!target) return;

    const prKey = `${target.owner}/${target.repo}#${target.prNumber}`;
    const run = () =>
      void queue.add(async () => {
        // Resolve who to act as here (not earlier) so a token refresh inside the
        // queue still applies to this hunt.
        const repoFull = `${target.owner}/${target.repo}`;
        const auth = await huntAuthFor(repoFull);
        if (auth.kind === "skip") {
          console.warn("hunt skipped", { repo: repoFull, pr: target.prNumber, reason: auth.reason });
          return;
        }
        return runHuntForPr(
          target.owner,
          target.repo,
          target.prNumber,
          target.headSha,
          target.installationId,
          auth.kind === "user" ? auth.token : null,
        ).catch((e) => logFailure(repoFull, target.prNumber, e));
      });

    if (p.action === "synchronize") {
      const prev = debounceTimers.get(prKey);
      if (prev) clearTimeout(prev);
      debounceTimers.set(
        prKey,
        setTimeout(() => {
          debounceTimers.delete(prKey);
          run();
        }, HUNT_DEBOUNCE_MS),
      );
    } else {
      run();
    }
  },
);

const SPELLBOOK = `🎃 **Bug Hunter — spellbook**

- \`@${env.BOT_HANDLE} hunt\` (or \`review\`) — hunt this PR now
- \`@${env.BOT_HANDLE} seance\` (or \`summary\`) — re-run the hunt and rebuild the Séance Report (a full hunt, same cost as \`hunt\`)
- \`@${env.BOT_HANDLE} spellbook\` (or \`help\`) — this list

Every hunt runs an AI review + a skeptical verifier pass, detects possession attempts, and posts the 🔮 Séance Report.`;

/** Voice-flavored acknowledgements for learnings (kept short; posted as replies). */
const LEARNING_HELP = `🕯️ **Teach me.** Reply on a review comment with:

- \`@${env.BOT_HANDLE} wrong: <why>\` — stop flagging that (remembered for this repo)
- \`@${env.BOT_HANDLE} learn <rule>\` — add a review rule
- \`@${env.BOT_HANDLE} learnings\` — list what I remember
- \`@${env.BOT_HANDLE} forget <id>\` — drop one`;

/**
 * Persist or manage a reviewer correction found in a comment body.
 * Returns true when the comment was a learning command (and was handled).
 * Callers resolve the comment target (issue comment vs review thread reply).
 */
async function handleLearningCommand(opts: {
  body: string;
  owner: string;
  repo: string;
  trusted: boolean;
  commentUrl?: string;
  reply: (text: string) => Promise<unknown>;
}): Promise<boolean> {
  const cmd = parseLearningCommand(opts.body, env.BOT_HANDLE);
  if (cmd.kind === "none") return false;

  if (!opts.trusted) {
    const key = `${opts.owner}/${opts.repo}`.toLowerCase();
    if (Date.now() - (learningRefusalCooldown.get(key) ?? 0) >= COMMAND_COOLDOWN_MS) {
      learningRefusalCooldown.set(key, Date.now());
      if (learningRefusalCooldown.size > 1000) learningRefusalCooldown.clear();
      await opts.reply("🕯️ Only repo collaborators can teach me lessons.").catch(() => {});
    }
    return true;
  }

  const repoKey = `${opts.owner}/${opts.repo}`.toLowerCase();

  if (cmd.kind === "list") {
    const list = await hunts.listLearnings(repoKey, 10);
    if (list.length === 0) {
      await opts.reply(`🕯️ Nothing remembered for \`${repoKey}\` yet.\n\n${LEARNING_HELP}`).catch(() => {});
      return true;
    }
    const lines = list.map((l) => `- \`${l.id}\` — ${l.text}`).join("\n");
    await opts
      .reply(`🧾 **Learnings for this repo**\n\n${lines}\n\nRemove one with \`@${env.BOT_HANDLE} forget <id>\`.`)
      .catch(() => {});
    return true;
  }

  if (cmd.kind === "forget") {
    const ok = await hunts.deleteLearning(repoKey, cmd.id);
    await opts
      .reply(ok ? `🗑️ Forgotten \`${cmd.id}\`.` : `❔ No learning \`${cmd.id}\` on this repo.`)
      .catch(() => {});
    return true;
  }

  const learning: Learning = {
    id: `l_${randomUUID().replace(/-/g, "").slice(0, 8)}`,
    repo: repoKey,
    text: cmd.text.slice(0, MAX_LEARNING_CHARS),
    source: "reply",
    ...(opts.commentUrl ? { sourceUrl: opts.commentUrl } : {}),
    createdAt: new Date().toISOString(),
  };
  await hunts.saveLearning(learning);
  await opts
    .reply(`🕯️ Noted — I'll remember that for \`${repoKey}\`.\n\n> ${learning.text}\n\nUndo with \`@${env.BOT_HANDLE} forget ${learning.id}\`.`)
    .catch(() => {});
  return true;
}

// Commands (Step 4): issue_comment on a PR mentioning the bot. The handler only
// filters and enqueues; the work runs on commentQueue, off the webhook request.
webhooks.on("issue_comment.created", async ({ id, payload }) => {
  const p = payload as PrWebhookPayload;
  if (!rememberDelivery(id)) return;
  if (isSelfEvent(p)) return;
  if (!p.issue?.pull_request) return; // only PR comments
  const body = p.comment?.body ?? "";
  if (parseCommand(body, env.BOT_HANDLE).kind === "none") return;
  void commentQueue.add(() =>
    handleIssueComment(p).catch((e) => {
      seenDeliveries.delete(id); // let a manual redelivery run again
      logFailure(p.repository?.full_name ?? "?", p.issue?.number ?? 0, e);
    }),
  );
});

// Per-PR cooldown for help replies (anyone can mention the bot).
const helpCooldown = new Map<string, number>();
// Per-repo cooldown for "only collaborators can teach me" refusals: an outsider
// could otherwise make the bot post unlimited comments from the operator account.
const learningRefusalCooldown = new Map<string, number>();

async function handleIssueComment(p: PrWebhookPayload): Promise<void> {
  const body = p.comment?.body ?? "";
  const cmd = parseCommand(body, env.BOT_HANDLE);
  const full = p.repository?.full_name;
  if (!full || !p.issue) return;
  const [owner, repo] = full.split("/");
  if (!owner || !repo) return;
  const pr = p.issue.number;
  const installationId = p.installation?.id;
  const trusted = isTrustedCommander(p);

  const auth = await huntAuthFor(full);
  if (auth.kind === "skip") {
    console.warn("comment ignored", { repo: full, pr, reason: auth.reason });
    return;
  }
  const userToken = auth.kind === "user" ? auth.token : null;
  const octokit = await octokitFor(installationId, userToken);

  // Reviewer corrections: teach/forget/list before the hunt commands.
  const handled = await handleLearningCommand({
    body,
    owner,
    repo,
    trusted,
    ...(p.comment?.html_url ? { commentUrl: p.comment.html_url } : {}),
    reply: (text) => api.replyComment(octokit, owner, repo, pr, text),
  });
  if (handled) return;

  if (cmd.kind === "hunt" || cmd.kind === "seance") {
    // Spend protection: only collaborators+ can trigger hunts, max one per PR
    // per cooldown window.
    if (!trusted) return;
    const key = `${owner}/${repo}#${pr}`;
    if (Date.now() - (commandCooldown.get(key) ?? 0) < COMMAND_COOLDOWN_MS) return;
    commandCooldown.set(key, Date.now());
    if (commandCooldown.size > 1000) commandCooldown.clear();
    if (p.comment?.id) await api.addReaction(octokit, owner, repo, p.comment.id, "eyes");
    void queue.add(() =>
      runHuntForPr(owner, repo, pr, undefined, installationId, userToken).catch((e) =>
        logFailure(`${owner}/${repo}`, pr, e),
      ),
    );
    return;
  }

  // spellbook, or an unknown command from a collaborator: one help reply per PR
  // per cooldown. Unknown commands from outsiders get nothing (anyone can type
  // @bughunter, and every reply is a comment the operator's account posts).
  if (cmd.kind === "unknown" && !trusted) return;
  const helpKey = `${owner}/${repo}#${pr}`;
  if (Date.now() - (helpCooldown.get(helpKey) ?? 0) < COMMAND_COOLDOWN_MS) return;
  helpCooldown.set(helpKey, Date.now());
  if (helpCooldown.size > 1000) helpCooldown.clear();
  await api.replyComment(octokit, owner, repo, pr, SPELLBOOK).catch(() => {});
}

// Reviewer corrections can also arrive as replies on an inline review comment
// (the natural place to say "wrong: that's validated upstream").
webhooks.on("pull_request_review_comment.created", async ({ id, payload }) => {
  const p = payload as PrWebhookPayload;
  if (!rememberDelivery(id)) return;
  if (isSelfEvent(p)) return;
  if (parseLearningCommand(p.comment?.body ?? "", env.BOT_HANDLE).kind === "none") return;
  void commentQueue.add(() =>
    handleReviewCommentReply(p).catch((e) => {
      seenDeliveries.delete(id);
      logFailure(p.repository?.full_name ?? "?", p.pull_request?.number ?? 0, e);
    }),
  );
});

async function handleReviewCommentReply(p: PrWebhookPayload): Promise<void> {
  const full = p.repository?.full_name;
  const pr = p.pull_request?.number;
  const commentId = p.comment?.id;
  if (!full || typeof pr !== "number" || typeof commentId !== "number") return;
  const [owner, repo] = full.split("/");
  if (!owner || !repo) return;

  const auth = await huntAuthFor(full);
  if (auth.kind === "skip") {
    console.warn("comment ignored", { repo: full, pr, reason: auth.reason });
    return;
  }
  const octokit = await octokitFor(p.installation?.id, auth.kind === "user" ? auth.token : null);
  await handleLearningCommand({
    body: p.comment?.body ?? "",
    owner,
    repo,
    trusted: isTrustedCommander(p),
    ...(p.comment?.html_url ? { commentUrl: p.comment.html_url } : {}),
    reply: (text) => api.replyToReviewComment(octokit, owner, repo, pr, commentId, text),
  });
}

// GitHub App install lifecycle (Step 4): track which repos are connected.
// These only update the in-memory set — they do not start hunts.
type InstallPayload = {
  action: string;
  installation?: { id: number; account?: { login: string } | null } | null;
  repositories?: Array<{ full_name: string }>;
  repositories_added?: Array<{ full_name: string }>;
  repositories_removed?: Array<{ full_name: string }>;
};

webhooks.on("installation", async ({ id, payload }) => {
  const p = payload as InstallPayload;
  if (!rememberDelivery(id)) return;
  const account = p.installation?.account?.login;
  if (p.action === "created") {
    for (const r of p.repositories ?? []) await addRepo(r.full_name);
    console.log("app installed", { account, repos: (p.repositories ?? []).length });
  } else if (p.action === "deleted") {
    // Stored names are lowercase; compare lowercase (an org like "Acme" was never
    // cleaned up) and AWAIT each removal (an un-awaited rejection kills Node 22).
    for (const r of p.repositories ?? []) await removeRepo(r.full_name);
    if (account) {
      const prefix = `${account.toLowerCase()}/`;
      for (const repo of await listRepos()) {
        if (repo.toLowerCase().startsWith(prefix)) await removeRepo(repo);
      }
    }
    console.log("app uninstalled", { account });
  }
});

webhooks.on("installation_repositories", async ({ id, payload }) => {
  const p = payload as InstallPayload;
  if (!rememberDelivery(id)) return;
  for (const r of p.repositories_added ?? []) await addRepo(r.full_name);
  for (const r of p.repositories_removed ?? []) await removeRepo(r.full_name);
  console.log("app repositories changed", {
    action: p.action,
    added: (p.repositories_added ?? []).length,
    removed: (p.repositories_removed ?? []).length,
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const repoUrl = env.LANDING_REPO_URL || "https://github.com/dk3yyyy/bug-hunter";

// "Connect a repo": in App mode this is the GitHub App install page; otherwise
// it's the hosted app's /connect (APP_URL) or this origin's /connect. The rule
// lives in connectUrlFor() so PAT/App/static deployments can't drift apart.
const connectUrl = connectUrlFor({
  mode: env.GITHUB_MODE,
  appSlug: env.GITHUB_APP_SLUG,
  appUrl: env.APP_URL,
});
app.get("/", (c) => c.html(renderLanding({ connectUrl, repoUrl })));

// --- "Connect with GitHub" login flow ---------------------------------------
// Step 1: bounce to GitHub with a CSRF state stored in a short-lived cookie.
app.get("/auth/github", (c) => {
  if (!oauthEnabled()) {
    return c.text(
      "GitHub login is not configured on this server. Set GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET.",
      503,
    );
  }
  const redirectUri = redirectUriFor();
  if (!redirectUri.startsWith("http")) {
    return c.text(
      "GitHub login needs a public URL. Set PUBLIC_URL (or GITHUB_OAUTH_REDIRECT_URI) so the callback can be built.",
      503,
    );
  }
  const state = randomBytes(16).toString("hex");
  setCookie(c, STATE_COOKIE, state, { ...cookieOptions(), maxAge: 600 });
  return c.redirect(
    buildAuthorizeUrl({ clientId: env.GITHUB_OAUTH_CLIENT_ID.trim(), redirectUri, state }),
  );
});

// Step 2: validate state, swap the code for a token, seal a session cookie.
app.get("/auth/github/callback", async (c) => {
  if (!oauthEnabled()) return c.redirect("/connect?login=disabled");

  const expected = getCookie(c, STATE_COOKIE) ?? "";
  const given = c.req.query("state") ?? "";
  deleteCookie(c, STATE_COOKIE, { path: "/" });
  if (!expected || !given || expected !== given) return c.redirect("/connect?login=state");

  if (c.req.query("error")) return c.redirect("/connect?login=cancelled");
  const code = c.req.query("code") ?? "";
  if (!code) return c.redirect("/connect?login=code");

  const result = await exchangeCode(
    {
      clientId: env.GITHUB_OAUTH_CLIENT_ID.trim(),
      clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET.trim(),
      redirectUri: redirectUriFor(),
    },
    code,
  );
  if (!result.ok) {
    console.error("github login failed:", result.reason);
    return c.redirect("/connect?login=exchange");
  }

  const user = await fetchUser(result.accessToken);
  if (!user) return c.redirect("/connect?login=user");

  if (!loginAllowed(user.login)) {
    const closed = allowedLogins().size === 0;
    return c.redirect(`/connect?login=${closed ? "closed" : "denied"}`);
  }

  setCookie(
    c,
    SESSION_COOKIE,
    sealSession(
      {
        login: user.login.toLowerCase(),
        token: result.accessToken,
        exp: Date.now() + SESSION_TTL_MS,
        ...(user.name ? { name: user.name } : {}),
        ...(user.avatar ? { avatar: user.avatar } : {}),
        // OAuth Apps created since Aug 2026 default to 8-hour access tokens plus a
        // 6-month refresh token; record both so the session can renew itself.
        ...(result.expiresIn ? { expiresAt: Date.now() + result.expiresIn * 1000 } : {}),
        ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
      },
      sessionKey(),
    ),
    { ...cookieOptions(), maxAge: Math.floor(SESSION_TTL_MS / 1000) },
  );
  return c.redirect("/connect?login=ok");
});

app.get("/logout", (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect("/connect?login=out");
});

/** Small JSON probe so the page script can tell whether it has a session. */
app.get("/api/me", (c) => {
  const session = currentSession(c);
  if (!session) return c.json({ logged_in: false, oauth: oauthEnabled() }, 401);
  return c.json({
    logged_in: true,
    login: session.login,
    ...(session.name ? { name: session.name } : {}),
    ...(session.avatar ? { avatar: session.avatar } : {}),
    scopes: [...OAUTH_SCOPES].join(" "),
  });
});

app.get("/connect", (c) => {
  const session = currentSession(c);
  return c.html(
    renderConnect({
      publicUrl: env.PUBLIC_URL,
      botHandle: env.BOT_HANDLE,
      mode: env.GITHUB_MODE,
      installUrl: env.GITHUB_MODE === "app" ? installUrl(env.GITHUB_APP_SLUG) : undefined,
      oauthEnabled: oauthEnabled(),
      session: session ? { login: session.login, name: session.name, avatar: session.avatar } : null,
      loginNotice: LOGIN_NOTICES[c.req.query("login") ?? ""] ?? "",
    }),
  );
});

// One-click install redirect (Step 4): app mode → GitHub install page, pat → /connect.
app.get("/summon", (c) => {
  if (env.GITHUB_MODE === "app") return c.redirect(installUrl(env.GITHUB_APP_SLUG));
  return c.redirect("/connect");
});

app.get("/health", async (c) => {
  // `repos` = how many repos have a remembered user (persisted when DATABASE_URL is set).
  const repos = await repoConnectionCount();
  return c.json({ ok: true, queued: queue.size, repos });
});

app.post("/webhooks/github", async (c) => {
  const raw = await c.req.text();
  const id = c.req.header("x-github-delivery") ?? "";
  const name = c.req.header("x-github-event") ?? "";
  const signature = c.req.header("x-hub-signature-256") ?? "";

  // Verify first, separately: a handler error used to come back as
  // "401 bad signature", which looks like a secret mismatch in GitHub's UI.
  let valid = false;
  try {
    valid = signature.length > 0 && (await webhooks.verify(raw, signature));
  } catch {
    valid = false;
  }
  if (!valid) return c.text("bad signature", 401);

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return c.text("bad payload", 400);
  }
  try {
    await webhooks.receive({ id, name, payload } as never);
    return c.text("ok");
  } catch (e) {
    seenDeliveries.delete(id); // a redelivery from GitHub should run again
    console.error("webhook handler failed", {
      event: name,
      delivery: id,
      error: e instanceof Error ? scrubSecrets(e.message).slice(0, 200) : "Error",
    });
    return c.text("handler error", 500);
  }
});

// Manual trigger: POST /api/hunt
//   { "pr_url": "https://github.com/o/r/pull/N" } or { "owner", "repo", "pr" }
app.post("/api/hunt", async (c) => {
  if (!isAuthorized(c)) {
    return c.json(
      {
        error: oauthEnabled()
          ? "Sign in with GitHub first, then hunt."
          : "unauthorized — send the X-BugHunter-Secret header",
        login_url: oauthEnabled() ? "/auth/github" : null,
        hint: oauthEnabled()
          ? "The button uses your GitHub session; sign in once and it works."
          : undefined,
      },
      401,
    );
  }
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "bad body" }, 400);

  let owner = "";
  let repo = "";
  let prNumber = 0;
  if (typeof body.pr_url === "string") {
    const m = body.pr_url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!m) return c.json({ error: "could not parse pr_url" }, 400);
    [, owner, repo] = m;
    prNumber = Number(m[3]);
  } else if (typeof body.owner === "string" && typeof body.repo === "string" && typeof body.pr === "number") {
    owner = body.owner;
    repo = body.repo;
    prNumber = body.pr;
  } else {
    return c.json({ error: "need { pr_url } or { owner, repo, pr }" }, 400);
  }

  // App mode has no PAT. Webhooks carry installation.id, but this manual trigger
  // has no payload to read it from — resolve it from the repo (otherwise every
  // manual hunt 500s with "requires an installation id").
  let installationId: number | undefined;
  if (env.GITHUB_MODE === "app") {
    try {
      installationId = await installationIdForRepo(owner, repo);
    } catch {
      return c.json(
        {
          error:
            `Bug Hunter's GitHub App isn't installed on ${owner}/${repo}, ` +
            "or GITHUB_APP_ID / GITHUB_PRIVATE_KEY_PATH is wrong. Install the app first.",
        },
        400,
      );
    }
  }

  // A signed-in user hunts as themselves; scripts with the shared secret use the
  // server token as before. In App mode the installation token is used, so a
  // signed-in non-operator must have write access to the repo on GitHub — being
  // able to sign in must not mean "can make the bot review any installed repo".
  const session = currentSession(c);
  const operator = isOperator(c);
  if (env.GITHUB_MODE === "app" && !operator && !(await callerCanAccessRepo(c, `${owner}/${repo}`, "write"))) {
    return c.json({ error: `You need write access to ${owner}/${repo} to hunt it.`, code: "FORBIDDEN" }, 403);
  }
  const userToken =
    env.GITHUB_MODE === "pat" && session && !authSecret(c) ? await tokenForSession(c, session) : null;
  const requestedBy = session?.login;
  const key = `${owner}/${repo}#${prNumber}`;

  // Async mode: return a handle immediately and run in the background, so a slow
  // hunt (3 LLM calls, ~2 min) can't be cut off by a proxy/platform timeout.
  if (body.async === true) {
    if (runningHunts.has(key)) {
      return c.json(
        {
          error: `A hunt is already running for ${key}. Wait for it to finish — the result is posted on the PR.`,
          code: "HUNT_IN_PROGRESS",
        },
        409,
      );
    }
    // Reserve the key before any await: otherwise two concurrent requests both
    // pass the pre-check, both get 202, and the second ends as a 500 instead of
    // an immediate 409.
    runningHunts.add(key);
    let handedOff = false;
    const release = (): void => {
      if (!handedOff) {
        handedOff = true;
        runningHunts.delete(key);
      }
    };
    try {
      // Cheap pre-check so a closed/draft/invisible PR fails now, not after polling.
      try {
        const pre = await api.getPr(await octokitFor(installationId, userToken), owner, repo, prNumber);
        if (pre.state !== "open" || pre.draft) {
          release();
          return c.json({ error: `Could not hunt ${key}: the PR is closed or a draft.`, code: "PR_NOT_HUNTABLE" }, 404);
        }
      } catch (e) {
        const status = githubStatus(e);
        if (status === 404 || status === 403 || status === 401) {
          release();
          return c.json(
            {
              error: `Could not hunt ${key}: ${env.GITHUB_MODE === "app" ? "the GitHub App is not installed on it" : "the token cannot see it"}.`,
              code: "PR_NOT_HUNTABLE",
            },
            404,
          );
        }
        // Anything else: let the hunt itself report it.
      }
      const huntId = `h_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      rememberAsync(huntId, { status: "running", repo: `${owner}/${repo}`, requestedBy });
      handedOff = true;
      void runHuntForPr(owner, repo, prNumber, undefined, installationId, userToken, huntId, requestedBy, true)
        .then((record) => {
          if (record) asyncHunts.delete(huntId);
          else
            rememberAsync(huntId, {
              status: "failed",
              repo: `${owner}/${repo}`,
              requestedBy,
              error: runningHunts.has(key)
                ? `A hunt is already running for ${key}.`
                : `Could not hunt ${key}: the PR is closed, a draft, or not visible.`,
              code: runningHunts.has(key) ? "HUNT_IN_PROGRESS" : "PR_NOT_HUNTABLE",
            });
        })
        .catch((e) => {
          logFailure(`${owner}/${repo}`, prNumber, e);
          const d = asyncFailure(e);
          rememberAsync(huntId, { status: "failed", repo: `${owner}/${repo}`, requestedBy, ...d });
        });
      return c.json(
        { id: huntId, status: "running", repo: `${owner}/${repo}`, prNumber },
        202,
      );
    } catch (e) {
      release();
      throw e;
    }
  }

  try {
    const record = await runHuntForPr(
      owner,
      repo,
      prNumber,
      undefined,
      installationId,
      userToken,
      undefined,
      requestedBy,
    );
    if (!record) {
      // runHuntForPr returns null for two very different reasons. Telling someone
      // their PR is "closed, draft, not found, OR already running" is unactionable;
      // say which one it is.
      if (runningHunts.has(key)) {
        return c.json(
          {
            error: `A hunt is already running for ${key}. Wait for it to finish — the result is posted on the PR.`,
            code: "HUNT_IN_PROGRESS",
          },
          409,
        );
      }
      return c.json(
        {
          error: `Could not hunt ${key}: the PR is closed, is a draft, or ${env.GITHUB_MODE === "app" ? "the GitHub App is not installed on it" : "the token cannot see it"}.`,
          code: "PR_NOT_HUNTABLE",
        },
        404,
      );
    }
    return c.json(record);
  } catch (e) {
    const d = asyncFailure(e);
    if (d.code !== "BUDGET_REACHED" && d.code !== "RATE_LIMITED") logFailure(`${owner}/${repo}`, prNumber, e);
    return c.json(d, d.httpStatus as 402 | 429 | 500);
  }
});

// --- Async hunt state ---------------------------------------------------------
// A background hunt that fails never produces a HuntRecord, so the /connect page
// used to poll for minutes and then say "timed out". Its outcome is kept here.
type AsyncState = {
  status: "running" | "failed";
  repo: string;
  requestedBy?: string;
  error?: string;
  code?: string;
  hint?: string;
  spendUsd?: number;
  capUsd?: number;
};
const asyncHunts = new Map<string, AsyncState>();

function rememberAsync(id: string, state: AsyncState): void {
  asyncHunts.set(id, state);
  while (asyncHunts.size > 500) {
    const oldest = asyncHunts.keys().next().value;
    if (oldest === undefined) break;
    asyncHunts.delete(oldest);
  }
}

/** One mapping from a hunt exception to the API's error body (sync and async). */
function asyncFailure(e: unknown): {
  error: string;
  code: string;
  hint?: string;
  spendUsd?: number;
  capUsd?: number;
  httpStatus: number;
} {
  if (e instanceof HuntBudgetError) {
    return {
      error: e.message,
      code: "BUDGET_REACHED",
      spendUsd: Number(e.spendUsd.toFixed(4)),
      capUsd: e.capUsd,
      httpStatus: 402,
    };
  }
  if (e instanceof HuntRateLimitedError) {
    return { error: "Rate limited: max 10 hunts per PR per hour.", code: "RATE_LIMITED", httpStatus: 429 };
  }
  // Return the actual, scrubbed cause. "{"error":"Error"}" told the user nothing
  // and hid things like "Insufficient account funds" from the model provider.
  const detail = huntErrorDetail(e);
  return { error: detail.message, code: detail.code, hint: detail.hint, httpStatus: 500 };
}

// Auto-connect (Option B): create a webhook on a repo using the PAT.
app.post("/api/connect", async (c) => {
  if (!isAuthorized(c)) {
    // Tell the page how to fix it: sign in, rather than "unauthorized" and a shrug.
    return c.json(
      {
        error: oauthEnabled()
          ? "Sign in with GitHub first, then connect the repo."
          : "unauthorized — send the X-BugHunter-Secret header",
        login_url: oauthEnabled() ? "/auth/github" : null,
      },
      401,
    );
  }

  // Prefer the signed-in user's token: GitHub itself then decides whether they may
  // manage hooks on this repo, so being logged in never becomes a privilege
  // escalation over whatever the server-wide PAT happens to reach. Secret-based
  // callers (scripts, n8n) keep using the server PAT as before.
  const session = currentSession(c);

  // App mode connects repos by installation. GitHub Apps cannot create repo
  // webhooks with an installation token, so send people to the install page.
  if (env.GITHUB_MODE === "app") {
    return c.json(
      {
        error: "GITHUB_MODE=app connects repos through GitHub's install page — no webhook needed.",
        install_url: installUrl(env.GITHUB_APP_SLUG),
      },
      400,
    );
  }

  const body = await c.req.json().catch(() => null);
  const full = typeof body?.repo === "string" ? body.repo.trim() : "";
  const [owner, repo] = full.split("/");
  if (!owner || !repo) return c.json({ error: "need { repo: 'owner/name' }" }, 400);

  // PUBLIC_URL is the documented setting; `public_url` lets a tunnel/deployed
  // user connect without editing .env and restarting. GitHub must be able to
  // reach it, so localhost/private addresses are rejected with a clear reason.
  const given = typeof body?.public_url === "string" ? body.public_url : "";
  const base = given.trim() || env.PUBLIC_URL;
  if (!base) {
    return c.json(
      {
        error:
          "PUBLIC_URL not set — pass public_url (e.g. your ngrok/smee URL) or set PUBLIC_URL in .env",
      },
      400,
    );
  }
  const target = webhookUrlFor(base);
  if (!target.ok) return c.json({ error: target.reason }, 400);

  const webhookUrl = target.url;
  try {
    const connectSession = currentSession(c);
    const connectToken =
      env.GITHUB_MODE === "pat" && connectSession
        ? await tokenForSession(c, connectSession)
        : null;
    const hook = await api.ensureRepoWebhook(
      connectToken ? new Octokit({ auth: connectToken }) : await getOctokit(),
      owner,
      repo,
      webhookUrl,
      env.GITHUB_WEBHOOK_SECRET,
    );
    // Remember who authorised this repo so its hunts run as them, not as the
    // operator. Lost on restart (in-memory), which falls back to the server token.
    if (connectSession && connectToken) {
      await rememberRepoConnection(
        full,
        {
          login: connectSession.login,
          token: connectToken,
          ...(connectSession.expiresAt ? { expiresAt: connectSession.expiresAt } : {}),
          ...(connectSession.refreshToken ? { refreshToken: connectSession.refreshToken } : {}),
        },
        sessionKey(),
      );
    }
    return c.json({
      ok: true,
      repo: full,
      webhook_id: hook.id,
      webhook_url: webhookUrl,
      created: hook.created,
    });
  } catch (e) {
    const status = githubStatus(e);
    return c.json(
      { error: connectErrorMessage(e) },
      status === 403 ? 403 : status === 404 ? 404 : 502,
    );
  }
});

/**
 * Keep only items whose repo the caller may see. Operators see everything; a
 * signed-in non-operator sees repos their GitHub token can read, plus anything
 * they requested themselves. Every signed-in user used to see every hunt.
 */
async function visibleTo<T>(
  c: Context,
  items: T[],
  repoOf: (item: T) => string,
  requestedByOf: (item: T) => string | undefined = () => undefined,
): Promise<T[]> {
  if (isOperator(c)) return items;
  const session = currentSession(c);
  if (!session) return [];
  const repos = [...new Set(items.map((i) => repoOf(i).toLowerCase()))];
  const allowed = new Set<string>();
  await Promise.all(
    repos.map(async (r) => {
      if (await callerCanAccessRepo(c, r, "read")) allowed.add(r);
    }),
  );
  return items.filter(
    (i) => allowed.has(repoOf(i).toLowerCase()) || requestedByOf(i) === session.login,
  );
}

app.get("/api/hunts", async (c) => {
  if (!isAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
  return c.json(await visibleTo(c, await hunts.list(50), (r) => r.repo, (r) => r.requestedBy));
});
app.get("/api/hunts/:id", async (c) => {
  if (!isAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
  const id = c.req.param("id");
  const rec = await hunts.get(id);
  if (rec) {
    const [visible] = await visibleTo(c, [rec], (r) => r.repo, (r) => r.requestedBy);
    return visible ? c.json(visible) : c.json({ error: "not found" }, 404);
  }
  // A background (async) hunt that is still running or has failed.
  const state = asyncHunts.get(id);
  if (state) {
    const [visible] = await visibleTo(c, [state], (s) => s.repo, (s) => s.requestedBy);
    if (!visible) return c.json({ error: "not found" }, 404);
    if (state.status === "running") return c.json({ id, status: "running" }, 202);
    return c.json(
      {
        id,
        status: "failed",
        error: state.error ?? "The hunt failed.",
        code: state.code ?? "HUNT_FAILED",
        ...(state.hint ? { hint: state.hint } : {}),
        ...(state.spendUsd !== undefined ? { spendUsd: state.spendUsd, capUsd: state.capUsd } : {}),
      },
      500,
    );
  }
  return c.json({ error: "not found" }, 404);
});

// First-party analytics: a cookie-less page-view counter. No IP, no user agent,
// no cookie id is stored — just the path and a timestamp.
const CORS_ANALYTICS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

/** Paths worth counting. Anything else is bucketed, so the table can't be filled with junk paths. */
const TRACKED_PATHS = new Set(["/", "/connect", "/dashboard", "/privacy", "/summoned"]);

/** Map a reported path onto TRACKED_PATHS ("/" for a site root such as a Pages sub-path). */
export function analyticsPath(raw: string): string {
  let path: string;
  try {
    path = new URL(raw, "https://example.invalid").pathname;
  } catch {
    return "/";
  }
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  if (TRACKED_PATHS.has(trimmed)) return trimmed;
  // A landing served from a sub-path (GitHub Pages: /<repo>/ or /<repo>/index.html).
  if (/^\/[^/]+\/(index\.html)?$/.test(path) || /^\/index\.html$/.test(path)) return "/";
  return "/other";
}

/** Server-wide ceiling on recorded page views (the endpoint is public and CORS-open). */
const PAGEVIEW_LIMIT_PER_MIN = 300;
let pageviewWindow = { start: 0, count: 0 };

function pageviewAllowed(now = Date.now()): boolean {
  if (now - pageviewWindow.start >= 60_000) pageviewWindow = { start: now, count: 0 };
  pageviewWindow.count += 1;
  return pageviewWindow.count <= PAGEVIEW_LIMIT_PER_MIN;
}

app.options("/api/analytics/collect", (c) => c.body(null, 204, CORS_ANALYTICS));
app.post("/api/analytics/collect", async (c) => {
  if (env.ANALYTICS_ENABLED === "false") return c.body(null, 204, CORS_ANALYTICS);
  const ua = c.req.header("user-agent") ?? "";
  // Ignore bots, link previews and command-line clients; keep the counter human.
  if (!ua || /bot|crawler|spider|preview|fetch|curl|wget|headless|vitest/i.test(ua)) {
    return c.body(null, 204, CORS_ANALYTICS);
  }
  const text = await c.req.text().catch(() => "");
  let raw = "";
  try {
    const parsed = JSON.parse(text) as { path?: unknown };
    if (typeof parsed.path === "string") raw = parsed.path;
  } catch {
    // sendBeacon may deliver text/plain; fall back to the referer.
  }
  if (!raw) raw = c.req.header("referer") ?? "/";
  if (!pageviewAllowed()) return c.body(null, 204, CORS_ANALYTICS);
  await hunts.recordPageview(analyticsPath(raw)).catch(() => undefined);
  return c.body(null, 204, CORS_ANALYTICS);
});

app.get("/api/analytics/summary", async (c) => {
  if (!isOperator(c)) return c.json({ error: "unauthorized" }, 401);
  const days = Math.min(90, Math.max(1, Number(c.req.query("days") ?? 7) || 7));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  return c.json({ days, ...(await hunts.pageviewSummary(since)) });
});

// Reviewer corrections ("learnings"), scoped per repo.
// Reading needs read access to the repo on GitHub, deleting needs write access
// (operators may do both everywhere).
app.get("/api/learnings", async (c) => {
  if (!isAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
  const repo = (c.req.query("repo") ?? "").trim().toLowerCase();
  if (!repo) return c.json({ error: "need ?repo=owner/repo" }, 400);
  if (!(await callerCanAccessRepo(c, repo, "read"))) return c.json({ error: "not found" }, 404);
  return c.json(await hunts.listLearnings(repo, 50));
});
app.delete("/api/learnings/:id", async (c) => {
  if (!isAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
  const repo = (c.req.query("repo") ?? "").trim().toLowerCase();
  if (!repo) return c.json({ error: "need ?repo=owner/repo" }, 400);
  if (!(await callerCanAccessRepo(c, repo, "write"))) {
    return c.json({ error: `You need write access to ${repo} to delete its learnings.` }, 403);
  }
  return c.json({ ok: await hunts.deleteLearning(repo, c.req.param("id")) });
});

/**
 * Private pages list repo names, PR titles, learnings and spend, so they need a
 * signed-in user or the shared secret unless PUBLIC_DASHBOARD=true. Secret-only
 * deployments get an HTTP Basic prompt (password = N8N_SHARED_SECRET).
 */
function privatePageDenied(c: Context, what: string): Response | null {
  if (envFlag(env.PUBLIC_DASHBOARD) || isAuthorized(c)) return null;
  const headers: Record<string, string> = oauthEnabled()
    ? {}
    : { "www-authenticate": 'Basic realm="Bug Hunter", charset="UTF-8"' };
  return c.html(renderSignIn({ oauthEnabled: oauthEnabled(), what }), 401, headers);
}

// Results dashboard (Postgres when DATABASE_URL is set, else in-memory).
app.get("/dashboard", async (c) => {
  const denied = privatePageDenied(c, "dashboard");
  if (denied) return denied;
  // PUBLIC_DASHBOARD shows everything by the operator's choice; otherwise a
  // signed-in non-operator only sees their own repos and no server-wide numbers.
  const scoped = !envFlag(env.PUBLIC_DASHBOARD) && !isOperator(c);
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const monthSpendUsd = await hunts.spendSince(monthStart.toISOString());
  const trafficSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const allHunts = await hunts.list(50);
  const allLearnings = await hunts.recentLearnings(20);
  return c.html(
    renderDashboard(
      scoped ? await visibleTo(c, allHunts, (r) => r.repo, (r) => r.requestedBy) : allHunts,
      scoped ? await visibleTo(c, allLearnings, (l) => l.repo) : allLearnings,
      { monthSpendUsd: scoped ? 0 : monthSpendUsd, capUsd: env.MONTHLY_COST_CAP_USD },
      scoped ? { total: 0, top: [] } : await hunts.pageviewSummary(trafficSince),
      { scoped },
    ),
  );
});
// GitHub redirects here after an App install. The installation id is fine to
// echo; the list of connected repos is only shown to an operator.
app.get("/summoned", async (c) => {
  const canSeeRepos = envFlag(env.PUBLIC_DASHBOARD) || isOperator(c);
  return c.html(renderSummoned(canSeeRepos ? await listRepos() : null, c.req.query("installation_id")));
});

// Static social/PWA assets (served from docs/ so Pages and the server share them).
const ASSET_TYPES: Record<string, string> = {
  "/og.png": "image/png",
  "/favicon.svg": "image/svg+xml",
  "/favicon-32.png": "image/png",
  "/apple-touch-icon.png": "image/png",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
  "/site.webmanifest": "application/manifest+json",
};
for (const [path, type] of Object.entries(ASSET_TYPES)) {
  app.get(path, (c) => {
    try {
      const body = readAsset(new URL(`../docs${path}`, import.meta.url));
      return c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=86400" });
    } catch {
      return c.notFound();
    }
  });
}

app.get("/privacy", (c) => c.html(renderPrivacy()));

app.get("/robots.txt", (c) => {
  const origin = (env.PUBLIC_URL || env.APP_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
  return c.text(`User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`, 200, {
    "content-type": "text/plain; charset=utf-8",
  });
});

app.get("/sitemap.xml", (c) => {
  const origin = (env.PUBLIC_URL || env.APP_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
  const urls = ["/", "/connect", "/privacy"];
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
    .map((u) => `  <url>\n    <loc>${origin}${u}</loc>\n  </url>`)
    .join("\n")}\n</urlset>\n`;
  return c.body(body, 200, { "content-type": "application/xml; charset=utf-8" });
});

// 404: HTML for pages, JSON for API clients.
app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
  return c.html(renderNotFound(), 404);
});

// Only start the server when this file is run directly (not when imported by tests).
import { fileURLToPath } from "node:url";
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  for (const w of bootWarnings(env)) console.warn(`⚠️  ${w}`);
  serve({ fetch: app.fetch, port: env.PORT }, (info) => {
    console.log(`🎃 Bug Hunter listening on http://localhost:${info.port}`);
  });
}
