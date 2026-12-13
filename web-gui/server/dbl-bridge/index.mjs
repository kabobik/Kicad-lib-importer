/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Read-only PostgreSQL / MySQL database bridge sidecar for .kicad_dbl libraries.
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

import http from 'node:http';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_PORT = 8081;
const DEFAULT_LIMIT_PER_TABLE = 2000;
const MAX_LIMIT_PER_TABLE = 10000;
const CONNECT_TIMEOUT_MS = 10000;
const MYSQL_QUERY_TIMEOUT_MS = 15000;
const IDENT_REGEX = /^[A-Za-z0-9_.\-$ ]+$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class BridgeValidationError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BridgeValidationError';
    this.status = status;
    this.code = code;
  }
}

function isTruthyEnv(value) {
  return ['1', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase());
}

function safeDecodeURIComponent(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripIpv6Brackets(host) {
  const trimmed = String(host ?? '').trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeHostOrIpToken(value) {
  let token = stripIpv6Brackets(String(value ?? '').trim());
  const zoneIdx = token.indexOf('%');
  if (zoneIdx !== -1) {
    token = token.slice(0, zoneIdx);
  }
  return token.replace(/\.+$/, '').toLowerCase();
}

function parsePort(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return 0;
  return n;
}

function splitOdbcSegments(input) {
  const segments = [];
  let current = '';
  let braceDepth = 0;
  let quoteChar = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quoteChar !== null) {
      current += ch;
      if (ch === quoteChar) {
        if (input[i + 1] === quoteChar) {
          current += input[i + 1];
          i += 1;
        } else {
          quoteChar = null;
        }
      }
      continue;
    }

    if (braceDepth > 0) {
      current += ch;
      if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
      continue;
    }

    if (ch === '{') {
      braceDepth = 1;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (current.trim().length > 0) {
        segments.push(current);
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current);
  }
  return segments;
}

function unwrapOdbcValue(rawVal) {
  const val = rawVal.trim();
  if (val.length >= 2 && val.startsWith('{') && val.endsWith('}')) {
    return val.slice(1, -1).replace(/\}\}/g, '}');
  }
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    return val.slice(1, -1).replace(/""/g, '"');
  }
  if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

function splitServerAndPort(rawServer) {
  const server = String(rawServer ?? '').trim();
  if (!server) return { host: '', port: 0 };

  // Bracketed IPv6 with optional :port or ,port
  if (server.startsWith('[')) {
    const closeIdx = server.indexOf(']');
    if (closeIdx !== -1) {
      const host = server.slice(1, closeIdx).trim();
      const rest = server.slice(closeIdx + 1).trim();
      if (rest.startsWith(':') || rest.startsWith(',')) {
        const port = parsePort(rest.slice(1).trim());
        return { host, port };
      }
      return { host, port: 0 };
    }
  }

  // ODBC comma port syntax: Server=host,5432
  const commaIdx = server.lastIndexOf(',');
  if (commaIdx !== -1) {
    const maybePort = parsePort(server.slice(commaIdx + 1).trim());
    if (maybePort > 0) {
      return {
        host: stripIpv6Brackets(server.slice(0, commaIdx).trim()),
        port: maybePort,
      };
    }
  }

  // host:port (only when single colon so bare IPv6 like ::1 is untouched)
  const firstColon = server.indexOf(':');
  const lastColon = server.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    const maybePort = parsePort(server.slice(firstColon + 1).trim());
    if (maybePort > 0) {
      return {
        host: server.slice(0, firstColon).trim(),
        port: maybePort,
      };
    }
  }

  return { host: stripIpv6Brackets(server), port: 0 };
}

function classifyOdbcDriver(driverRaw, host, port) {
  const drv = String(driverRaw ?? '').trim();
  if (drv) {
    if (/mysql|mariadb/i.test(drv)) return 'mysql';
    if (/postgres|psql|\bpg\b/i.test(drv)) return 'postgres';
    if (/sqlite/i.test(drv)) return 'sqlite';
    return 'odbc_other';
  }
  if (host) {
    if (port === 5432 || port === 54320) return 'postgres';
    if (port === 3306) return 'mysql';
  }
  return 'odbc_other';
}

export function parseOdbcConnectionString(raw) {
  const empty = {
    driver: null,
    driverRaw: '',
    host: '',
    port: 0,
    database: '',
    user: '',
    password: '',
    sslmode: '',
    dsn: '',
  };

  if (typeof raw !== 'string') {
    return empty;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return empty;
  }

  // URI format: postgresql://, postgres://, mysql://, mariadb://, sqlite://
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    let driver = 'odbc_other';
    let defaultPort = 0;
    if (scheme === 'postgres' || scheme === 'postgresql') {
      driver = 'postgres';
      defaultPort = 5432;
    } else if (scheme === 'mysql' || scheme === 'mariadb') {
      driver = 'mysql';
      defaultPort = 3306;
    } else if (scheme === 'sqlite') {
      driver = 'sqlite';
    }

    let url;
    try {
      url = new URL(trimmed);
    } catch {
      return { ...empty, driver: null, driverRaw: scheme };
    }

    let sslmode = '';
    for (const [k, v] of url.searchParams.entries()) {
      const lk = k.toLowerCase();
      if (lk === 'sslmode' || lk === 'ssl-mode' || lk === 'ssl') {
        sslmode = v.trim().toLowerCase();
        break;
      }
    }

    const host = stripIpv6Brackets(url.hostname);
    const port = parsePort(url.port) || defaultPort;
    const database = safeDecodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const user = safeDecodeURIComponent(url.username);
    const password = safeDecodeURIComponent(url.password);

    return {
      driver,
      driverRaw: scheme,
      host,
      port,
      database,
      user,
      password,
      sslmode,
      dsn: '',
    };
  }

  // ODBC key-value format
  const pairs = new Map();
  for (const seg of splitOdbcSegments(trimmed)) {
    const eqIdx = seg.indexOf('=');
    if (eqIdx === -1) continue;
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = unwrapOdbcValue(seg.slice(eqIdx + 1));
    if (key) {
      pairs.set(key, val);
    }
  }

  if (pairs.size === 0) {
    return empty;
  }

  const driverRaw = pairs.get('driver') ?? '';
  const serverRaw = pairs.get('server') ?? pairs.get('host') ?? pairs.get('servername') ?? '';
  const { host, port: serverPort } = splitServerAndPort(serverRaw);
  const explicitPort = parsePort(pairs.get('port'));
  const portCandidate = explicitPort || serverPort;

  const driver = classifyOdbcDriver(driverRaw, host, portCandidate);
  const defaultPort = driver === 'postgres' ? 5432 : driver === 'mysql' ? 3306 : 0;
  const port = portCandidate || defaultPort;

  const database =
    pairs.get('database') ??
    pairs.get('db') ??
    pairs.get('data source') ??
    pairs.get('dbq') ??
    '';

  const user =
    pairs.get('uid') ??
    pairs.get('user') ??
    pairs.get('username') ??
    pairs.get('user id') ??
    '';

  const password = pairs.get('pwd') ?? pairs.get('password') ?? '';
  const sslmode = (
    pairs.get('sslmode') ??
    pairs.get('ssl-mode') ??
    pairs.get('ssl') ??
    ''
  ).trim().toLowerCase();
  const dsn = pairs.get('dsn') ?? '';

  return {
    driver,
    driverRaw,
    host,
    port,
    database,
    user,
    password,
    sslmode,
    dsn,
  };
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function parseIpv6Groups(ip) {
  let addr = ip.toLowerCase();
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (const t of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(t)) return null;
      out.push(Number.parseInt(t, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const left = parseSide(doubleColonParts[0]);
  const right = parseSide(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;

  return [...left, ...new Array(missing).fill(0), ...right];
}

function extractEmbeddedIpv4FromIpv6(groups) {
  if (!groups || groups.length !== 8) return null;
  const prefixZero =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0;
  if (!prefixZero) return null;

  // ::ffff:a.b.c.d / ::ffff:xxxx:yyyy (IPv4-mapped) or ::a.b.c.d (IPv4-compatible, excluding :: and ::1)
  if (groups[5] === 0xffff || (groups[5] === 0 && (groups[6] !== 0 || groups[7] > 1))) {
    return [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
  }
  return null;
}

function checkIpv4Octets(octets, allowLoopback, rawLabel) {
  const [o0, o1] = octets;
  if (o0 === 0) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Target address "${rawLabel}" in 0.0.0.0/8 is forbidden.`,
    );
  }
  if (o0 === 169 && o1 === 254) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Target link-local/metadata address "${rawLabel}" (169.254.0.0/16) is forbidden.`,
    );
  }
  if (o0 === 127 && !allowLoopback) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Loopback address "${rawLabel}" is blocked unless DBL_BRIDGE_ALLOW_LOOPBACK=1.`,
    );
  }
}

function resolveValidationOptions(options = {}) {
  const allowLoopback =
    options.allowLoopback !== undefined
      ? Boolean(options.allowLoopback)
      : isTruthyEnv(process.env.DBL_BRIDGE_ALLOW_LOOPBACK);

  const rawAllowedHosts =
    options.allowedHosts !== undefined
      ? options.allowedHosts
      : process.env.DBL_BRIDGE_ALLOWED_HOSTS;

  const allowedHostList = Array.isArray(rawAllowedHosts)
    ? rawAllowedHosts.map((h) => normalizeHostOrIpToken(h)).filter(Boolean)
    : String(rawAllowedHosts ?? '')
        .split(',')
        .map((h) => normalizeHostOrIpToken(h))
        .filter(Boolean);

  return { allowLoopback, allowedHostList };
}

export function validateResolvedIp(ip, options = {}) {
  const { allowLoopback } = resolveValidationOptions(options);
  const normalized = normalizeHostOrIpToken(ip);
  if (!normalized || net.isIP(normalized) === 0) {
    throw new BridgeValidationError(400, 'SSRF_BLOCKED', 'Resolved IP address is invalid.');
  }

  const v4 = parseIpv4Octets(normalized);
  if (v4) {
    checkIpv4Octets(v4, allowLoopback, normalized);
    return normalized;
  }

  const v6Groups = parseIpv6Groups(normalized);
  if (!v6Groups) {
    throw new BridgeValidationError(400, 'SSRF_BLOCKED', 'Resolved IPv6 address is invalid.');
  }

  // Unspecified ::
  if (v6Groups.every((g) => g === 0)) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Target unspecified address "${normalized}" is forbidden.`,
    );
  }

  // Link-local fe80::/10 (fe80..febf)
  if ((v6Groups[0] & 0xffc0) === 0xfe80) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Target IPv6 link-local address "${normalized}" (fe80::/10) is forbidden.`,
    );
  }

  // Embedded IPv4 (::ffff:a.b.c.d / ::ffff:xxxx:yyyy / ::a.b.c.d)
  const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6Groups);
  if (embeddedV4) {
    checkIpv4Octets(embeddedV4, allowLoopback, normalized);
    return normalized;
  }

  // Loopback ::1
  const isV6Loopback =
    v6Groups[0] === 0 &&
    v6Groups[1] === 0 &&
    v6Groups[2] === 0 &&
    v6Groups[3] === 0 &&
    v6Groups[4] === 0 &&
    v6Groups[5] === 0 &&
    v6Groups[6] === 0 &&
    v6Groups[7] === 1;
  if (isV6Loopback && !allowLoopback) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Loopback address "${normalized}" is blocked unless DBL_BRIDGE_ALLOW_LOOPBACK=1.`,
    );
  }

  return normalized;
}

export function validateBridgeTargetHost(host, options = {}) {
  if (typeof host !== 'string' || !host.trim()) {
    throw new BridgeValidationError(400, 'SSRF_BLOCKED', 'Database host must not be empty.');
  }
  if (/[\s\r\n\0]/.test(host.trim())) {
    throw new BridgeValidationError(400, 'SSRF_BLOCKED', 'Database host contains invalid characters.');
  }

  const { allowLoopback, allowedHostList } = resolveValidationOptions(options);
  const normalized = normalizeHostOrIpToken(host);
  if (!normalized) {
    throw new BridgeValidationError(400, 'SSRF_BLOCKED', 'Database host must not be empty.');
  }

  // IP literal: always run unconditional IP checks BEFORE allowlist so allowlist can never bypass 0.*, 169.254.*, ::, fe80::/10, or loopback
  if (net.isIP(normalized) !== 0) {
    validateResolvedIp(normalized, { allowLoopback });
  } else if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    if (!allowLoopback) {
      throw new BridgeValidationError(
        400,
        'SSRF_BLOCKED',
        `Loopback host "${normalized}" is blocked unless DBL_BRIDGE_ALLOW_LOOPBACK=1.`,
      );
    }
  }

  if (allowedHostList.length > 0 && !allowedHostList.includes(normalized)) {
    throw new BridgeValidationError(
      400,
      'SSRF_BLOCKED',
      `Database host "${normalized}" is not in DBL_BRIDGE_ALLOWED_HOSTS.`,
    );
  }

  return normalized;
}

export function validateSqlIdentifier(ident, maxSegments = 1) {
  if (typeof ident !== 'string' || ident.includes('\0') || ident.trim().length === 0) {
    throw new BridgeValidationError(
      400,
      'INVALID_IDENTIFIER',
      'SQL identifier must be a non-empty string.',
    );
  }
  if (!IDENT_REGEX.test(ident)) {
    throw new BridgeValidationError(
      400,
      'INVALID_IDENTIFIER',
      `Invalid SQL identifier "${ident}".`,
    );
  }

  const segments = ident.split('.');
  if (segments.length < 1 || segments.length > maxSegments) {
    throw new BridgeValidationError(
      400,
      'INVALID_IDENTIFIER',
      `SQL identifier "${ident}" exceeds maximum ${maxSegments} dot-separated segment(s).`,
    );
  }

  for (const seg of segments) {
    if (seg.trim().length === 0) {
      throw new BridgeValidationError(
        400,
        'INVALID_IDENTIFIER',
        `SQL identifier "${ident}" contains an empty segment.`,
      );
    }
  }

  return ident;
}

export function quotePostgresIdent(ident, maxSegments = 2) {
  const validated = validateSqlIdentifier(ident, maxSegments);
  return validated
    .split('.')
    .map((seg) => `"${seg.replace(/"/g, '""')}"`)
    .join('.');
}

export function quoteMysqlIdent(ident, maxSegments = 2) {
  const validated = validateSqlIdentifier(ident, maxSegments);
  return validated
    .split('.')
    .map((seg) => `\`${seg.replace(/`/g, '``')}\``)
    .join('.');
}

export function buildPostgresSslConfig(sslmode) {
  const mode = String(sslmode ?? '').trim().toLowerCase();
  if (mode === 'disable' || mode === 'false' || mode === '0' || mode === 'no') {
    return false;
  }
  if (mode === 'verify-ca' || mode === 'verify-full') {
    return { rejectUnauthorized: true };
  }
  return { rejectUnauthorized: false };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizeErrorMessage(err, parsed = null) {
  let msg =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && typeof err.message === 'string'
        ? err.message
        : String(err ?? 'Database error');

  msg = msg.replace(/[\r\n\0]+/g, ' ').trim();
  if (!msg) {
    msg = 'Database error';
  }

  // Redact URI userinfo
  msg = msg.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/g, '$1[REDACTED]:[REDACTED]@');

  // Redact ODBC credential key=value pairs
  msg = msg.replace(
    /\b(Pwd|Password|Uid|User(?:\s+ID)?)\s*=\s*(?:\{[^}]*\}|"[^"]*"|'[^']*'|[^;\s]+)/gi,
    '$1=[REDACTED]',
  );

  // Redact common driver user phrasing
  msg = msg.replace(/(for user\s+)(["']?)([^"'\s]+)\2/gi, '$1$2[REDACTED]$2');

  if (parsed && typeof parsed === 'object') {
    const pwd = typeof parsed.password === 'string' ? parsed.password : '';
    if (pwd.length >= 2) {
      msg = msg.split(pwd).join('[REDACTED]');
      try {
        const encPwd = encodeURIComponent(pwd);
        if (encPwd && encPwd !== pwd) {
          msg = msg.split(encPwd).join('[REDACTED]');
        }
      } catch {
        // ignore
      }
    }

    const usr = typeof parsed.user === 'string' ? parsed.user : '';
    if (usr.length >= 3) {
      msg = msg.split(usr).join('[REDACTED]');
      try {
        const encUsr = encodeURIComponent(usr);
        if (encUsr && encUsr !== usr) {
          msg = msg.split(encUsr).join('[REDACTED]');
        }
      } catch {
        // ignore
      }
    } else if (usr.length > 0) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(usr)}(?![A-Za-z0-9_])`, 'g');
      msg = msg.replace(re, '[REDACTED]');
    }
  }

  if (msg.length > 500) {
    msg = `${msg.slice(0, 497)}...`;
  }
  return msg;
}

function collectValidatedLibraryColumns(lib) {
  const cols = [];
  const seen = new Set();
  const pushCol = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    validateSqlIdentifier(trimmed, 1);
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cols.push(trimmed);
    }
  };

  pushCol(lib.key);
  pushCol(lib.symbols);
  pushCol(lib.footprints);
  if (Array.isArray(lib.fields)) {
    for (const f of lib.fields) {
      if (f && typeof f === 'object' && typeof f.column === 'string') {
        pushCol(f.column);
      }
    }
  }
  if (lib.properties && typeof lib.properties === 'object' && !Array.isArray(lib.properties)) {
    for (const colVal of Object.values(lib.properties)) {
      if (typeof colVal === 'string') {
        pushCol(colVal);
      }
    }
  }
  return cols;
}

function normalizeRowCell(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Date) return val.toISOString();
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return Buffer.from(val).toString('utf8');
  }
  return val;
}

function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const clean = {};
    if (row && typeof row === 'object') {
      for (const [k, v] of Object.entries(row)) {
        if (UNSAFE_KEYS.has(k)) continue;
        Object.defineProperty(clean, k, {
          value: normalizeRowCell(v),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return clean;
  });
}

function isPostgresSslRejectionError(err) {
  const code = String(err?.code ?? '').toUpperCase();
  const msg = String(err?.message ?? '');
  return (
    code === 'ECONNRESET' ||
    /does not support SSL/i.test(msg) ||
    /no pg_hba\.conf entry/i.test(msg) ||
    /SSL.*(?:unsupported|not supported|disabled|rejected|required)/i.test(msg) ||
    /ERR_SSL/i.test(msg)
  );
}

async function queryPostgres(parsed, libraries, limitPerTable) {
  const pgPkg = 'pg';
  const pgMod = await import(/* @vite-ignore */ pgPkg);
  const Client = pgMod.Client ?? pgMod.default?.Client;
  if (typeof Client !== 'function') {
    throw new Error('PostgreSQL driver (pg.Client) is unavailable.');
  }

  const sslmode = (parsed.sslmode || '').toLowerCase();
  const initialSsl = buildPostgresSslConfig(sslmode);
  const allowSslFallback = sslmode === '' || sslmode === 'prefer' || sslmode === 'allow';

  const openClient = async (sslOpt) => {
    const client = new Client({
      host: parsed.host,
      port: parsed.port || 5432,
      database: parsed.database || undefined,
      user: parsed.user || undefined,
      password: parsed.password || undefined,
      ssl: sslOpt,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    client.on('error', () => {});
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      throw err;
    }
  };

  let client;
  try {
    client = await openClient(initialSsl);
  } catch (err) {
    if (allowSslFallback && initialSsl !== false && isPostgresSslRejectionError(err)) {
      client = await openClient(false);
    } else {
      throw err;
    }
  }

  const tables = [];
  const warnings = [];

  try {
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;');
    await client.query("SET statement_timeout = '10000';");

    for (const lib of libraries) {
      const quotedTable = quotePostgresIdent(lib.table, 2);
      const cols = collectValidatedLibraryColumns(lib);
      const colListSql = cols.length > 0 ? cols.map((c) => quotePostgresIdent(c, 1)).join(', ') : '*';

      try {
        let result;
        try {
          result = await client.query(
            `SELECT ${colListSql} FROM ${quotedTable} LIMIT $1`,
            [limitPerTable],
          );
        } catch (colErr) {
          if (colErr?.code === '42703' && cols.length > 0) {
            result = await client.query(`SELECT * FROM ${quotedTable} LIMIT $1`, [limitPerTable]);
          } else {
            throw colErr;
          }
        }
        const rows = normalizeRows(result?.rows);
        tables.push({
          name: lib.name,
          table: lib.table,
          rowCount: rows.length,
          rows,
        });
      } catch (tableErr) {
        warnings.push(`${lib.name} (${lib.table}): ${sanitizeErrorMessage(tableErr, parsed)}`);
        tables.push({
          name: lib.name,
          table: lib.table,
          rowCount: 0,
          rows: [],
        });
      }
    }
  } finally {
    await client.end().catch(() => {});
  }

  return { tables, warnings };
}

async function queryMysql(parsed, libraries, limitPerTable) {
  const mysqlPkg = 'mysql2/promise';
  const mysqlMod = await import(/* @vite-ignore */ mysqlPkg);
  const createConnection = mysqlMod.createConnection ?? mysqlMod.default?.createConnection;
  if (typeof createConnection !== 'function') {
    throw new Error('MySQL driver (mysql2/promise) is unavailable.');
  }

  const sslmode = (parsed.sslmode || '').toLowerCase();
  const connConfig = {
    host: parsed.host,
    port: parsed.port || 3306,
    database: parsed.database || undefined,
    user: parsed.user || undefined,
    password: parsed.password || undefined,
    connectTimeout: CONNECT_TIMEOUT_MS,
  };
  if (sslmode && sslmode !== 'disable' && sslmode !== 'false' && sslmode !== '0' && sslmode !== 'no') {
    connConfig.ssl = buildPostgresSslConfig(sslmode);
  }

  const conn = await createConnection(connConfig);
  const tables = [];
  const warnings = [];

  try {
    await conn.query('SET SESSION TRANSACTION READ ONLY');

    for (const lib of libraries) {
      const quotedTable = quoteMysqlIdent(lib.table, 2);
      const cols = collectValidatedLibraryColumns(lib);
      const colListSql = cols.length > 0 ? cols.map((c) => quoteMysqlIdent(c, 1)).join(', ') : '*';

      try {
        let rowsRaw;
        try {
          [rowsRaw] = await conn.query({
            sql: `SELECT ${colListSql} FROM ${quotedTable} LIMIT ?`,
            values: [limitPerTable],
            timeout: MYSQL_QUERY_TIMEOUT_MS,
          });
        } catch (colErr) {
          if ((colErr?.code === 'ER_BAD_FIELD_ERROR' || colErr?.errno === 1054) && cols.length > 0) {
            [rowsRaw] = await conn.query({
              sql: `SELECT * FROM ${quotedTable} LIMIT ?`,
              values: [limitPerTable],
              timeout: MYSQL_QUERY_TIMEOUT_MS,
            });
          } else {
            throw colErr;
          }
        }
        const rows = normalizeRows(rowsRaw);
        tables.push({
          name: lib.name,
          table: lib.table,
          rowCount: rows.length,
          rows,
        });
      } catch (tableErr) {
        warnings.push(`${lib.name} (${lib.table}): ${sanitizeErrorMessage(tableErr, parsed)}`);
        tables.push({
          name: lib.name,
          table: lib.table,
          rowCount: 0,
          rows: [],
        });
      }
    }
  } finally {
    await conn.end().catch(() => {});
  }

  return { tables, warnings };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBodyWithLimit(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(
          new BridgeValidationError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        reject(new BridgeValidationError(400, 'INVALID_REQUEST', 'Request body is empty.'));
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(
            new BridgeValidationError(
              400,
              'INVALID_REQUEST',
              'Request body must be a JSON object.',
            ),
          );
          return;
        }
        resolve(parsed);
      } catch {
        reject(new BridgeValidationError(400, 'INVALID_REQUEST', 'Request body is not valid JSON.'));
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new BridgeValidationError(400, 'INVALID_REQUEST', 'Failed to read request body.'));
    });
  });
}

function normalizeLibrariesPayload(rawLibraries) {
  if (!Array.isArray(rawLibraries) || rawLibraries.length === 0) {
    throw new BridgeValidationError(
      400,
      'INVALID_REQUEST',
      'Request must include a non-empty "libraries" array.',
    );
  }

  const normalized = [];
  for (const raw of rawLibraries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BridgeValidationError(400, 'INVALID_REQUEST', 'Each library entry must be an object.');
    }
    const table = typeof raw.table === 'string' ? raw.table.trim() : '';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : table;
    if (!table) {
      throw new BridgeValidationError(
        400,
        'INVALID_IDENTIFIER',
        'Each library entry must include a non-empty "table" identifier.',
      );
    }
    validateSqlIdentifier(table, 2);

    const libSpec = {
      name,
      table,
      ...(typeof raw.key === 'string' ? { key: raw.key } : {}),
      ...(typeof raw.symbols === 'string' ? { symbols: raw.symbols } : {}),
      ...(typeof raw.footprints === 'string' ? { footprints: raw.footprints } : {}),
      ...(Array.isArray(raw.fields) ? { fields: raw.fields } : {}),
      ...(raw.properties && typeof raw.properties === 'object' ? { properties: raw.properties } : {}),
    };
    collectValidatedLibraryColumns(libSpec);
    normalized.push(libSpec);
  }
  return normalized;
}

export async function handleBridgeRequest(req, res) {
  const urlPath = (req.url || '/').split('?')[0];
  const method = (req.method || 'GET').toUpperCase();
  const isBridgeEnabled = isTruthyEnv(process.env.DBL_BRIDGE_ENABLED);

  if (urlPath === '/healthz') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      enabled: isBridgeEnabled,
      drivers: ['postgres', 'mysql'],
    });
    return;
  }

  if (urlPath !== '/query') {
    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not found.' });
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' });
    return;
  }

  if (!isBridgeEnabled) {
    sendJson(res, 503, {
      ok: false,
      code: 'BRIDGE_DISABLED',
      error: 'DB bridge is disabled. Start dbl-bridge with DBL_BRIDGE_ENABLED=1.',
    });
    return;
  }

  let body;
  try {
    body = await readJsonBodyWithLimit(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BridgeValidationError) {
      sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
      return;
    }
    sendJson(res, 400, { ok: false, code: 'INVALID_REQUEST', error: 'Invalid request.' });
    return;
  }

  const connectionString = typeof body.connectionString === 'string' ? body.connectionString.trim() : '';
  if (!connectionString) {
    sendJson(res, 400, {
      ok: false,
      code: 'INVALID_REQUEST',
      error: 'Missing non-empty "connectionString".',
    });
    return;
  }

  const parsed = parseOdbcConnectionString(connectionString);
  if (!parsed || (parsed.driver !== 'postgres' && parsed.driver !== 'mysql')) {
    sendJson(res, 400, {
      ok: false,
      code: 'UNSUPPORTED_DRIVER',
      error: 'Unsupported or unrecognized database driver. Only PostgreSQL and MySQL are supported.',
    });
    return;
  }

  let normalizedHost;
  let libraries;
  try {
    normalizedHost = validateBridgeTargetHost(parsed.host);
    libraries = normalizeLibrariesPayload(body.libraries);
  } catch (err) {
    if (err instanceof BridgeValidationError) {
      sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
      return;
    }
    sendJson(res, 400, { ok: false, code: 'INVALID_REQUEST', error: 'Invalid request parameters.' });
    return;
  }

  // Resolve DNS and verify all returned IPs against SSRF rules when host is a hostname
  if (net.isIP(normalizedHost) === 0) {
    let records;
    try {
      records = await dns.lookup(normalizedHost, { all: true });
    } catch (dnsErr) {
      const sanitized = sanitizeErrorMessage(dnsErr, parsed);
      console.error('[dbl-bridge] DNS lookup failed:', sanitized);
      sendJson(res, 502, { ok: false, code: 'DB_ERROR', error: sanitized });
      return;
    }
    if (!Array.isArray(records) || records.length === 0) {
      sendJson(res, 502, { ok: false, code: 'DB_ERROR', error: 'DNS resolution returned no addresses.' });
      return;
    }
    try {
      for (const rec of records) {
        validateResolvedIp(rec.address);
      }
    } catch (err) {
      if (err instanceof BridgeValidationError) {
        sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
        return;
      }
      sendJson(res, 400, { ok: false, code: 'SSRF_BLOCKED', error: 'Resolved host address is blocked.' });
      return;
    }
  }

  const limitRaw = body.limitPerTable;
  const limitPerTable =
    limitRaw === undefined || limitRaw === null
      ? DEFAULT_LIMIT_PER_TABLE
      : Math.min(
          MAX_LIMIT_PER_TABLE,
          Math.max(1, Math.trunc(Number(limitRaw) || DEFAULT_LIMIT_PER_TABLE)),
        );

  try {
    const result =
      parsed.driver === 'postgres'
        ? await queryPostgres(parsed, libraries, limitPerTable)
        : await queryMysql(parsed, libraries, limitPerTable);

    sendJson(res, 200, {
      ok: true,
      driver: parsed.driver,
      host: parsed.host,
      port: parsed.port,
      database: parsed.database,
      tables: result.tables,
      warnings: result.warnings,
    });
  } catch (err) {
    const sanitized = sanitizeErrorMessage(err, parsed);
    console.error('[dbl-bridge] DB query failed:', sanitized);
    sendJson(res, 502, {
      ok: false,
      code: 'DB_ERROR',
      error: sanitized,
    });
  }
}

export function createBridgeServer() {
  return http.createServer((req, res) => {
    void handleBridgeRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, code: 'DB_ERROR', error: 'Internal bridge error.' });
      } else {
        res.end();
      }
    });
  });
}

const isMainModule = process.argv[1]
  ? import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  : false;

if (isMainModule) {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const server = createBridgeServer();
  server.listen(port, '0.0.0.0', () => {
    const enabled = isTruthyEnv(process.env.DBL_BRIDGE_ENABLED);
    console.log(`[dbl-bridge] listening on 0.0.0.0:${port} (enabled=${enabled})`);
  });
}
