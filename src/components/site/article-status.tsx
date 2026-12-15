import type { Tone } from "@/components/app/ui";
import type { ArticleStatus } from "@/lib/articles/types";

/** An article's status as a badge, on the article page and its topic row. */
export const ARTICLE_STATUS_BADGE: Record<ArticleStatus, { label: string; tone: Tone }> = {
  interviewing: { label: "Interview in progress", tone: "accent" },
  queued: { label: "Waiting to be written", tone: "info" },
  writing: { label: "Writing", tone: "info" },
  ready: { label: "Ready for review", tone: "warning" },
  publishing: { label: "Publishing", tone: "info" },
  published: { label: "Published", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
};
