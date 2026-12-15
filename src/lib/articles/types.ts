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
