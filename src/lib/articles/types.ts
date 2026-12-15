export const ARTICLE_STATUSES = ["interviewing", "queued", "writing", "ready", "publishing", "published", "failed"] as const;
export type ArticleStatus = (typeof ARTICLE_STATUSES)[number];

/** Character caps for the owner-editable writing profile files. */
export const VOICE_CAP = 6_000;
export const STORY_CAP = 30_000;

/** Token budgets per run kind. */
export const ARTICLE_TOKEN_BUDGET = 150_000;
export const VOICE_TOKEN_BUDGET = 30_000;
export const INTERVIEW_TOKEN_BUDGET = 60_000;
export const INTERVIEW_REPLY_TOKENS = 600;

/** Interview limits. */
export const MAX_OWNER_MESSAGES = 12;
export const OWNER_MESSAGE_MAX = 4_000;
export const ASSISTANT_MESSAGE_MAX = 2_000;

/** Fixed user-visible copy; never raw error text. */
export const ARTICLE_FAILED_COPY = "HUI couldn't finish this article. Nothing was published. Try again.";
export const PARTIAL_PUBLISH_COPY = "Published, but HUI couldn't set the meta description.";

/** Why the daily autopilot drafted nothing today. */
export type AutopilotSkip =
  | "interviews_on"
  | "inactive"
  | "no_key"
  | "token_cap"
  | "article_cap"
  | "already_today"
  | "no_topics"
  | "error";

/** What the autopilot did on a daily run, as stored in the readout and returned by `articleAfterRun`. */
export type AutopilotResult = { outcome: "enqueued"; articleId: string; title: string } | { outcome: "skipped"; reason: AutopilotSkip };

/** The reason sentences after "No article drafted today: ". */
export const AUTOPILOT_SKIP_COPY: Record<AutopilotSkip, string> = {
  interviews_on: "interviews are on for this site.",
  inactive: "the plan is not active or the site is paused.",
  no_key: "no AI key is set.",
  token_cap: "the AI key's monthly token cap is reached.",
  article_cap: "this month's article limit is reached.",
  already_today: "an article was already drafted today or is still being written.",
  no_topics: "no accepted topics left.",
  error: "something went wrong.",
};
