export type Category = "technical" | "content" | "onPage" | "schema" | "performance" | "aiReadiness" | "images";

export type Severity = "critical" | "high" | "medium" | "low";

export interface Finding {
  code: string;
  category: Category;
  severity: Severity;
  url: string | null;
  message: string;
  evidence: Record<string, unknown>;
}
