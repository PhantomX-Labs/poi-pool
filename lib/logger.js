'use strict';

const fs = require('fs');
const path = require('path');

const LEVELS = {debug: 10, info: 20, warn: 30, error: 40};
let minLevel = LEVELS.info;
let logFile = null;
let dbRef = null; // optional {addAppLog}

function init(cfg, db) {
  const level = (cfg && cfg.logging && cfg.logging.level) || 'info';
  minLevel = LEVELS[level] != null ? LEVELS[level] : LEVELS.info;
  logFile = cfg && cfg.logging && cfg.logging.file;
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), {recursive: true});
  }
  dbRef = db || null;
}

function setDb(db) { dbRef = db; }

function write(level, system, msg) {
  if ((LEVELS[level] || 0) < minLevel) return;
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level.toUpperCase()}] [${system}] ${msg}`;
  if (level === 'error') console.error(line); else console.log(line);
  if (logFile) {
    try { fs.appendFileSync(logFile, line + '\n'); } catch (_) {}
  }
  if (dbRef && typeof dbRef.addAppLog === 'function') {
    try {
      dbRef.addAppLog({ts: Date.now(), level, category: mapCategory(system, level), message: msg, meta: {system}});
    } catch (_) {}
  }
}

function mapCategory(system, level) {
  const s = String(system || '').toLowerCase();
  if (level === 'error') return 'error';
  if (s.includes('stratum') || s.includes('miner') || s.includes('share')) return 'stratum';
  if (s.includes('rpc')) return 'api';
  if (s.includes('pool') || s.includes('algo') || s.includes('block') || s.includes('mining')) return 'mining';
  if (s.includes('auth') || s.includes('login')) return 'auth';
  if (s.includes('admin') || s.includes('config') || s.includes('audit')) return 'admin';
  if (s.includes('dashboard') || s.includes('api') || s.includes('http')) return 'api';
  return 'system';
}

function fmt(msg, args) {
  if (!args || !args.length) return String(msg);
  let i = 0;
  return String(msg).replace(/%[sdj%]/g, (m) => {
    if (m === '%%') return '%';
    if (i >= args.length) return m;
    const v = args[i++];
    if (m === '%j') try { return JSON.stringify(v); } catch (_) { return String(v); }
    return String(v);
  });
}

function log(level, system, msg, args) {
  write(level, system, fmt(msg, args));
}

module.exports = {
  init,
  setDb,
  log,
  debug: (s, m, a) => log('debug', s, m, a),
  info: (s, m, a) => log('info', s, m, a),
  warn: (s, m, a) => log('warn', s, m, a),
  error: (s, m, a) => log('error', s, m, a),
};
