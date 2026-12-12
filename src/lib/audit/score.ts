import type { Category, Finding, Severity } from "./types";

export const WEIGHTS: Record<Category, number> = {
  technical: 22,
  content: 23,
  onPage: 20,
  schema: 10,
  performance: 10,
  aiReadiness: 10,
  images: 5,
};

const DEDUCTION: Record<Severity, number> = { critical: 25, high: 10, medium: 4, low: 1 };
const PER_CODE_CAP = 30;

/**
 * Category score 0-100, or null when the category was not measured (never 0).
 * Deterministic part: 100 minus severity deductions, each finding code capped at 30.
 * When an AI score is supplied it is averaged in (rounded).
 */
export function categoryScore(
  findings: Finding[],
  category: Category,
  measured: boolean,
  aiScore?: number | null,
): number | null {
  if (!measured) return null;
  const perCode = new Map<string, number>();
  for (const f of findings) {
    if (f.category !== category) continue;
    perCode.set(f.code, (perCode.get(f.code) ?? 0) + DEDUCTION[f.severity]);
  }
  let deduction = 0;
  for (const total of perCode.values()) deduction += Math.min(total, PER_CODE_CAP);
  const deterministic = Math.max(0, 100 - deduction);
  if (typeof aiScore === "number") return Math.round((deterministic + aiScore) / 2);
  return deterministic;
}

export function computeScore(cats: Record<Category, number | null>): {
  score: number | null;
  partial: boolean;
  notMeasured: Category[];
} {
  const notMeasured: Category[] = [];
  let weighted = 0;
  let weightSum = 0;
  for (const category of Object.keys(WEIGHTS) as Category[]) {
    const value = cats[category];
    if (value === null || value === undefined) {
      notMeasured.push(category);
      continue;
    }
    weighted += value * WEIGHTS[category];
    weightSum += WEIGHTS[category];
  }
  return {
    score: weightSum === 0 ? null : Math.round(weighted / weightSum),
    partial: notMeasured.length > 0,
    notMeasured,
  };
}
