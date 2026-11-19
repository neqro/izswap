/**
 * Builds src/data/pools.json: a read-only inventory of every pool the reviewed GIWA
 * auto-route factories created, discovered with the SDK's `discoverAmmoraPools`,
 * plus registry/token-policy flags. The browser loads it at start-up and only
 * scans newer blocks itself, so page load does not replay 5M+ blocks of logs.
 *
 *   npm run pools:snapshot            (resumable; re-run until it prints DONE)
 *
 * With an existing src/data/pools.json it only scans blocks after that snapshot
 * (set IZSWAP_FULL_RESCAN=1 to rebuild from the factories' start block).
 * Progress is cached in IZSWAP_SCAN_CACHE (default /tmp/izswap-snapshot-cache.json);
 * the cache is deleted once the snapshot is written.
 *
 * Never signs or sends anything. No private key is used.
 */
import { createPublicClient, getAddress, type Address } from "viem";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { giwaSepoliaAutoRoute } from "@ammora-protocol/sdk";
import { pacedHttp } from "../src/lib/paced.ts";
import { RPC_URL, WETH, giwaSepolia } from "../src/lib/chain.ts";
import { discoverSince, isAggregationToken, isCurveRegistered, readTokenMeta, type PoolSnapshot, type SnapshotPool, type SnapshotToken } from "../src/lib/pools.ts";

const CACHE = process.env.IZSWAP_SCAN_CACHE ?? "/tmp/izswap-snapshot-cache.json";
const OUT = new URL("../src/data/pools.json", import.meta.url);
const BUDGET_MS = Number(process.env.IZSWAP_BUDGET_MS ?? "100000");
const deadline = Date.now() + BUDGET_MS;
const client = createPublicClient({ chain: giwaSepolia, transport: pacedHttp(RPC_URL, 70) });

type Cache = { next: string; end: string; windows: string[]; pools: SnapshotPool[]; poolsDone: number; tokens: Record<string, SnapshotToken>; registryDone: boolean };
const fresh = (): Cache => {
  // Incremental mode: continue from the committed snapshot instead of replaying all history.
  if (existsSync(OUT) && process.env.IZSWAP_FULL_RESCAN !== "1") {
    const prev = JSON.parse(readFileSync(OUT, "utf8")) as PoolSnapshot;
    if (prev.slot === giwaSepoliaAutoRoute.slot) {
      // re-check curves that were not registered yet: the registration worker may have added them
      const pools = prev.pools.map((p) => (p.model === "dbc" && p.registered === false ? { ...p, registered: undefined } : p));
      return { next: (BigInt(prev.scannedToBlock) + 1n).toString(), end: "", windows: [], pools, poolsDone: 0, tokens: prev.tokens, registryDone: false };
    }
  }
  return { next: giwaSepoliaAutoRoute.factories[0]!.startBlock.toString(), end: "", windows: [], pools: [], poolsDone: 0, tokens: {}, registryDone: false };
};
const cache: Cache = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : fresh();
const save = () => writeFileSync(CACHE, JSON.stringify(cache));

if (!cache.end) cache.end = ((await client.getBlockNumber()) - 12n).toString();
const end = BigInt(cache.end);
const W = 10_000n;
const factories = giwaSepoliaAutoRoute.factories.map((f) => f.address);

// 1) cheap raw log pass: which 10k windows contain any factory event
while (BigInt(cache.next) <= end && Date.now() < deadline) {
  const batch: [bigint, bigint][] = [];
  for (let i = 0n; i < 4n; i++) {
    const f = BigInt(cache.next) + i * W;
    if (f > end) break;
    batch.push([f, f + W - 1n > end ? end : f + W - 1n]);
  }
  const t0 = Date.now();
  const res = await Promise.all(batch.map(([f, t]) => client.getLogs({ address: factories, fromBlock: f, toBlock: t })));
  if (process.env.DEBUG) console.log("batch", batch[0]![0], Date.now() - t0, "ms");
  void t0;
  res.forEach((logs, i) => logs.length && cache.windows.push(batch[i]![0].toString()));
  cache.next = (batch.at(-1)![1] + 1n).toString();
  save();
}
// 2) SDK discovery (authenticated pools) only inside windows that had events
while (BigInt(cache.next) > end && cache.poolsDone < cache.windows.length && Date.now() < deadline) {
  const from = BigInt(cache.windows[cache.poolsDone]!);
  const to = from + W - 1n > end ? end : from + W - 1n;
  for (const p of await discoverSince(client, from, to)) {
    if (!cache.pools.some((x) => x.pool.toLowerCase() === p.pool.toLowerCase())) cache.pools.push(p);
  }
  cache.poolsDone++;
  save();
}
// 3) token metadata + aggregation token policy
if (cache.poolsDone >= cache.windows.length && BigInt(cache.next) > end) {
  const addrs = new Set<Address>([getAddress(WETH)]);
  for (const p of cache.pools) { addrs.add(p.baseToken); addrs.add(p.quoteToken); }
  for (const a of addrs) {
    if (Date.now() > deadline) break;
    const key = a.toLowerCase();
    if (cache.tokens[key]) continue;
    try {
      const meta = await readTokenMeta(client, a);
      cache.tokens[key] = { address: a, ...meta, aggregationSupported: await isAggregationToken(client, a) };
    } catch {
      cache.tokens[key] = { address: a, symbol: "?", name: "unknown", decimals: 18, aggregationSupported: false };
    }
    save();
  }
  // 4) registry status for launch curves
  if (Object.keys(cache.tokens).length >= addrs.size && !cache.registryDone) {
    for (const p of cache.pools) {
      if (Date.now() > deadline) break;
      if (p.model !== "dbc" || p.registered !== undefined) continue;
      p.registered = await isCurveRegistered(client, p.pool, end);
      save();
    }
    cache.registryDone = cache.pools.every((p) => p.model !== "dbc" || p.registered !== undefined);
    save();
  }
}

if (cache.registryDone) {
  const snapshot: PoolSnapshot = {
    chainId: giwaSepoliaAutoRoute.chainId,
    slot: giwaSepoliaAutoRoute.slot,
    sdkVersion: "0.3.10",
    scannedToBlock: cache.end,
    generatedAt: new Date().toISOString(),
    pools: cache.pools,
    tokens: cache.tokens,
  };
  mkdirSync(new URL("../src/data/", import.meta.url), { recursive: true });
  writeFileSync(OUT, JSON.stringify(snapshot, null, 1));
  rmSync(CACHE, { force: true });
  const reg = cache.pools.filter((p) => p.registered);
  console.log(`DONE: ${cache.pools.length} pools, ${reg.length} registered curves, snapshot block ${cache.end}`);
  for (const p of reg) console.log(`  ${cache.tokens[p.baseToken.toLowerCase()]?.symbol} ${p.baseToken} curve ${p.pool}`);
} else {
  console.log(`PARTIAL: scanned to ${cache.next}/${cache.end}, discovery ${cache.poolsDone}/${cache.windows.length}, tokens ${Object.keys(cache.tokens).length}. Re-run to continue.`);
}
