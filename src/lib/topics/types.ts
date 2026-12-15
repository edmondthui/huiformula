export const INTENTS = ["informational", "navigational", "commercial", "transactional"] as const;
export type Intent = (typeof INTENTS)[number];

export const INTENT_LABELS: Record<Intent, string> = {
  informational: "Informational",
  navigational: "Navigational",
  commercial: "Commercial",
  transactional: "Transactional",
};

export const INTENT_HINTS: Record<Intent, string> = {
  informational: "Wants to learn or understand something — guides, how-tos.",
  navigational: "Looking for a specific brand, product or page.",
  commercial: "Comparing options before buying — reviews, 'best X', 'X vs Y'.",
  transactional: "Ready to act — buy, sign up, book, download.",
};

export const TOPIC_KINDS = ["new", "improve"] as const;
export type TopicKind = (typeof TOPIC_KINDS)[number];

export const TOPIC_KIND_LABELS: Record<TopicKind, string> = {
  new: "New article",
  improve: "Improve page",
};

export function isTopicKind(v: unknown): v is TopicKind {
  return typeof v === "string" && (TOPIC_KINDS as readonly string[]).includes(v);
}

export const TOPIC_STATUSES = ["suggested", "accepted", "rejected"] as const;
export type TopicStatus = (typeof TOPIC_STATUSES)[number];

export const TOPIC_LIMITS = { title: 120, query: 100, reason: 300 } as const;

/** Dedup key: NFKC, lowercase, non letter/number runs become one space. */
export function queryKey(query: string): string {
  return query
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function isIntent(v: unknown): v is Intent {
  return typeof v === "string" && (INTENTS as readonly string[]).includes(v);
}
