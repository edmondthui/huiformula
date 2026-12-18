import { cleanup, render, screen } from "@testing-library/react";
import { cloneElement, isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnedSite } from "@/lib/dashboard/owned-site";
import type { ProposeState, QueueItemView, QueueView } from "@/lib/dashboard/queue";

const state = vi.hoisted(() => ({
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  site: null as OwnedSite | null,
  view: null as unknown,
  propose: null as unknown,
  credential: null as unknown,
  viewCalls: [] as unknown[][],
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/db/client", () => ({ db: {} }));
// Paid access (subscription or beta) without a database: the beta list stands in for it here.
vi.mock("@/lib/billing/entitlement", () => ({
  getPaidState: async (_db: unknown, u: { email: string }) => ({ paid: u.email === "beta@example.com", inactive: false }),
}));
vi.mock("@/lib/billing/plan-destination", () => ({ signedInPlanDestination: async () => ({ route: "stripe", href: "/pricing" }) }));
vi.mock("@/lib/dashboard/owned-site", () => ({ getOwnedSite: async () => state.site }));
vi.mock("@/lib/ai/credentials", () => ({
  getCredentialSummary: async () => state.credential,
  getActiveKey: async () => (state.credential ? { source: "own", writerModel: null, cap: null, ...(state.credential as object) } : null),
}));
vi.mock("@/lib/dashboard/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dashboard/queue")>()),
  buildQueueView: async (...args: unknown[]) => {
    state.viewCalls.push(args);
    return state.view;
  },
  buildProposeState: async () => state.propose,
}));
vi.mock("@/app/(app)/sites/[siteId]/queue/actions", () => ({
  approve: vi.fn(), reject: vi.fn(), markItemDone: vi.fn(), refresh: vi.fn(), undo: vi.fn(), bulkApproveType: vi.fn(), proposeNow: vi.fn(),
}));

import { LOCKED_COPY } from "@/components/site/locked-tab";
import { EMPTY_COPY, QueueContent } from "@/components/site/queue-content";

const SITE: OwnedSite = { id: "s1", domain: "example.com", url: "https://example.com", timezone: "UTC", dailyHour: 5, dailyEnabled: false, pausedAt: null };
const params = Promise.resolve({ siteId: "s1" });

function emptyView(over: Partial<QueueView> = {}): QueueView {
  return {
    items: [], filters: {}, page: 1, pageCount: 1, total: 0,
    statusCounts: { pending: 0, approved: 0, rejected: 0, applied: 0, failed: 0, stale: 0, rolled_back: 0 },
    typeCounts: [], pendingByType: [],
    ...over,
  };
}
function item(id: string, over: Partial<QueueItemView> = {}): QueueItemView {
  return {
    id, type: "seo_title", typeLabel: "SEO title", status: "pending", statusLabel: "Waiting for you", mode: "wordpress", auto: false,
    pageUrl: `https://example.com/${id}/`, reason: `Reason ${id}`, current: { kind: "text", text: "Old" }, proposed: { kind: "text", text: "New" },
    diff: null, slugChange: null, note: null, rawProposed: "New", copyText: "New", seen: 1765670400000, editable: true, editLimit: 300, editHint: null, manualStep: null,
    doneNote: "", markedDone: false, selfReported: false, canUndo: false, error: null, planNeeded: false, createdAt: "2026-12-14T00:00:00.000Z",
    ...over,
  };
}
const PROPOSE: ProposeState = { hasSource: true, recent: false, hasKey: true, houseKey: false, tokens: 1000, costUsd: 0.01 };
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
const page = async (query: Record<string, string> = {}) =>
  render(<>{await resolveTree(<QueueContent params={params} searchParams={Promise.resolve(query)} />)}</>);

beforeEach(() => {
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  state.user = { id: "u1", email: "beta@example.com", emailVerified: true };
  state.site = SITE;
  state.view = emptyView();
  state.propose = PROPOSE;
  state.credential = { provider: "anthropic", model: "claude-sonnet-5-5" };
  state.viewCalls = [];
});

describe("Review queue page", () => {
  it("404s a non-owner; signed-out goes to sign-in", async () => {
    state.site = null;
    await expect(page()).rejects.toThrow("NOT_FOUND");
    state.site = SITE;
    state.user = null;
    await expect(page()).rejects.toThrow(`REDIRECT:/sign-in?next=${encodeURIComponent("/sites/s1/queue")}`);
  });

  it("a non-beta owner sees the locked copy and nothing else", async () => {
    state.user = { id: "u1", email: "me@example.com", emailVerified: true };
    await page();
    expect(screen.getByText(LOCKED_COPY)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.viewCalls).toHaveLength(0);
  });

  it("empty state, and the propose button", async () => {
    await page();
    expect(screen.getByText(EMPTY_COPY)).toBeTruthy();
    expect(EMPTY_COPY).toBe("Nothing to review. HUI proposes fixes after each daily check.");
    expect(screen.getByRole("button", { name: "Propose fixes now" })).toBeTruthy();
  });

  it("no AI key: the notice links to /account/ai", async () => {
    state.credential = null;
    await page();
    const link = screen.getByRole("link", { name: /Add your AI key/ });
    expect(link.getAttribute("href")).toBe("/account/ai");
    expect(link.parentElement?.textContent).toBe(
      "Add your AI key to get written fixes (titles, descriptions, alt text, FAQs, links). Fixes that need no AI still appear.",
    );
  });

  it("lists items, filter counts and bulk approve per type (not for one-at-a-time types)", async () => {
    state.view = emptyView({
      items: [item("a"), item("b"), item("c", { type: "robots_txt", typeLabel: "robots.txt", pageUrl: null })],
      total: 3,
      statusCounts: { pending: 3, approved: 0, rejected: 0, applied: 0, failed: 0, stale: 0, rolled_back: 0 },
      typeCounts: [{ type: "seo_title", label: "SEO title", count: 2 }, { type: "robots_txt", label: "robots.txt", count: 1 }],
      pendingByType: [
        { type: "seo_title", label: "SEO title", count: 2, bulk: true, seen: [{ id: "a", at: 1 }, { id: "b", at: 2 }] },
        { type: "robots_txt", label: "robots.txt", count: 2, bulk: false, seen: [] },
      ],
    });
    await page();
    expect(screen.getByText("Reason a")).toBeTruthy();
    expect(screen.getByText("Whole site")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve all 2 SEO title" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve all 2 robots/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Waiting for you (3)" }).getAttribute("href")).toBe("/sites/s1/queue?status=pending");
    expect(screen.getByRole("link", { name: "SEO title (2)" }).getAttribute("href")).toBe("/sites/s1/queue?type=seo_title");
    expect(screen.queryByText(EMPTY_COPY)).toBeNull();
  });

  it("passes untrusted filters through the parser, and keeps them in links", async () => {
    state.view = emptyView({ filters: { type: "seo_title", status: "applied" }, total: 0 });
    await page({ type: "seo_title", status: "applied", page: "x" });
    expect(state.viewCalls[0][2]).toEqual({ type: "seo_title", status: "applied" });
    expect(screen.getByText("Nothing matches these filters.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "All (0)" }).getAttribute("href")).toBe("/sites/s1/queue?type=seo_title");
    state.viewCalls = [];
    await page({ type: "<script>", status: "nope" });
    expect(state.viewCalls[0][2]).toEqual({});
  });

  it.each([
    ["too_long", /longer than this field takes/, true],
    ["invalid", /couldn't use your version/, true],
    ["unchanged", /same as what is on your site now/, true],
    ["not_allowed", /can't be made any more/, true],
    ["changed", /^This fix changed since you opened the page\. Check it and approve again\.$/, true],
    ["live", /already live on your site/, false],
    ["applying", /HUI is applying it/, false],
    ["approved", /then mark it as done/, false],
    ["rejected", /^Rejected\.$/, false],
    ["done", /^Marked as done\.$/, false],
    ["refreshed", /back in the queue/, false],
    ["undoing", /Undoing/, false],
    ["unreadable", /couldn't read the value/, true],
    ["proposing", /HUI is proposing fixes/, false],
    ["propose_recent", /less than an hour ago/, true],
    ["propose_no_run", /first daily check or audit/, true],
    ["propose_not_started", /couldn't start proposing/, true],
  ])("shows a plain message for q=%s", async (q, text, isError) => {
    await page({ q });
    const el = screen.getAllByRole(isError ? "alert" : "status")[0];
    expect(el.textContent).toMatch(text);
  });

  it("bulk and not_started messages use the count", async () => {
    await page({ q: "bulk_approved", n: "4" });
    expect(screen.getByText("Approved 4 changes.")).toBeTruthy();
    cleanup();
    await page({ q: "bulk_approved", n: "3", changed: "2" });
    expect(screen.getByRole("alert").textContent).toBe("Approved 3 changes. 2 fixes changed since you opened the page, so they are still waiting. Check them and approve again.");
    cleanup();
    await page({ q: "not_started", n: "2" });
    expect(screen.getByRole("alert").textContent).toMatch(/Approved 2\. HUI couldn't start applying the rest/);
  });
});
