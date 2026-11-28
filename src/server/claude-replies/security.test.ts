import type { Server } from 'node:http';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createClaudeSecurity,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackBind,
  rejectCrossOriginWrites,
} from './security.js';
import { closeServer, listenEphemeral, rawRequest } from './test-http.js';

const BROWSER = 'b'.repeat(64);
const BRIDGE = 'c'.repeat(64);

describe('pure checks', () => {
  it('isLoopbackBind', () => {
    for (const host of [undefined, '', 'localhost', '127.0.0.1', '::1', '[::1]']) {
      expect(isLoopbackBind(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.2', 'example.com']) {
      expect(isLoopbackBind(host)).toBe(false);
    }
  });

  it('isAllowedHost', () => {
    expect(isAllowedHost('localhost:4966', 4966)).toBe(true);
    expect(isAllowedHost('127.0.0.1:4966', 4966)).toBe(true);
    expect(isAllowedHost('[::1]:4966', 4966)).toBe(true);
    expect(isAllowedHost('LOCALHOST:4966', 4966)).toBe(true);
    expect(isAllowedHost('localhost:4967', 4966)).toBe(false);
    expect(isAllowedHost('localhost', 4966)).toBe(false);
    expect(isAllowedHost('evil.example:4966', 4966)).toBe(false);
    expect(isAllowedHost(undefined, 4966)).toBe(false);
  });

  it('isAllowedOrigin', () => {
    const policy = { port: () => 4966 };
    expect(isAllowedOrigin(undefined, policy)).toBe(true);
    expect(isAllowedOrigin('http://localhost:4966', policy)).toBe(true);
    expect(isAllowedOrigin('http://[::1]:4966', policy)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173', policy)).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173', { ...policy, anyLoopbackPort: true })).toBe(
      true,
    );
    expect(isAllowedOrigin('https://evil.example', policy)).toBe(false);
    expect(isAllowedOrigin('null', policy)).toBe(false);
    expect(isAllowedOrigin('http://localhost.evil.example:4966', policy)).toBe(false);
  });
});

describe('middleware on an ephemeral app', () => {
  let server: Server | undefined;
  let port = 0;

  beforeEach(async () => {
    const app = express();
    app.use(express.json());
    app.use(express.text());
    app.use(rejectCrossOriginWrites({ port: () => port }));
    app.use((_req, res, next) => {
      res.header('Access-Control-Allow-Origin', 'http://localhost:*');
      next();
    });
    const security = createClaudeSecurity({
      policy: { port: () => port },
      browserToken: BROWSER,
      bridgeToken: BRIDGE,
    });
    app.use('/api/claude', security.hostCheck, security.noCors);
    app.get('/api/claude/session', (_req, res) => res.json({ ok: true }));
    app.post('/api/claude/send', security.browserAuth, (_req, res) => res.json({ ok: true }));
    app.get('/api/claude/state', security.browserAuth, (_req, res) => res.json({ ok: true }));
    app.post('/api/claude/claim', security.bridgeAuth, (_req, res) => res.json({ ok: true }));
    app.post('/api/comments', (_req, res) => res.json({ ok: true }));
    ({ server, port } = await listenEphemeral(app));
  });

  afterEach(async () => {
    await closeServer(server);
    server = undefined;
  });

  const json = { 'content-type': 'application/json' };

  it('rejects a foreign Host with 421', async () => {
    const res = await rawRequest({
      port,
      path: '/api/claude/session',
      headers: { host: `evil.example:${port}` },
    });
    expect(res.status).toBe(421);
  });

  it('strips the global CORS header from /api/claude responses', async () => {
    const res = await rawRequest({ port, path: '/api/claude/session' });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('requires the browser token', async () => {
    expect((await rawRequest({ port, path: '/api/claude/state' })).status).toBe(403);
    const wrong = await rawRequest({
      port,
      path: '/api/claude/state',
      headers: { 'x-difit-token': 'x'.repeat(64) },
    });
    expect(wrong.status).toBe(403);
    const ok = await rawRequest({
      port,
      path: '/api/claude/state',
      headers: { 'x-difit-token': BROWSER },
    });
    expect(ok.status).toBe(200);
  });

  it('requires JSON and a same-origin Origin for browser POSTs', async () => {
    const plain = await rawRequest({
      port,
      method: 'POST',
      path: '/api/claude/send',
      headers: { 'x-difit-token': BROWSER, 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(plain.status).toBe(415);
    const foreign = await rawRequest({
      port,
      method: 'POST',
      path: '/api/claude/send',
      headers: { 'x-difit-token': BROWSER, ...json, origin: 'https://evil.example' },
      body: '{}',
    });
    expect(foreign.status).toBe(403);
    const ok = await rawRequest({
      port,
      method: 'POST',
      path: '/api/claude/send',
      headers: { 'x-difit-token': BROWSER, ...json, origin: `http://localhost:${port}` },
      body: '{}',
    });
    expect(ok.status).toBe(200);
  });

  it('requires the bridge token, and the browser token is not enough', async () => {
    const none = await rawRequest({
      port,
      method: 'POST',
      path: '/api/claude/claim',
      headers: json,
      body: '{}',
    });
    expect(none.status).toBe(401);
    const browser = await rawRequest({
      port,
      method: 'POST',
      path: '/api/claude/claim',
      headers: { ...json, authorization: `Bearer ${BROWSER}` },
      body: '{}',
    });
    expect(browser.status).toBe(401);
    const ok = await rawRequest({
      port,
      method: 'POST',
      path: '/api/claude/claim',
      headers: { ...json, authorization: `Bearer ${BRIDGE}` },
      body: '{}',
    });
    expect(ok.status).toBe(200);
  });

  it('rejects a cross-origin text/plain POST to /api/comments, lets the CLI and the page through', async () => {
    const foreign = await rawRequest({
      port,
      method: 'POST',
      path: '/api/comments',
      headers: { 'content-type': 'text/plain', origin: 'https://evil.example' },
      body: '{"threads":[]}',
    });
    expect(foreign.status).toBe(403);
    const cli = await rawRequest({
      port,
      method: 'POST',
      path: '/api/comments',
      headers: json,
      body: '{}',
    });
    expect(cli.status).toBe(200);
    const page = await rawRequest({
      port,
      method: 'POST',
      path: '/api/comments',
      headers: { 'content-type': 'text/plain', origin: `http://localhost:${port}` },
      body: '{}',
    });
    expect(page.status).toBe(200);
  });
});
