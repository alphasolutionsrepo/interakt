// src/features/mcp-oauth/interaction-request.ts

import 'server-only';

import { headers } from 'next/headers';

/** The current request as a web Request (the page doesn't get one), with its cookies, for the provider to read. */
export async function currentRequest(path: string): Promise<Request> {
  const incoming = await headers();
  const forwardedProto = incoming.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const origin = `${forwardedProto || 'http'}://${incoming.get('x-forwarded-host') ?? incoming.get('host') ?? 'localhost'}`;
  return new Request(new URL(path, origin), { headers: new Headers(incoming) });
}
