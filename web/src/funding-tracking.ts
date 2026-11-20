import type { Hex } from 'viem';
import {
  FundingError, checkFundingWallet, fundingHash, fundingRoutes, inspectDepositAttempt, inspectDepositReceipt,
  type DepositAttempt, type FundingProvider,
} from './funding';
import type { Address, LiveMode } from './types';
import { matchesWalletSession as sameSession, verifyWalletSession, walletSessionRequest as request, WalletSessionError } from './wallet-session';

export type TransferIdentity = { direction: 'deposit'; sourceTxHash: Hex } | { direction: 'withdrawal'; coreNonce: string };
export type TransferStatus = 'submitted' | 'source_confirmed' | 'bridging' | 'credited' | 'needs_review' | 'failed';
export type ObservedTransfer = TransferIdentity & {
  id: string;
  address: Address;
  mode: LiveMode;
  status: TransferStatus;
  amount?: string;
  receivedAmount?: string;
  destinationTxHash?: Hex;
  createdAt: string;
  updatedAt: string;
};

type LocalTransfer = {
  key: string; createdAt: string; amount: string;
  ambiguous?: boolean; sourceConfirmed?: boolean; rejected?: boolean;
} & (TransferIdentity | { direction: 'deposit'; attempt: DepositAttempt });

const changeEvent = 'sprout:funding-transfers';
const memory = new Map<string, LocalTransfer[]>();
const memoryOnly = new Set<string>();
const storageKey = (mode: LiveMode, owner: Address) => 'sprout:funds:' + mode + ':' + owner.toLowerCase();
const coreNoncePattern = /^[1-9]\d{12,15}$/;

export function transferKey(transfer: TransferIdentity) {
  return transfer.direction === 'deposit' ? 'deposit/' + transfer.sourceTxHash.toLowerCase() : 'withdrawal/' + transfer.coreNonce;
}

export function readLocalTransfers(mode: LiveMode, owner: Address): LocalTransfer[] {
  const key = storageKey(mode, owner);
  if (memoryOnly.has(key)) return memory.get(key) ?? [];
  try {
    const raw = localStorage.getItem(key);
    const saved: unknown = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(saved) ? saved as LocalTransfer[] : [];
    const known = memory.get(key);
    return known && !raw ? known : list;
  } catch { return memory.get(key) ?? []; }
}

function changeRecords(mode: LiveMode, owner: Address, edit: (rows: LocalTransfer[]) => LocalTransfer[]) {
  const key = storageKey(mode, owner);
  const rows = edit(readLocalTransfers(mode, owner));
  memory.set(key, rows);
  try {
    localStorage.setItem(key, JSON.stringify(rows));
    memoryOnly.delete(key);
  } catch { memoryOnly.add(key); }
  window.dispatchEvent(new Event(changeEvent));
}

export function watchLocalTransfers(notify: () => void) {
  window.addEventListener(changeEvent, notify);
  window.addEventListener('storage', notify);
  return () => {
    window.removeEventListener(changeEvent, notify);
    window.removeEventListener('storage', notify);
  };
}

export function recordFundingTransfer(mode: LiveMode, owner: Address, transfer: TransferIdentity, amount: string, ambiguous = false) {
  const key = transferKey(transfer);
  changeRecords(mode, owner, rows => [
    { ...transfer, key, amount, ambiguous, createdAt: rows.find(row => row.key === key)?.createdAt ?? new Date().toISOString() },
    ...rows.filter(row => row.key !== key),
  ]);
}

export function recordDepositAttempt(mode: LiveMode, owner: Address, attempt: DepositAttempt, amount: string) {
  changeRecords(mode, owner, rows => [{
    key: 'attempt/' + attempt.authNonce, direction: 'deposit', attempt, amount, ambiguous: true, createdAt: new Date().toISOString(),
  }, ...rows]);
}

export function removeLocalTransfer(mode: LiveMode, owner: Address, key: string) {
  changeRecords(mode, owner, rows => rows.filter(row => row.key !== key));
}

export function markWithdrawalAccepted(mode: LiveMode, owner: Address, coreNonce: string) {
  changeRecords(mode, owner, rows => rows.map(row => row.key === 'withdrawal/' + coreNonce ? { ...row, ambiguous: false } : row));
}

export function reconcileLocalTransfer(mode: LiveMode, owner: Address, row: ObservedTransfer) {
  if (row.status !== 'submitted' && row.status !== 'needs_review') {
    const key = transferKey(row);
    if (readLocalTransfers(mode, owner).some(item => item.key === key && item.ambiguous)) {
      changeRecords(mode, owner, rows => rows.map(item => item.key === key ? { ...item, ambiguous: false } : item));
    }
  }
}

export async function recoverLocalDeposits(mode: LiveMode, owner: Address, signal: AbortSignal) {
  const pending = readLocalTransfers(mode, owner).filter(row => row.direction === 'deposit' && !row.rejected && !row.sourceConfirmed);
  for (const row of pending.slice(0, 5)) {
    if (signal.aborted) return;
    try {
      if ('sourceTxHash' in row) {
        const receipt = await inspectDepositReceipt(mode, owner, row.sourceTxHash);
        if (receipt && !signal.aborted) changeRecords(mode, owner, rows => rows.map(item => item.key === row.key
          ? { ...item, sourceConfirmed: receipt === 'success', rejected: receipt === 'reverted' } : item));
        continue;
      }
      if (!('attempt' in row)) continue;
      const result = await inspectDepositAttempt(mode, owner, row.attempt);
      if (signal.aborted) continue;
      if (result.hash) {
        recordFundingTransfer(mode, owner, { direction: 'deposit', sourceTxHash: result.hash }, row.amount);
        removeLocalTransfer(mode, owner, row.key);
      } else if (result.expired) {
        changeRecords(mode, owner, rows => rows.map(item => item.key === row.key ? { ...item, ambiguous: false, rejected: true } : item));
      }
    } catch { /* Keep the authorization locked until a final chain result is available. */ }
  }
}

export async function withFundingLock<T>(mode: LiveMode, owner: Address, direction: 'deposit' | 'withdraw', call: () => Promise<T>) {
  const execute = async () => {
    const previous = readLocalTransfers(mode, owner).find(row => row.ambiguous && row.direction === (direction === 'deposit' ? 'deposit' : 'withdrawal'));
    if (previous) throw new FundingError('上一笔充提仍待核对，请先查看充提进度。');
    return call();
  };
  if (!navigator.locks) return execute();
  return navigator.locks.request(storageKey(mode, owner) + ':' + direction, { ifAvailable: true }, lock => {
    if (!lock) throw new FundingError('另一浏览器标签页正在处理这项操作。');
    return execute();
  });
}

export async function enableFundingTracking(mode: LiveMode, owner: Address, getProvider: FundingProvider) {
  try {
    await verifyWalletSession(mode, owner, fundingRoutes[mode].chain.id,
      expected => checkFundingWallet(getProvider, owner, mode, expected));
  } catch (error) {
    if (error instanceof WalletSessionError) throw new FundingError(error.message);
    throw error;
  }
}

const statuses = new Set<TransferStatus>(['submitted', 'source_confirmed', 'bridging', 'credited', 'needs_review', 'failed']);

function observedTransfer(value: unknown, mode: LiveMode, owner: Address): value is ObservedTransfer {
  const row = value as Partial<ObservedTransfer> | null;
  return row !== null && typeof row === 'object' && sameSession(row, mode, owner) && typeof row.id === 'string' &&
    typeof row.createdAt === 'string' && Number.isFinite(Date.parse(row.createdAt)) && statuses.has(row.status!) &&
    (row.destinationTxHash === undefined || fundingHash.test(row.destinationTxHash)) &&
    ((row.direction === 'deposit' && fundingHash.test(row.sourceTxHash!)) ||
      (row.direction === 'withdrawal' && coreNoncePattern.test(row.coreNonce!)));
}

export async function syncFundingRecords(mode: LiveMode, owner: Address, signal: AbortSignal) {
  const session = await request('/v1/session', signal);
  if (session.status === 401) return { items: [], authenticated: false };
  if (!session.ok) throw new FundingError('同步暂不可用，已保留此设备记录。');
  if (!sameSession(await session.json(), mode, owner)) return { items: [], authenticated: false };
  const current = await request('/v1/funding/transfers', signal);
  if (!current.ok) throw new FundingError('无法读取充提记录。');
  const list: unknown = ((await current.json()) as { items?: unknown }).items;
  if (!Array.isArray(list)) throw new FundingError('充提记录暂不可用。');
  const items = list.filter(row => observedTransfer(row, mode, owner));
  const saved = new Set(items.map(transferKey));
  for (const row of readLocalTransfers(mode, owner)) {
    if (signal.aborted || row.rejected || 'attempt' in row || saved.has(transferKey(row))) continue;
    const identity = row.direction === 'deposit'
      ? { direction: row.direction, sourceTxHash: row.sourceTxHash }
      : { direction: row.direction, coreNonce: row.coreNonce };
    const recorded = await request('/v1/funding/transfers', signal, identity);
    if (recorded.status === 401) return { items: [], authenticated: false };
    // A registration failure keeps the local evidence available for a later retry.
    if (recorded.ok) {
      const item: unknown = await recorded.json();
      if (observedTransfer(item, mode, owner)) items.push(item);
    }
  }
  if (!signal.aborted) for (const item of items) reconcileLocalTransfer(mode, owner, item);
  return { items, authenticated: true };
}
