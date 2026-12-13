import { WEIGHTS } from "@/lib/audit/score";
import type { Category, Severity } from "@/lib/audit/types";

export const CATEGORY_ORDER = Object.keys(WEIGHTS) as Category[];

export const CATEGORY_LABEL: Record<Category, string> = {
  technical: "Technical",
  content: "Content",
  onPage: "On-page",
  schema: "Structured data",
  performance: "Speed",
  aiReadiness: "AI readiness",
  images: "Images",
};

export const CATEGORY_BLURB: Record<Category, string> = {
  technical: "Can search engines reach, read and index your pages?",
  content: "Is the writing useful, original and complete?",
  onPage: "Titles, descriptions, headings and links on each page.",
  schema: "Machine-readable markup that powers rich results.",
  performance: "How fast pages load for real visitors.",
  aiReadiness: "How easily AI assistants can quote and cite you.",
  images: "Alt text, formats and sizing.",
};

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Score → a hue on a red→green path (the "hui" of the brand). */
export function scoreHue(score: number): number {
  return Math.round(25 + (Math.max(0, Math.min(100, score)) / 100) * 120);
}
