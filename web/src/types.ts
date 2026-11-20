import type { ClearinghouseStateResponse, FrontendOpenOrdersResponse, UserFillsResponse } from '@nktkas/hyperliquid/api/info';

export type LiveMode = 'mainnet' | 'testnet';
export type Mode = LiveMode | 'demo';
export type Address = `0x${string}`;
export type Side = 'buy' | 'sell';
export type SymbolName = string;
export type Market = {
  symbol: SymbolName;
  assetId: number;
  szDecimals: number;
  maxLeverage: number;
  dex?: string;
  quote?: string;
  onlyIsolated?: boolean;
  category?: string;
};
export type Level = { px: string; sz: string; n: number };
export type Book = { coin: SymbolName; time: number; levels: [Level[], Level[]] };
export type TapeTrade = { coin: SymbolName; side: 'A' | 'B'; px: string; sz: string; time: number; tid: number };
export type CandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
export type Candle = { i?: CandleInterval; t: number; T: number; o: string; h: string; l: string; c: string; v: string; n: number };
export type MarketContext = { markPx: string; oraclePx: string; funding: string; prevDayPx: string; dayNtlVlm: string; openInterest?: string };
export type MarketSummary = { symbol: SymbolName; lastPx?: string; context?: MarketContext };
export type MarketFrame = { symbol: SymbolName; ts: number } & (
  | { type: 'status'; data: { stale: boolean } }
  | { type: 'book' | 'fastBook'; data: Book }
  | { type: 'candle'; data: Candle }
  | { type: 'trades'; data: TapeTrade[] }
  | { type: 'context'; data: MarketContext }
);

export type OpenOrder = FrontendOpenOrdersResponse[number];
export type Fill = UserFillsResponse[number];
export type Position = ClearinghouseStateResponse['assetPositions'][number]['position'];
export type AccountData = { balance: string; available: string; positions: Position[]; orders: OpenOrder[]; fills: Fill[] };
export type QuantityUnit = 'base' | 'quote';
export type Draft = {
  side: Side;
  kind: 'limit' | 'market';
  price: string;
  size: string;
  sizeUnit?: QuantityUnit;
  slippage: string;
  reduceOnly: boolean;
  protect?: boolean;
  takeProfit?: string;
  stopLoss?: string;
};
export type ProtectionOrder = { kind: 'tp' | 'sl'; triggerPrice: string; price: string; cloid: Address };
export type OrderIntent = {
  symbol: SymbolName;
  asset: number;
  side: Side;
  price: string;
  size: string;
  reduceOnly: boolean;
  tif: 'Gtc' | 'Ioc';
  cloid: Address;
  protection?: ProtectionOrder[];
};
export type TradeFees = { taker: string; maker: string };
export type ServiceFee = { recipient: Address; rateTenthsBps: number };
export const EMPTY_ACCOUNT: AccountData = { balance: '0', available: '0', positions: [], orders: [], fills: [] };
export const ACCOUNT_WS: Record<LiveMode, string> = {
  mainnet: 'wss://api.hyperliquid.xyz/ws',
  testnet: 'wss://api.hyperliquid-testnet.xyz/ws',
};
export const NETWORK_LABELS: Record<LiveMode, string> = { mainnet: '主网', testnet: '测试网' };
export const ACTION_WINDOW_MS = 15_000;
export const BASE_TRADE_FEES: TradeFees = { taker: '0.00045', maker: '0.00015' };
