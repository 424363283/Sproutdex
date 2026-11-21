import { readFile } from 'node:fs/promises';
import { isAddress, parseSignature, parseUnits, verifyTypedData } from 'viem';
import { SendAssetTypes } from '@nktkas/hyperliquid/api/exchange';

const primaryType = 'HyperliquidTransaction:SendAsset';
const positiveDecimal = /^[0-9]{1,7}(\.[0-9]{1,6})?$/;

async function run() {
  const [command, manifestPath, signaturePath] = process.argv.slice(2);
  if (!manifestPath || (command !== 'typed-data' && !(command === 'submit' && signaturePath))) {
    throw new Error('Usage: node scripts/event-cash-signer.mjs typed-data manifest.json | submit manifest.json signature.txt');
  }

  const {
    SPROUT_REAL_EVENTS_NETWORK: network,
    SPROUT_REAL_EVENTS_CUSTODY: custody,
    SPROUT_REAL_EVENTS_TOKEN: token,
    SPROUT_REAL_EVENTS_MAX_TRANSFER: limit,
  } = process.env;
  if ((network !== 'mainnet' && network !== 'testnet') || !custody || !isAddress(custody) ||
      /^0x0{40}$/.test(custody) || !/^USDC:0x[0-9a-f]{32}$/.test(token ?? '') || !positiveDecimal.test(limit ?? '')) {
    throw new Error('The signer requires its own network, custody wallet, native USDC token and transfer cap configuration');
  }

  const { action, withdrawalId, sourceWallet } = JSON.parse(await readFile(manifestPath, 'utf8'));
  const testnet = network === 'testnet';
  const chainName = testnet ? 'Testnet' : 'Mainnet';
  const now = Date.now();
  if (typeof sourceWallet !== 'string' || sourceWallet.toLowerCase() !== custody.toLowerCase() ||
      typeof withdrawalId !== 'string' || !/^[1-9][0-9]*$/.test(withdrawalId) ||
      !action || action.type !== 'sendAsset' || action.hyperliquidChain !== chainName ||
      typeof action.destination !== 'string' || !isAddress(action.destination) ||
      /^0x0{40}$/.test(action.destination) || action.destination.toLowerCase() === custody.toLowerCase() ||
      action.sourceDex !== 'spot' || action.destinationDex !== 'spot' || action.fromSubAccount !== '' ||
      action.token !== token || typeof action.amount !== 'string' || !positiveDecimal.test(action.amount) ||
      parseUnits(action.amount, 6) <= 0n || parseUnits(action.amount, 6) > parseUnits(limit, 6) ||
      !Number.isSafeInteger(action.nonce) || action.nonce < now - 60 * 60_000 || action.nonce > now + 30_000) {
    throw new Error('The approved withdrawal does not match this signer configuration or the one-hour signing window');
  }

  const chainId = testnet ? 421614 : 42161;
  const message = {
    hyperliquidChain: chainName,
    destination: action.destination.toLowerCase(),
    sourceDex: 'spot',
    destinationDex: 'spot',
    token,
    amount: action.amount,
    fromSubAccount: '',
    nonce: action.nonce,
  };
  const data = {
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId, verifyingContract: '0x0000000000000000000000000000000000000000' },
    primaryType,
    types: SendAssetTypes,
    message,
  };

  if (command === 'typed-data') {
    const domain = [
      { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
    ];
    process.stdout.write(JSON.stringify({ ...data, types: { EIP712Domain: domain, ...data.types } }, null, 2) + '\n');
    return;
  }

  const signature = (await readFile(signaturePath, 'utf8')).trim();
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature) || !await verifyTypedData({ ...data, address: custody, signature })) {
    throw new Error('The signature does not authenticate the configured custody wallet and approved action');
  }
  const { r, s, yParity } = parseSignature(signature);
  const endpoint = testnet ? 'https://api.hyperliquid-testnet.xyz/exchange' : 'https://api.hyperliquid.xyz/exchange';
  const response = await fetch(endpoint, {
    method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: { type: 'sendAsset', signatureChainId: '0x' + chainId.toString(16), ...message },
      nonce: message.nonce,
      signature: { r, s, v: yParity + 27 },
    }),
  });
  const result = await response.json();
  const accepted = response.ok && result.status === 'ok' && result.response?.type === 'default';
  process.stdout.write(JSON.stringify({ withdrawalId, nonce: message.nonce, accepted }) + '\n');
  if (!accepted) process.exitCode = 1;
}

run().catch(error => {
  process.stderr.write(String(error.message) + '\n');
  process.exitCode = 1;
});
