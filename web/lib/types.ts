export type AnyObj = Record<string, any>;

export interface CoinPublic {
  id?: number | string;
  name: string;
  symbol: string;
  logo?: string;
  algorithm?: string;
  enabled?: boolean;
  status?: string;
  fee_percent?: number | null;
  fee_enabled?: boolean;
  pool_address?: string;
  pool_port?: number | string | null;
  stratum_host?: string;
  min_payout?: number | string | null;
  explorer_url?: string;
  uptime?: number;
  uptime_human?: string;
  primary?: boolean;
  pool_fee?: number | null;
}

export interface PoolStats {
  pool_hashrate?: number | null;
  pool_hashrate_avg_24h?: number | null;
  pool_hashrate_highest?: number | null;
  active_miners?: number | null;
  active_workers?: number | null;
  total_shares_24h?: number | null;
  valid_shares?: number | null;
  invalid_shares?: number | null;
  stale_shares?: number | null;
  blocks_found?: number | null;
  network_hashrate?: number | null;
  network_difficulty?: number | null;
  block_height?: number | null;
  last_block?: AnyObj | null;
  pool_luck?: AnyObj | null;
  estimated_rewards?: AnyObj | null;
}

export interface HashratePoint {
  ts: number;
  hashrate: number;
  shares?: number;
}

export interface MinerRow {
  address?: string;
  wallet?: string;
  address_masked?: string;
  status?: string;
  hashrate?: number;
  hashrate_avg_24h?: number;
  workers_online?: number;
  workers_count?: number;
  valid_shares?: number;
  invalid_shares?: number;
  stale_shares?: number;
  last_seen?: number;
  [k: string]: any;
}

export interface WorkerRow {
  worker?: string | null;
  worker_label?: string;
  address?: string;
  wallet?: string;
  status?: string;
  hashrate?: number;
  hashrate_avg_24h?: number;
  valid_shares?: number;
  invalid_shares?: number;
  stale_shares?: number;
  difficulty?: number | null;
  last_seen?: number;
  [k: string]: any;
}

export interface BlockRow {
  height?: number | null;
  hash?: string | null;
  pow_hash?: string | null;
  finder?: string | null;
  address?: string | null;
  status?: string | null;
  reward?: number | string | null;
  confirmations?: number | null;
  difficulty?: number | null;
  ts?: number | null;
  [k: string]: any;
}

export interface PaymentRow {
  ts?: number | null;
  address?: string | null;
  amount?: number | string | null;
  txid?: string | null;
  status?: string | null;
  [k: string]: any;
}
