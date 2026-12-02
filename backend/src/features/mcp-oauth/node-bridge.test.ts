// src/features/mcp-oauth/node-bridge.test.ts

import type { IncomingMessage, ServerResponse } from 'node:http';

import { describe, expect, it } from 'vitest';

import { runNodeHandler, toNodeRequest } from './node-bridge';
import { OAUTH_MAX_BODY_BYTES } from './oauth-config';

describe('node-bridge', () => {
  it('gives the Node handler the method, path with query, headers and body of the web request', async () => {
    let seen: { method?: string; url?: string; cookie?: string; type?: string; body: string } | null = null;
    const response = await runNodeHandler(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      seen = { method: req.method, url: req.url, cookie: req.headers.cookie, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() };
      res.end('done');
    }, new Request('http://localhost:3000/oauth/token?a=1', { method: 'POST', headers: { cookie: 'x=1', 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=refresh_token' }));
    expect(seen).toEqual({ method: 'POST', url: '/oauth/token?a=1', cookie: 'x=1', type: 'application/x-www-form-urlencoded', body: 'grant_type=refresh_token' });
    expect(await response.text()).toBe('done');
  });

  it('turns what the handler wrote into a web response: status, body, and every Set-Cookie', async () => {
    const response = await runNodeHandler((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 201;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; Path=/; HttpOnly']);
      res.write('{"ok":');
      res.end('true}');
    }, new Request('http://localhost:3000/x'));
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/; HttpOnly']);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('keeps a redirect without a body, and reads a request without one', async () => {
    const response = await runNodeHandler((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 303;
      res.setHeader('Location', '/next');
      res.end();
    }, new Request('http://localhost:3000/x'));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/next');
    expect(await response.text()).toBe('');
  });

  it('marks an https request as encrypted, so the provider sees the right scheme', () => {
    expect((toNodeRequest(new Request('https://interakt.example/x')).socket as unknown as { encrypted?: boolean }).encrypted).toBe(true);
    expect((toNodeRequest(new Request('http://interakt.example/x')).socket as unknown as { encrypted?: boolean }).encrypted).toBeUndefined();
  });

  it('answers 413 for a body over the cap, without calling the handler', async () => {
    let called = false;
    const response = await runNodeHandler(() => { called = true; }, new Request('http://localhost:3000/oauth/token', { method: 'POST', body: 'x'.repeat(OAUTH_MAX_BODY_BYTES + 1) }));
    expect(response.status).toBe(413);
    expect(called).toBe(false);
  });
});
