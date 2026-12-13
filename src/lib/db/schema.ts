import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export type RunType = "audit";
export type RunMode = "free" | "paid";
export type RunStatus = "queued" | "running" | "succeeded" | "failed";
export type RunStepStatus = "ok" | "failed" | "skipped_budget";

export const sites = pgTable("sites", {
  id: id(),
  accountId: text("account_id").notNull(),
  url: text("url").notNull(),
  domain: text("domain").notNull(),
  createdAt: createdAt(),
});

export const runs = pgTable("runs", {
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
});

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
