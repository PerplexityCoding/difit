/**
 * difit fork (claude replies): request checks for `/api/claude/*` (design §4)
 * and the cross-origin write guard for every `/api` write (open question 3).
 */
import { timingSafeEqual } from 'node:crypto';

import type { RequestHandler } from 'express';

import { BROWSER_TOKEN_HEADER } from '../../types/claudeReplies.js';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface OriginPolicy {
  port: () => number;
  /** `pnpm dev`: Vite serves the page on its own port and proxies /api. */
  anyLoopbackPort?: boolean;
}

/** '' (default), localhost, 127.0.0.1 and ::1 are loopback; anything else (0.0.0.0 too) isn't. */
export function isLoopbackBind(host: string | undefined): boolean {
  const value = (host ?? '').trim().toLowerCase();
  return (
    value === '' ||
    value === 'localhost' ||
    value === '127.0.0.1' ||
    value === '::1' ||
    value === '[::1]'
  );
}

function splitHostPort(value: string): { hostname: string; port: string } | null {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(value.trim().toLowerCase());
  if (!match?.[1]) return null;
  return { hostname: match[1], port: match[2] ?? '' };
}

/** `Host` must name a loopback host with our port (DNS rebinding). */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const parsed = splitHostPort(host);
  return parsed !== null && LOOPBACK_HOSTNAMES.has(parsed.hostname) && parsed.port === String(port);
}

/** An absent `Origin` (CLI, curl) passes; otherwise it must be a loopback http origin. */
export function isAllowedOrigin(origin: string | undefined, policy: OriginPolicy): boolean {
  if (origin === undefined) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTNAMES.has(url.hostname)) return false;
  return policy.anyLoopbackPort === true || url.port === String(policy.port());
}

function tokensEqual(given: string | undefined, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Rejects `/api` writes from a foreign page: a cross-origin `text/plain` POST
 * is a "simple request" that runs without a preflight. The CLI sends no
 * `Origin`, and the page's own requests (including `sendBeacon`) send ours.
 */
export function rejectCrossOriginWrites(policy: OriginPolicy): RequestHandler {
  return (req, res, next) => {
    if (!WRITE_METHODS.has(req.method) || !req.path.startsWith('/api/')) {
      next();
      return;
    }
    if (!isAllowedOrigin(req.get('origin'), policy)) {
      res.status(403).json({ error: 'cross-origin request rejected' });
      return;
    }
    next();
  };
}

export interface ClaudeSecurity {
  hostCheck: RequestHandler;
  browserAuth: RequestHandler;
  bridgeAuth: RequestHandler;
  noCors: RequestHandler;
}

export function createClaudeSecurity(opts: {
  policy: OriginPolicy;
  browserToken: string;
  bridgeToken: string;
}): ClaudeSecurity {
  const { policy, browserToken, bridgeToken } = opts;

  const hostCheck: RequestHandler = (req, res, next) => {
    if (!isAllowedHost(req.get('host'), policy.port())) {
      res.status(421).json({ error: 'bad host' });
      return;
    }
    next();
  };

  const browserAuth: RequestHandler = (req, res, next) => {
    if (!tokensEqual(req.get(BROWSER_TOKEN_HEADER), browserToken)) {
      res.status(403).json({ error: 'missing or wrong browser token' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'Content-Type must be application/json' });
        return;
      }
      if (!isAllowedOrigin(req.get('origin'), policy)) {
        res.status(403).json({ error: 'cross-origin request rejected' });
        return;
      }
    }
    next();
  };

  const bridgeAuth: RequestHandler = (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    if (!tokensEqual(token, bridgeToken)) {
      res.status(401).json({ error: 'missing or wrong bridge token' });
      return;
    }
    next();
  };

  const noCors: RequestHandler = (_req, res, next) => {
    for (const name of Object.keys(res.getHeaders())) {
      if (name.toLowerCase().startsWith('access-control-')) res.removeHeader(name);
    }
    next();
  };

  return { hostCheck, browserAuth, bridgeAuth, noCors };
}
