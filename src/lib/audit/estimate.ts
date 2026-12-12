/**
 * Upper-bound token estimate for a full audit's AI steps: business type + per-page
 * content quality and AI readiness + action plan with its findings payload.
 * Recalibrated after the first real runs.
 */
export function estimateAuditTokens(pageCount: number, sampleSize: number): number {
  return 3_000 + sampleSize * 2 * 2_500 + 4_000 + Math.min(pageCount, 100) * 40;
}
