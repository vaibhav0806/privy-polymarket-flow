/**
 * Script 1: One-time setup
 * - Creates Privy EVM + Solana wallets
 * - Creates Polymarket CLOB API credentials (EOA mode, no Safe needed)
 * - Saves everything to state.json
 *
 * Run: npm run setup
 */

import 'dotenv/config';
import { PrivyClient } from '@privy-io/server-auth';
import { createViemAccount } from '@privy-io/server-auth/viem';
import { createWalletClient, http } from 'viem';
import { polygon } from 'viem/chains';
import { ClobClient } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import { ViemEthersSigner } from '../lib/adapter';
import fs from 'fs';

const CLOB_HOST = 'https://clob.polymarket.com';
const CHAIN_ID = 137;

async function main() {
  const privy = new PrivyClient(
    process.env.PRIVY_APP_ID!,
    process.env.PRIVY_APP_SECRET!,
  );

  // ── 1. Wallets ─────────────────────────────────────────────────────────────

  let evmWalletId = process.env.EVM_WALLET_ID;
  let evmAddress = process.env.EVM_WALLET_ADDRESS;
  let solanaWalletId = process.env.SOLANA_WALLET_ID;
  let solanaAddress = process.env.SOLANA_WALLET_ADDRESS;

  if (!evmWalletId) {
    console.log('Creating EVM wallet...');
    const w = await privy.walletApi.create({ chainType: 'ethereum' });
    evmWalletId = w.id;
    evmAddress = w.address;
    console.log('  EVM address:', evmAddress);
  } else {
    console.log('Using existing EVM wallet:', evmAddress);
  }

  if (!solanaWalletId) {
    console.log('Creating Solana wallet...');
    const w = await privy.walletApi.create({ chainType: 'solana' });
    solanaWalletId = w.id;
    solanaAddress = w.address;
    console.log('  Solana address:', solanaAddress);
  } else {
    console.log('Using existing Solana wallet:', solanaAddress);
  }

  // ── 2. Build viem wallet client ─────────────────────────────────────────────

  const account = await createViemAccount({
    privy,
    walletId: evmWalletId!,
    address: evmAddress as `0x${string}`,
  });

  const walletClient = createWalletClient({
    account,
    chain: polygon,
    transport: http(process.env.POLYGON_RPC ?? 'https://polygon-rpc.com'),
  });

  const provider = new ethers.providers.JsonRpcProvider(
    process.env.POLYGON_RPC ?? 'https://polygon-rpc.com',
    CHAIN_ID,
  );
  const signer = new ViemEthersSigner(walletClient, provider);

  // ── 3. CLOB API credentials ─────────────────────────────────────────────────
  // signatureType=0 (EOA) — no Safe required, simplest for testing

  console.log('Creating CLOB API credentials...');
  const tempClient = new ClobClient(CLOB_HOST, CHAIN_ID, signer);
  const creds = await tempClient.createOrDeriveApiKey();
  console.log('  API key:', creds.key);

  // ── 4. Save state ───────────────────────────────────────────────────────────

  const state = {
    evmWalletId,
    evmAddress,
    solanaWalletId,
    solanaAddress,
    clob: {
      apiKey: creds.key,
      secret: creds.secret,
      passphrase: creds.passphrase,
    },
  };

  fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
  console.log('\n✓ Setup complete — state saved to state.json');
  console.log('\nAdd to .env for future runs:');
  console.log(`EVM_WALLET_ID=${evmWalletId}`);
  console.log(`EVM_WALLET_ADDRESS=${evmAddress}`);
  console.log(`SOLANA_WALLET_ID=${solanaWalletId}`);
  console.log(`SOLANA_WALLET_ADDRESS=${solanaAddress}`);
  console.log(`CLOB_API_KEY=${creds.key}`);
  console.log(`CLOB_SECRET=${creds.secret}`);
  console.log(`CLOB_PASSPHRASE=${creds.passphrase}`);
  console.log(
    `\n⚠  Fund your Solana wallet with USDC before running bridge-in:\n  ${solanaAddress}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
