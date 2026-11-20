import { useEffect, useState } from 'react';
import type { AllDexsClearinghouseStateEvent, OpenOrdersEvent, OrderUpdatesEvent, UserFillsEvent } from '@nktkas/hyperliquid/api/subscription';
import { ACCOUNT_WS, EMPTY_ACCOUNT, type AccountData, type Address, type Fill, type Mode } from './types';

type Balances = Pick<AccountData, 'balance' | 'available'>;
export type PerpetualOverview = {
  crossEquity?: string;
  crossNotional?: string;
  maintenance?: string;
  positions: AccountData['positions'];
};
type AccountStream = { owner?: Address; fresh: boolean; data: AccountData; updates: OrderUpdatesEvent };
type AccountState = AccountStream & { balances: Map<string, Balances>; overviews: Map<string, PerpetualOverview> };
const EMPTY: AccountState = { fresh: false, data: EMPTY_ACCOUNT, updates: [], balances: new Map(), overviews: new Map() };

export function mergeFills(old: Fill[], add: Fill[]): Fill[] {
  const byId = new Map([...old, ...add].map(fill => [[fill.coin, fill.time, fill.tid, fill.oid].join('/'), fill]));
  return [...byId.values()].sort((a, b) => b.time - a.time).slice(0, 100);
}

type Message =
  | { channel: 'allDexsClearinghouseState'; data: AllDexsClearinghouseStateEvent }
  | { channel: 'openOrders'; data: OpenOrdersEvent }
  | { channel: 'orderUpdates'; data: OrderUpdatesEvent }
  | { channel: 'userFills'; data: UserFillsEvent };

export function useAccount(mode: Mode, owner?: Address, dex = ''): AccountState {
  const [state, setState] = useState(EMPTY);
  useEffect(() => {
    setState({ ...EMPTY, owner });
    if (mode === 'demo' || !owner) return;
    const url = ACCOUNT_WS[mode];
    let disposed = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let attempt = 0;
    let lastMessage = Date.now();

    function update(reduce: (old: AccountState) => AccountState) {
      if (!disposed) setState(old => old.owner === owner ? reduce(old) : old);
    }

    function connect() {
      const current = new WebSocket(url);
      socket = current;
      lastMessage = Date.now();
      let hasPositions = false;
      let hasOrders = false;
      current.onopen = () => {
        for (const subscription of [
          { type: 'allDexsClearinghouseState', user: owner },
          { type: 'openOrders', user: owner, dex: 'ALL_DEXS' },
          { type: 'orderUpdates', user: owner },
          { type: 'userFills', user: owner },
        ]) {
          current.send(JSON.stringify({ method: 'subscribe', subscription }));
        }
      };
      current.onmessage = event => {
        if (disposed || current !== socket) return;
        lastMessage = Date.now();
        const msg = JSON.parse(event.data) as Message;
        switch (msg.channel) {
          case 'allDexsClearinghouseState': {
            hasPositions = true;
            const fresh = hasOrders;
            if (fresh) attempt = 0;
            const states = msg.data.clearinghouseStates;
            const balances = new Map(states.map(([name, snapshot]) => [
              name, { balance: snapshot.marginSummary.accountValue, available: snapshot.withdrawable },
            ]));
            const overviews = new Map(states.map(([name, snapshot]) => [name, {
              crossEquity: snapshot.crossMarginSummary?.accountValue,
              crossNotional: snapshot.crossMarginSummary?.totalNtlPos,
              maintenance: snapshot.crossMaintenanceMarginUsed,
              positions: snapshot.assetPositions.map(p => p.position).filter(p => Number(p.szi) !== 0),
            }]));
            const positions = [...overviews.values()].flatMap(summary => summary.positions);
            update(old => ({ ...old, fresh, balances, overviews, data: { ...old.data, positions } }));
            break;
          }
          case 'openOrders': {
            hasOrders = true;
            const fresh = hasPositions;
            if (fresh) attempt = 0;
            update(old => ({ ...old, fresh, data: { ...old.data, orders: msg.data.orders } }));
            break;
          }
          case 'orderUpdates':
            update(old => ({ ...old, updates: [...msg.data, ...old.updates].slice(0, 100) }));
            break;
          case 'userFills':
            update(old => ({ ...old, data: { ...old.data, fills: mergeFills(old.data.fills, msg.data.fills) } }));
            break;
        }
      };
      current.onclose = () => {
        if (disposed || current !== socket) return;
        update(old => ({ ...old, fresh: false }));
        retry = setTimeout(connect, Math.min(1250 * 2 ** attempt++, 20_000) + Math.random() * 500);
      };
    }

    connect();
    const heartbeat = setInterval(() => {
      if (Date.now() - lastMessage > 48_000) socket.close();
      else if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ method: 'ping' }));
    }, 15_000);
    return () => { disposed = true; clearTimeout(retry); clearInterval(heartbeat); socket.close(); };
  }, [mode, owner]);
  if (state.owner !== owner) return EMPTY;
  const balance = state.balances.get(dex);
  return balance ? { ...state, data: { ...state.data, ...balance } } : state;
}
