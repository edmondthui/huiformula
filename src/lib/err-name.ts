/** What a log line may say about an error: its name only (a message can carry a token, a URL or page text). */
export function errName(err: unknown): string {
  return err instanceof Error ? err.name : "unknown";
}
