// src/features/mcp-oauth/node-bridge.ts

/**
 * Run a Node (req, res) handler — oidc-provider's Koa callback — from an App Router
 * route handler, which only gets a web Request. Builds a real http.IncomingMessage (body pushed
 * in from the Request) and a real http.ServerResponse whose write/end are captured, then turns
 * what the handler wrote into a web Response. Everything is buffered: the OAuth endpoints answer
 * small JSON, HTML or redirects, never a stream.
 */

import 'server-only';

import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';

import { OAUTH_MAX_BODY_BYTES } from './oauth-config';

import { readCappedText } from '@/shared/api/read-capped-text';

type NodeHandler = (req: IncomingMessage, res: ServerResponse) => unknown;

/** A Node request carrying the web request's method, path, headers and (optionally) body. */
export function toNodeRequest(request: Request, body?: Buffer): IncomingMessage {
  const url = new URL(request.url);
  const socket = new Socket();
  // Koa reads protocol from socket.encrypted unless proxy headers are trusted (provider.proxy)
  if (url.protocol === 'https:') Object.defineProperty(socket, 'encrypted', { value: true });
  const req = new IncomingMessage(socket);
  req.method = request.method;
  req.url = url.pathname + url.search;
  const headers: Record<string, string> = {};
  const raw: string[] = [];
  request.headers.forEach((value, key) => {
    // With a body given, its length is the truth: the request's own (it may have been rewritten) is dropped
    if (body && (key === 'content-length' || key === 'transfer-encoding')) return;
    headers[key] = value;
    raw.push(key, value);
  });
  if (body && body.length) {
    headers['content-length'] = String(body.length);
    raw.push('content-length', headers['content-length']);
  }
  // A web Request built in-process may carry no Host; the provider builds its absolute addresses from it
  if (!headers.host) {
    headers.host = url.host;
    raw.push('host', url.host);
  }
  req.headers = headers;
  req.rawHeaders = raw;
  if (body && body.length) req.push(body);
  req.push(null);
  return req;
}

/** A ServerResponse whose output is collected; `done` resolves with it as a web Response. */
export function capturingResponse(req: IncomingMessage): { res: ServerResponse; done: Promise<Response> } {
  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  let resolve!: (r: Response) => void;
  const done = new Promise<Response>((r) => { resolve = r; });
  const toBuffer = (chunk: unknown, encoding?: BufferEncoding) =>
    Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, encoding);

  res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    if (chunk != null && typeof chunk !== 'function') chunks.push(toBuffer(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined));
    const callback = typeof encoding === 'function' ? encoding : cb;
    if (typeof callback === 'function') callback();
    return true;
  }) as ServerResponse['write'];

  res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
    if (chunk != null && typeof chunk !== 'function') chunks.push(toBuffer(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined));
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.getHeaders())) {
      if (value === undefined) continue;
      // content-length is recomputed by the web Response
      if (name === 'content-length') continue;
      for (const v of Array.isArray(value) ? value : [value]) headers.append(name, String(v));
    }
    const status = res.statusCode;
    const bodyless = status === 204 || status === 304 || req.method === 'HEAD';
    resolve(new Response(bodyless ? null : Buffer.concat(chunks), { status, headers }));
    const callback = [chunk, encoding, cb].find((c) => typeof c === 'function');
    if (typeof callback === 'function') callback();
    return res;
  }) as ServerResponse['end'];

  return { res, done };
}

/** Run a Node handler for a web Request and return what it answered. */
export async function runNodeHandler(handler: NodeHandler, request: Request): Promise<Response> {
  const method = request.method.toUpperCase();
  let body: Buffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    // Anyone can post to these endpoints: a body is read only up to the cap
    const text = await readCappedText(request, OAUTH_MAX_BODY_BYTES);
    if (text === null) {
      return Response.json({ error: 'invalid_request', error_description: 'The request is too large.' }, { status: 413, headers: { 'Cache-Control': 'no-store' } });
    }
    body = Buffer.from(text);
  }
  const req = toNodeRequest(request, body);
  const { res, done } = capturingResponse(req);
  await handler(req, res);
  return done;
}
