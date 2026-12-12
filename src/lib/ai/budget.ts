/** Tracks token spend against a hard limit. Callers must check canSpend before each AI call. */
export class TokenBudget {
  private used: number;

  constructor(
    private readonly limit: number,
    used = 0,
  ) {
    this.used = used;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  canSpend(estimate: number): boolean {
    return estimate <= this.remaining;
  }

  record(tokens: number): void {
    this.used += tokens;
  }
}
