import { custom, http, type Transport } from "viem";

/**
 * Serialises public RPC calls with a minimum gap. GIWA's public RPC rate-limits
 * bursts, and the SDK fans out many reads with Promise.all. Adapted from the
 * official ammora-examples `pacedHttp` helper. Read-only; never signs.
 */
export const pacedHttp = (url: string, intervalMs = 120, retries = 4): Transport => {
  let tail: Promise<unknown> = Promise.resolve();
  let nextStart = 0;
  return (parameters) => {
    const base = http(url, { retryCount: 0, timeout: 20_000 })(parameters);
    return custom(
      {
        request: (args) => {
          const run = async () => {
            for (let attempt = 0; ; attempt++) {
              await new Promise((r) => setTimeout(r, Math.max(0, nextStart - Date.now())));
              try {
                return await base.request(args);
              } catch (error: any) {
                const msg = String(error?.details ?? error?.message ?? "");
                const limited = /rate limit|-32016|429|Too Many|timed out|timeout|fetch failed/i.test(msg) || error?.code === -32016 || error?.cause?.code === -32016;
                if (!limited || attempt >= retries) throw error;
                nextStart = Date.now() + intervalMs * 2 ** (attempt + 2);
              } finally {
                nextStart = Math.max(nextStart, Date.now() + intervalMs);
              }
            }
          };
          const result = tail.then(run);
          tail = result.catch(() => undefined);
          return result;
        },
      },
      { retryCount: 0 },
    )(parameters);
  };
};
