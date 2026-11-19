import { defineChain } from "viem";
import { giwaSepoliaAutoRoute } from "@ammora-protocol/sdk";

/** Everything below is read from the SDK's reviewed GIWA Sepolia auto-route deployment, never hard-coded. */
export const ROUTE_DEPLOYMENT = giwaSepoliaAutoRoute;
export const CHAIN_ID = giwaSepoliaAutoRoute.chainId; // 91342
export const RPC_URL = giwaSepoliaAutoRoute.rpcUrls[0]!;
export const EXPLORER_URL = giwaSepoliaAutoRoute.blockExplorerUrl!;
export const WETH = giwaSepoliaAutoRoute.wrappedNative;

export const giwaSepolia = defineChain({
  id: CHAIN_ID,
  name: giwaSepoliaAutoRoute.chainName,
  nativeCurrency: giwaSepoliaAutoRoute.nativeCurrency,
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "GIWA Sepolia Explorer", url: EXPLORER_URL } },
  testnet: true,
});

export const FAUCET_URL = "https://faucet.giwa.io/";
export const BRIDGE_URL = "https://sepolia-bridge.giwa.io/";
export const AMMORA_URL = "https://ammora.org/waitlist";
