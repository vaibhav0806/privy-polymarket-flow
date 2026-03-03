/**
 * Script 4: Redeem winnings + bridge back to Solana
 * - Reads state.json
 * - Checks if market resolved and order was filled
 * - Redeems winning CTF tokens → USDC via ConditionalTokens contract
 * - Bridges USDC from Polygon → Solana via deBridge DLN
 * - Polls until USDC arrives on Solana
 *
 * Run: npm run redeem
 */

import 'dotenv/config';
import { PrivyClient } from '@privy-io/server-auth';
import { createViemAccount } from '@privy-io/server-auth/viem';
import { createWalletClient, createPublicClient, http, parseAbi, parseUnits } from 'viem';
import { polygon } from 'viem/chains';
import fs from 'fs';

const CLOB_HOST = 'https://clob.polymarket.com';
const GAMMA_API = 'https://gamma-api.polymarket.com';
const DATA_API = 'https://data-api.polymarket.com';
const DEBRIDGE_API = 'https://dln.debridge.finance/v1.0';
const CHAIN_ID = 137;

// Solana chain IDs for deBridge
const SOLANA_CHAIN_ID = '7565164';
const USDC_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// Polymarket contracts
const CTF_ADDRESS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const USDC_ADDRESS = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const USDC_E_ADDRESS = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';

const CTF_ABI = parseAbi([
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets) external',
  'function balanceOf(address account, uint256 id) view returns (uint256)',
]);

const ERC20_ABI = parseAbi([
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
  redeemTxHash?: string;
  bridgeOutTxHash?: string;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const state: State = JSON.parse(fs.readFileSync('state.json', 'utf-8'));

  if (!state.marketId) throw new Error('No marketId in state.json — run bet script first');

  const privy = new PrivyClient(
    process.env.PRIVY_APP_ID!,
    process.env.PRIVY_APP_SECRET!,
  );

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

  // ── 1. Check market resolution status ─────────────────────────────────────

  console.log('Checking market status...');
  const marketRes = await fetch(`${GAMMA_API}/markets/${state.marketId}`);
  const market = await marketRes.json() as any;

  console.log(`  Market: ${market.question}`);
  console.log(`  Status: resolved=${market.resolved}, closed=${market.closed}`);

  if (!market.resolved) {
    console.log('Market not yet resolved — check back later');
    return;
  }

  // ── 2. Check order fill status ─────────────────────────────────────────────

  if (state.orderId) {
    console.log('Checking order status...');
    const orderRes = await fetch(`${DATA_API}/positions?market=${state.marketId}&user=${state.evmAddress}`);
    const positions = await orderRes.json() as any[];
    if (positions?.length > 0) {
      console.log(`  Filled size: ${positions[0]?.size}`);
    }
  }

  // ── 3. Check CTF token balance (winning positions) ─────────────────────────

  // conditionId maps to collateral; check if we hold any winning tokens
  // The conditionId in state is a bytes32 hex string
  const conditionIdBytes32 = state.marketId as `0x${string}`;

  // For a binary market, index sets are [1] (YES) and [2] (NO)
  // We try to redeem both — only the winning one will have balance
  const parentCollectionId = `0x${'00'.repeat(32)}` as `0x${string}`;

  // Polymarket always uses USDC.e as collateral — hardcode it
  // (native USDC may also be in the wallet from other operations, but CTF positions
  //  were created with USDC.e so redeemPositions must use USDC.e)
  const collateral = USDC_E_ADDRESS;
  console.log(`\nUsing collateral: USDC.e`);

  // ── 4. Redeem winning tokens ────────────────────────────────────────────────

  console.log('Redeeming CTF positions...');
  // Redeem both index sets — contract ignores zero-balance positions
  const redeemHash = await walletClient.writeContract({
    address: CTF_ADDRESS as `0x${string}`,
    abi: CTF_ABI,
    functionName: 'redeemPositions',
    args: [
      collateral as `0x${string}`,
      parentCollectionId,
      conditionIdBytes32,
      [1n, 2n], // YES and NO index sets
    ],
  });
  console.log('  Redeem tx:', redeemHash);

  // Wait for confirmation
  await publicClient.waitForTransactionReceipt({ hash: redeemHash, timeout: 300_000 });
  console.log('  Confirmed ✓');

  state.redeemTxHash = redeemHash;

  // ── 5. Check final USDC balance ────────────────────────────────────────────

  const finalBal = await publicClient.readContract({
    address: collateral as `0x${string}`,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [state.evmAddress as `0x${string}`],
  });

  const usdcAmount = finalBal.toString();
  console.log(`\nUSDC balance on Polygon: ${Number(finalBal) / 1e6} USDC`);

  if (finalBal === 0n) {
    console.log('No USDC to bridge back — position may have been zero');
    fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
    return;
  }

  // ── 6. Bridge back to Solana via deBridge ─────────────────────────────────

  console.log(`\nBridging ${Number(finalBal) / 1e6} USDC Polygon → Solana...`);

  // Approve deBridge to spend USDC (DLN uses a specific gate contract)
  // deBridge DLN source gate on Polygon: 0xeF4fB24aD0916217251F553c0596F8Edc630EB66
  const DEBRIDGE_GATE = '0xeF4fB24aD0916217251F553c0596F8Edc630EB66';
  const ERC20_APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

  const approveHash = await walletClient.writeContract({
    address: collateral as `0x${string}`,
    abi: ERC20_APPROVE_ABI,
    functionName: 'approve',
    args: [DEBRIDGE_GATE as `0x${string}`, finalBal],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveHash, timeout: 300_000 });
  console.log('  deBridge spend approved ✓');

  // Get bridge tx from deBridge
  const params = new URLSearchParams({
    srcChainId: CHAIN_ID.toString(),
    srcChainTokenIn: collateral,
    srcChainTokenInAmount: usdcAmount,
    dstChainId: SOLANA_CHAIN_ID,
    dstChainTokenOut: USDC_SOLANA,
    dstChainTokenOutRecipient: state.solanaAddress,
    srcChainOrderAuthorityAddress: state.evmAddress,
    dstChainOrderAuthorityAddress: state.solanaAddress,
    prependOperatingExpenses: 'true',
  });

  const quoteRes = await fetch(`${DEBRIDGE_API}/dln/order/create-tx?${params}`);
  if (!quoteRes.ok) throw new Error(`deBridge API error: ${await quoteRes.text()}`);
  const quote = await quoteRes.json() as any;

  // Submit EVM transaction
  console.log('Submitting bridge tx on Polygon...');
  const bridgeHash = await walletClient.sendTransaction({
    to: quote.tx.to as `0x${string}`,
    data: quote.tx.data as `0x${string}`,
    value: BigInt(quote.tx.value ?? '0'),
  });
  console.log('  Bridge tx:', bridgeHash);

  await publicClient.waitForTransactionReceipt({ hash: bridgeHash, timeout: 300_000 });
  console.log('  Confirmed on Polygon ✓');

  state.bridgeOutTxHash = bridgeHash;

  // ── 7. Poll deBridge status ────────────────────────────────────────────────

  console.log('Polling for fulfillment on Solana...');
  let orderIds: string[] = [];
  for (let i = 0; i < 24; i++) {
    await sleep(10000);
    const r = await fetch(`${DEBRIDGE_API}/dln/tx/${bridgeHash}/order-ids`);
    if (r.ok) {
      const body = await r.json() as any;
      orderIds = body.orderIds ?? [];
      if (orderIds.length > 0) break;
    }
  }

  if (orderIds.length > 0) {
    const orderId = orderIds[0];
    for (let i = 0; i < 60; i++) {
      await sleep(10000);
      const r = await fetch(`${DEBRIDGE_API}/dln/order/${orderId}/status`);
      const body = await r.json() as any;
      console.log(`  [${i + 1}/60] Status: ${body.status}`);
      if (body.status === 'Fulfilled' || body.status === 'ClaimedUnlock') {
        console.log(`\n✓ USDC arrived on Solana wallet: ${state.solanaAddress}`);
        break;
      }
    }
  }

  fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
  console.log('state.json updated');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
