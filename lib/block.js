'use strict';

/**
 * Block/job helpers for PhantomX pool.
 *
 * PoW: PHR-256-YP over serialized 80-byte block header (Bitcoin header layout).
 * Header serialization for hashing (as in node CBlockHeader): nVersion(4 LE), hashPrevBlock(32),
 * hashMerkleRoot(32), nTime(4 LE), nBits(4 LE), nNonce(4 LE).
 *
 * NOTE: Pool-authorized PoI operation does not submit blocks. These PoW helpers are retained only
 * for legacy/direct-mining compatibility. Any submitblock builder MUST be validated against a
 * running PhantomX node before use. This module
 * provides Stratum/job logic and PoW share verification; the submitblock builder is
 * best-effort based on the GBT template and needs consensus adjustments if the node rejects the block.
 */

const crypto = require('crypto');

function sha256d(buf) {
  return crypto.createHash('sha256').update(crypto.createHash('sha256').update(buf).digest()).digest();
}
function reverse(buf) { return Buffer.from(buf).reverse(); }
function swapWords(buf) {
  // Reverse the bytes inside each 32-bit word. phantomx decodes each word with
  // le32dec(), so the pool must send the internal header bytes word-reversed;
  // a 16-bit-only swap leaves the two halves of every word in the wrong order.
  const out = Buffer.from(buf);
  for (let i = 0; i + 4 <= out.length; i += 4) {
    const t = out[i]; out[i] = out[i+3]; out[i+3] = t;
    const u = out[i+1]; out[i+1] = out[i+2]; out[i+2] = u;
  }
  return out;
}
function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0]=0xfd; b.writeUInt16LE(n,1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0]=0xfe; b.writeUInt32LE(n,1); return b; }
  const b = Buffer.alloc(9); b[0]=0xff; b.writeBigUInt64LE(BigInt(n),1); return b;
}
function scriptNum(n) {
  // minimal CScriptNum encoding for positive ints (BIP34 height)
  if (n === 0) return Buffer.from([0]);
  const neg = n < 0; let abs = Math.abs(n);
  const bytes = [];
  while (abs > 0) { bytes.push(abs & 0xff); abs >>= 8; }
  if (bytes[bytes.length - 1] & 0x80) bytes.push(neg ? 0x80 : 0x00);
  else if (neg) bytes[bytes.length - 1] |= 0x80;
  return Buffer.from(bytes);
}
function heightPush(height) {
  if (height >= 1 && height <= 16) return Buffer.from([0x50 + height]);
  const n = scriptNum(height);
  return Buffer.concat([Buffer.from([n.length]), n]);
}
function pushData(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (b.length < 0x4c) return Buffer.concat([Buffer.from([b.length]), b]);
  if (b.length <= 0xff) return Buffer.concat([Buffer.from([0x4c, b.length]), b]);
  throw new Error('push too large');
}

function compactToTarget(bits) {
  const b = typeof bits === 'string' ? parseInt(bits, 16) : bits;
  const exponent = b >>> 24;
  const mantissa = BigInt(b & 0x007fffff);
  if (exponent <= 3) return mantissa >> BigInt(8 * (3 - exponent));
  return mantissa << BigInt(8 * (exponent - 3));
}

// Mirrors PhantomX Core's ConvertBitsToDouble() (src/validation.cpp).
// getblocktemplate exposes compact "bits" but not the network difficulty, so
// derive it here for the dashboard instead of showing N/A.
function bitsToDifficulty(bits) {
  const b = typeof bits === 'string' ? parseInt(bits, 16) : Number(bits);
  if (!Number.isFinite(b) || b <= 0) return null;
  const mantissa = b & 0x00ffffff;
  if (!mantissa) return null;
  let shift = (b >>> 24) & 0xff;
  let diff = 0x0000ffff / mantissa;
  while (shift < 29) { diff *= 256; shift++; }
  while (shift > 29) { diff /= 256; shift--; }
  return Number.isFinite(diff) && diff > 0 ? diff : null;
}

// Confirmations for a block found at `height` while the node tip is `tip`.
// Bitcoin-style: the tip itself has 1 confirmation.
function confirmationsAtHeight(height, tip) {
  const h = Number(height);
  const t = Number(tip);
  if (!Number.isFinite(h) || !Number.isFinite(t) || t < h) return 0;
  return t - h + 1;
}

// Total block reward (subsidy + fees) from a verbose getblock response.
function rewardFromVerboseBlock(info) {
  const txs = info && info.tx;
  if (!Array.isArray(txs) || !txs.length) return null;
  const coinbase = txs[0];
  const vout = coinbase && Array.isArray(coinbase.vout) ? coinbase.vout : [];
  if (!vout.length) return null;
  const total = vout.reduce((sum, o) => sum + (Number(o && o.value) || 0), 0);
  return Number.isFinite(total) ? total : null;
}

function targetToCompact(target) {
  // simplified; good enough for display if needed
  let t = BigInt(target);
  let exponent = 0;
  let mantissa = 0n;
  while (t > 0xffffffn) { t >>= 8n; exponent++; }
  mantissa = t;
  if (mantissa & 0x800000n) { mantissa >>= 8n; exponent++; }
  const compact = (exponent + 3) << 24 | Number(mantissa & 0x7fffffn);
  return compact >>> 0;
}

function buildHeader({version, prevHashInternal, merkleRootInternal, ntime, bits, nonce}) {
  const h = Buffer.alloc(80);
  h.writeInt32LE(version >>> 0, 0);
  Buffer.from(prevHashInternal).copy(h, 4);
  Buffer.from(merkleRootInternal).copy(h, 36);
  h.writeUInt32LE(ntime >>> 0, 68);
  h.writeUInt32LE(bits >>> 0, 72);
  h.writeUInt32LE(nonce >>> 0, 76);
  return h;
}

function merkleBranches(txidsInternal) {
  let level = [null].concat(txidsInternal);
  const steps = [];
  while (level.length > 1) {
    steps.push(level[1] || level[0]);
    if (level.length % 2) level.push(level[level.length - 1]);
    const next = [null];
    for (let i = 2; i < level.length; i += 2) next.push(sha256d(Buffer.concat([level[i], level[i+1]])));
    level = next;
  }
  return steps;
}

function merkleRootFromBranches(coinbaseTxidInternal, branches) {
  let root = coinbaseTxidInternal;
  for (const b of branches) root = sha256d(Buffer.concat([root, b || root]));
  return root;
}

/**
 * Build a basic coinbase split for stratum around extranonce.
 * WARNING: PhantomX template may require special outputs; this is a best-effort
 * generic builder. For full consensus compatibility, coinbase must include template-required
 * outputs (masternode/pool payouts) and correct coinbase format. Use with caution.
 */
function buildCoinbase(template, poolScriptHex, extraNonceSize, tag) {
  const height = template.height || 0;
  const hPush = heightPush(height);
  const tagBuf = tag ? Buffer.from(String(tag)) : Buffer.alloc(0);
  const tagPush = tagBuf.length ? Buffer.concat([Buffer.from([tagBuf.length]), tagBuf]) : Buffer.alloc(0);
  const scriptLen = hPush.length + 1 + extraNonceSize + tagPush.length;
  if (scriptLen > 100) throw new Error('coinbase scriptsig too large');

  let value = template.coinbasevalue;
  if (!(value > 0)) throw new Error('invalid coinbasevalue');

  const outputs = [];
  // Pool output placeholder (full value minus known required template outputs we can detect)
  let required = 0n;
  const requiredOutputs = [];
  const collect = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const o of arr) {
      if (o && o.script && o.amount != null) {
        required += BigInt(o.amount);
        requiredOutputs.push({script: Buffer.from(o.script, 'hex'), amount: BigInt(o.amount)});
      }
    }
  };
  // PhantomX's getblocktemplate exposes mandatory payouts as
  // "masternode" (some forks call it "smartnode"). These are consensus-checked
  // by IsBlockPayeeValid(); omitting them yields "bad-cb-payee".
  collect(template.masternode);
  collect(template.smartnode);
  collect(template.superblock);
  if (template.founder && template.founder.script && template.founder.amount != null) {
    required += BigInt(template.founder.amount);
    requiredOutputs.push({script: Buffer.from(template.founder.script, 'hex'), amount: BigInt(template.founder.amount)});
  }

  const poolValue = BigInt(value) - required;
  if (poolValue <= 0n) throw new Error('pool coinbase value <= 0 after required outputs; check template');
  outputs.push({script: Buffer.from(poolScriptHex, 'hex'), amount: poolValue});
  for (const o of requiredOutputs) outputs.push(o);

  // If template specifies default_witness_commitment, include it
  if (template.default_witness_commitment) {
    outputs.push({script: Buffer.from(template.default_witness_commitment, 'hex'), amount: 0n});
  }

  // From DIP0003 onward (regtest activation height 432) the coinbase must be a
  // version-3 special transaction with nType=TRANSACTION_COINBASE and the CbTx
  // payload supplied by getblocktemplate. Otherwise the node rejects the block
  // with "bad-cb-type" even when the PoW is valid.
  const cbPayload = typeof template.coinbase_payload === 'string' && template.coinbase_payload
    ? Buffer.from(template.coinbase_payload, 'hex') : null;
  const version = Buffer.alloc(4);
  if (cbPayload) version.writeUInt32LE((5 << 16) | 3, 0); // PackVersionAndType(3, TRANSACTION_COINBASE)
  else version.writeInt32LE(1, 0);

  const prevout = Buffer.alloc(32);
  const seq = Buffer.from('ffffffff', 'hex');
  const outCount = varint(outputs.length);
  const outsBuf = Buffer.concat(outputs.map(o => {
    const v = Buffer.alloc(8); v.writeBigUInt64LE(o.amount);
    return Buffer.concat([v, varint(o.script.length), o.script]);
  }));
  const lock = Buffer.alloc(4);

  const coinb1 = Buffer.concat([
    version,
    varint(1),
    prevout, seq,
    varint(scriptLen),
    hPush, Buffer.from([extraNonceSize]),
  ]);
  const coinb2Parts = [
    tagPush, seq,
    outCount, outsBuf,
    lock,
  ];
  if (cbPayload) coinb2Parts.push(varint(cbPayload.length), cbPayload);
  const coinb2 = Buffer.concat(coinb2Parts);
  return {coinb1, coinb2, poolValue: Number(poolValue), outputs};
}

function buildJob(template, poolScriptHex, extraNonceSize, tag) {
  const coinbase = buildCoinbase(template, poolScriptHex, extraNonceSize, tag);
  const txs = template.transactions || [];
  const txids = txs.map(t => reverse(Buffer.from(t.txid || t.hash, 'hex')));
  const branches = merkleBranches(txids);
  const bitsNum = typeof template.bits === 'string' ? parseInt(template.bits, 16) : template.bits;
  const targetHex = template.target;
  const target = targetHex ? BigInt('0x' + targetHex) : compactToTarget(bitsNum);
  const prevInternal = reverse(Buffer.from(template.previousblockhash, 'hex'));
  return {
    height: template.height,
    version: template.version >>> 0,
    versionHex: (template.version >>> 0).toString(16).padStart(8, '0'),
    bits: bitsNum >>> 0,
    bitsHex: (typeof template.bits === 'string' ? template.bits : bitsNum.toString(16)).padStart(8, '0'),
    time: template.curtime,
    mintime: template.mintime || template.curtime,
    target,
    targetHex: target.toString(16).padStart(64, '0'),
    prevHash: template.previousblockhash,
    prevInternal,
    coinb1: coinbase.coinb1,
    coinb2: coinbase.coinb2,
    branches,
    transactions: txs.map(t => t.data),
    rawTransactions: txs,
    poolValue: coinbase.poolValue,
    template,
    created: Date.now(),
  };
}

function notifyParams(job, jobId, clean) {
  return [
    jobId,
    swapWords(job.prevInternal).toString('hex'),
    job.coinb1.toString('hex'),
    job.coinb2.toString('hex'),
    job.branches.map(b => b.toString('hex')),
    job.versionHex,
    job.bitsHex,
    (job.time >>> 0).toString(16).padStart(8, '0'),
    !!clean,
  ];
}

function coinbaseFor(job, extraNonceBuf) {
  const tx = Buffer.concat([job.coinb1, extraNonceBuf, job.coinb2]);
  return {tx, txid: sha256d(tx)};
}

function serializeBlock(job, header, coinbaseTx) {
  // Best-effort serialization: header + varint(txcount) + coinbase + txs.
  // PhantomX blocks may have special fields; submitblock expects full block hex.
  const count = 1 + job.transactions.length;
  return header.toString('hex') + varint(count).toString('hex') + coinbaseTx.toString('hex') + job.transactions.join('');
}

module.exports = {
  sha256d, reverse, swapWords, varint, compactToTarget, targetToCompact, bitsToDifficulty, confirmationsAtHeight, rewardFromVerboseBlock,
  buildHeader, merkleBranches, merkleRootFromBranches, buildJob, notifyParams,
  buildCoinbase, coinbaseFor, serializeBlock,
};
