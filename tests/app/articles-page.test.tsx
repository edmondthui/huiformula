import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cloneElement, isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import type { OwnedSite } from "@/lib/dashboard/owned-site";
import { articleTopics, gscConnections, runs, shopifyPlanRemainders, sites } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  site: null as unknown,
  credential: null as unknown,
  db: null as unknown,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  useRouter: () => ({ refresh: () => {} }),
}));
// A visible marker, so tests can tell whether the page keeps refreshing itself.
vi.mock("@/components/site/auto-refresh", () => ({ AutoRefresh: () => <span data-testid="auto-refresh" /> }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
// The real queries run against a fresh PGlite database per test.
vi.mock("@/lib/db/client", () => ({
  db: new Proxy({}, {
    get: (_t, k) => {
      const v = Reflect.get(state.db as object, k);
      return typeof v === "function" ? v.bind(state.db) : v;
    },
  }),
}));
vi.mock("@/lib/billing/entitlement", () => ({
  getPaidState: async (_db: unknown, u: { email: string }) => ({ paid: u.email === "beta@example.com", inactive: false }),
}));
vi.mock("@/lib/billing/plan-destination", () => ({ signedInPlanDestination: async () => ({ route: "stripe", href: "/pricing" }) }));
vi.mock("@/lib/dashboard/owned-site", () => ({ getOwnedSite: async () => state.site }));
vi.mock("@/lib/ai/credentials", () => ({
  getCredentialSummary: async () => state.credential,
  getActiveKey: async () => (state.credential ? { source: "own", writerModel: null, cap: null, ...(state.credential as object) } : null),
}));
const actions = vi.hoisted(() => ({
  acceptTopic: vi.fn(async () => {}), rejectTopic: vi.fn(async () => {}), restoreTopic: vi.fn(async () => {}),
  changeIntent: vi.fn(async () => {}), changeIntentForm: vi.fn(async () => {}), addTopic: vi.fn(async () => {}), suggestMore: vi.fn(async () => {}),
  writeArticleAction: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/articles/actions", () => actions);
vi.mock("@/app/(app)/sites/[siteId]/articles/[articleId]/actions", () => ({ discard: vi.fn() }));

import ArticlesPage from "@/app/(app)/sites/[siteId]/articles/page";
import { LOCKED_COPY } from "@/components/site/locked-tab";

let db: Db;
let siteId: string;

/** Renders async server components (awaiting them) down to client and host elements. */
async function resolveTree(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolveTree));
  if (!isValidElement(node)) return node;
  const { type, props } = node as { type: unknown; props: { children?: ReactNode } };
  if (typeof type === "function" && type.constructor.name === "AsyncFunction") {
    return resolveTree(await (type as (p: unknown) => Promise<ReactNode>)(props));
  }
  if (props.children === undefined) return node;
  return cloneElement(node, undefined, await resolveTree(props.children));
}
const page = async (query: Record<string, string> = {}) => {
  const el = ArticlesPage({ params: Promise.resolve({ siteId }), searchParams: Promise.resolve(query) } as never);
  return render(<>{await resolveTree(el)}</>);
};

async function topic(title: string, over: Partial<typeof articleTopics.$inferInsert> = {}) {
  await db.insert(articleTopics).values({
    siteId, title, targetQuery: `${title} query`, queryKey: title.toLowerCase(), intent: "informational", reason: "", source: "ai", ...over,
  });
}
const titles = () => screen.queryAllByRole("listitem").map((li) => li.querySelector("h4")?.textContent);

beforeEach(async () => {
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  db = await createTestDb();
  state.db = db;
  const [s] = await db.insert(sites).values({ accountId: "u1", url: "https://example.com/", domain: "example.com" }).returning();
  siteId = s.id;
  const owned: OwnedSite = { id: s.id, domain: "example.com", url: "https://example.com/", timezone: "UTC", dailyHour: 5, dailyEnabled: false, pausedAt: null };
  state.site = owned;
  state.user = { id: "u1", email: "beta@example.com", emailVerified: true };
  state.credential = { provider: "anthropic", model: "m" };
});

describe("Articles page", () => {
  it("a non-paid owner sees the locked copy", async () => {
    state.user = { id: "u1", email: "me@example.com", emailVerified: true };
    await page();
    expect(screen.getByText(LOCKED_COPY)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("lists suggested before accepted and hides rejected by default", async () => {
    await topic("Accepted guide", { status: "accepted", createdAt: new Date("2026-12-14T05:00:00Z") });
    await topic("Suggested guide", { createdAt: new Date("2026-12-14T01:00:00Z") });
    await topic("Rejected guide", { status: "rejected" });
    await page();
    expect(titles()).toEqual(["Suggested guide", "Accepted guide"]);
    expect(screen.queryByText("Rejected guide")).toBeNull();
    expect(screen.getByRole("link", { name: "Rejected (1)" }).getAttribute("href")).toBe(`/sites/${siteId}/articles?status=rejected`);
    cleanup();
    await page({ status: "rejected" });
    expect(titles()).toEqual(["Rejected guide"]);
  });

  it("filters by intent from the query string", async () => {
    await topic("Guide", { intent: "informational" });
    await topic("Best grinders", { intent: "commercial" });
    await page({ intent: "commercial" });
    expect(titles()).toEqual(["Best grinders"]);
    expect(screen.getByRole("link", { name: "Commercial" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "All intents" }).getAttribute("href")).toBe(`/sites/${siteId}/articles`);
    cleanup();
    await page({ intent: "<script>" });
    expect(titles().sort()).toEqual(["Best grinders", "Guide"]);
  });

  it("shows the Search Console nudge only when GSC is not connected", async () => {
    const nudge = "Connect Search Console for topics based on what people already search to find you.";
    await page();
    expect(screen.getByRole("link", { name: nudge }).getAttribute("href")).toBe(`/sites/${siteId}/settings`);
    cleanup();
    await db.insert(gscConnections).values({ siteId, accountId: "u1", googleEmail: "a@b.c", refreshTokenEnc: "x", status: "active" });
    await page();
    expect(screen.queryByText(nudge)).toBeNull();
  });

  it("shows the no-key message when the account has no key", async () => {
    state.credential = null;
    await page();
    const link = screen.getByRole("link", { name: "Add your AI key in Settings to get topic suggestions." });
    expect(link.getAttribute("href")).toBe("/account/ai");
    expect(screen.queryByText("No topics yet.")).toBeNull();
  });

  it("empty with a key: No topics yet and a Suggest topics button; header actions", async () => {
    await page();
    expect(screen.getByText("No topics yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Suggest topics" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Suggest more topics" })).toBeTruthy();
    // "+ Add topic" sits in the header row with "Suggest more topics".
    const add = screen.getByText("+ Add topic");
    expect(add.tagName).toBe("SUMMARY");
    expect(add.closest("details")!.parentElement).toBe(screen.getByRole("button", { name: "Suggest more topics" }).closest("form")!.parentElement);
    expect(screen.getByLabelText("Title")).toBeTruthy();
    expect(screen.getByLabelText("Target search query")).toBeTruthy();
    expect(screen.getByLabelText("Intent")).toBeTruthy();
  });

  it("the add form keeps the filters as hidden inputs", async () => {
    await page({ intent: "commercial", status: "accepted" });
    const form = screen.getByLabelText("Title").closest("form")!;
    expect((form.querySelector('input[name="filterIntent"]') as HTMLInputElement).value).toBe("commercial");
    expect((form.querySelector('input[name="filterStatus"]') as HTMLInputElement).value).toBe("accepted");
  });

  describe("paging", () => {
    const many = (n: number, over: Partial<typeof articleTopics.$inferInsert> = {}) =>
      db.insert(articleTopics).values(
        Array.from({ length: n }, (_, i) => ({ siteId, title: `T${i}`, targetQuery: `t${i}`, queryKey: `t${i}`, intent: "commercial" as const, source: "ai" as const, ...over })),
      );
    const more = () => screen.queryByRole("link", { name: "Show more topics" });

    it("no Show more link when everything fits", async () => {
      await many(100);
      await page();
      expect(titles()).toHaveLength(100);
      expect(more()).toBeNull();
    });

    it("shows 100 and a Show more link to the next 100, keeping filters", async () => {
      await many(101, { status: "accepted" });
      await page({ intent: "commercial", status: "accepted" });
      expect(titles()).toHaveLength(100);
      expect(more()!.getAttribute("href")).toBe(`/sites/${siteId}/articles?intent=commercial&status=accepted&limit=200`);
      expect(screen.getByRole("link", { name: "Accepted (101)" })).toBeTruthy();
      cleanup();
      await page({ intent: "commercial", status: "accepted", limit: "200" });
      expect(titles()).toHaveLength(101);
      expect(more()).toBeNull();
    });

    it("at the cap with more left, shows a note instead of the link", async () => {
      await many(1001);
      await page({ limit: "1000" });
      expect(titles()).toHaveLength(1000);
      expect(more()).toBeNull();
      expect(screen.getByText("Showing the first 1000 topics. Use the filters to narrow the list.")).toBeTruthy();
    });

    it("binds the current limit into the row actions, Suggest and the add form", async () => {
      await many(250);
      await page({ status: "suggested", limit: "300" });
      const first = screen.getAllByRole("button", { name: /^Accept "/ })[0];
      fireEvent.click(first);
      await waitFor(() => expect(actions.acceptTopic).toHaveBeenCalled());
      expect((actions.acceptTopic.mock.calls[0] as unknown[])[2]).toEqual({ status: "suggested", limit: 300 });
      fireEvent.click(screen.getByRole("button", { name: "Suggest more topics" }));
      await waitFor(() => expect(actions.suggestMore).toHaveBeenCalled());
      expect((actions.suggestMore.mock.calls[0] as unknown[])[1]).toEqual({ status: "suggested", limit: 300 });
      const form = screen.getByLabelText("Title").closest("form")!;
      expect((form.querySelector('input[name="filterLimit"]') as HTMLInputElement).value).toBe("300");
    });
  });

  it("without a key, q=no_key is not shown again (the persistent notice covers it)", async () => {
    state.credential = null;
    await topic("Something");
    await page({ q: "no_key" });
    expect(screen.getAllByText("Add your AI key in Settings to get topic suggestions.")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the in-progress block while a topics run is running", async () => {
    await db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "running", startedAt: new Date() });
    await page();
    const block = screen.getByRole("status");
    expect(block.textContent).toContain("Suggesting topics…");
    expect(block.textContent).toContain("This usually takes under a minute. New topics appear here when it finishes.");
    expect(screen.queryByText("No topics yet.")).toBeNull();
    expect((screen.getByRole("button", { name: "Suggest more topics" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the in-progress block while a topics run waits in the queue (not started yet)", async () => {
    await db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "succeeded", startedAt: new Date(Date.now() - 3600_000) });
    await db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "queued", enqueuedAt: new Date() });
    await page();
    expect(screen.getByRole("status").textContent).toContain("Suggesting topics…");
    expect((screen.getByRole("button", { name: "Suggest more topics" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("at the article limit an account billed through Shopify gets the upgrade link to the picker, others the Billing line", async () => {
    await page({ q: "article_cap" });
    expect(screen.getByText(/or upgrade your plan in Billing\./)).toBeTruthy();
    cleanup();
    await db.insert(shopifyPlanRemainders).values({ accountId: state.user!.id, shopDomain: "store.myshopify.com", plan: "pro", interval: "month", endsAt: new Date(Date.now() + 86_400_000) });
    await page({ q: "article_cap" });
    expect(screen.getByRole("link", { name: "Upgrade your plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.getByRole("alert").textContent).toBe("You've reached this month's article limit for this site. It resets at the start of next month. Upgrade your plan");
  });

  describe("right after Suggest (q=suggesting&since), before the run row exists", () => {
    const suggestButtons = () => screen.getAllByRole("button", { name: /^Suggest/ }) as HTMLButtonElement[];

    it("shows the in-progress block with AutoRefresh and disables Suggest", async () => {
      await page({ q: "suggesting", since: String(Date.now()) });
      expect(screen.getByText("Suggesting topics…")).toBeTruthy();
      expect(screen.getByTestId("auto-refresh")).toBeTruthy();
      expect(suggestButtons().map((b) => b.textContent)).toEqual(["Suggest more topics"]);
      expect(suggestButtons()[0].disabled).toBe(true);
      expect(screen.queryByText("No topics yet.")).toBeNull();
    });

    it("hides an older failed run's error while the new one is handed off", async () => {
      const since = Date.now();
      await db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "failed", error: "Topic suggestions didn't finish. Try again.", startedAt: new Date(since - 60_000) });
      await page({ q: "suggesting", since: String(since) });
      expect(screen.getByText("Suggesting topics…")).toBeTruthy();
      expect(screen.queryByText("Topic suggestions didn't finish. Try again.")).toBeNull();
    });

    it("renders normally once a topics run started after since has finished", async () => {
      const since = Date.now();
      await db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "succeeded", startedAt: new Date(since + 2_000) });
      await topic("Fresh topic");
      await page({ q: "suggesting", since: String(since) });
      expect(screen.queryByText("Suggesting topics…")).toBeNull();
      expect(screen.queryByTestId("auto-refresh")).toBeNull();
      expect(screen.getByText("Fresh topic")).toBeTruthy();
      expect(suggestButtons()[0].disabled).toBe(false);
    });

    it.each([
      ["stale", String(Date.now() - 11 * 60_000)],
      ["garbage", "soon"],
      ["far future", String(Date.now() + 5 * 60_000)],
    ])("a %s since renders normally", async (_label, since) => {
      await page({ q: "suggesting", since });
      expect(screen.queryByText("Suggesting topics…")).toBeNull();
      expect(screen.queryByTestId("auto-refresh")).toBeNull();
      expect(screen.getByText("No topics yet.")).toBeTruthy();
    });
  });

  it("a failed latest run shows its error", async () => {
    await db.insert(runs).values({ siteId, type: "topics", mode: "paid", tokenBudget: 1, status: "failed", error: "Topic suggestions didn't finish. Try again.", startedAt: new Date() });
    await page();
    expect(screen.getByRole("alert").textContent).toBe("Topic suggestions didn't finish. Try again.");
  });

  it.each([
    ["suggesting", "Suggesting topics now.", false],
    ["running", "Topics are already being suggested.", false],
    ["limit", "You can ask for new topics 3 times a day. Try again tomorrow.", true],
    ["paused", "This site is paused, so HUI isn't suggesting topics for it.", true],
    ["not_started", "That didn't start. Try again.", true],
    ["added", "Topic added.", false],
    ["promoted", "That topic already existed. It's now accepted with your changes.", false],
    ["promoted_improve", "A page on your site already covers this search. HUI saved it as an improvement to that page.", false],
    ["page_taken", "Another suggestion already improves this page.", true],
    ["invalid", "Give the topic a title and a search query.", true],
    ["too_long", "Keep the title under 120 characters and the query under 100.", true],
    ["accepted", "Topic accepted.", false],
    ["rejected", "Topic rejected.", false],
    ["restored", "Topic moved back to suggestions.", false],
    ["intent", "Intent updated.", false],
    ["no_key", "Add your AI key in Settings to get topic suggestions.", true],
  ])("shows the message for q=%s", async (q, text, isError) => {
    await topic("Something");
    await page({ q });
    expect(screen.getAllByRole(isError ? "alert" : "status")[0].textContent).toBe(text);
  });
});
