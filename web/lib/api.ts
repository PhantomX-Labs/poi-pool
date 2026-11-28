import type { AnyObj } from './types';

const isServer = typeof window === 'undefined';
// Server-side rendering calls the unified web server on the same port (3000).
// Browser calls stay relative to the current origin.
const serverBase = (process.env.POOL_WEB_URL || process.env.NEXT_PUBLIC_POOL_API_BASE || 'http://127.0.0.1:3000').replace(/\/$/, '');

export function apiUrl(path: string) {
  if (!path.startsWith('/')) path = '/' + path;
  if (isServer) return serverBase + path;
  return path; // browser: use Next rewrite proxy to backend
}

export async function fetchApi<T = AnyObj>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      ...(init?.headers || {}),
    },
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: `Invalid JSON response (${res.status})` };
  }
  if (!res.ok) {
    const err = (data && (data.error || data.message)) || `Request failed (${res.status})`;
    throw new Error(err);
  }
  return data as T;
}

export async function getStatus() {
  return fetchApi<AnyObj>('/api/status');
}
export async function getCoins() {
  return fetchApi<AnyObj>('/api/coins');
}
export async function getOverview() {
  return fetchApi<AnyObj>('/api/overview');
}
export async function getWorkers(params?: { limit?: number; offset?: number; q?: string; coin?: string }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  if (params?.q) sp.set('q', params.q);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/workers${qs ? `?${qs}` : ''}`);
}
export async function getBlocks(params?: { limit?: number; offset?: number }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/blocks${qs ? `?${qs}` : ''}`);
}
export async function getPayments(params?: { limit?: number; offset?: number }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/payments${qs ? `?${qs}` : ''}`);
}
export async function getPayoutStatus() {
  return fetchApi<AnyObj>('/api/payout/status');
}

export async function getPoolCoin(symbol: string) {
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}`);
}
export async function getPoolMiners(symbol: string, params?: { limit?: number; offset?: number; q?: string; sort?: string }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  if (params?.q) sp.set('q', params.q);
  if (params?.sort) sp.set('sort', params.sort);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/miners${qs ? `?${qs}` : ''}`);
}
export async function getPoolWorkers(symbol: string, params?: { limit?: number; offset?: number; q?: string; sort?: string; status?: string }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  if (params?.q) sp.set('q', params.q);
  if (params?.sort) sp.set('sort', params.sort);
  if (params?.status) sp.set('status', params.status);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/workers${qs ? `?${qs}` : ''}`);
}
export async function getPoolBlocks(symbol: string, params?: { limit?: number; offset?: number }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/blocks${qs ? `?${qs}` : ''}`);
}
export async function getPoolPayments(symbol: string, params?: { limit?: number; offset?: number; address?: string }) {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  if (params?.address) sp.set('address', params.address);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/payments${qs ? `?${qs}` : ''}`);
}
export async function getPoolHashrate(symbol: string, params?: { range?: string }) {
  const sp = new URLSearchParams();
  if (params?.range) sp.set('range', params.range);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/hashrate${qs ? `?${qs}` : ''}`);
}
export async function getPoiSeries(params?: { range?: string }) {
  const sp = new URLSearchParams();
  if (params?.range) sp.set('range', params.range);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/poi/series${qs ? `?${qs}` : ''}`);
}
export async function getPoolLeaderboard(symbol: string, params?: { type?: string; limit?: number }) {
  const sp = new URLSearchParams();
  if (params?.type) sp.set('type', params.type);
  if (params?.limit) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/leaderboard${qs ? `?${qs}` : ''}`);
}
export async function getPoolWallet(symbol: string, address: string) {
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/wallet/${encodeURIComponent(address)}`);
}
export async function getPoolWalletHashrate(symbol: string, address: string, params?: { range?: string; worker?: string }) {
  const sp = new URLSearchParams();
  if (params?.range) sp.set('range', params.range);
  if (params?.worker) sp.set('worker', params.worker);
  const qs = sp.toString();
  return fetchApi<AnyObj>(`/api/pool/${encodeURIComponent(symbol)}/wallet/${encodeURIComponent(address)}/hashrate${qs ? `?${qs}` : ''}`);
}
