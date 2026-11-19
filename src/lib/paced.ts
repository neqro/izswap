import { custom, http, type Transport } from "viem";

/**
 * Rate-aware transport for GIWA's public RPC (measured: ~20 requests/s per IP before it answers
 * 429 / -32016 "over rate limit"). Adapted from the official ammora-examples `pacedHttp` helper.
 *
 * - One shared budget per RPC URL (default ~14 req/s, 6 in flight), so every client in the page
 *   together stays under the limit instead of tripping it and getting reads silently dropped.
 * - Two priorities on that budget: quotes ("high") always go before the background pool scan
 *   and metadata checks ("low"), so a scan can never sit in front of a quote.
 * - Rate-limit / transient errors back off exponentially and retry. Read-only; never signs.
 */
type Lane = "high" | "low";
type Budget = { inFlight: number; nextStart: number; queues: Record<Lane, (() => void)[]>; gapMs: number; concurrency: number };
const budgets = new Map<string, Budget>();

const budgetFor = (url: string, gapMs: number, concurrency: number): Budget => {
  let b = budgets.get(url);
  if (!b) { b = { inFlight: 0, nextStart: 0, queues: { high: [], low: [] }, gapMs, concurrency }; budgets.set(url, b); }
  return b;
};

const pump = (b: Budget) => {
  while (b.inFlight < b.concurrency) {
    const next = b.queues.high.shift() ?? b.queues.low.shift();
    if (!next) return;
    b.inFlight++;
    const wait = Math.max(0, b.nextStart - Date.now());
    b.nextStart = Math.max(b.nextStart, Date.now()) + b.gapMs;
    setTimeout(next, wait);
  }
};

export const pacedHttp = (
  url: string,
  opts: { gapMs?: number; concurrency?: number; retries?: number; timeoutMs?: number; lane?: Lane } = {},
): Transport => {
  const b = budgetFor(url, opts.gapMs ?? 70, opts.concurrency ?? 6);
  const lane = opts.lane ?? "high";
  const retries = opts.retries ?? 4;
  const acquire = () => new Promise<void>((r) => { b.queues[lane].push(r); pump(b); });
  const release = () => { b.inFlight--; pump(b); };
  return (parameters) => {
    const base = http(url, { retryCount: 0, timeout: opts.timeoutMs ?? 12_000 })(parameters);
    return custom(
      {
        request: async (args) => {
          for (let attempt = 0; ; attempt++) {
            await acquire();
            try {
              return await base.request(args);
            } catch (error: any) {
              const msg = String(error?.details ?? error?.message ?? "");
              const limited = /rate limit|-32016|429|Too Many|timed out|timeout|fetch failed|Failed to fetch/i.test(msg) || error?.code === -32016 || error?.cause?.code === -32016 || error?.status === 429;
              if (!limited || attempt >= retries) throw error;
              b.nextStart = Math.max(b.nextStart, Date.now() + 200 * 2 ** attempt);
            } finally {
              release();
            }
          }
        },
      },
      { retryCount: 0 },
    )(parameters);
  };
};
