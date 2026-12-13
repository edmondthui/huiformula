/**
 * Local end-to-end check of the free-audit path against a REAL Postgres (no network, no AI,
 * no email). See docs/runbook-deploy.md ("Local end-to-end check").
 *
 *   DATABASE_URL=postgres://hui@127.0.0.1:54329/hui_e2e pnpm db:migrate
 *   DATABASE_URL=postgres://hui@127.0.0.1:54329/hui_e2e pnpm e2e:local
 *
 * It requests a free audit through the real gate, runs executeAudit with a fake fetch serving
 * fixture HTML for a fake site (crawler, extractor, checks, scoring and persistence are real)
 * and a fake model that returns schema-valid objects, then checks the stored report. It also
 * checks the failure path (claim released, fixed copy) and real unique-index violations.
 * Refuses to run against anything but a local database.
 */
import type { generateText } from "ai";
import { eq } from "drizzle-orm";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { estimateTokens } from "@/lib/ai/tokens";
import { executeAudit, RUN_FAILED_MESSAGE } from "@/lib/audit/pipeline";
import { crawlSite, type FetchLike } from "@/lib/crawl/crawler";
import { getDb } from "@/lib/db/client";
import { auditReports, freeAuditClaims, runs, user } from "@/lib/db/schema";
import { mapUniqueViolation, requestFreeAudit } from "@/lib/free-audit/gate";
import { buildReportView } from "@/lib/report/view";

const SITE = "https://e2e-fixture.huiformula.com";

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`E2E FAILED: ${message}`);
}

function requireLocalDb(): void {
  const raw = process.env.DATABASE_URL;
  assert(raw, "DATABASE_URL is not set");
  const host = new URL(raw).hostname;
  assert(["127.0.0.1", "localhost", "::1", "[::1]"].includes(host), `refusing to run against non-local host ${host}`);
}

const page = (title: string, body: string, links: string[]) => `<!doctype html><html lang="en"><head>
<title>${title}</title>
<meta name="description" content="${title}: a description long enough to show well in search results for this site.">
<link rel="canonical" href="${SITE}${links[0] === "/" ? "/" : ""}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Fixture Co"}</script>
</head><body><h1>${title}</h1><h2>Why it matters</h2>
<p>${body} ${"Fixture Co builds sturdy garden tools and explains how to care for them. ".repeat(40)}</p>
${links.map((l) => `<a href="${l}">${l}</a>`).join(" ")}
<img src="/img/hero.png" alt="Garden tools"></body></html>`;

const PAGES: Record<string, string> = {
  "/": page("Fixture Co garden tools", "Welcome to Fixture Co.", ["/", "/about", "/blog/care"]),
  "/about": page("About Fixture Co", "Who we are.", ["/", "/blog/care"]),
  "/blog/care": page("How to care for garden tools", "A care guide.", ["/", "/about"]),
};

/** Serves the fake site. Never touches the network. */
const fakeFetch: FetchLike = async (url) => {
  const u = new URL(url);
  assert(u.hostname === new URL(SITE).hostname, `unexpected fetch to ${u.hostname}`);
  if (u.protocol === "http:") return new Response(null, { status: 301, headers: { location: `${SITE}${u.pathname}` } });
  if (u.pathname === "/robots.txt") return new Response(`User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
  if (u.pathname === "/sitemap.xml") {
    const locs = Object.keys(PAGES).map((p) => `<url><loc>${SITE}${p}</loc></url>`).join("");
    return new Response(`<?xml version="1.0"?><urlset>${locs}</urlset>`, { headers: { "content-type": "application/xml" } });
  }
  const html = PAGES[u.pathname];
  return html ? new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("not found", { status: 404 });
};

/** A fake model: schema-valid objects, usage counted like a pessimistic tokenizer. */
const fakeGenerate = (async (opts: { system: string; prompt: string; maxOutputTokens: number }) => {
  const s = opts.system;
  const output = s.includes("classify what kind")
    ? { type: "ecommerce", confidence: 0.8, summary: "Sells garden tools online." }
    : s.includes("content quality reviewer")
      ? { pages: [{ url: `${SITE}/`, score: 72, eeat: { experience: 15, expertise: 18, authority: 14, trust: 20 }, issues: ["No author named"] }] }
      : s.includes("cited by AI search")
        ? { pages: [{ url: `${SITE}/`, score: 58, answerFirst: false, hasFaq: false, issues: ["No FAQ section"] }] }
        : { items: [{ title: "Add llms.txt", priority: "low", effort: "low", category: "aiReadiness", findingCodes: ["NO_LLMS_TXT"], why: "AI engines read it.", how: "Publish /llms.txt." }] };
  return { output, usage: { inputTokens: estimateTokens(opts.system) + estimateTokens(opts.prompt), outputTokens: 200 } };
}) as unknown as typeof generateText;

async function main(): Promise<void> {
  requireLocalDb();
  const db = getDb();
  const now = new Date();
  const tag = Date.now().toString(36);
  const enqueue = async () => {};
  const ip = (n: number) => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${n}`;
  // The fixture domain is reused across runs of this script: free it in this throwaway database.
  await db.update(freeAuditClaims).set({ releasedAt: now }).where(eq(freeAuditClaims.domain, "huiformula.com"));

  // 1. Real gate on real Postgres.
  const uid = `e2e-user-${tag}`;
  await db.insert(user).values({ id: uid, name: "E2E", email: `${uid}@e2e.invalid`, emailVerified: true });
  const site = `${SITE}/?run=${tag}`;
  const decision = await requestFreeAudit({ db, user: { id: uid, emailVerified: true }, rawUrl: site, ip: ip(1), now, dailyTokenCap: 10_000_000, enqueue });
  assert(decision.kind === "started", `gate decision ${JSON.stringify(decision)}`);
  const runId = decision.runId;

  // 2. Real crawler/extractor/checks/scoring/persistence; fake fetch + fake model.
  await executeAudit(runId, {
    db,
    crawl: (url, opts) => crawlSite(url, { ...opts, fetchImpl: fakeFetch, delayMs: 0 }),
    fetchCwv: async () => [],
    model: "e2e-fake-model" as never,
    recorder: dbStepRecorder(db),
    pagespeedKey: null,
    now: () => new Date(),
    generate: fakeGenerate,
  });
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  assert(run?.status === "succeeded", `run status ${run?.status} (${run?.internalError ?? ""})`);
  assert(run.tokensUsed > 0 && run.tokensUsed <= run.tokenBudget, `tokens ${run.tokensUsed}/${run.tokenBudget}`);
  const view = await buildReportView(db, runId);
  assert(view && view.score !== null && view.noEvidence === null, "report view missing or empty");
  assert(view.businessType === "ecommerce", `businessType ${view.businessType}`);
  const [claim] = await db.select().from(freeAuditClaims).where(eq(freeAuditClaims.runId, runId));
  assert(claim && claim.releasedAt === null, "successful run must keep its claim");
  console.log(`ok  free audit succeeded: run ${runId}, score ${view.score}${view.partial ? " (partial)" : ""}, ${view.findingGroups.length} finding codes, tokens ${run.tokensUsed}/${run.tokenBudget}`);

  // 3. Real unique-index violations through node-postgres map to denial reasons.
  const dup = (over: Partial<typeof freeAuditClaims.$inferInsert>) =>
    db.insert(freeAuditClaims).values({ userId: `x-${tag}`, domain: `x-${tag}.com`, ip: "1", runId, ...over }).then(() => null, (e: unknown) => e);
  assert(mapUniqueViolation(await dup({ domain: "huiformula.com" })) === "domain_used", "domain violation mapping");
  assert(mapUniqueViolation(await dup({ userId: uid })) === "account_used", "user violation mapping");
  console.log("ok  unique-index violations map to domain_used / account_used on node-postgres");

  // 4. Failure path: fixed copy for the user, detail server-side, claim released, re-request works.
  await db.update(freeAuditClaims).set({ releasedAt: new Date() }).where(eq(freeAuditClaims.runId, runId));
  const uid2 = `e2e-user2-${tag}`;
  await db.insert(user).values({ id: uid2, name: "E2E", email: `${uid2}@e2e.invalid`, emailVerified: true });
  const d2 = await requestFreeAudit({ db, user: { id: uid2, emailVerified: true }, rawUrl: site, ip: ip(2), now, dailyTokenCap: 10_000_000, enqueue });
  assert(d2.kind === "started", `second gate decision ${JSON.stringify(d2)}`);
  await executeAudit(d2.runId, {
    db,
    crawl: async () => {
      throw new Error("simulated crash fetching https://x/?token=secret");
    },
    fetchCwv: async () => [],
    model: "e2e-fake-model" as never,
    recorder: dbStepRecorder(db),
    pagespeedKey: null,
    now: () => new Date(),
    generate: fakeGenerate,
  }).catch(() => undefined);
  const [failed] = await db.select().from(runs).where(eq(runs.id, d2.runId));
  assert(failed?.status === "failed" && failed.error === RUN_FAILED_MESSAGE, `failed run ${JSON.stringify(failed?.error)}`);
  assert(failed.internalError?.includes("simulated crash"), "internal_error keeps the detail");
  const [released] = await db.select().from(freeAuditClaims).where(eq(freeAuditClaims.runId, d2.runId));
  assert(released?.releasedAt, "failed run must release its claim");
  const again = await requestFreeAudit({ db, user: { id: uid2, emailVerified: true }, rawUrl: site, ip: ip(3), now, dailyTokenCap: 10_000_000, enqueue });
  assert(again.kind === "started", `re-request after release ${JSON.stringify(again)}`);
  const [reports] = await db.select().from(auditReports).where(eq(auditReports.runId, d2.runId));
  assert(!reports, "failed run has no report");
  console.log("ok  failed run: fixed copy, detail server-side, claim released, same user re-requested");

  console.log(`\nE2E PASSED. Report run id: ${runId}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
