import {
  foreignKey,
  type AnyPgColumn,
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Interval, PlanId, ShopifyReplacementBehavior } from "@/lib/billing/plans";
import type { ProviderId } from "@/lib/ai/providers";
import type { Intent, TopicKind, TopicStatus } from "@/lib/topics/types";
import type { ArticleStatus } from "@/lib/articles/types";
import type { ChangeStatus, ChangeTarget, ChangeType, ItemMode } from "@/lib/queue/types";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export type RunType = "audit" | "daily" | "proposal" | "topics" | "article" | "interview" | "voice";
export type RunMode = "free" | "beta" | "paid";
export type RunStatus = "queued" | "running" | "succeeded" | "failed";
export type RunStepStatus = "ok" | "failed" | "skipped_budget";

export type ChangeKind =
  | "new_page"
  | "removed_page"
  | "status_changed"
  | "title_changed"
  | "meta_changed"
  | "canonical_changed"
  | "noindex_added"
  | "noindex_removed"
  | "h1_changed"
  | "word_count_drop"
  | "jsonld_broken"
  | "content_changed";

/** Resources a daily run consumed; null on audit runs. */
export interface RunUsage {
  fetches: number;
  notModified: number;
  bytes: number;
  gscCalls: number;
  psiCalls: number;
  emails: number;
  durationMs: number;
}

/** One Search Console query/page row. */
export interface GscRow {
  query: string;
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export const sites = pgTable("sites", {
  id: id(),
  accountId: text("account_id").notNull(),
  url: text("url").notNull(),
  domain: text("domain").notNull(),
  createdAt: createdAt(),
  dailyEnabled: boolean("daily_enabled").notNull().default(false),
  /** IANA timezone the daily run is scheduled in. */
  timezone: text("timezone").notNull().default("UTC"),
  /** Local hour (0-23) the daily run starts. */
  dailyHour: integer("daily_hour").notNull().default(5),
  lastDailySuccessAt: timestamp("last_daily_success_at", { withTimezone: true }),
  dailyFailureNotifiedAt: timestamp("daily_failure_notified_at", { withTimezone: true }),
  /** Set when the site is over the plan's site limit; paused sites get no daily runs. Never deleted. */
  pausedAt: timestamp("paused_at", { withTimezone: true }),
  /** Off = HUI drafts articles by itself, without interviewing the owner. */
  interviewsEnabled: boolean("interviews_enabled").notNull().default(true),
  /** Null = use the homepage's crawled lang, else "en". */
  articleLanguage: text("article_language"),
  /** What Approve creates in WordPress. */
  articlePublishStatus: text("article_publish_status").$type<"draft" | "publish">().notNull().default("draft"),
});

export const billingCustomers = pgTable("billing_customers", {
  accountId: text("account_id").primaryKey(),
  stripeCustomerId: text("stripe_customer_id").notNull().unique(),
  createdAt: createdAt(),
});

/** Mirror of the Stripe subscription (id is Stripe's `sub_...`). */
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    status: text("status").notNull(),
    plan: text("plan").$type<PlanId>().notNull(),
    interval: text("interval").$type<Interval>().notNull(),
    extraSites: integer("extra_sites").notNull().default(0),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    /** Stripe's `cancel_at`: when a scheduled cancellation ends the subscription (may differ from the period end). */
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    paymentFailedNotifiedAt: timestamp("payment_failed_notified_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("subscriptions_account_id_idx").on(table.accountId)],
);

/** Processed Stripe webhook event ids, for idempotency. Rows whose id starts with `hui_alert:` are not events: they are once-only operator-alert markers. */
export const stripeEvents = pgTable("stripe_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});

export const runs = pgTable(
  "runs",
  {
  id: id(),
  siteId: uuid("site_id")
    .notNull()
    .references(() => sites.id),
  type: text("type").$type<RunType>().notNull(),
  mode: text("mode").$type<RunMode>().notNull(),
  status: text("status").$type<RunStatus>().notNull().default("queued"),
  tokenBudget: integer("token_budget").notNull(),
  tokensUsed: integer("tokens_used").notNull().default(0),
  /** True once this run's budget was reserved against the platform daily cap (free runs only). */
  spendReserved: boolean("spend_reserved").notNull().default(false),
  /** User-visible failure text: fixed copy only, never raw error text (R21). */
  error: text("error"),
  /** Sanitized raw failure detail for operators; never sent to the client (R21). */
  internalError: text("internal_error"),
  /** Trigger run id that owns this run; makes claiming atomic across concurrent attempts. */
  claimedBy: text("claimed_by"),
  /** UTC day (YYYY-MM-DD) whose platform_spend_daily row holds this run's reservation; null = none/legacy. */
  spendDay: date("spend_day", { mode: "string" }),
  /** Handle id of the Trigger.dev run executing this run; lets the owner subscribe to live progress. */
  triggerRunId: text("trigger_run_id"),
  /** When the Trigger.dev hand-off last returned; the stuck-run reaper measures age from here. */
  enqueuedAt: timestamp("enqueued_at", { withTimezone: true }),
  /** How many times the reaper re-triggered this run (it re-triggers once, then fails the run). */
  requeueCount: integer("requeue_count").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** Set once when the owner was emailed that a free audit finished (exactly-once notify). */
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  /** Site-local calendar day (YYYY-MM-DD) a daily run covers; null for audits. */
  localDate: date("local_date", { mode: "string" }),
  /** True when a daily run re-crawled everything instead of using conditional requests. */
  full: boolean("full").notNull().default(false),
  usage: jsonb("usage").$type<RunUsage | null>(),
  /** The article an article-writing or interview run belongs to. */
  articleId: uuid("article_id").references((): AnyPgColumn => articles.id),
  },
  // One daily run per site per local day; the partial index makes the schedule idempotent.
  (t) => [
    uniqueIndex("runs_daily_site_date_uq")
      .on(t.siteId, t.localDate)
      .where(sql`${t.type} = 'daily'`),
    // At most one queued/running topics run per site: "Suggest more" and the automatic trigger
    // reserve the row at enqueue time (`reserveTopicsRun`, ON CONFLICT DO NOTHING).
    uniqueIndex("runs_topics_one_active_uq")
      .on(t.siteId)
      .where(sql`${t.type} = 'topics' AND ${t.status} IN ('queued', 'running')`),
  ],
);

export const runSteps = pgTable("run_steps", {
  id: id(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id),
  name: text("name").notNull(),
  status: text("status").$type<RunStepStatus>().notNull(),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  error: text("error"),
  createdAt: createdAt(),
});

export const pageSnapshots = pgTable("page_snapshots", {
  id: id(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id),
  url: text("url").notNull(),
  // PageSnapshot (defined in the crawler task); typed there, stored as JSON here.
  data: jsonb("data").notNull(),
});

export const findings = pgTable("findings", {
  id: id(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id),
  code: text("code").notNull(),
  category: text("category").notNull(),
  severity: text("severity").notNull(),
  url: text("url"),
  message: text("message").notNull(),
  evidence: jsonb("evidence").notNull(),
});

export const auditReports = pgTable("audit_reports", {
  id: id(),
  runId: uuid("run_id")
    .notNull()
    .unique()
    .references(() => runs.id),
  score: integer("score"),
  partial: boolean("partial").notNull(),
  categoryScores: jsonb("category_scores").notNull(),
  businessType: text("business_type"),
  actionPlan: jsonb("action_plan").notNull(),
  notMeasured: jsonb("not_measured").notNull(),
  createdAt: createdAt(),
});

export const freeAuditClaims = pgTable(
  "free_audit_claims",
  {
    id: id(),
    userId: text("user_id").notNull(),
    domain: text("domain").notNull(),
    ip: text("ip").notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    createdAt: createdAt(),
    /** Set when the free run failed or found no evidence (blocked / no pages): the claim no longer counts (R17). */
    releasedAt: timestamp("released_at", { withTimezone: true }),
  },
  // One active free audit per account and per domain; the partial unique indexes make that race-safe.
  // Index names contain the column name: mapUniqueViolation relies on it.
  (t) => [
    uniqueIndex("free_audit_claims_user_id_active").on(t.userId).where(sql`${t.releasedAt} is null`),
    uniqueIndex("free_audit_claims_domain_active").on(t.domain).where(sql`${t.releasedAt} is null`),
  ],
);

export const platformSpendDaily = pgTable("platform_spend_daily", {
  day: date("day").primaryKey(),
  tokens: integer("tokens").notNull().default(0),
});

/** Pricing-page email capture (placeholder until billing ships). */
export const waitlist = pgTable("waitlist", {
  id: id(),
  email: text("email").notNull().unique(),
  createdAt: createdAt(),
});

// Better Auth tables (generated with the Better Auth CLI; ids are text, `user.id` is the accountId for now).
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const pageState = pgTable(
  "page_state",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    url: text("url").notNull(),
    snapshot: jsonb("snapshot").$type<PageSnapshot>().notNull(),
    etag: text("etag"),
    lastModified: text("last_modified"),
    contentHash: text("content_hash"),
    lastStatus: integer("last_status"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("page_state_site_url_uq").on(t.siteId, t.url)],
);

export const pageChanges = pgTable(
  "page_changes",
  {
    id: id(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    url: text("url").notNull(),
    kind: text("kind").$type<ChangeKind>().notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    regression: boolean("regression").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("page_changes_site_created_idx").on(t.siteId, t.createdAt)],
);

export const dailyReadouts = pgTable("daily_readouts", {
  id: id(),
  runId: uuid("run_id")
    .notNull()
    .unique()
    .references(() => runs.id),
  siteId: uuid("site_id")
    .notNull()
    .references(() => sites.id),
  // Untyped here; the DailyReadout shape is owned by the readout builder.
  data: jsonb("data").notNull(),
  createdAt: createdAt(),
});

export const gscConnections = pgTable("gsc_connections", {
  id: id(),
  siteId: uuid("site_id")
    .notNull()
    .unique()
    .references(() => sites.id),
  accountId: text("account_id").notNull(),
  googleEmail: text("google_email").notNull(),
  property: text("property"),
  /** Refresh token encrypted with encryptSecret; never returned to the client. */
  refreshTokenEnc: text("refresh_token_enc").notNull(),
  status: text("status").$type<"active" | "revoked" | "error">().notNull().default("active"),
  lastError: text("last_error"),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
  revokedNotifiedAt: timestamp("revoked_notified_at", { withTimezone: true }),
});

export const gscDailyTotals = pgTable(
  "gsc_daily_totals",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    date: date("date", { mode: "string" }).notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    ctr: real("ctr").notNull(),
    position: real("position").notNull(),
  },
  (t) => [uniqueIndex("gsc_daily_totals_site_date_uq").on(t.siteId, t.date)],
);

export const gscWindows = pgTable(
  "gsc_windows",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    window: text("window").$type<"current" | "previous">().notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    rows: jsonb("rows").$type<GscRow[]>().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("gsc_windows_site_window_uq").on(t.siteId, t.window)],
);

export const aiCredentials = pgTable("ai_credentials", {
  id: id(),
  accountId: text("account_id").notNull().unique(),
  provider: text("provider").$type<ProviderId>().notNull(),
  model: text("model").notNull(),
  writerModel: text("writer_model"),
  baseUrl: text("base_url"),
  /** API key encrypted with encryptSecret; never returned to the client. */
  keyEnc: text("key_enc").notNull(),
  keyLast4: text("key_last4").notNull(),
  monthlyTokenCap: integer("monthly_token_cap"),
  /** HUI picks the models: an efficient one for routine work, a stronger one for writing (src/lib/ai/model-tiers.ts). */
  autoModels: boolean("auto_models").notNull().default(false),
  validatedAt: timestamp("validated_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One row per Shopify store that has installed the app; the tokens live here, not on `connections`. */
export const shopifyInstallations = pgTable("shopify_installations", {
  shopDomain: text("shop_domain").primaryKey(),
  shopGid: text("shop_gid"),
  shopName: text("shop_name"),
  shopPrimaryHost: text("shop_primary_host"),
  /** The client id that issued the tokens. */
  appId: text("app_id").notNull(),
  /** Comma-joined, exactly as Shopify returns it. */
  scopes: text("scopes"),
  status: text("status").$type<"active" | "error" | "uninstalled">().notNull(),
  /** Access token encrypted with `SECRET_CONTEXT.shopifyAccessToken`; never returned to the client. */
  accessEnc: text("access_enc").notNull().default(""),
  /** Refresh token encrypted with `SECRET_CONTEXT.shopifyRefreshToken`. */
  refreshEnc: text("refresh_enc"),
  tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
  refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }),
  installedAt: timestamp("installed_at", { withTimezone: true }).notNull(),
  uninstalledAt: timestamp("uninstalled_at", { withTimezone: true }),
  lastError: text("last_error"),
  /** The tier of the store's active charge (`starter`, `pro`, `agency`); null when it has none. */
  billingPlan: text("billing_plan").$type<PlanId>(),
  billingStatus: text("billing_status").$type<"active" | "none">().notNull().default("none"),
  /** When the last successful Admin API answer was stored. */
  billingCheckedAt: timestamp("billing_checked_at", { withTimezone: true }),
  /**
   * When HUI last claimed an Admin API check for this store, successful or not: claimed with a
   * conditional update before the request, so concurrent or failing callers can't repeat it inside the gap.
   */
  billingAttemptedAt: timestamp("billing_attempted_at", { withTimezone: true }),
  /** The active charge's interval (`EVERY_30_DAYS` month, `ANNUAL` year); null when none or not one HUI knows. */
  billingInterval: text("billing_interval").$type<Interval>(),
  /** When the current billing cycle ends (`currentPeriodEnd`); null when Shopify gave none. */
  billingPeriodEnd: timestamp("billing_period_end", { withTimezone: true }),
  /** The active charge's `AppSubscription` id; null when none. */
  billingSubscriptionId: text("billing_subscription_id"),
  /** Whether the active charge is a test charge (development stores only). */
  billingTest: boolean("billing_test").notNull().default(false),
  /**
   * The subscription id of the last charge HUI created in this store that the merchant had not
   * approved when it was made (a first charge or a change of plan). Grants nothing: when a later
   * Admin API read shows it active and it is a downgrade, the tier being left is kept as a plan
   * remainder (`shopify_plan_remainders`) to the old cycle end. Cleared when the active charge
   * changes or Shopify reports it declined, expired or cancelled.
   */
  billingPendingSubscriptionId: text("billing_pending_subscription_id"),
  /** When HUI created that pending charge: an unapproved first charge blocks other stores for 48 hours (Shopify expires it after about two days). */
  billingPendingCreatedAt: timestamp("billing_pending_created_at", { withTimezone: true }),
  /**
   * The id of the active charge "Cancel plan" last asked Shopify to cancel, committed before that
   * request and cleared when its outcome is known. Grants nothing by itself: when a later Admin API
   * read shows this very charge `CANCELLED` while it is still the stored one, the paid time the
   * interrupted cancel didn't write is kept. Never set for a duplicate store's charge.
   */
  billingCancelRequestedId: text("billing_cancel_requested_id"),
  /**
   * When Shopify first bills the active charge, when that was later than its approval (it waits for
   * the charge it replaced to run out); null when it was billed on approval. Until then the charge
   * gives no tier.
   */
  billingBillsFrom: timestamp("billing_bills_from", { withTimezone: true }),
  /**
   * The id of a duplicate charge (stored as none) HUI has not seen end yet: cleared when its cancel
   * is accepted, or when a later read doesn't find it active.
   */
  billingDuplicateId: text("billing_duplicate_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Every charge HUI created in a store. Shopify fixes how a charge replaces another when its approval
 * page is made, and several pages can be open at once, so this is what says when a charge approved
 * later is first billed. Grants nothing. Deleted when HUI is uninstalled (Shopify ends the charges)
 * and with the installation.
 */
export const shopifyCreatedCharges = pgTable(
  "shopify_created_charges",
  {
    /** The `AppSubscription` id. */
    id: text("id").primaryKey(),
    shopDomain: text("shop_domain").notNull(),
    plan: text("plan").$type<PlanId>().notNull(),
    interval: text("interval").$type<Interval>().notNull(),
    replacementBehavior: text("replacement_behavior").$type<ShopifyReplacementBehavior>().notNull(),
    /**
     * When HUI first saw the charge active, cancelled it itself, or learned that it had been approved
     * and replaced. Null on a charge Shopify says is `CANCELLED`: approved, then replaced, and missed.
     */
    seenActiveAt: timestamp("seen_active_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("shopify_created_charges_shop_idx").on(t.shopDomain),
    // Named: the generated name is longer than Postgres keeps.
    foreignKey({ name: "shopify_created_charges_shop_fk", columns: [t.shopDomain], foreignColumns: [shopifyInstallations.shopDomain] }).onDelete("cascade"),
  ],
);

/**
 * Time left on a Shopify plan that was paid for: after its store was uninstalled, after Cancel
 * plan, and the higher tier kept while an approved downgrade waits for the end of the cycle. The
 * account keeps the plan's tier until `endsAt`. One per account and store.
 */
export const shopifyPlanRemainders = pgTable(
  "shopify_plan_remainders",
  {
    id: id(),
    accountId: text("account_id").notNull(),
    shopDomain: text("shop_domain"),
    shopName: text("shop_name"),
    plan: text("plan").$type<PlanId>().notNull(),
    interval: text("interval").$type<Interval>(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("shopify_plan_remainders_account_idx").on(t.accountId),
    uniqueIndex("shopify_plan_remainders_account_shop_uq").on(t.accountId, t.shopDomain),
  ],
);

/** Webhook ids already handled (`X-Shopify-Webhook-Id`), so a redelivery is acknowledged once. */
export const shopifyWebhookEvents = pgTable(
  "shopify_webhook_events",
  {
    id: text("id").primaryKey(),
    topic: text("topic").notNull(),
    shopDomain: text("shop_domain").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Account deletion, site removal and shop/redact delete a store's rows by shop domain.
  (t) => [index("shopify_webhook_events_shop_domain_idx").on(t.shopDomain)],
);

export const connections = pgTable(
  "connections",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .unique()
      .references(() => sites.id),
    platform: text("platform").$type<"wordpress" | "shopify">().notNull(),
    status: text("status").$type<"active" | "error" | "disconnected">().notNull(),
    wpUrl: text("wp_url").notNull().default(""),
    wpUser: text("wp_user").notNull().default(""),
    /** Application Password encrypted with encryptSecret; never returned to the client. Empty for Shopify (its tokens live on the installation). */
    secretEnc: text("secret_enc").notNull(),
    pluginVersion: text("plugin_version"),
    seoPlugin: text("seo_plugin").$type<"yoast" | "rankmath" | "aioseo" | "none">(),
    capabilities: jsonb("capabilities").$type<ChangeType[]>().notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastError: text("last_error"),
    shopDomain: text("shop_domain"),
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // One live Shopify connection per store.
    uniqueIndex("connections_shop_uq")
      .on(t.shopDomain)
      .where(sql`platform = 'shopify' and status <> 'disconnected'`),
  ],
);

export const changeItems = pgTable(
  "change_items",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    type: text("type").$type<ChangeType>().notNull(),
    target: jsonb("target").$type<ChangeTarget>().notNull(),
    targetKey: text("target_key").notNull(),
    currentValue: text("current_value"),
    proposedValue: text("proposed_value").notNull(),
    reason: text("reason").notNull(),
    findingCode: text("finding_code"),
    sourceRunId: uuid("source_run_id").references(() => runs.id),
    status: text("status").$type<ChangeStatus>().notNull().default("pending"),
    mode: text("mode").$type<ItemMode>().notNull(),
    auto: boolean("auto").notNull().default(false),
    preChangeValue: text("pre_change_value"),
    appliedValue: text("applied_value"),
    error: text("error"),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    markedDoneAt: timestamp("marked_done_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // At most one open proposal per site, target and change type.
    uniqueIndex("change_items_pending_uq")
      .on(t.siteId, t.targetKey, t.type)
      .where(sql`${t.status} = 'pending'`),
    index("change_items_site_status_idx").on(t.siteId, t.status),
  ],
);

export const siteSettings = pgTable("site_settings", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => sites.id),
  autoTypes: jsonb("auto_types").$type<ChangeType[]>().notNull().default([]),
  /** Password of a password-protected Shopify storefront, encrypted with `SECRET_CONTEXT.storefrontPassword`. */
  storefrontPasswordEnc: text("storefront_password_enc"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const articleTopics = pgTable(
  "article_topics",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    title: text("title").notNull(),
    targetQuery: text("target_query").notNull(),
    queryKey: text("query_key").notNull(),
    intent: text("intent").$type<Intent>().notNull(),
    reason: text("reason").notNull().default(""),
    source: text("source").$type<"ai" | "manual">().notNull(),
    status: text("status").$type<TopicStatus>().notNull().default("suggested"),
    sourceRunId: uuid("source_run_id").references(() => runs.id),
    intentEdited: boolean("intent_edited").notNull().default(false),
    /** `new` writes a fresh article; `improve` reworks the existing page at `target_url`. */
    kind: text("kind").$type<TopicKind>().notNull().default("new"),
    /** The existing page an `improve` topic reworks. */
    targetUrl: text("target_url"),
    /** The existing page a `new` topic supports (links to). */
    supportsUrl: text("supports_url"),
    /** `samePageKey(target_url)`: one live improve topic per page. */
    targetKey: text("target_key"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("article_topics_site_query_uq").on(t.siteId, t.queryKey),
    uniqueIndex("article_topics_one_improve_per_page_uq")
      .on(t.siteId, t.targetKey)
      .where(sql`${t.kind} = 'improve' and ${t.status} <> 'rejected'`),
    index("article_topics_site_status_idx").on(t.siteId, t.status),
  ],
);

export const siteWritingProfiles = pgTable("site_writing_profiles", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => sites.id),
  voice: text("voice").notNull().default(""),
  story: text("story").notNull().default(""),
  voiceBuiltAt: timestamp("voice_built_at", { withTimezone: true }),
  ownerEditedAt: timestamp("owner_edited_at", { withTimezone: true }),
  fullSince: timestamp("full_since", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const articles = pgTable(
  "articles",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    topicId: uuid("topic_id")
      .notNull()
      .references(() => articleTopics.id),
    status: text("status").$type<ArticleStatus>().notNull(),
    interviewSkipped: boolean("interview_skipped").notNull().default(false),
    title: text("title"),
    slug: text("slug"),
    metaDescription: text("meta_description"),
    html: text("html"),
    brief: jsonb("brief").$type<unknown>(),
    checklist: jsonb("checklist").$type<unknown>(),
    runId: uuid("run_id").references((): AnyPgColumn => runs.id),
    wpPostId: bigint("wp_post_id", { mode: "number" }),
    wpPostUrl: text("wp_post_url"),
    /** User-visible failure text: fixed copy only. */
    error: text("error"),
    /** Set when writing starts; the monthly article cap counts these. */
    countsTowardCapAt: timestamp("counts_toward_cap_at", { withTimezone: true }),
    readyToWriteAt: timestamp("ready_to_write_at", { withTimezone: true }),
    categoryId: bigint("category_id", { mode: "number" }),
    publishNote: text("publish_note"),
    /**
     * When the article first entered `publishing` since it was last published; kept through a
     * failed or stuck publish, so a re-approve can adopt a post an earlier attempt created.
     */
    publishStartedAt: timestamp("publish_started_at", { withTimezone: true }),
    /** The WordPress status of the post HUI published (`draft`, `publish`, …), to notice an owner's change on Unpublish. */
    wpPostStatus: text("wp_post_status"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("articles_topic_uq").on(t.topicId),
    index("articles_site_status_idx").on(t.siteId, t.status),
  ],
);

/**
 * One row per article whose writing counted toward the site's monthly article cap (set with
 * `articles.counts_toward_cap_at`). The cap counts these rows, so rejecting (deleting) a written
 * article never gives its slot back. `article_id` has no foreign key on purpose: the row outlives
 * the article. A failed first write deletes its row (a failed run does not count).
 */
export const articleCapUses = pgTable(
  "article_cap_uses",
  {
    id: id(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sites.id),
    articleId: uuid("article_id"),
    countedAt: timestamp("counted_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("article_cap_uses_site_counted_idx").on(t.siteId, t.countedAt), uniqueIndex("article_cap_uses_article_uq").on(t.articleId)],
);

export const interviewMessages = pgTable(
  "interview_messages",
  {
    id: id(),
    articleId: uuid("article_id")
      .notNull()
      .references(() => articles.id),
    role: text("role").$type<"assistant" | "owner">().notNull(),
    content: text("content").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("interview_messages_article_idx").on(t.articleId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Rate limiting (security hardening)
// ---------------------------------------------------------------------------

/**
 * Better Auth's database rate-limit storage (`rateLimit: { storage: "database" }`). One row per
 * `ip|path` key; Better Auth owns the reads and writes. `lastRequest` is epoch milliseconds.
 */
export const rateLimit = pgTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

/**
 * HUI's own sliding-window limiter (src/lib/http/rate-limit.ts): one row per allowed event.
 * `key` is a SHA-256 of the subject (IP or email), so no raw addresses are stored here.
 */
export const rateLimitEvents = pgTable(
  "rate_limit_events",
  {
    id: id(),
    bucket: text("bucket").notNull(),
    key: text("key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("rate_limit_events_bucket_key_created_idx").on(t.bucket, t.key, t.createdAt)],
);
