// Real local integration test: boots the Hono app in-process (no network) and
// exercises the landing, /connect, and the guarded API endpoints.
// This is what "test locally before pushing" looks like.
import { beforeAll, describe, expect, it } from "vitest";

// env.ts validates + exits at import time, so set env BEFORE importing the app.
process.env.PORT = "3999";
process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-key";
process.env.GITHUB_WEBHOOK_SECRET = "test-webhook-secret-0123";
process.env.GITHUB_TOKEN = "test-token";
process.env.N8N_SHARED_SECRET = "this-is-a-long-secret-123";
process.env.LANDING_REPO_URL = "https://github.com/dk3yyyy/bug-hunter";

type HonoApp = { request: (input: string | URL, init?: RequestInit) => Response | Promise<Response> };

let app: HonoApp;

beforeAll(async () => {
  app = (await import("../src/server")).app;
});

describe("server (in-process)", () => {
  it("serves the landing with 'Connect a repo' pointing at /connect (not GitHub)", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Connect a repo");
    expect(html).toContain('href="/connect"');
    // "View the repo" still points at GitHub.
    expect(html).toContain('href="https://github.com/dk3yyyy/bug-hunter"');
  });

  it("serves the /connect page with the hunt form", async () => {
    const res = await app.request("/connect");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="hunt-btn"');
    expect(html).toContain('id="pr_url"');
    expect(html).toContain('id="secret"');
    expect(html).toContain("Star on GitHub");
  });

  it("always shows the connect-a-repo form, even without PUBLIC_URL", async () => {
    const res = await app.request("/connect");
    const html = await res.text();
    expect(html).toContain('id="repo"');
    expect(html).toContain('id="public_url"');
    expect(html).toContain('id="connect-btn"');
  });

  it("health endpoint responds", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("serves the privacy policy", async () => {
    const res = await app.request("/privacy");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Privacy,");
    expect(html).toContain("What is stored");
    expect(html).toContain("first-party");
  });

  it("serves robots.txt and sitemap.xml", async () => {
    const robots = await app.request("/robots.txt");
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("Sitemap:");

    const sitemap = await app.request("/sitemap.xml");
    expect(sitemap.status).toBe(200);
    const xml = await sitemap.text();
    expect(xml).toContain("<urlset");
    expect(xml).toContain("/privacy");
  });

  it("serves favicon and social-card assets", async () => {
    const svg = await app.request("/favicon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toContain("image/svg");
    expect(await svg.text()).toContain("<svg");

    const og = await app.request("/og.png");
    expect(og.status).toBe(200);
    expect(og.headers.get("content-type")).toBe("image/png");
  });

  it("counts a page view and ignores bots", async () => {
    const secret = "this-is-a-long-secret-123";
    await app.request("/api/analytics/collect", {
      method: "POST",
      headers: { "user-agent": "Googlebot/2.1" },
      body: JSON.stringify({ path: "/bot" }),
    });
    const before = (await (
      await app.request("/api/analytics/summary", { headers: { "X-BugHunter-Secret": secret } })
    ).json()) as { total: number };

    const res = await app.request("/api/analytics/collect", {
      method: "POST",
      headers: { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605.1" },
      body: JSON.stringify({ path: "/connect" }),
    });
    expect(res.status).toBe(204);

    const after = (await (
      await app.request("/api/analytics/summary", { headers: { "X-BugHunter-Secret": secret } })
    ).json()) as { days: number; total: number; top: Array<{ path: string; count: number }> };
    expect(after.days).toBe(7);
    expect(after.total).toBe(before.total + 1);
    expect(after.top[0]?.path).toBe("/connect");

    const denied = await app.request("/api/analytics/summary");
    expect(denied.status).toBe(401);
  });

  it("gives each page a title and description", async () => {
    const connect = await (await app.request("/connect")).text();
    const dashboard = await (
      await app.request("/dashboard", { headers: { "X-BugHunter-Secret": "this-is-a-long-secret-123" } })
    ).text();
    expect(connect).toContain("<title>Bug Hunter — Connect a repo</title>");
    expect(connect).toContain('name="description"');
    expect(dashboard).toContain("<title>Bug Hunter — Dashboard</title>");
    expect(dashboard).toContain("LLM spend");
  });

  it("serves a styled 404 for pages and JSON for /api", async () => {
    const page = await app.request("/definitely-not-a-page");
    expect(page.status).toBe(404);
    const html = await page.text();
    expect(html).toContain("This page is a");
    expect(html).toContain('href="/connect"');

    const api = await app.request("/api/definitely-not-a-route");
    expect(api.status).toBe(404);
    expect(((await api.json()) as { error: string }).error).toBe("not found");
  });

  it("rejects /api/hunt without the shared secret (401)", async () => {
    const res = await app.request("/api/hunt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pr_url: "https://github.com/a/b/pull/1" }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects /api/hunt with a malformed body (400, no network)", async () => {
    const res = await app.request("/api/hunt", {
      method: "POST",
      headers: { "content-type": "application/json", "X-BugHunter-Secret": "this-is-a-long-secret-123" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("explains /api/connect needs PUBLIC_URL (400, no network)", async () => {
    const res = await app.request("/api/connect", {
      method: "POST",
      headers: { "content-type": "application/json", "X-BugHunter-Secret": "this-is-a-long-secret-123" },
      body: JSON.stringify({ repo: "a/b" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("PUBLIC_URL");
  });

  it("rejects a localhost public_url before calling GitHub (400, no network)", async () => {
    const res = await app.request("/api/connect", {
      method: "POST",
      headers: { "content-type": "application/json", "X-BugHunter-Secret": "this-is-a-long-secret-123" },
      body: JSON.stringify({ repo: "a/b", public_url: "http://localhost:3000" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("localhost");
  });

  it("keeps the dashboard private without credentials", async () => {
    const res = await app.request("/dashboard");
    expect(res.status).toBe(401);
    // Secret-only deployments: the browser gets a Basic prompt.
    expect(res.headers.get("www-authenticate")).toContain("Basic");
    const html = await res.text();
    expect(html).toContain("Sign in");
    expect(html).not.toContain("Recent hunts");
  });

  it("serves the dashboard with the shared secret (header or Basic auth)", async () => {
    const viaHeader = await app.request("/dashboard", {
      headers: { "X-BugHunter-Secret": "this-is-a-long-secret-123" },
    });
    expect(viaHeader.status).toBe(200);
    const basic = Buffer.from("anyone:this-is-a-long-secret-123").toString("base64");
    const viaBasic = await app.request("/dashboard", { headers: { authorization: `Basic ${basic}` } });
    expect(viaBasic.status).toBe(200);
    const wrong = Buffer.from("anyone:nope").toString("base64");
    expect((await app.request("/dashboard", { headers: { authorization: `Basic ${wrong}` } })).status).toBe(401);
  });

  it("does not list connected repos on /summoned to anonymous visitors", async () => {
    const html = await (await app.request("/summoned?installation_id=42")).text();
    expect(html).toContain("42");
    expect(html).toContain("Sign in to see which repositories are connected");
  });

  it("buckets unknown analytics paths instead of storing them", async () => {
    const secret = "this-is-a-long-secret-123";
    await app.request("/api/analytics/collect", {
      method: "POST",
      headers: { "user-agent": "Mozilla/5.0 (X11) Firefox/140" },
      body: JSON.stringify({ path: "/spam-" + "x".repeat(50) }),
    });
    const summary = (await (
      await app.request("/api/analytics/summary", { headers: { "X-BugHunter-Secret": secret } })
    ).json()) as { top: Array<{ path: string }> };
    expect(summary.top.some((t) => t.path.startsWith("/spam-"))).toBe(false);
    expect(summary.top.some((t) => t.path === "/other")).toBe(true);
  });
});
