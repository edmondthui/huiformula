/** The plan links whose server parent reads the account: the unpaid report, the skipped audit and the review queue. */
import { cleanup, render, screen } from "@testing-library/react";
import { cloneElement, isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { changeItems, connections, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { SHOPIFY_MOVE_PLAN_MESSAGE, SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: { id: "acct", email: "me@example.com", emailVerified: true }, run: null as unknown, pass: null as unknown }));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  useRouter: () => ({ refresh: () => {} }),
}));
vi.mock("@trigger.dev/react-hooks", () => ({ useRealtimeRun: () => ({ run: undefined, error: undefined }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/connectors/shopify-link", () => ({ storeFromPass: async () => state.pass }));
vi.mock("@/lib/report/view", () => ({
  getOwnedRun: async () => state.run,
  buildReportView: async () => ({
    runId: "r1", domain: "store.example", siteUrl: "https://store.example/", mode: "free", businessType: null, score: 50, partial: false, noEvidence: null,
    notMeasured: [], categoryScores: {}, findingGroups: [], actionPlan: [],
  }),
}));
vi.mock("@/app/(app)/sites/[siteId]/queue/actions", () => ({
  approve: vi.fn(), reject: vi.fn(), markItemDone: vi.fn(), refresh: vi.fn(), undo: vi.fn(), proposeNow: vi.fn(), bulkApproveType: vi.fn(),
}));

import { AuditContent } from "@/components/report/audit-content";
import { QueueContent } from "@/components/site/queue-content";

const SHOP = "store.myshopify.com";
let db: Db;
let siteId: string;

beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.pass = null;
  vi.stubEnv("HUI_BETA_EMAILS", "");
  await db.insert(user).values({ id: "acct", name: "A", email: "me@example.com", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://store.example/", domain: "store.example" }).returning();
  siteId = s!.id;
  state.run = { id: "r1", siteId, status: "succeeded", mode: "free", domain: "store.example", siteUrl: "https://store.example/", error: null, triggerRunId: null };
});

const install = () => db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "app", status: "active", installedAt: new Date("2026-12-01T00:00:00Z") });
async function store() {
  await install();
  await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
}
const cardPlan = () => db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
const audit = async () => render(await AuditContent({ runId: "r1", path: "/audits/r1" }));
const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");

describe("an audit's plan links", () => {
  it("the unpaid report: /pricing without a store, the picker with one, the link page with only a store pass", async () => {
    await audit();
    expect(href("See plans")).toBe("/pricing");
    cleanup();
    await install();
    state.pass = { store: { shopDomain: SHOP }, linkedSiteId: null };
    await audit();
    expect(href("See plans")).toBe("/shopify/link");
    cleanup();
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
    await audit();
    expect(href("See plans")).toBe("/dashboard/billing/plan");
  });

  it("a skipped audit of a Shopify-route account links to the picker", async () => {
    await store();
    state.run = { ...(state.run as object), status: "skipped", mode: "paid" };
    await audit();
    expect(href("See plans")).toBe("/dashboard/billing/plan");
  });
});

/** Renders async server components (awaiting them) down to client and host elements. */
async function resolveTree(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolveTree));
  if (!isValidElement(node)) return node;
  const { type, props } = node as { type: unknown; props: { children?: ReactNode } };
  if (typeof type === "function" && type.constructor.name === "AsyncFunction") return resolveTree(await (type as (p: unknown) => Promise<ReactNode>)(props));
  if (props.children === undefined) return node;
  return cloneElement(node, undefined, await resolveTree(props.children));
}
const OLD_PLAN_NEEDED = "This store has no HUI plan yet. Choose a plan in Shopify, then Refresh this item.";

describe("the review queue's plan link", () => {
  const queue = async (error: string) => {
    await db.insert(changeItems).values({
      siteId, type: "seo_title", target: { url: "https://store.example/a", objectType: "product", objectId: 1 }, currentValue: null, proposedValue: "New", reason: "No title.",
      mode: "shopify", status: "failed", error, targetKey: "k",
    });
    render(<>{await resolveTree(<QueueContent params={Promise.resolve({ siteId })} searchParams={Promise.resolve({})} />)}</>);
  };

  it.each([SHOPIFY_MOVE_PLAN_MESSAGE, OLD_PLAN_NEEDED, SHOPIFY_PLAN_NEEDED_MESSAGE])("a card-billed account gets the picker with the move preselected: %s", async (error) => {
    await store();
    await cardPlan();
    await queue(error);
    expect(href("Move your plan to Shopify")).toBe("/dashboard/billing/plan?move=1&plan=pro&interval=year");
  });

  it.each(["shopify", "beta"])("an account whose store HUI may already change (%s) gets no plan link: Refresh is enough", async (kind) => {
    await store();
    if (kind === "beta") vi.stubEnv("HUI_BETA_EMAILS", "me@example.com");
    else await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "month" });
    await queue(SHOPIFY_PLAN_NEEDED_MESSAGE);
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /plan/i })).toBeNull();
  });
});
