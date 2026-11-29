/**
 * Test-only helper: raw HTTP requests with full control over Host and Origin
 * (fetch implementations may rewrite or forbid them), and ephemeral servers.
 */
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Express } from 'express';
import { vi } from 'vitest';

import type { DiffCommentThread, DiffResponse, DiffSelection } from '../../types/diff.js';
import { mergeCommentThreads } from '../../utils/commentImports.js';
import { getDiffSelectionKey } from '../../utils/diffSelection.js';

import { parseDiffSelectionKey } from './selection-key.js';

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json<T = unknown>(): T;
}

export function rawRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: { host: `127.0.0.1:${opts.port}`, ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: <T>() => JSON.parse(text) as T,
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

export async function listenEphemeral(app: Express): Promise<{ server: Server; port: number }> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, port: (server.address() as AddressInfo).port };
}

export function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

export interface SseClient {
  status: number;
  events: Array<{ event: string; data: unknown }>;
  /** Resolves with the next event of that name (including ones already received and not taken). */
  next(event: string, timeoutMs?: number): Promise<unknown>;
  close(): void;
}

/** Opens an SSE stream and parses `event:` / `data:` frames. */
export function openSse(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const events: Array<{ event: string; data: unknown }> = [];
    const taken = new Set<number>();
    const waiters: Array<() => void> = [];
    const req = request(
      {
        host: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        headers: { host: `127.0.0.1:${opts.port}`, ...opts.headers },
      },
      (res) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let index: number;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const name = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
            const data = /^data: (.*)$/m.exec(frame)?.[1];
            events.push({ event: name, data: data === undefined ? null : JSON.parse(data) });
            for (const wake of waiters.splice(0)) wake();
          }
        });
        resolve({
          status: res.statusCode ?? 0,
          events,
          next(event, timeoutMs = 2000) {
            return new Promise((resolveNext, rejectNext) => {
              const timer = setTimeout(
                () => rejectNext(new Error(`no ${event} event within ${timeoutMs} ms`)),
                timeoutMs,
              );
              const check = () => {
                const i = events.findIndex((e, n) => e.event === event && !taken.has(n));
                if (i >= 0) {
                  taken.add(i);
                  clearTimeout(timer);
                  resolveNext(events[i]?.data);
                } else {
                  waiters.push(check);
                }
              };
              check();
            });
          },
          close() {
            req.destroy();
          },
        });
      },
    );
    req.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error);
    });
    req.end();
  });
}

/** An in-memory `ClaudeCommentsAccessor`: comment sessions keyed like `server.ts`. */
export function createFakeComments(diff: DiffResponse) {
  const sessions = new Map<string, DiffCommentThread[]>();
  const all = () =>
    [...sessions.entries()].flatMap(([key, threads]) => {
      const selection = parseDiffSelectionKey(key);
      return selection ? threads.map((t) => ({ selection, thread: t })) : [];
    });
  return {
    sessions,
    accessor: {
      findThread: (id: string) => all().find((e) => e.thread.id === id) ?? null,
      listThreads: all,
      appendMessage(id: string, message: DiffCommentThread['messages'][number]) {
        for (const [key, threads] of sessions) {
          const index = threads.findIndex((t) => t.id === id);
          const target = threads[index];
          if (target) {
            const next = [...threads];
            next[index] = { ...target, messages: [...target.messages, message] };
            sessions.set(key, next);
            return true;
          }
        }
        return false;
      },
      mergeThreads(selection: DiffSelection, threads: DiffCommentThread[]) {
        const key = getDiffSelectionKey(selection);
        const merged = mergeCommentThreads(sessions.get(key) ?? [], threads).threads;
        sessions.set(key, merged);
        return merged;
      },
      getDiff: vi.fn(() => Promise.resolve(diff)),
    },
  };
}
