# Privy × Polymarket

A minimal research project demonstrating a full end-to-end flow for placing bets on [Polymarket](https://polymarket.com) using server-side wallets managed by [Privy](https://privy.io), with cross-chain USDC bridging via [deBridge](https://debridge.finance).

```
Solana (USDC)
    │
    │  deBridge DLN (Solana → Polygon)
    ▼
Polygon (USDC.e)
    │
    │  Polymarket CLOB
    ▼
CTF position tokens
    │
    │  ConditionalTokens.redeemPositions
    ▼
Polygon (USDC.e winnings)
    │
    │  deBridge DLN (Polygon → Solana)
    ▼
Solana (USDC)
```

---

## How it works

### Wallets — Privy Server SDK

All private keys are managed by [Privy's server wallet API](https://docs.privy.io/guide/server/wallets/). No keys ever touch this codebase. The setup script creates:

- **EVM wallet** (Polygon) — used for Polymarket approvals, CLOB orders, and CTF redemption
- **Solana wallet** — used as the source/destination for USDC bridging

Signing is done through Privy's API:
- EVM: `createViemAccount` from `@privy-io/server-auth/viem` wraps the Privy wallet as a viem `Account`, which is then used with viem's `WalletClient`
- Solana: `privy.walletApi.solana.signTransaction` signs a `VersionedTransaction` object directly

### Polymarket CLOB

Polymarket's Central Limit Order Book runs on top of [Gnosis Conditional Tokens Framework (CTF)](https://docs.gnosis.io/conditionaltokens/). Placing a bet means:

1. Approving USDC.e spend for three exchange contracts (`CTFExchange`, `NegRiskCTFExchange`, `NegRiskAdapter`)
2. Creating a signed limit order via [`@polymarket/clob-client`](https://github.com/Polymarket/clob-client)
3. The CLOB client requires an **ethers v5 Signer** — since we use viem, `lib/adapter.ts` bridges the two

The CLOB client is configured with **signatureType=0 (EOA)** — the simplest mode, no Safe multisig required.

Markets are discovered via the [Gamma API](https://gamma-api.polymarket.com). Each binary market has two CTF token IDs: `[yesTokenId, noTokenId]`.

**Important constraints:**
- Collateral token is **USDC.e** (`0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174`) — not native USDC
- Minimum order cost is **$1 USDC** (i.e. `size × price ≥ 1`)
- `clobTokenIds` is returned as a JSON string from Gamma and must be parsed

### Bridging — deBridge DLN

[deBridge DLN](https://dln.debridge.finance) is an intent-based cross-chain bridge. It works by creating a maker order on the source chain that solvers fulfill on the destination chain.

**Solana → Polygon (bridge-in):**
- REST API call to `https://dln.debridge.finance/v1.0/dln/order/create-tx` returns an unsigned Solana `VersionedTransaction`
- The transaction is signed with Privy (`walletApi.solana.signTransaction`) and submitted via `@solana/web3.js`
- deBridge locks ~0.017 SOL as rent for the order state account on Solana — this is returned after fulfillment
- `prependOperatingExpenses: true` means deBridge deducts its fee from the USDC **in addition to** your specified amount, so budget for ~0.65–0.70 USDC in operating costs on top of what you want to bridge
- Destination token is USDC.e (`0x2791...`) — Polymarket's collateral

**Polygon → Solana (bridge-out):**
- Same REST API, but source is EVM — returns calldata to execute via `walletClient.sendTransaction`
- Operating expenses are paid in POL (native gas token) via the tx `value` field
- Destination is SPL USDC on Solana (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`)

### Redemption — Gnosis CTF

After a market resolves, winning CTF tokens are redeemed via:

```solidity
ConditionalTokens.redeemPositions(
  collateralToken,   // must be USDC.e — the token used when the market was funded
  parentCollectionId, // 0x000...000 for top-level positions
  conditionId,       // bytes32 market identifier (stored in state.json as marketId)
  indexSets          // [1, 2] — tries both YES and NO; contract ignores zero-balance ones
)
```

---

## viem ↔ ethers v5 adapter

`lib/adapter.ts` implements a minimal `ethers.Signer` that delegates to a viem `WalletClient`. This is required because `@polymarket/clob-client` expects an ethers v5 signer for typed data signing and message signing.

Key detail: ethers v5's `_signTypedData` does not include a `primaryType` field — it's inferred from the `types` object. The adapter infers it by finding the type that is not referenced as a field type by any other type in the schema.

---

## Project structure

```
.
├── scripts/
│   ├── 1-setup.ts       # Create Privy wallets + Polymarket CLOB credentials
│   ├── 2-bridge-in.ts   # Bridge USDC: Solana → Polygon (USDC.e)
│   ├── 3-bet.ts         # Search market, approve USDC.e, place limit order
│   └── 4-redeem.ts      # Redeem winning CTF tokens, bridge USDC.e back to Solana
├── lib/
│   └── adapter.ts       # viem WalletClient → ethers v5 Signer adapter
├── state.json           # Runtime state (wallet IDs, order ID, market ID) — gitignored
├── .env                 # Secrets — gitignored
└── .env.example         # Template
```

State is passed between scripts via `state.json`.

---

## Setup

### Prerequisites

- Node.js 18+
- A [Privy](https://dashboard.privy.io) app with server wallet access enabled
- A Polygon RPC URL (Alchemy or Infura recommended over public RPC)
- A Solana RPC URL (Helius recommended)
- USDC on Solana mainnet to bridge in

### Install

```bash
npm install
```

### Configure

```bash
cp .env.example .env
```

Fill in:

```env
PRIVY_APP_ID=your_app_id
PRIVY_APP_SECRET=your_app_secret
POLYGON_RPC=https://polygon-mainnet.g.alchemy.com/v2/YOUR_KEY
SOLANA_RPC=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY
```

---

## Running the flow

### 1. Setup — create wallets and CLOB credentials

```bash
npm run setup
```

Creates an EVM wallet (Polygon) and a Solana wallet via Privy, then derives Polymarket CLOB API credentials from the EVM wallet signature. Saves everything to `state.json` and prints the wallet addresses.

Fund the wallets before proceeding:
- **Solana wallet** — USDC (for bridging) + SOL (for transaction fees, ~0.1 SOL recommended)
- **EVM/Polygon wallet** — POL (for gas, ~1 POL is plenty)

### 2. Bridge in — Solana USDC → Polygon USDC.e

```bash
BRIDGE_AMOUNT_USDC=1500000 npm run bridge-in
```

`BRIDGE_AMOUNT_USDC` is in raw units (6 decimals). `1500000` = 1.5 USDC.

> **Note:** deBridge adds ~0.65–0.70 USDC in operating expenses on top of your specified amount (Solana order state rent). Budget accordingly — your Solana wallet needs `BRIDGE_AMOUNT_USDC / 1e6 + ~0.70` USDC total.

The script polls deBridge until the order is fulfilled and USDC.e arrives on Polygon.

### 3. Bet — search market and place order

```bash
MARKET_QUERY="Bitcoin" BET_AMOUNT=2 BET_PRICE=0.50 BET_OUTCOME=yes npm run bet
```

| Variable | Default | Description |
|---|---|---|
| `MARKET_QUERY` | `"Bitcoin"` | Keyword to search Gamma API |
| `BET_AMOUNT` | `1` | Number of shares |
| `BET_PRICE` | `0.50` | Price per share (0.01–0.99) |
| `BET_OUTCOME` | `"yes"` | `"yes"` or `"no"` |

Minimum: `BET_AMOUNT × BET_PRICE ≥ 1` (Polymarket's $1 USDC floor).

The script approves USDC.e for all Polymarket exchange contracts (one-time, skipped on subsequent runs), then places a GTC limit order.

### 4. Redeem — claim winnings and bridge back

```bash
npm run redeem
```

Checks if the market has resolved. If yes, calls `redeemPositions` on the ConditionalTokens contract for both index sets (the contract ignores whichever side has zero balance), then bridges all USDC.e back to the Solana wallet via deBridge.

---

## Key gotchas

**USDC.e vs native USDC**
Polymarket uses USDC.e (`0x2791...`) as collateral, not native USDC (`0x3c49...`). If you have native USDC on Polygon (e.g. from a different bridge), `getBalanceAllowance` will return zero and orders will fail. The bridge-in script targets USDC.e directly.

**deBridge Solana fee budget**
Each deBridge order from Solana locks ~0.017 SOL as order state rent (returned after fulfillment). Additionally ~0.65–0.70 USDC is prepended as operating expenses. Always keep a buffer in your Solana wallet.

**Blockhash management**
Privy's signing round-trip is slow enough that a deBridge-provided blockhash can expire before the transaction is submitted. The bridge-in script fetches a fresh blockhash, patches it into the unsigned transaction, then signs and submits in one pass. `skipPreflight: true` is also set to avoid simulation errors from RPC load balancing across nodes with stale state.

**ethers v5 peer conflict**
`@polymarket/clob-client` requires ethers v5 while `@privy-io/server-auth` expects ethers v6. `.npmrc` sets `legacy-peer-deps=true` to install both. The viem adapter sidesteps the version conflict at runtime — viem handles all actual signing, ethers is only present to satisfy the CLOB client's type interface.

---

## Dependencies

| Package | Purpose |
|---|---|
| `@privy-io/server-auth` | Privy server SDK — wallet creation and signing |
| `@polymarket/clob-client` | Polymarket CLOB order creation and submission |
| `@solana/web3.js` | Solana RPC — transaction submission and confirmation |
| `viem` | EVM client — contract calls, transaction sending |
| `ethers` (v5) | Required by clob-client for typed data signing |
| `dotenv` | Environment variable loading |
| `tsx` | TypeScript execution without a build step |
