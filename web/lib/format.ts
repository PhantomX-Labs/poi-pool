export function fmtNum(n: unknown, d = 2): string {
  if (n == null || n === '' || n === 'N/A') return 'N/A';
  const x = Number(n);
  if (!Number.isFinite(x)) return 'N/A';
  const abs = Math.abs(x);
  // Counts (blocks, height, shares, etc.) must stay exact: no 1K/2K suffixes.
  if (d === 0) return String(Math.trunc(x));
  if (abs >= 1e12) return (x / 1e12).toFixed(d) + 'T';
  if (abs >= 1e9) return (x / 1e9).toFixed(d) + 'B';
  if (abs >= 1e6) return (x / 1e6).toFixed(d) + 'M';
  if (abs >= 1e3) return (x / 1e3).toFixed(d) + 'K';
  if (abs === 0) return '0';
  // Regtest difficulty is a tiny number (e.g. 4.6565e-10); fixed decimals
  // would render it as 0, so use scientific notation instead.
  if (abs < 1e-4) return x.toExponential(4).replace(/\.?0+e/, 'e');
  if (abs < 1) return x.toFixed(Math.max(d, 4)).replace(/\.?0+$/, '');
  return Number(x.toFixed(d)).toString();
}

export function confirmationsAtHeight(height: unknown, tip: unknown): number {
  const h = Number(height);
  const t = Number(tip);
  if (!Number.isFinite(h) || !Number.isFinite(t) || t < h) return 0;
  return t - h + 1;
}

export function fmtHashrate(n: unknown): string {
  if (n == null || n === '' || n === 'N/A') return 'N/A';
  const x = Number(n);
  if (!Number.isFinite(x)) return 'N/A';
  const units = ['H/s', 'KH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
  let v = x;
  let i = 0;
  while (Math.abs(v) >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return (i === 0 ? Math.round(v).toString() : v.toFixed(2)) + ' ' + units[i];
}

// Binary byte units for PoI capacity: 1 KiB = 1024 B.
export function fmtBytes(n: unknown, d = 2): string {
  if (n == null || n === '' || n === 'N/A') return 'N/A';
  const x = Number(n);
  if (!Number.isFinite(x)) return 'N/A';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB'];
  let v = Math.abs(x);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const sign = x < 0 ? '-' : '';
  if (i === 0) return sign + Math.round(v).toString() + ' B';
  return sign + Number(v.toFixed(d)).toString() + ' ' + units[i];
}

export function fmtPercent(n: unknown): string {
  if (n == null || n === '' || n === 'N/A') return 'N/A';
  const x = Number(n);
  if (!Number.isFinite(x)) return 'N/A';
  const formatted = x.toLocaleString(undefined, {
    minimumFractionDigits: Number.isInteger(x) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${formatted}%`;
}

export function fmtDate(ts: unknown): string {
  if (!ts) return 'N/A';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toLocaleString();
}

export function fmtAgo(ts: unknown): string {
  if (!ts) return 'N/A';
  const t = Number(ts);
  if (!Number.isFinite(t)) return 'N/A';
  const diff = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (diff < 60) return diff + 's ago';
  if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
  return Math.floor(diff / 86400) + 'd ago';
}

export function fmtDuration(sec: unknown): string {
  if (sec == null || sec === 'N/A') return 'N/A';
  const s = Math.max(0, Math.floor(Number(sec)));
  if (!Number.isFinite(s)) return 'N/A';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export function shorten(s: unknown, a = 10, b = 8): string {
  if (s == null || s === '') return 'N/A';
  const str = String(s);
  if (str.length <= a + b + 3) return str;
  return str.slice(0, a) + '...' + str.slice(-b);
}

// Compact display for stat cards. Full precision stays in the API/backend.
export function fmtCoinAmountShort(n: unknown): string {
  if (n == null || n === '' || n === 'N/A') return 'N/A';
  const x = Number(n);
  if (!Number.isFinite(x)) return String(n);
  if (x === 0) return '0';
  if (Math.abs(x) < 0.01) return x.toExponential(2);
  return x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtCoinAmount(n: unknown): string {
  if (n == null || n === '' || n === 'N/A') return 'N/A';
  const x = Number(n);
  if (!Number.isFinite(x)) return String(n);
  if (x === 0) return '0';
  if (Math.abs(x) < 0.0001) return x.toExponential(2);
  return x.toLocaleString(undefined, { maximumFractionDigits: 8 });
}
