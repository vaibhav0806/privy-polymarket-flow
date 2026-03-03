/**
 * Script 2: Bridge USDC from Solana → Polygon via deBridge DLN
 * - Reads wallet IDs from state.json
 * - Fetches a deBridge quote + transaction
 * - Signs the Solana tx with Privy, submits it
 * - Polls until USDC arrives on Polygon
 * - Updates state.json with the bridge tx hash
 *
 * Run: npm run bridge-in
 */

import 'dotenv/config';
import { PrivyClient } from '@privy-io/server-auth';
import { Connection, VersionedTransaction } from '@solana/web3.js';
import fs from 'fs';

// deBridge chain IDs
const SOLANA_CHAIN_ID = '7565164';
const POLYGON_CHAIN_ID = '137';

// Token addresses
const USDC_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_POLYGON = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'; // USDC.e — Polymarket collateral

const DEBRIDGE_API = 'https://dln.debridge.finance/v1.0';

// Amount to bridge — 1 USDC (6 decimals)
const AMOUNT_USDC = process.env.BRIDGE_AMOUNT_USDC ?? '1000000';

interface State {
  evmWalletId: string;
  evmAddress: string;
  solanaWalletId: string;
  solanaAddress: string;
  clob: { apiKey: string; secret: string; passphrase: string };
  bridgeTxHash?: string;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const state: State = JSON.parse(fs.readFileSync('state.json', 'utf-8'));
  const privy = new PrivyClient(
    process.env.PRIVY_APP_ID!,
    process.env.PRIVY_APP_SECRET!,
  );
  const connection = new Connection(
    process.env.SOLANA_RPC ?? 'https://api.mainnet-beta.solana.com',
  );

  let tStart = Date.now(), tQuote = 0, tSigned = 0, tSubmitted = 0, tConfirmed = 0, tIndexed = 0, tFulfilled = 0;

  // ── 1. Get deBridge quote + unsigned tx ────────────────────────────────────

  console.log(`Fetching deBridge quote: ${AMOUNT_USDC} USDC Solana → Polygon...`);

  const params = new URLSearchParams({
    srcChainId: SOLANA_CHAIN_ID,
    srcChainTokenIn: USDC_SOLANA,
    srcChainTokenInAmount: AMOUNT_USDC,
    dstChainId: POLYGON_CHAIN_ID,
    dstChainTokenOut: USDC_POLYGON,
    dstChainTokenOutRecipient: state.evmAddress,
    srcChainOrderAuthorityAddress: state.solanaAddress,
    dstChainOrderAuthorityAddress: state.evmAddress,
    prependOperatingExpenses: 'true',
  });

  const quoteRes = await fetch(`${DEBRIDGE_API}/dln/order/create-tx?${params}`);
  if (!quoteRes.ok) throw new Error(`deBridge API error: ${await quoteRes.text()}`);
  const quote = await quoteRes.json() as any;

  tQuote = Date.now();
  const estimation = quote.estimation;
  const amountOut = Number(estimation?.dstChainTokenOut?.amount ?? 0);
  const costs: any[] = estimation?.costsDetails ?? [];
  const operatingExpense = Number(costs.find((c: any) => c.type === 'OrderReward')?.payload?.feeAmount ?? 0);
  const protocolFees = costs
    .filter((c: any) => c.type !== 'OrderReward' && c.payload?.feeAmount)
    .reduce((sum: number, c: any) => sum + Number(c.payload.feeAmount), 0);

  console.log(`  Expected out:      ${amountOut / 1e6} USDC.e on Polygon`);
  console.log(`  Protocol fees:     ${protocolFees / 1e6} USDC (permanent)`);
  console.log(`  Operating expense: ${operatingExpense / 1e6} USDC (SOL rent deposit, returned after fulfillment)`);

  // ── 2. Sign with Privy Solana wallet ───────────────────────────────────────

  // deBridge returns a hex-encoded serialized VersionedTransaction
  const txData: string = quote.tx.data;
  const txBytes = Buffer.from(txData.replace(/^0x/, ''), 'hex');
  const unsignedTx = VersionedTransaction.deserialize(txBytes);

  // Refresh blockhash BEFORE signing — deBridge's blockhash may expire during
  // Privy's signing round-trip. We skip simulation (skipPreflight) to avoid
  // "blockhash not found" lag, then use the same blockhash for confirmation.
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  unsignedTx.message.recentBlockhash = blockhash;

  console.log('Signing Solana transaction with Privy...');

  const { signedTransaction: signedTx } = await privy.walletApi.solana.signTransaction({
    walletId: state.solanaWalletId,
    transaction: unsignedTx,
  });
  tSigned = Date.now();

  // ── 3. Submit to Solana ────────────────────────────────────────────────────

  console.log('Submitting to Solana...');
  const txHash = await connection.sendRawTransaction((signedTx as VersionedTransaction).serialize(), {
    skipPreflight: true, // public RPC load-balances across nodes — simulation sees stale state
    maxRetries: 5,
  });
  tSubmitted = Date.now();
  console.log('  Solana tx:', txHash);

  await connection.confirmTransaction({ signature: txHash, blockhash, lastValidBlockHeight }, 'confirmed');
  tConfirmed = Date.now();
  console.log('  Confirmed on Solana ✓');

  // ── 4. Poll deBridge for order status ─────────────────────────────────────

  console.log('Polling deBridge for order fulfillment...');

  // Get order IDs from Solana tx hash
  let orderIds: string[] = [];
  for (let i = 0; i < 24; i++) {
    await sleep(10000);
    console.log(`  Waiting for deBridge to index tx... [${i + 1}/24]`);
    const r = await fetch(`${DEBRIDGE_API}/dln/tx/${txHash}/order-ids`);
    if (r.ok) {
      const body = await r.json() as any;
      orderIds = body.orderIds ?? [];
      if (orderIds.length > 0) { tIndexed = Date.now(); break; }
    }
  }

  if (orderIds.length === 0) {
    console.warn('Could not retrieve order IDs — check https://app.debridge.finance/orders and Polygonscan for your wallet');
  } else {
    const orderId = orderIds[0];
    console.log('  deBridge order ID:', orderId);

    for (let i = 0; i < 60; i++) {
      await sleep(10000);
      const r = await fetch(`${DEBRIDGE_API}/dln/order/${orderId}/status`);
      const body = await r.json() as any;
      const status = body.status;
      console.log(`  [${i + 1}/60] Status: ${status}`);

      if (status === 'Fulfilled' || status === 'ClaimedUnlock') {
        tFulfilled = Date.now();
        console.log('✓ USDC arrived on Polygon!');
        break;
      }
    }
  }

  // ── 5. Stats + state ───────────────────────────────────────────────────────

  const amountIn = Number(AMOUNT_USDC);
  const totalDeducted = amountIn + operatingExpense + protocolFees;
  console.log('\n──── Bridge Stats ──────────────────────────────────────────────');
  console.log(`  Requested:             ${amountIn / 1e6} USDC`);
  console.log(`  Received on Polygon:   ${amountOut / 1e6} USDC.e`);
  console.log(`  Protocol fees:         ${protocolFees / 1e6} USDC (~${(protocolFees / amountIn * 100).toFixed(3)}% of amount)`);
  console.log(`  Operating expense:     ${operatingExpense / 1e6} USDC (SOL rent deposit, returned as SOL after fulfillment)`);
  console.log(`  Total wallet cost:     ${totalDeducted / 1e6} USDC`);
  console.log(`  ─`);
  console.log(`  Quote fetch:           ${tQuote - tStart}ms`);
  console.log(`  Privy signing:         ${tSigned - tQuote}ms`);
  console.log(`  Solana submission:     ${tSubmitted - tSigned}ms`);
  console.log(`  Solana confirmation:   ${tConfirmed - tSubmitted}ms`);
  if (tIndexed) console.log(`  deBridge indexing:     ${((tIndexed - tConfirmed) / 1000).toFixed(0)}s`);
  if (tFulfilled) {
    console.log(`  Bridge fulfillment:    ${((tFulfilled - (tIndexed || tConfirmed)) / 1000).toFixed(0)}s`);
    console.log(`  Total e2e:             ${((tFulfilled - tStart) / 1000).toFixed(0)}s`);
  }
  console.log('────────────────────────────────────────────────────────────────');

  state.bridgeTxHash = txHash;
  fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
  console.log('\nstate.json updated with bridgeTxHash');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
