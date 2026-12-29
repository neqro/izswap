# IzSwap: a GIWA Sepolia swap built with the Ammora SDK

![IzSwap screenshot](docs/screenshot.png)

IzSwap is a small, static, single-page token swap for **GIWA Sepolia** (chain ID `91342`).
Every quote, approval and swap is built in the browser by the
[Ammora SDK](https://www.npmjs.com/package/@ammora-protocol/sdk) (`@ammora-protocol/sdk@0.4.4`, pinned exactly)
and signed by the user in their own wallet. No backend, no API keys, no private keys, no custody.

It was built for the **Ammora Season 2 Builder mission**: ship an exchange built with the Ammora SDK.

> ⚠️ **Testnet only.** Tokens on GIWA Sepolia have no real value. This is not financial advice and not an official Ammora app.

## Features

- Connect any injected EIP-1193 wallet (MetaMask, Rabby, …). The app adds or switches to GIWA Sepolia automatically.
- Token selector: native ETH, WETH, $tAMM, and every token that has an Ammora pool registered for routing.
- **$tAMM swaps (ETH ↔ tAMM)** through its ARL V5 pool with the SDK's `ArlV5PoolClient` and the SDK-pinned V5 native router. tAMM routes directly through its pool, not the Ammora aggregation router.
- Live balances, a live quote, minimum received, route (pool and execution contract), approvals needed, and the quote's validity window.
- Slippage setting (0.5% / **1% default** / 2% / custom up to 10%).
- Swap button that prepares and executes through the SDK with exact approvals and simulation before sending. Every step links to the explorer.
- Plain-English error messages for SDK error codes, wallet rejections, low balances and RPC rate limits.
- Quotes always read from the public GIWA RPC (never the wallet provider) through one shared ~14 req/s budget with a
  high-priority lane for quotes and a low lane for the background pool scan. Input is debounced, stale requests are
  discarded, every quote has a 15 s timeout, and an amount a curve cannot fill gets a "max that fills now" estimate.
- Wallet: silent reconnect with `eth_accounts`, one in-flight `eth_requestAccounts` (no MetaMask -32001), and wallet
  errors shown on their own line so they never block quoting.
- Testnet banner, faucet and bridge links, and a "Built with the Ammora SDK" footer.
- **Launchpad tab** (Ammora Builder Program): register your own launch Config with a 1% / 1.5% / 2% owner-fee preset
  (economics cloned from the reviewed test profile, Config #10; Partner fee/leftover/LP recipients = your wallet),
  launch tokens on a bonding curve, buy/sell curves through the Swap tab, and watch graduation progress with a
  permissionless migration preview. Every transaction is planned, simulated and shown as a preview before signing.
  Verify read-only with `npx tsx scripts/verify-launchpad.ts` (simulates registration at all fee presets, a token
  launch, and a live curve read; sends nothing).

## How it uses the Ammora SDK

All chain data comes from the SDK's reviewed **GIWA Sepolia auto-route generation** (`giwaSepoliaAutoRoute`, slot
`v4-auto-route-20260917`). Nothing is guessed: the RPC URL, explorer, WETH address, factories, registries and routers
are read from the SDK objects (see `src/lib/chain.ts`).

| Step | SDK API | Where |
| --- | --- | --- |
| Pool inventory | `discoverAmmoraPools({ deployment: giwaSepoliaAutoRoute, … })` over the reviewed factories | `src/lib/pools.ts`, `scripts/build-pool-snapshot.ts` |
| Route policy flags | `ammoraAggregationExecutionRegistryAbi.individualPoolConfig`, `tokenPolicyRegistryAbi.isAggregationRouterTokenSupported` | `src/lib/pools.ts` |
| Finalized verification block | `resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality)` | `src/lib/swap.ts` |
| Route client | `AmmoraRouteClient.create({ client, routeCatalog: giwaSepoliaAutoRouteCatalog, deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog, factoryProfiles: giwaSepoliaAutoRoutePoolProfiles, pools, aggregationPools, verificationBlock })` | `src/lib/swap.ts` |
| Quote | `routes.quoteExactIn({ tokenIn, tokenOut, amountIn, slippageBps, recipient })` | `src/lib/swap.ts` |
| Prepare + execute | `routes.prepareExactIn(quote, { payer, recipient })` → `routes.execute(prepared, { wallet, sendApprovals: true, exactApproval: true, simulate: true, autoRefresh: true, onStatus })` | `src/lib/swap.ts` |
| Native ETH | `AMMORA_NATIVE_TOKEN` | `src/lib/swap.ts` |
| $tAMM metadata | `TAMM_TOKEN_SYMBOL`, `TAMM_TOKEN_NAME`, `TAMM_TOKEN_DECIMALS`, `TAMM_GIWA_SEPOLIA_WETH` | `src/lib/tokens.ts`, `src/lib/tamm-v5.ts` |
| $tAMM quote + plan | `new ArlV5PoolClient(client, () => catalog, pool).planNativeSwapExactIn({ asset: 'native-in' \| 'native-out', … }, giwaSepoliaArlV5NativeRouter)` | `src/lib/tamm-v5.ts` |
| $tAMM receipt check | `decodeArlV5NativeSwapReceipt(receipt, { binding, pool, sender, recipient, amountIn, minAmountOut, … })` | `src/lib/tamm-v5.ts` |

`wallet` is a viem `WalletClient` built on `window.ethereum`, so the user's own wallet signs every approval and swap.

### Pool snapshot

GIWA's public RPC caps `eth_getLogs` at 10,000 blocks, and the reviewed factories start at block 36,220,000. Replaying
that history in every visitor's browser would be slow and would hit rate limits. So `npm run pools:snapshot` runs the
same SDK discovery in Node and writes `src/data/pools.json`. The page loads that file, then scans only the blocks after
it (up to ~300k blocks) for new pools. The GitHub Actions workflow refreshes the snapshot on every deploy and once a day.
The snapshot is only a list of candidates. The SDK still verifies each pool's provenance, registration and token policy
when it builds a route.

### $tAMM: direct ARL V5 pool route

$tAMM (`0x10B3Cc2fc981277Ada576891CF649D0ABA768B06`, 6 decimals) is not on the aggregation allowlist
(`isAggregationRouterTokenSupported` is `false` at the auto-route TokenPolicyRegistry), so `AmmoraRouteClient` still
refuses it with `ARLORA_CONTRACT_UNSUPPORTED_TOKEN`. It does trade in an **ARL V5 compounding pool**
(`0x1EF92A6a9BB4bBed2b385Dd5E688F88e7965BCf8`, tAMM/WETH) made by the V5 factory
`0xC0Fc168DeD39DA53C11D5082D9303216C3c37375`, which SDK 0.3.10 pins in `giwaSepoliaArlV5NativeRouter.factory`.
IzSwap uses the SDK's own V5 client for it:

- The SDK has no built-in V5 catalog, so `src/lib/tamm-v5.ts` pins one (`abiVersion: 'arl-public-v5.1'`, swap-only
  capability). Each address was read from the SDK-pinned factory's getters, each runtime hash is `keccak256` of the live
  code, each start block is the contract's creation block, and all six contracts plus the pool are source-verified on the
  GIWA explorer.
- Before every quote and every plan, `ArlV5PoolClient` re-checks those runtime hashes and the wiring, the pool's clone
  code, factory membership, controller registration, fee policy hash and the token policy at one mined block.
- `planNativeSwapExactIn` then checks the pinned native router (`0x4FC91b90087288520A7bB4aA7Ab5441bb4E9C496`): its
  runtime hash, its WETH / execution-registry / token-policy wiring, that the registry admits this exact pool, and that
  the router token policy allows tAMM and WETH. It returns the min-out (from your slippage) and an exact approval plan.
- Buys send ETH (no approval). Sells approve exactly the tAMM sold to the **router**, never the pool.
- Before signing, IzSwap re-plans for your address, eth_call-simulates the swap, and after the receipt requires exactly
  one matching router event with the reviewed input and minimum.
- Only ETH ↔ tAMM is supported on this route.

## Run locally

```bash
npm ci
npm run dev            # http://localhost:5173
npm run build          # type-check + production build into dist/
npm run preview        # serve dist/
```

Read-only checks against the live GIWA Sepolia RPC (they never sign or send anything):

```bash
npm run verify:quote     # real quotes through the same code path as the UI
npm run time:quotes      # read-only timing of ETH <-> tAMM plans (0.0001 / 0.01 / 0.1 / 1 ETH, 1000 tAMM)
npm run time:routes      # read-only timing of route-client build, pool scan and ETH -> GIWA quotes
npm run pools:snapshot   # refresh src/data/pools.json (re-run until it prints DONE)
```

## Deploy to GitHub Pages

`vite.config.ts` uses `base: './'`, so `dist/` works under any sub-path (for example `https://<user>.github.io/izswap/`).
`.github/workflows/deploy.yml` builds and deploys on every push to `main`, on manual dispatch, and daily.
In the repository settings, set **Pages → Source → GitHub Actions**.

## Current testnet limitations (checked at block ~41.74M)

- **$tAMM trades only against ETH, through its ARL V5 pool** (see above). It is still not on the aggregation allowlist,
  so tAMM ↔ other tokens is not offered. If Ammora adds tAMM to the aggregation allowlist, the aggregation route can be
  used as well. The V5 catalog in `src/lib/tamm-v5.ts` is pinned by this app, not shipped by Ammora; if Ammora upgrades
  those contracts the runtime-hash check fails closed and the tAMM quote shows an error instead of routing.
- **Only launch curves registered in the aggregation registry route.** Of 155 discovered pools, 6 curves are
  individually registered (AIV4C, AISDK, AUAUTO, GWT, GIWA, SNOT). The graduated concentrated and compounding pools are
  handed to the SDK's direct provider, but on GIWA Sepolia they currently return "no reviewed route".
- ETH ↔ WETH is a 1:1 wrap, not a swap, so the UI does not quote it.

## Security

- No private keys, seed phrases or secrets anywhere in the code or the build.
- No backend. The page talks to the public GIWA Sepolia RPC and to your wallet only.
- Approvals are exact (`exactApproval: true`; on the tAMM route the SDK's exact router approval) and every swap is simulated first.

## License

MIT. Built with the Ammora SDK. Not affiliated with Ammora or GIWA.
