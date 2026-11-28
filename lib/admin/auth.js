'use strict';

const {URL} = require('url');
const cryptoUtil = require('../crypto_util');

const loginAttempts = new Map(); // ip -> {count, first, blockedUntil}

function getClientIp(req) {
  // Only trust proxy headers when the operator explicitly says this server is
  // behind a trusted reverse proxy. Otherwise X-Forwarded-For can be spoofed
  // to bypass login rate limits.
  const trustProxy = String(process.env.TRUST_PROXY || '').toLowerCase() === 'true'
    || String(process.env.TRUST_PROXY || '') === '1';
  const xf = req.headers['x-forwarded-for'];
  if (trustProxy && xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/,'') || 'unknown';
}

function parseCookies(req) {
  const hdr = req.headers.cookie || '';
  const out = {};
  hdr.split(';').forEach(p => { const i=p.indexOf('='); if(i>0) out[p.slice(0,i).trim()] = decodeURIComponent(p.slice(i+1).trim()); });
  return out;
}

function checkRateLimit(ip, limit=10, windowMs=10*60*1000, blockMs=15*60*1000) {
  const now = Date.now();
  let e = loginAttempts.get(ip);
  if (!e || now - e.first > windowMs) e = {count:0, first:now, blockedUntil:0};
  if (e.blockedUntil && now < e.blockedUntil) return {ok:false, retryAfter: Math.ceil((e.blockedUntil-now)/1000)};
  if (e.count >= limit) { e.blockedUntil = now + blockMs; loginAttempts.set(ip,e); return {ok:false, retryAfter: Math.ceil(blockMs/1000)}; }
  return {ok:true, entry:e};
}
function recordLoginFail(ip) {
  const now = Date.now();
  let e = loginAttempts.get(ip);
  if (!e || now - e.first > 10*60*1000) e = {count:0, first:now, blockedUntil:0};
  e.count++; loginAttempts.set(ip,e);
}
function recordLoginSuccess(ip) { loginAttempts.delete(ip); }

class AuthManager {
  constructor(store, opts={}) {
    this.store = store;
    this.cookieName = opts.cookieName || 'pool_admin_session';
    this.sessionTimeoutMs = (opts.sessionTimeoutMinutes || 60) * 60 * 1000;
  }

  issueSession(res, user, req) {
    const token = cryptoUtil.randomToken(32);
    const tokenHash = cryptoUtil.sha256Hex(token);
    const csrf = cryptoUtil.randomToken(24);
    const expires = Date.now() + this.sessionTimeoutMs;
    this.store.createSession({token_hash: tokenHash, user_id: user.id, username: user.username, role: user.role, csrf_token: csrf, ip: getClientIp(req), user_agent: req.headers['user-agent']||'', expires_at: expires});
    const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${this.cookieName}=${token}; HttpOnly; Path=/; SameSite=Lax${secure}; Max-Age=${Math.floor(this.sessionTimeoutMs/1000)}`);
    return {csrf, expires};
  }

  getSession(req) {
    const cookies = parseCookies(req);
    const token = cookies[this.cookieName];
    if (!token) return null;
    const tokenHash = cryptoUtil.sha256Hex(token);
    const sess = this.store.getSession(tokenHash);
    if (!sess) return null;
    if (sess.expires_at < Date.now()) { this.store.deleteSession(tokenHash); return null; }
    // sliding expiration
    const newExp = Date.now() + this.sessionTimeoutMs;
    this.store.touchSession(tokenHash, newExp);
    sess.expires_at = newExp;
    return sess;
  }

  clearSession(req, res) {
    const cookies = parseCookies(req);
    const token = cookies[this.cookieName];
    if (token) this.store.deleteSession(cryptoUtil.sha256Hex(token));
    res.setHeader('Set-Cookie', `${this.cookieName}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  }

  requireAuth(req, res, roles=null) {
    const sess = this.getSession(req);
    if (!sess) return null;
    if (roles) {
      const allowed = Array.isArray(roles)?roles:[roles];
      if (!allowed.includes(sess.role)) return 'forbidden';
    }
    return sess;
  }

  verifyCsrf(req, sess) {
    if (!sess) return false;
    const token = req.headers['x-csrf-token'] || req.headers['x-xsrf-token'] || '';
    return token && token === sess.csrf_token;
  }
}

module.exports = {AuthManager, getClientIp, parseCookies, checkRateLimit, recordLoginFail, recordLoginSuccess};
