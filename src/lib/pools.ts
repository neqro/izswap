import { erc20Abi, getAddress, type Address, type PublicClient } from "viem";
import {
  ammoraAggregationExecutionRegistryAbi,
  discoverAmmoraPools,
  tokenPolicyRegistryAbi,
  type AmmoraSwapModel,
} from "@ammora-protocol/sdk";
import { ROUTE_DEPLOYMENT, WETH } from "./chain.ts";

/** One pool from SDK discovery, JSON-safe (bigints as strings). */
export type SnapshotPool = {
  model: AmmoraSwapModel;
  pool: Address;
  baseToken: Address;
  quoteToken: Address;
  creationBlock: string;
  /** dbc curves only: individually registered + enabled in the aggregation execution registry at snapshot time. */
  registered?: boolean;
};
export type SnapshotToken = { address: Address; symbol: string; name: string; decimals: number; aggregationSupported: boolean };
export type PoolSnapshot = {
  chainId: number;
  slot: string;
  sdkVersion: string;
  scannedToBlock: string;
  generatedAt: string;
  pools: SnapshotPool[];
  tokens: Record<string, SnapshotToken>;
};

const registryAbi = ammoraAggregationExecutionRegistryAbi;
const AGG_REGISTRY = ROUTE_DEPLOYMENT.aggregationExecutionRegistry;
if (!AGG_REGISTRY) throw new Error("The SDK route deployment has no aggregation execution registry");

/** Is this dbc curve individually registered & enabled for the aggregation router? (read-only) */
export const isCurveRegistered = async (client: PublicClient, pool: Address, blockNumber?: bigint): Promise<boolean> => {
  const cfg = (await client.readContract({
    address: AGG_REGISTRY,
    abi: registryAbi,
    functionName: "individualPoolConfig",
    args: [pool],
    ...(blockNumber ? { blockNumber } : {}),
  })) as readonly unknown[];
  return cfg[1] === true;
};

export const isAggregationToken = async (client: PublicClient, token: Address): Promise<boolean> =>
  (await client.readContract({
    address: ROUTE_DEPLOYMENT.tokenPolicyRegistry,
    abi: tokenPolicyRegistryAbi,
    functionName: "isAggregationRouterTokenSupported",
    args: [token],
  })) as boolean;

export const readTokenMeta = async (client: PublicClient, token: Address) => {
  const [symbol, name, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "name" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return { symbol, name, decimals: Number(decimals) };
};

/**
 * Incremental discovery through the SDK (`discoverAmmoraPools`) from `fromBlock` to the
 * finalized-ish head. GIWA's public RPC caps eth_getLogs at 10,000 blocks, so the
 * SDK window is pinned to that. Read-only.
 */
export const discoverSince = async (client: PublicClient, fromBlock: bigint, toBlock: bigint): Promise<SnapshotPool[]> => {
  if (toBlock < fromBlock) return [];
  const found = await discoverAmmoraPools({
    clients: [client],
    deployment: ROUTE_DEPLOYMENT,
    fromBlock,
    toBlock,
    initialWindow: 10_000n,
    maximumWindow: 10_000n,
  });
  return found
    .filter((p) => p.model === "dbc" || p.model === "concentrated" || p.model === "compounding" || p.model === "almm")
    .map((p) => ({
      model: p.model as AmmoraSwapModel,
      pool: getAddress(p.pool),
      baseToken: getAddress(p.baseToken),
      quoteToken: getAddress(p.quoteToken),
      creationBlock: p.creationBlock.toString(),
    }));
};

/** Pools the route client should consider: registered dbc curves (aggregation) + graduated pools (direct). */
export const routablePools = (pools: SnapshotPool[], tokens: Record<string, SnapshotToken>) => {
  const ok = (a: Address) => tokens[a.toLowerCase()]?.aggregationSupported !== false;
  const aggregationPools = pools
    .filter((p) => p.model === "dbc" && p.registered && ok(p.baseToken) && ok(p.quoteToken))
    .map((p) => ({ model: p.model, pool: p.pool, baseToken: p.baseToken, quoteToken: p.quoteToken }));
  const directPools = pools
    .filter((p) => (p.model === "concentrated" || p.model === "compounding") && ok(p.baseToken) && ok(p.quoteToken))
    .map((p) => ({ model: p.model, pool: p.pool, baseToken: p.baseToken, quoteToken: p.quoteToken }));
  return { aggregationPools, directPools };
};

export const isWeth = (a: string) => a.toLowerCase() === WETH.toLowerCase();
