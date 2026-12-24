export const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);

export class CircuitOpenError extends Error {
  readonly code = 'HTTP_CIRCUIT_OPEN';
  constructor(readonly host: string) {
    super(`目标 ${host} 熔断器开启，快速失败`);
    this.name = 'CircuitOpenError';
  }
}

interface HostState {
  failures: number;
  state: 'closed' | 'open' | 'half-open';
  openedAt: number;
  halfOpenTrialUsed: boolean;
}

export class RetryPolicy {
  constructor(
    readonly maxAttempts: number,
    readonly baseDelay: number,
    readonly maxDelay: number,
    readonly multiplier = 2,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly now: () => number = () => Date.now(),
    private readonly rng: () => number = () => Math.random(),
  ) {
    this.maxAttempts = Math.max(1, Math.floor(maxAttempts));
  }

  allowsRetry(method: string): boolean {
    return IDEMPOTENT_METHODS.has(method.toUpperCase());
  }

  backoffDelay(attempt: number): number {
    const ceiling = Math.min(this.maxDelay, this.baseDelay * (this.multiplier ** attempt));
    if (ceiling <= 0) return 0;
    return this.rng() * ceiling;
  }

  async retryAfterDelay(response: Response): Promise<number | null> {
    const raw = response.headers.get('retry-after');
    if (!raw) return null;
    const text = raw.trim();
    let delay: number | null = null;
    if (/^\d+$/.test(text)) delay = Number(text);
    else {
      const parsed = Date.parse(text);
      if (Number.isFinite(parsed)) delay = (parsed - this.now()) / 1000;
    }
    if (delay === null || delay < 0) return 0;
    return Math.min(delay, this.maxDelay);
  }
}

export class CircuitBreaker {
  private readonly hosts = new Map<string, HostState>();

  constructor(
    readonly failThreshold: number,
    readonly cooldownMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.failThreshold = Math.max(1, Math.floor(failThreshold));
  }

  private stateOf(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      state = { failures: 0, state: 'closed', openedAt: 0, halfOpenTrialUsed: false };
      this.hosts.set(host, state);
    }
    return state;
  }

  beforeCall(host: string): void {
    const state = this.stateOf(host);
    if (state.state !== 'open') {
      if (state.state === 'half-open' && state.halfOpenTrialUsed) throw new CircuitOpenError(host);
      return;
    }
    if (this.now() - state.openedAt >= this.cooldownMs) {
      state.state = 'half-open';
      state.halfOpenTrialUsed = true;
      return;
    }
    throw new CircuitOpenError(host);
  }

  recordSuccess(host: string): void {
    const state = this.stateOf(host);
    state.state = 'closed';
    state.failures = 0;
    state.halfOpenTrialUsed = false;
  }

  recordFailure(host: string): void {
    const state = this.stateOf(host);
    if (state.state === 'half-open') {
      state.state = 'open';
      state.openedAt = this.now();
      state.halfOpenTrialUsed = false;
      return;
    }
    state.failures += 1;
    if (state.failures >= this.failThreshold) {
      state.state = 'open';
      state.openedAt = this.now();
      state.halfOpenTrialUsed = false;
    }
  }

  state(host: string): string { return this.stateOf(host).state; }
  reset(): void { this.hosts.clear(); }
}

function intEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function floatEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

let breakerCache: { key: string; breaker: CircuitBreaker } | null = null;

export function getHttpResilience(): { retry: RetryPolicy; breaker: CircuitBreaker } {
  const maxAttempts = intEnv('ATLAS_HTTP_MAX_ATTEMPTS', 3);
  const baseDelay = floatEnv('ATLAS_HTTP_RETRY_BASE_DELAY', 0.5);
  const threshold = intEnv('ATLAS_HTTP_CIRCUIT_FAIL_THRESHOLD', 5);
  const cooldownSeconds = floatEnv('ATLAS_HTTP_CIRCUIT_COOLDOWN', 30);
  const key = `${threshold}:${cooldownSeconds}`;
  if (!breakerCache || breakerCache.key !== key) {
    breakerCache = { key, breaker: new CircuitBreaker(threshold, cooldownSeconds * 1000) };
  }
  const retry = new RetryPolicy(maxAttempts, baseDelay, 8.0, 2);
  return { retry, breaker: breakerCache.breaker };
}

export function resetHttpResilience(): void {
  breakerCache = null;
}
