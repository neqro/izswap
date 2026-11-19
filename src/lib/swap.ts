import type { Address, PublicClient, WalletClient } from "viem";
import {
  AMMORA_NATIVE_TOKEN,
  AmmoraRouteClient,
  giwaSepoliaAutoRouteCatalog,
  giwaSepoliaAutoRouteDeploymentCatalog,
  giwaSepoliaAutoRoutePoolProfiles,
  resolveAmmoraFinalizedHead,
  type AmmoraRouteQuote,
  type SafeSwapStatus,
} from "@ammora-protocol/sdk";
import { ROUTE_DEPLOYMENT } from "./chain.ts";
import { routablePools, type SnapshotPool, type SnapshotToken } from "./pools.ts";

export const NATIVE = AMMORA_NATIVE_TOKEN as Address;
/** Used as quote recipient before a wallet is connected. Quotes never move funds. */
export const QUOTE_PLACEHOLDER = "0x000000000000000000000000000000000000dEaD" as Address;

/**
 * Creates the SDK route client exactly as docs/giwa-auto-routing.md describes:
 * the reviewed GIWA auto-route catalog + deployment catalog + pool profiles, the
 * discovered pool inventory, and an explicit finalized verification block.
 * The same function is used by the browser UI and by scripts/verify-quote.ts.
 */
export const createRouteClient = async (
  client: PublicClient,
  pools: SnapshotPool[],
  tokens: Record<string, SnapshotToken>,
) => {
  const verificationBlock = await resolveAmmoraFinalizedHead([client], ROUTE_DEPLOYMENT.finality);
  const { aggregationPools, directPools } = routablePools(pools, tokens);
  const routes = await AmmoraRouteClient.create({
    client,
    routeCatalog: giwaSepoliaAutoRouteCatalog,
    deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
    factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
    pools: directPools,
    aggregationPools,
    verificationBlock,
  });
  return { routes, verificationBlock, aggregationPools, directPools };
};

export type QuoteInput = {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  slippageBps: number;
  recipient?: Address;
};

export const quote = (routes: AmmoraRouteClient, q: QuoteInput) =>
  routes.quoteExactIn({
    tokenIn: q.tokenIn,
    tokenOut: q.tokenOut,
    amountIn: q.amountIn,
    slippageBps: q.slippageBps,
    recipient: q.recipient ?? QUOTE_PLACEHOLDER,
  });

/**
 * Prepare + execute with the user's own wallet client. The SDK sends exact ERC-20
 * approvals when needed, simulates, submits, and reconciles the receipt.
 * Every signature happens in the user's wallet; IzSwap never holds a key.
 */
export const executeSwap = async (
  routes: AmmoraRouteClient,
  routeQuote: AmmoraRouteQuote,
  wallet: WalletClient,
  account: Address,
  onStatus?: (s: SafeSwapStatus) => void,
) => {
  const prepared = await routes.prepareExactIn(routeQuote, { payer: account, recipient: account });
  const result = await routes.execute(prepared, {
    wallet,
    sendApprovals: true,
    exactApproval: true,
    simulate: true,
    autoRefresh: true,
    onStatus,
  });
  return { prepared, result };
};
