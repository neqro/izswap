import { getAddress, type Address } from "viem";
import { TAMM_TOKEN_DECIMALS, TAMM_TOKEN_NAME, TAMM_TOKEN_SYMBOL } from "@ammora-protocol/sdk";
import { WETH } from "./chain.ts";
import { NATIVE } from "./swap.ts";
import { routablePools, type SnapshotPool, type SnapshotToken } from "./pools.ts";

/**
 * $tAMM (tAmm Coin), the Ammora Season 2 testnet token. Its name/symbol/decimals
 * come from the SDK's TAMM_* constants; the SDK does not export the token address,
 * so it is pinned here and re-checked on-chain against those constants at runtime.
 * Source: https://sepolia-explorer.giwa.io/token/0x10B3Cc2fc981277Ada576891CF649D0ABA768B06
 */
export const TAMM_ADDRESS = getAddress("0x10B3Cc2fc981277Ada576891CF649D0ABA768B06");

export type UiToken = {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  /** false when the SDK currently has no reviewed route for it */
  routable: boolean;
  note?: string;
};

export const buildTokenList = (pools: SnapshotPool[], tokens: Record<string, SnapshotToken>): UiToken[] => {
  // Only tokens of curves the aggregation registry has enabled are listed. Graduated
  // pools are still handed to the SDK's direct provider, but on GIWA Sepolia today none
  // of them returns a reviewed route, so listing their tokens would only show errors.
  const { aggregationPools } = routablePools(pools, tokens);
  const routableSet = new Set<string>();
  for (const p of aggregationPools) {
    routableSet.add(p.baseToken.toLowerCase());
    routableSet.add(p.quoteToken.toLowerCase());
  }
  const list: UiToken[] = [
    { address: NATIVE, symbol: "ETH", name: "Ether (native)", decimals: 18, routable: true },
    { address: getAddress(WETH), symbol: "WETH", name: "Wrapped Ether", decimals: 18, routable: true },
  ];
  // tAMM is not on the aggregation allowlist; it trades ETH <-> tAMM through its ARL V5 pool
  // with the SDK's ArlV5PoolClient + pinned native router (see lib/tamm-v5.ts).
  list.push({
    address: TAMM_ADDRESS,
    symbol: TAMM_TOKEN_SYMBOL,
    name: TAMM_TOKEN_NAME,
    decimals: TAMM_TOKEN_DECIMALS,
    routable: true,
    note: "ETH only · direct ARL V5 pool",
  });
  const seen = new Set(list.map((t) => t.address.toLowerCase()));
  const extra = [...routableSet]
    .filter((a) => !seen.has(a))
    .map((a) => tokens[a])
    .filter((t): t is SnapshotToken => !!t)
    .map((t) => ({ address: getAddress(t.address), symbol: t.symbol, name: t.name, decimals: t.decimals, routable: true }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
  return [...list, ...extra];
};
