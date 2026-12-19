// Environment configuration, zod-validated at boot.
// Never log or print any value; only names appear in error messages.

import { z } from "zod";

/**
 * Values that have shipped in docs or .env.example. A secret anyone can read in
 * this repo is not a secret: refuse to boot with one rather than run with a
 * publicly known shared secret, webhook secret or session key.
 */
export const KNOWN_PLACEHOLDER_SECRETS: ReadonlySet<string> = new Set([
  "change-me",
  "change-me-too",
  "changeme",
  "replace-me",
  "replace-me-with-a-random-secret-min-16-chars",
  "your-secret-here",
  "secret",
  // Shipped as the example in docs/QUICKSTART.md.
  "any-random-string",
]);

const MIN_SECRET_CHARS = 16;

function blankToUndefined(v: unknown): unknown {
  return typeof v === "string" && v.trim() === "" ? undefined : v;
}

/** True for "true"/"1"/"yes"/"on" (any case). Env flags are strings. */
export function envFlag(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return /^(true|1|yes|on)$/i.test(value.trim());
}

// Node 22+: load .env if present. Ignore if unavailable (env already set).
const nodeProc = process as unknown as { loadEnvFile?: (p?: string) => void };
try {
  nodeProc.loadEnvFile?.();
} catch {
  // .env missing is fine.
}

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  GITHUB_MODE: z.enum(["pat", "app"]).default("pat"),
  GITHUB_WEBHOOK_SECRET: z.string().min(1, "GITHUB_WEBHOOK_SECRET is required"),
  GITHUB_TOKEN: z.string().default(""),
  GITHUB_APP_ID: z.string().default(""),
  GITHUB_APP_SLUG: z.string().default(""),
  // PEM file on disk. Used when GITHUB_PRIVATE_KEY is empty (local dev / Docker
  // volume). Hosts that only expose env vars (Render, Railway, Fly secrets) set
  // GITHUB_PRIVATE_KEY instead, since they cannot mount a file.
  GITHUB_PRIVATE_KEY_PATH: z.string().default("./private-key.pem"),
  // Inline PEM content (takes precedence over GITHUB_PRIVATE_KEY_PATH). Literal
  // "\n" sequences are normalised at use, so a single-line env var works too.
  GITHUB_PRIVATE_KEY: z.string().default(""),
  // Public base URL of this server (e.g. https://bug-hunter.example.com), as
  // reachable from GitHub. Used by the auto-connect endpoint to register repo
  // webhooks. Empty = the /connect form asks for a tunnel/deployment URL.
  PUBLIC_URL: z.string().default(""),
  // GitHub repo URL for the landing page "View the repo" buttons. Empty = keep "#".
  LANDING_REPO_URL: z.string().default(""),
  // Public URL of a hosted app. When set, the landing "Connect a repo" button
  // links to <APP_URL>/connect (same rule as the GitHub Pages build). Empty =
  // this server's own /connect.
  APP_URL: z.string().default(""),
  // "Connect with GitHub" OAuth App. Both empty = the login button is hidden and
  // the shared-secret path keeps working exactly as before, so existing
  // deployments and the test suite boot unchanged.
  GITHUB_OAUTH_CLIENT_ID: z.string().default(""),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().default(""),
  // Optional explicit callback override. Empty = derive from PUBLIC_URL/APP_URL,
  // which is what a Render deploy wants (one less thing to misconfigure).
  GITHUB_OAUTH_REDIRECT_URI: z.string().default(""),
  // Key for sealing the session cookie. Empty = derived from N8N_SHARED_SECRET so
  // a deployment that only sets that still gets working logins.
  SESSION_SECRET: z.string().default(""),
  // Comma-separated GitHub logins allowed to sign in. Empty = anyone GitHub
  // authenticates, whose own token then limits what they can actually touch.
  ALLOWED_GITHUB_LOGINS: z.string().default(""),
  // An empty allowlist used to mean "any GitHub account may sign in and spend this
  // server's model key". It now means "nobody" unless this is explicitly true.
  ALLOW_ANY_GITHUB_LOGIN: z.string().default("false"),
  // Repos (owner/name or owner/*) that may be hunted with the SERVER token when no
  // user has connected them. Empty = only repos owned by the GITHUB_TOKEN's own
  // account. Third-party repos never fall back to the operator's token.
  OPERATOR_REPOS: z.string().default(""),
  // /dashboard and /summoned list repo names, PR titles, learnings and spend. They
  // require sign-in (or the shared secret) unless this is explicitly true.
  PUBLIC_DASHBOARD: z.string().default("false"),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().default(""),
  GEMINI_MODEL_REVIEW: z.string().default("gemini-flash-latest"),
  GEMINI_MODEL_FAST: z.string().default("gemini-flash-latest"),
  // Multi-provider (BYO model). google (default) uses the Gemini key above;
  // everything else uses LLM_API_KEY (+ LLM_BASE_URL for openai-compatible).
  LLM_PROVIDER: z
    .enum(["google", "openai", "anthropic", "opencode", "deepseek", "openrouter", "ollama", "openai-compatible"])
    .default("google"),
  LLM_API_KEY: z.string().default(""),
  LLM_BASE_URL: z.string().default(""),
  LLM_MODEL_REVIEW: z.string().default(""),
  LLM_MODEL_FAST: z.string().default(""),
  // Hard timeout for a single model call (ms). A hung provider must not hold a
  // queue slot forever.
  LLM_TIMEOUT_MS: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(5_000).max(900_000).default(120_000),
  ),
  // Optional USD-per-1M-token prices for models the built-in table does not know.
  // Without them an unpriced model is costed at a conservative fallback so the
  // monthly cap still works.
  // An empty value means "not set" (Number("") is 0, which would make every
  // model free and silently disable the cap).
  LLM_PRICE_INPUT_PER_M: z.preprocess(blankToUndefined, z.coerce.number().min(0).optional()),
  LLM_PRICE_OUTPUT_PER_M: z.preprocess(blankToUndefined, z.coerce.number().min(0).optional()),
  // Postgres connection string for hunt history. Empty = in-memory (dev/test).
  DATABASE_URL: z.string().default(""),
  N8N_HUNT_WEBHOOK_URL: z.string().default(""),
  N8N_SHARED_SECRET: z.string().default("change-me-too"),
  MAX_FINDINGS: z.coerce.number().int().positive().default(12),
  CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  // Month-to-date LLM spend cap in USD. 0 = unlimited (the default).
  MONTHLY_COST_CAP_USD: z.coerce.number().min(0).default(0),
  // Run deterministic linters (gitleaks/semgrep/eslint) where a checkout exists.
  LINT_ENABLED: z.string().default(""),
  // First-party, cookie-less page-view counter. "false" disables collection.
  ANALYTICS_ENABLED: z.string().default("true"),
  BOT_HANDLE: z.string().default("bughunter"),
}).superRefine((v, ctx) => {
  const secretIssue = (name: string, value: string, label: string): void => {
    // Trimmed length, matching what the server actually uses as the key/secret:
    // "a" + 15 spaces is one character, not sixteen.
    const trimmed = value.trim();
    if (KNOWN_PLACEHOLDER_SECRETS.has(trimmed.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [name],
        message: `${label} still has a documented placeholder value — set a random secret (min ${MIN_SECRET_CHARS} chars)`,
      });
    } else if (trimmed.length < MIN_SECRET_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [name],
        message: `${label} must be at least ${MIN_SECRET_CHARS} characters`,
      });
    }
  };
  secretIssue("N8N_SHARED_SECRET", v.N8N_SHARED_SECRET, "N8N_SHARED_SECRET");
  secretIssue("GITHUB_WEBHOOK_SECRET", v.GITHUB_WEBHOOK_SECRET, "GITHUB_WEBHOOK_SECRET");

  const oauthOn = Boolean(v.GITHUB_OAUTH_CLIENT_ID.trim() && v.GITHUB_OAUTH_CLIENT_SECRET.trim());
  if (oauthOn) {
    // The session cookie carries a GitHub token. Its key must be its own secret,
    // not something derived from the shared API secret.
    if (!v.SESSION_SECRET.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SESSION_SECRET"],
        message: "SESSION_SECRET is required when GitHub login (GITHUB_OAUTH_CLIENT_ID/SECRET) is enabled",
      });
    } else {
      secretIssue("SESSION_SECRET", v.SESSION_SECRET, "SESSION_SECRET");
    }
  } else if (v.SESSION_SECRET.trim()) {
    secretIssue("SESSION_SECRET", v.SESSION_SECRET, "SESSION_SECRET");
  }

  if (v.GITHUB_MODE === "pat" && !v.GITHUB_TOKEN) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["GITHUB_TOKEN"],
      message: "GITHUB_TOKEN is required when GITHUB_MODE=pat",
    });
  }
  if (v.GITHUB_MODE === "app" && (!v.GITHUB_APP_ID || !v.GITHUB_APP_SLUG)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["GITHUB_APP_ID"],
      message: "GITHUB_APP_ID and GITHUB_APP_SLUG are required when GITHUB_MODE=app",
    });
  }
  // Ollama runs locally and needs no key (models.ts and the CLI default it).
  if (v.LLM_PROVIDER !== "google" && v.LLM_PROVIDER !== "ollama" && !v.LLM_API_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["LLM_API_KEY"],
      message: `LLM_API_KEY is required when LLM_PROVIDER=${v.LLM_PROVIDER}`,
    });
  }
  if (v.LLM_PROVIDER === "google" && !v.GOOGLE_GENERATIVE_AI_API_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      message: "GOOGLE_GENERATIVE_AI_API_KEY is required when LLM_PROVIDER=google",
    });
  }
  if (v.LLM_PROVIDER !== "google" && !v.LLM_MODEL_REVIEW) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["LLM_MODEL_REVIEW"],
      message: `LLM_MODEL_REVIEW is required when LLM_PROVIDER=${v.LLM_PROVIDER}`,
    });
  }
  if (v.LLM_PROVIDER === "openai-compatible" && !v.LLM_BASE_URL) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["LLM_BASE_URL"],
      message: "LLM_BASE_URL is required when LLM_PROVIDER=openai-compatible",
    });
  }
});

export type Env = z.infer<typeof schema>;

/**
 * The public origin the hosting platform assigns to this service. Render sets
 * RENDER_EXTERNAL_URL, Railway sets RAILWAY_PUBLIC_DOMAIN (a bare host, no
 * scheme). Used only when PUBLIC_URL is empty, so a first deploy works without
 * someone hand-copying the URL — the missing PUBLIC_URL was what made
 * POST /api/connect return 400 on a fresh instance.
 */
function platformPublicUrl(): string {
  const render = process.env.RENDER_EXTERNAL_URL?.trim();
  if (render) return render.replace(/\/+$/, "");
  const railway = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  if (railway) {
    const withScheme = railway.startsWith("http") ? railway : `https://${railway}`;
    return withScheme.replace(/\/+$/, "");
  }
  return "";
}

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  // Names only, never values.
  const names = parsed.error.issues.map((i) => `${i.path.join(".")} (${i.message})`);
  console.error("Bug Hunter cannot start. Environment problem(s):\n- " + names.join("\n- "));
  process.exit(1);
}

const data = parsed.data;
if (!data.PUBLIC_URL.trim()) {
  const derived = platformPublicUrl();
  if (derived) data.PUBLIC_URL = derived;
}

export const env: Env = data;

/**
 * Configuration that boots but is risky. Printed once at startup (names only,
 * never values) so an operator sees it in the platform logs.
 */
export function bootWarnings(e: Env): string[] {
  const warnings: string[] = [];
  const oauthOn = Boolean(e.GITHUB_OAUTH_CLIENT_ID.trim() && e.GITHUB_OAUTH_CLIENT_SECRET.trim());
  if (oauthOn && envFlag(e.ALLOW_ANY_GITHUB_LOGIN) && e.MONTHLY_COST_CAP_USD <= 0) {
    warnings.push(
      "ALLOW_ANY_GITHUB_LOGIN=true with no MONTHLY_COST_CAP_USD: any GitHub account can connect repos and spend this server's model key without limit.",
    );
  }
  if (oauthOn && !envFlag(e.ALLOW_ANY_GITHUB_LOGIN) && !e.ALLOWED_GITHUB_LOGINS.trim()) {
    warnings.push(
      "GitHub login is configured but ALLOWED_GITHUB_LOGINS is empty, so nobody can sign in. Set ALLOWED_GITHUB_LOGINS (or ALLOW_ANY_GITHUB_LOGIN=true).",
    );
  }
  if (e.MONTHLY_COST_CAP_USD > 0 && !e.DATABASE_URL.trim()) {
    warnings.push(
      "MONTHLY_COST_CAP_USD is set but DATABASE_URL is not: month-to-date spend is kept in memory and resets on every restart.",
    );
  }
  if (envFlag(e.PUBLIC_DASHBOARD)) {
    warnings.push(
      "PUBLIC_DASHBOARD=true: /dashboard and /summoned show repo names, PR titles and learnings to anyone.",
    );
  }
  return warnings;
}
