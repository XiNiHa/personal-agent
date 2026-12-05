import type { Rule } from "../judge.ts";

export const stopped = "This turn was stopped because too many calls were held.";

export function turnBreaker() {
  // Thresholds from Codex ext/guardian-reviewer/src/circuit_breaker.rs.
  const recent: boolean[] = [];
  let consecutive = 0;
  return {
    stopped: false,
    record(review: NonNullable<Rule[4]>, allowed: boolean) {
      const denied = review === "deny" && !allowed;
      recent.push(denied);
      if (recent.length > 50) recent.shift();
      if (denied) consecutive++;
      else if (allowed && review !== "failed") consecutive = 0;
      this.stopped = consecutive >= 3 || recent.filter(Boolean).length >= 10;
      return this.stopped;
    },
  };
}
