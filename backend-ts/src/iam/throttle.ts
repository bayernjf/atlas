export const WINDOW_SECONDS = 600;
export const MAX_FAILURES = 5;

export class LoginThrottle {
  readonly windowSeconds: number;
  readonly maxFailures: number;
  private readonly failures = new Map<string, number[]>();

  constructor(windowSeconds = WINDOW_SECONDS, maxFailures = MAX_FAILURES) {
    this.windowSeconds = windowSeconds;
    this.maxFailures = maxFailures;
  }

  private window(key: string, now: number): number[] {
    let failures = this.failures.get(key);
    if (!failures) {
      failures = [];
      this.failures.set(key, failures);
    }
    const cutoff = now - this.windowSeconds;
    while (failures.length > 0 && failures[0]! <= cutoff) failures.shift();
    return failures;
  }

  isLocked(key: string, now: number): boolean {
    return this.window(key, now).length >= this.maxFailures;
  }

  recordFailure(key: string, now: number): void {
    this.window(key, now).push(now);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
