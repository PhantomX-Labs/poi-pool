'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { getStatus } from './api';

export type LiveConnection = 'connecting' | 'live' | 'reconnecting' | 'degraded' | 'offline';

type LiveState = {
  status: any;
  lastUpdate: number;
  connection: LiveConnection;
  fallback: boolean;
  error: string | null;
  seq: number;
};

const INITIAL_STATE: LiveState = {
  status: null,
  lastUpdate: 0,
  connection: 'connecting',
  fallback: false,
  error: null,
  seq: 0,
};

const LIVE_EVENTS = [
  'hello',
  'share_accepted', 'share_rejected', 'share_stale',
  'miner_connected', 'miner_disconnected',
  'block_found', 'block_accepted', 'block_rejected', 'block_submit_error',
  'new_block_template',
] as const;

// One EventSource for the whole browser tab. Every page/hook subscribes here,
// so navigating between pages or mounting several live widgets never opens
// duplicate SSE connections.
let state: LiveState = INITIAL_STATE;
const listeners = new Set<() => void>();
const subscribers = new Set<symbol>();

let eventSource: EventSource | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let staleTimer: ReturnType<typeof setTimeout> | null = null;
let refreshInFlight: Promise<any> | null = null;

let attempts = 0;
let desiredPollMs = 5000;
let visibilityBound = false;
let lastEventAt = 0;

function emit(next: Partial<LiveState>) {
  const merged = {...state, ...next};
  if (
    merged.status === state.status &&
    merged.lastUpdate === state.lastUpdate &&
    merged.connection === state.connection &&
    merged.fallback === state.fallback &&
    merged.error === state.error &&
    merged.seq === state.seq
  ) return;
  state = merged;
  for (const listener of listeners) listener();
}

function clearRetry() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}
function clearPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
function clearStale() {
  if (staleTimer) { clearTimeout(staleTimer); staleTimer = null; }
}
function closeEventSource() {
  if (!eventSource) return;
  try { eventSource.close(); } catch (_) {}
  eventSource = null;
}

function pollDelay() {
  return typeof document !== 'undefined' && document.hidden ? 60000 : desiredPollMs;
}

function applyStatus(data: any, source: 'sse' | 'rest' = 'sse') {
  if (!data || data.ok === false) return;
  const seq = Number(data && data.seq);
  const nextSeq = Number.isFinite(seq) && seq > 0 ? seq : state.seq;
  // Drop out-of-order snapshots. Equal sequence numbers are still accepted so
  // a reconnect can restore the "live" indicator without waiting for a tick.
  if (Number.isFinite(seq) && seq > 0 && seq < state.seq) return;
  // A successful REST snapshot means the realtime stream is not healthy:
  // surface that explicitly as DEGRADED. RECONNECTING is shown while the
  // EventSource retry is pending, and DISCONNECTED when REST also fails.
  const connection: LiveConnection = source === 'sse' ? 'live' : 'degraded';
  emit({
    status: data,
    lastUpdate: Date.now(),
    connection,
    fallback: source !== 'sse',
    error: null,
    seq: nextSeq,
  });
  lastEventAt = Date.now();
  armStaleWatchdog();
}

async function syncSnapshot(): Promise<any> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = getStatus()
    .then((data) => { applyStatus(data, 'rest'); return data; })
    .catch((e: any) => {
      emit({
        error: e && e.message ? String(e.message) : 'Status endpoint unavailable',
        connection: eventSource ? 'degraded' : 'offline',
        fallback: true,
      });
      return null;
    })
    .finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

function startPolling() {
  if (pollTimer) return;
  emit({fallback: true, connection: state.connection === 'live' ? 'degraded' : state.connection});
  pollTimer = setInterval(() => { void syncSnapshot(); }, pollDelay());
}

function restartPolling() {
  if (!pollTimer) return;
  clearPoll();
  pollTimer = setInterval(() => { void syncSnapshot(); }, pollDelay());
}

function armStaleWatchdog() {
  clearStale();
  // The server pushes a full status snapshot every 2s. A long silence means
  // the stream died without the browser noticing.
  staleTimer = setTimeout(() => {
    if (typeof document !== 'undefined' && document.hidden) { armStaleWatchdog(); return; }
    if (state.connection === 'live' && eventSource) {
      closeEventSource();
      emit({connection: 'reconnecting', fallback: true});
      scheduleReconnect();
    }
  }, 12000);
}

function scheduleReconnect() {
  clearStale();
  if (retryTimer) return;
  attempts += 1;
  emit({connection: 'reconnecting', fallback: true});
  startPolling();
  const exp = Math.min(attempts - 1, 5);
  const delay = Math.min(30000, 1000 * Math.pow(2, exp)) + Math.floor(Math.random() * 400);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect(true);
  }, delay);
}

function connect(isRetry = false) {
  if (eventSource || typeof EventSource === 'undefined') {
    if (typeof EventSource === 'undefined') scheduleReconnect();
    return;
  }
  clearRetry();
  if (isRetry) emit({connection: 'reconnecting'});
  else emit({connection: state.status ? state.connection : 'connecting'});

  try {
    eventSource = new EventSource('/api/events');
  } catch (_) {
    scheduleReconnect();
    return;
  }

  eventSource.onopen = () => {
    attempts = 0;
    clearPoll();
    emit({connection: 'live', fallback: false, error: null});
    armStaleWatchdog();
    // The server sends a full status snapshot immediately on connect, which
    // resyncs anything missed while offline without an extra REST request.
  };

  eventSource.onerror = () => {
    closeEventSource();
    scheduleReconnect();
  };

  const onData = (e: MessageEvent) => {
    try { applyStatus(JSON.parse(e.data), 'sse'); }
    catch (_) { void syncSnapshot(); }
  };

  eventSource.addEventListener('status', onData);
  for (const name of LIVE_EVENTS) {
    if (name === 'hello') continue;
    eventSource.addEventListener(name, onData);
  }
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return;
  if (!document.hidden) {
    restartPolling();
    void syncSnapshot();
  } else {
    restartPolling();
  }
}

function ensureStarted() {
  if (typeof window === 'undefined') return;
  if (!visibilityBound) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = true;
  }
  if (eventSource || retryTimer) return;
  connect();
}

function stopWhenIdle() {
  closeEventSource();
  clearRetry();
  clearPoll();
  clearStale();
  lastEventAt = 0;
  emit({connection: 'connecting', fallback: false});
}

function subscribe(listener: () => void) {
  const id = Symbol('live-subscriber');
  subscribers.add(id);
  listeners.add(listener);
  if (subscribers.size === 1) {
    // First consumer on this tab owns the shared connection.
    ensureStarted();
  }
  return () => {
    listeners.delete(listener);
    subscribers.delete(id);
    if (subscribers.size === 0) stopWhenIdle();
  };
}

function getSnapshot() { return state; }
function getServerSnapshot() { return INITIAL_STATE; }

export function setLivePollInterval(ms: number) {
  const next = Math.max(1000, Math.min(60000, Number(ms) || 5000));
  if (next === desiredPollMs) return;
  desiredPollMs = next;
  restartPolling();
}

/**
 * Shared live pool status. EventSource first, REST polling fallback, one
 * connection per browser tab, reconnect with exponential backoff, and
 * visibility-aware polling. The returned `live` field is kept for backwards
 * compatibility with older badges.
 */
export function useLiveStatus(pollMs = 1000) {
  useEffect(() => { setLivePollInterval(pollMs); }, [pollMs]);
  const liveState = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const refresh = useCallback(() => syncSnapshot(), []);
  const live = liveState.connection === 'live'
    ? 'live'
    : liveState.connection === 'reconnecting' ? 'connecting' : 'polling';
  return {
    status: liveState.status,
    lastUpdate: liveState.lastUpdate,
    live,
    connection: liveState.connection,
    fallback: liveState.fallback,
    error: liveState.error,
    seq: liveState.seq,
    refresh,
  } as const;
}

export function useAsync<T>(fn: () => Promise<T>, deps: any[] = [], opts?: { immediate?: boolean }) {
  const [data, setData] = useStateLocal<T | null>(null);
  const [error, setError] = useStateLocal<string | null>(null);
  const [loading, setLoading] = useStateLocal<boolean>(opts?.immediate !== false);
  const mounted = useRefLocal(true);

  const run = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fn();
      if (mounted.current) setData(res);
      return res;
    } catch (e: any) {
      if (mounted.current) setError(e?.message || 'Request failed');
      throw e;
    } finally {
      if (mounted.current) setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffectLocal(() => {
    mounted.current = true;
    if (opts?.immediate !== false) run().catch(() => {});
    return () => { mounted.current = false; };
  }, [run, opts?.immediate]);

  return { data, error, loading, reload: run, setData } as const;
}

// Local aliases keep the public `useAsync` API unchanged while avoiding a
// second import of React hooks in this module.
import { useEffect as useEffectLocal, useRef as useRefLocal, useState as useStateLocal } from 'react';

export function useInterval(callback: () => void, delay: number | null) {
  const saved = useRefLocal(callback);
  useEffectLocal(() => { saved.current = callback; }, [callback]);
  useEffectLocal(() => {
    if (delay == null) return;
    const id = setInterval(() => saved.current(), delay);
    return () => clearInterval(id);
  }, [delay]);
}
