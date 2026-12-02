'use strict';

const net = require('net');

function normalizeIp(value) {
  const ip = String(value || '').trim().toLowerCase();
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function isLoopbackAddress(value) {
  const ip = normalizeIp(value);
  if (net.isIP(ip) === 4) return ip.startsWith('127.');
  return ip === '::1';
}

function ipv6Groups(ip) {
  let value = ip;
  if (value.includes('.')) {
    const splitAt = value.lastIndexOf(':');
    const ipv4 = value.slice(splitAt + 1).split('.').map(Number);
    if (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    value = `${value.slice(0, splitAt + 1)}${high}:${low}`;
  }
  const pieces = value.split('::');
  if (pieces.length > 2) return null;
  const left = pieces[0] ? pieces[0].split(':') : [];
  const right = pieces.length === 2 && pieces[1] ? pieces[1].split(':') : [];
  const zeros = 8 - left.length - right.length;
  if ((pieces.length === 1 && zeros !== 0) || (pieces.length === 2 && zeros < 1)) return null;
  const groups = [...left, ...Array(zeros).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups;
}

function endpointPrefix(value) {
  const ip = normalizeIp(value);
  const version = net.isIP(ip);
  if (version === 4) {
    const octets = ip.split('.');
    return `${octets.slice(0, 3).join('.')}.0/24`;
  }
  if (version === 6) {
    const groups = ipv6Groups(ip);
    if (!groups) return '';
    return `${groups.slice(0, 4).map((group) => group.padStart(4, '0')).join(':')}::/64`;
  }
  return '';
}

function policyError(code, message, statusCode = 403) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

module.exports = {normalizeIp, isLoopbackAddress, endpointPrefix, policyError};
