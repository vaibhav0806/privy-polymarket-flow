/**
 * Script 3: Place a bet on Polymarket
 * - Reads state.json for wallet + CLOB credentials
 * - Searches Gamma API for a market by keyword
 * - Approves USDC spend (one-time, if not already done)
 * - Places a limit order via CLOB
 * - Updates state.json with the order ID
 *
 * Usage: MARKET_QUERY="Trump" BET_AMOUNT=1 BET_PRICE=0.5 npm run bet
 *
 * Env vars:
 *   MARKET_QUERY  — keyword to search (default: "Bitcoin")
 *   BET_AMOUNT    — size in USDC (default: 1)
 *   BET_PRICE     — price 0.01–0.99 (default: 0.50)
 *   BET_OUTCOME   — "yes" or "no" (default: "yes")
 */

import 'dotenv/config';
import { PrivyClient } from '@privy-io/server-auth';
import { createViemAccount } from '@privy-io/server-auth/viem';
import {
  createWalletClient,
  createPublicClient,
  http,
  parseAbi,
  parseUnits,
  maxUint256,
} from 'viem';
import { polygon } from 'viem/chains';
import { ClobClient, Side, OrderType } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import { ViemEthersSigner } from '../lib/adapter';
import fs from 'fs';

const CLOB_HOST = 'https://clob.polymarket.com';
const GAMMA_API = 'https://gamma-api.polymarket.com';
const CHAIN_ID = 137;

// Polymarket exchange contracts to approve
const USDC_ADDRESS = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'; // native USDC post-migration
const USDC_E_ADDRESS = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'; // USDC.e (legacy)
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const NEG_RISK_CTF_EXCHANGE = '0xC5d563A36AE78145C45a50134d48A1215220f80a';
const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';

const ERC20_ABI = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);


interface State {
  evmWalletId: string;
  evmAddress: string;
  solanaWalletId: string;
  solanaAddress: string;
  clob: { apiKey: string; secret: string; passphrase: string };
  orderId?: string;
  marketId?: string;
  tokenId?: string;
}

async function main() {
  const state: State = JSON.parse(fs.readFileSync('state.json', 'utf-8'));

  const query = process.env.MARKET_QUERY ?? 'Bitcoin';
  const betAmount = parseFloat(process.env.BET_AMOUNT ?? '1');
  const betPrice = parseFloat(process.env.BET_PRICE ?? '0.50');
  const betOutcome = (process.env.BET_OUTCOME ?? 'yes').toLowerCase();

  let tStart = Date.now(), tClients = 0, tMarket = 0, tOrder = 0;

  const privy = new PrivyClient(
    process.env.PRIVY_APP_ID!,
    process.env.PRIVY_APP_SECRET!,
  );

  // ── 1. Build clients ────────────────────────────────────────────────────────

  const account = await createViemAccount({
    privy,
    walletId: state.evmWalletId,
    address: state.evmAddress as `0x${string}`,
  });

  const walletClient = createWalletClient({
    account,
    chain: polygon,
    transport: http(process.env.POLYGON_RPC ?? 'https://polygon-rpc.com'),
  });

  const publicClient = createPublicClient({
    chain: polygon,
    transport: http(process.env.POLYGON_RPC ?? 'https://polygon-rpc.com'),
  });

  const provider = new ethers.providers.JsonRpcProvider(
    process.env.POLYGON_RPC ?? 'https://polygon-rpc.com',
    CHAIN_ID,
  );
  const signer = new ViemEthersSigner(walletClient, provider);
  tClients = Date.now();

  // ── 2. Approve USDC for exchange contracts (if needed) ─────────────────────

  // Determine which USDC Polymarket currently uses by checking balances
  const [nativeBalance, legacyBalance] = await Promise.all([
    publicClient.readContract({ address: USDC_ADDRESS as `0x${string}`, abi: ERC20_ABI, functionName: 'allowance', args: [state.evmAddress as `0x${string}`, CTF_EXCHANGE as `0x${string}`] }),
    publicClient.readContract({ address: USDC_E_ADDRESS as `0x${string}`, abi: ERC20_ABI, functionName: 'allowance', args: [state.evmAddress as `0x${string}`, CTF_EXCHANGE as `0x${string}`] }),
  ]);

  // Approve both just to be safe — zero-cost if already approved
  const usdcToCheck = [
    { addr: USDC_ADDRESS, label: 'native USDC', currentAllowance: nativeBalance },
    { addr: USDC_E_ADDRESS, label: 'USDC.e', currentAllowance: legacyBalance },
  ];

  for (const { addr, label, currentAllowance } of usdcToCheck) {
    if (currentAllowance === 0n) {
      console.log(`Approving ${label} for exchange contracts...`);
      for (const spender of [CTF_EXCHANGE, NEG_RISK_CTF_EXCHANGE, NEG_RISK_ADAPTER]) {
        const hash = await walletClient.writeContract({
          address: addr as `0x${string}`,
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [spender as `0x${string}`, maxUint256],
        });
        console.log(`  Approved ${spender.slice(0, 10)}... tx: ${hash}`);
      }
    }
  }

  // ── 2b. Swap native USDC → USDC.e if needed ───────────────────────────────
  // Polymarket uses USDC.e as collateral. If we have native USDC from bridging,
  // swap it via Uniswap V3 (0.05% fee tier, most liquid USDC/USDC.e pool).

  const [nativeUsdcBal, usdcEBal] = await Promise.all([
    publicClient.readContract({ address: USDC_ADDRESS as `0x${string}`, abi: ERC20_ABI, functionName: 'balanceOf', args: [state.evmAddress as `0x${string}`] }),
    publicClient.readContract({ address: USDC_E_ADDRESS as `0x${string}`, abi: ERC20_ABI, functionName: 'balanceOf', args: [state.evmAddress as `0x${string}`] }),
  ]);

  console.log(`\nBalances — native USDC: ${Number(nativeUsdcBal) / 1e6}, USDC.e: ${Number(usdcEBal) / 1e6}`);

  if (nativeUsdcBal > 0n && usdcEBal === 0n) {
    console.warn(
      `⚠  Have ${Number(nativeUsdcBal) / 1e6} native USDC but Polymarket needs USDC.e.\n` +
      `   Run "npm run bridge-in" to bridge USDC.e directly (bridge script already targets USDC.e).\n` +
      `   Or manually swap on https://quickswap.exchange then re-run.`,
    );
    process.exit(1);
  }

  // ── 3. Find market via Gamma API ────────────────────────────────────────────

  console.log(`\nSearching for market: "${query}"...`);
  const r = await fetch(
    `${GAMMA_API}/markets?active=true&closed=false&limit=5&_q=${encodeURIComponent(query)}`,
  );
  const markets = (await r.json()) as any[];

  if (!markets?.length) throw new Error(`No active markets found for "${query}"`);

  const market = markets[0];
  console.log(`  Market: ${market.question}`);
  console.log(`  Condition ID: ${market.conditionId}`);

  // clobTokenIds: [yesTokenId, noTokenId] — Gamma returns this as a JSON string
  const raw = market.clobTokenIds ?? '[]';
  const tokenIds: string[] = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (tokenIds.length < 2) throw new Error('Could not find token IDs for this market');

  const tokenId = betOutcome === 'yes' ? tokenIds[0] : tokenIds[1];
  const tickSize: string = market.minimumTickSize ?? '0.01';
  const negRisk: boolean = market.negRisk ?? false;

  // Fetch live orderbook for price context
  const bookRes = await fetch(`${CLOB_HOST}/book?token_id=${tokenId}`);
  const book = bookRes.ok ? await bookRes.json() as any : null;
  const bestBid = book?.bids?.[0]?.price ? parseFloat(book.bids[0].price) : null;
  const bestAsk = book?.asks?.[0]?.price ? parseFloat(book.asks[0].price) : null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  tMarket = Date.now();

  console.log(`  Outcome: ${betOutcome.toUpperCase()} — tokenId: ${tokenId}`);
  if (bestBid !== null) console.log(`  Orderbook: bid $${bestBid} / ask $${bestAsk} / mid $${mid!.toFixed(4)}`);
  console.log(`  Placing $${betAmount} at price ${betPrice} (tick: ${tickSize})`);

  // ── 4. Place order ──────────────────────────────────────────────────────────

  const clobClient = new ClobClient(
    CLOB_HOST,
    CHAIN_ID,
    signer,
    { key: state.clob.apiKey, secret: state.clob.secret, passphrase: state.clob.passphrase },
    0, // signatureType: EOA
    state.evmAddress,
  );

  // ── 3b. Check balance Polymarket sees ──────────────────────────────────────

  const balanceInfo = await clobClient.getBalanceAllowance({ asset_type: 'COLLATERAL' as any });
  console.log('\nPolymarket collateral balance/allowance:', JSON.stringify(balanceInfo, null, 2));

  // ── 4. Place order ──────────────────────────────────────────────────────────

  // Polymarket minimum: makerAmount (size * price) must be >= $1 USDC
  // e.g. at price 0.5 you need size >= 2; at price 0.9 you need size >= 2
  const minSize = Math.ceil(1 / betPrice);
  if (betAmount < minSize) {
    throw new Error(`BET_AMOUNT too small at price ${betPrice} — minimum size is ${minSize} (costs $${(minSize * betPrice).toFixed(2)} USDC)`);
  }

  const resp = await clobClient.createAndPostOrder({
    tokenID: tokenId,
    price: betPrice,
    side: Side.BUY,
    size: betAmount,
    orderType: OrderType.GTC,
    tickSize: tickSize as any,
    negRisk,
  });

  if (!resp.orderID || resp.errorMsg) {
    throw new Error(`Order failed: ${resp.errorMsg ?? JSON.stringify(resp)}`);
  }

  tOrder = Date.now();
  console.log('\n✓ Order placed!');
  console.log('  Order ID:', resp.orderID);
  console.log('  Status:', resp.status);

  const usdcCost = betAmount * betPrice;
  console.log('\n──── Order Stats ───────────────────────────────────────────────');
  console.log(`  Market:            ${market.question}`);
  console.log(`  Outcome:           ${betOutcome.toUpperCase()} @ $${betPrice}`);
  console.log(`  Shares:            ${betAmount} → cost $${usdcCost.toFixed(4)} USDC`);
  console.log(`  Max payout:        $${betAmount.toFixed(2)} | Max profit: $${(betAmount - usdcCost).toFixed(4)}`);
  console.log(`  Implied prob:      ${(betPrice * 100).toFixed(1)}%`);
  if (bestBid !== null && mid !== null) {
    const spread = bestAsk! - bestBid;
    const distFromMid = betPrice - mid;
    console.log(`  Best bid / ask:    $${bestBid} / $${bestAsk}`);
    console.log(`  Spread:            $${spread.toFixed(4)} (${(spread * 100).toFixed(2)}¢)`);
    console.log(`  vs mid ($${mid.toFixed(4)}):   ${distFromMid >= 0 ? '+' : ''}${distFromMid.toFixed(4)} (${distFromMid > 0 ? 'paid above mid' : distFromMid < 0 ? 'paid below mid' : 'at mid'})`);
    console.log(`  Matched instantly: ${resp.status === 'matched' ? 'yes (crossed spread)' : 'no (resting limit order)'}`);
  }
  console.log(`  ─`);
  console.log(`  Client init:       ${tClients - tStart}ms`);
  console.log(`  Market + book:     ${tMarket - tClients}ms`);
  console.log(`  Order placement:   ${tOrder - tMarket}ms`);
  console.log(`  Total:             ${tOrder - tStart}ms`);
  console.log('────────────────────────────────────────────────────────────────');

  // ── 5. Update state ────────────────────────────────────────────────────────

  state.orderId = resp.orderID;
  state.marketId = market.conditionId;
  state.tokenId = tokenId;
  fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
  console.log('state.json updated');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
