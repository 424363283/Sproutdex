import { createConfig, disconnect, getConnections, getConnectors, http, injected, reconnect, watchConnectors, type Connector } from '@wagmi/core';
import { arbitrum, arbitrumSepolia, mainnet } from 'viem/chains';
import { isAddress, type EIP1193Provider } from 'viem';
import type { Address } from './types';
import bitgetIcon from './wallet-icons/bitget.png?no-inline';
import metaMaskIcon from './wallet-icons/metamask.png?no-inline';
import okxIcon from './wallet-icons/okx.png?no-inline';
import rabbyIcon from './wallet-icons/rabby.png?no-inline';
import rainbowIcon from './wallet-icons/rainbow.png?no-inline';
import trustIcon from './wallet-icons/trust.png?no-inline';

export type WalletConnection = { connector: Connector; provider: EIP1193Provider };
export type WalletOption = { id: string; name: string; icon?: string; installUrl?: string; connection?: WalletConnection };
export { connect as connectWallet, disconnect as disconnectWallet, getConnections, watchConnections } from '@wagmi/core';
export { UserRejectedRequestError } from 'viem';

export function safeAddress(value: string | undefined): Address | undefined {
  return value && isAddress(value, { strict: false }) ? value.toLowerCase() as Address : undefined;
}

export const walletCatalog = [
  { id: 'metamask', rdns: 'io.metamask', name: 'MetaMask', icon: metaMaskIcon, installUrl: 'https://metamask.io/download/' },
  { id: 'trust', rdns: 'com.trustwallet.app', name: 'Trust Wallet', icon: trustIcon, installUrl: 'https://trustwallet.com/browser-extension' },
  { id: 'rainbow', rdns: 'me.rainbow', name: 'Rainbow', icon: rainbowIcon, installUrl: 'https://rainbow.me/download' },
  { id: 'okx', rdns: 'com.okex.wallet', name: 'OKX Wallet', icon: okxIcon, installUrl: 'https://web3.okx.com/download' },
  { id: 'bitget', rdns: 'com.bitget.web3', name: 'Bitget Wallet', icon: bitgetIcon, installUrl: 'https://web3.bitget.com/wallet-download?type=2' },
] as const;

const additionalWallets = [
  { id: 'rabby', rdns: 'io.rabby', name: 'Rabby', icon: rabbyIcon },
  { id: 'coinbase', rdns: 'com.coinbase.wallet', name: 'Coinbase Wallet' },
] as const;
const knownWallets = [...walletCatalog, ...additionalWallets];

type WalletId = typeof knownWallets[number]['id'];
type BrowserProvider = EIP1193Provider & {
  providers?: BrowserProvider[];
  isMetaMask?: true;
  isTrust?: true;
  isTrustWallet?: true;
  isRainbow?: true;
  isOkxWallet?: true;
  isOKExWallet?: true;
  isBitKeep?: true;
  isRabby?: true;
  isCoinbaseWallet?: true;
};

type WalletWindow = Window & {
  ethereum?: BrowserProvider;
  trustwallet?: BrowserProvider & { ethereum?: BrowserProvider };
  okxwallet?: BrowserProvider;
  bitkeep?: { ethereum?: BrowserProvider };
  coinbaseWalletExtension?: BrowserProvider;
};

function isProvider(value: unknown): value is BrowserProvider {
  return value != null && typeof (value as Partial<BrowserProvider>).request === 'function';
}

const metaMaskAliases = [
  'isApexWallet', 'isAvalanche', 'isBlockWallet', 'isBraveWallet', 'isKuCoinWallet', 'isMathWallet',
  'isOneInchIOSWallet', 'isOneInchAndroidWallet', 'isOpera', 'isPhantom', 'isPortal', 'isTokenPocket',
  'isTokenary', 'isUniswapWallet', 'isZerion',
];

function legacyProvider(id: WalletId, browser: WalletWindow) {
  const { ethereum, trustwallet, okxwallet, bitkeep, coinbaseWalletExtension } = browser;
  const providers = [...(Array.isArray(ethereum?.providers) ? ethereum.providers : []), ethereum].filter(isProvider);
  const matches: Record<Exclude<WalletId, 'metamask'>, BrowserProvider | undefined> = {
    trust: [trustwallet?.ethereum, trustwallet].find(isProvider) ?? providers.find(p => p.isTrust || p.isTrustWallet),
    rainbow: providers.find(p => p.isRainbow),
    okx: (isProvider(okxwallet) ? okxwallet : undefined) ?? providers.find(p => p.isOkxWallet || p.isOKExWallet),
    bitget: (isProvider(bitkeep?.ethereum) ? bitkeep.ethereum : undefined) ?? providers.find(p => p.isBitKeep),
    rabby: providers.find(p => p.isRabby),
    coinbase: (isProvider(coinbaseWalletExtension) ? coinbaseWalletExtension : undefined) ?? providers.find(p => p.isCoinbaseWallet),
  };
  if (id !== 'metamask') return matches[id];
  const otherWallets = Object.values(matches);
  return providers.find(p => p.isMetaMask && !otherWallets.includes(p) &&
    !p.isTrust && !p.isTrustWallet && !p.isRainbow && !p.isOkxWallet && !p.isOKExWallet && !p.isBitKeep && !p.isRabby && !p.isCoinbaseWallet &&
    !metaMaskAliases.some(flag => Reflect.get(p, flag)));
}

const legacyId = (id: string) => 'legacy:' + id;

function browserConnector(target: NonNullable<Parameters<typeof injected>[0]>['target']) {
  const create = injected({ shimDisconnect: false, target });
  // Several aliases can refer to the same provider. Attach listeners when selected.
  return (config: Parameters<typeof create>[0]) => ({ ...create(config), setup: undefined });
}

export const walletConfig = createConfig({
  chains: [arbitrum, mainnet, arbitrumSepolia],
  transports: {
    [arbitrumSepolia.id]: http(),
    [arbitrum.id]: http(),
    [mainnet.id]: http(),
  },
  connectors: [
    browserConnector({ id: 'injected', name: 'Injected', provider: browser => browser?.ethereum }),
    ...knownWallets.map(({ id, name }) => browserConnector({
      id: legacyId(id), name, provider: browser => browser && legacyProvider(id, browser as WalletWindow),
    })),
  ],
  storage: null,
});

export const walletConnectors = () => getConnectors(walletConfig);
export const watchWalletConnectors = (onChange: () => void) => watchConnectors(walletConfig, { onChange });

export async function restoreWalletConnection(connectorId: string, owner: Address, signal: AbortSignal): Promise<WalletConnection | undefined> {
  const connector = walletConnectors().find(candidate => candidate.id === connectorId);
  if (!connector) return;
  const provider = await connector.getProvider();
  if (!isProvider(provider) || signal.aborted) return;

  const accounts = await connector.getAccounts();
  if (safeAddress(accounts[0]) !== owner || signal.aborted) return;
  const existing = getConnections(walletConfig).find(connection => connection.connector.uid === connector.uid);
  const connection = existing ?? (await reconnect(walletConfig, { connectors: [connector] }))[0];
  if (!connection) return;
  if (safeAddress(connection.accounts[0]) !== owner) {
    if (!existing) await disconnect(walletConfig, { connector });
    return;
  }
  if (!signal.aborted && await connector.getProvider() === provider) return { connector, provider };
}

export async function detectWallets(connectors: readonly Connector[]): Promise<WalletOption[]> {
  const detections = await Promise.all(connectors.map(async connector => {
    const provider: unknown = await connector.getProvider().catch(() => undefined);
    return isProvider(provider) ? { connector, provider } : undefined;
  }));
  const available = detections.filter(connection => connection !== undefined);
  const byId = new Map(available.map(connection => [connection.connector.id, connection]));
  const announced = available.filter(({ connector }) => connector.id !== 'injected' && !connector.id.startsWith('legacy:'));
  const announcedProviders = new Set(announced.map(({ provider }) => provider));
  const usedProviders = new Set<EIP1193Provider>();
  const installed: WalletOption[] = [];
  const missing: WalletOption[] = [];

  for (const wallet of knownWallets) {
    const legacy = byId.get(legacyId(wallet.id));
    const connection = byId.get(wallet.rdns) ?? (legacy && !announcedProviders.has(legacy.provider) ? legacy : undefined);
    if (connection && !usedProviders.has(connection.provider)) {
      installed.push({ ...wallet, connection });
      usedProviders.add(connection.provider);
    } else if ('installUrl' in wallet) {
      missing.push(wallet);
    }
  }

  for (const connection of [...announced, byId.get('injected')]) {
    if (!connection || usedProviders.has(connection.provider)) continue;
    const { connector, provider } = connection;
    installed.push({
      id: connector.uid, name: connector.id === 'injected' ? '浏览器钱包' : connector.name,
      icon: connector.icon?.startsWith('data:image/') ? connector.icon : undefined, connection,
    });
    usedProviders.add(provider);
  }

  return [...installed, ...missing];
}
