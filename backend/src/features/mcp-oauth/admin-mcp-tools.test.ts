// src/features/mcp-oauth/admin-mcp-tools.test.ts

/**
 * How the two wrappers answer for a tool: a change tool is refused before it runs on a connection
 * without write access, a refusal or a 4xx the tool threw is told as it is, anything else is told
 * generally, and the change record gets only a generic line, never the message. A read tool needs
 * no pairing and writes no record. The tools themselves are in index-tools.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerReadTool, registerRequestWriteAccess, registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { CONNECTED_AI_APPS_WAY } from './oauth-config';
import { previewInput, ToolRefusal, type ReadTool, type SetupTool } from './tool-types';

import { AccessDeniedError } from '@/features/access/access-policy';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS } from '@/features/access/permissions';
import { AppError, NotFoundError } from '@/shared/errors/app-error';
import type { LogLine } from '@/shared/test/log-recorder';
import { z } from '@/shared/validation/zod';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const record = vi.hoisted(() => vi.fn());
vi.mock('./change-record', () => ({ recordChange: record }));
const paired = vi.hoisted(() => ({ value: true }));
vi.mock('./pairing', () => ({ isPaired: async () => paired.value, currentCode: async () => ({ code: '123456', secondsLeft: 60 }), codeInstructions: (app: string, code: string) => `Enter ${code} for ${app}.` }));
vi.mock('./connections.service', () => ({ appNameOf: async () => 'Test app' }));

type Handler = (args?: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean; structuredContent?: unknown }>;
type Registered = { config: Record<string, unknown> & { annotations: Record<string, unknown> }; handler: Handler };

const registered = new Map<string, Registered>();
const server = { registerTool: (name: string, config: Registered['config'], handler: Handler) => { registered.set(name, { config, handler }); } };
const connection: McpConnection = {
  access: { userId: 'u1', roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) },
  clientId: 'app-1',
  grantId: 'g1',
};

const run = vi.fn();
const setup = (over: Partial<SetupTool> = {}): SetupTool => ({ name: 'make_thing', title: 'Make thing', description: 'Makes a thing.', run, ...over });
const read = (over: Partial<ReadTool> = {}): ReadTool => ({ name: 'look_thing', title: 'Look at thing', description: 'Looks.', run, ...over });
const call = async (name: string, args: Record<string, unknown> = {}) => registered.get(name)!.handler(args);

beforeEach(() => {
  logs.length = 0;
  registered.clear();
  record.mockReset();
  run.mockReset();
  paired.value = true;
});

describe('a change tool', () => {
  it('is registered as a change (not read-only), with the destructive hint only when it says so, and says it needs write access', () => {
    registerSetupTool(server as never, connection, setup());
    registerSetupTool(server as never, connection, setup({ name: 'drop_thing', destructive: true }));
    expect(registered.get('make_thing')!.config.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(registered.get('drop_thing')!.config.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(String(registered.get('make_thing')!.config.description)).toContain('needs write access');
  });

  it('is refused before it runs on a connection without write access, with the code, and the refusal is recorded', async () => {
    paired.value = false;
    registerSetupTool(server as never, connection, setup());
    const res = await call('make_thing');
    expect(run).not.toHaveBeenCalled();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('123456');
    expect(res.content[0].text).toContain('Nothing was changed.');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ tool: 'make_thing', outcome: 'refused', grantId: 'g1' }));
  });

  it('runs as the person on this connection, tells the data and records the summary and target', async () => {
    run.mockResolvedValue({ data: { id: 7 }, summary: 'Made thing 7', target: { type: 'thing', id: '7' } });
    registerSetupTool(server as never, connection, setup());
    const res = await call('make_thing', { a: 1 });
    expect(run).toHaveBeenCalledWith({ a: 1 }, connection);
    expect(JSON.parse(res.content[0].text)).toEqual({ id: 7 });
    expect(res.isError).toBeUndefined();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'done', summary: 'Made thing 7', target: { type: 'thing', id: '7' } }));
  });

  it('records a tool that ran but did not get done as failed, and still tells its data', async () => {
    run.mockResolvedValue({ data: { indexed: 0 }, summary: 'Loaded 0 of 5 documents', outcome: 'failed' });
    registerSetupTool(server as never, connection, setup());
    const res = await call('make_thing');
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text)).toEqual({ indexed: 0 });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('tells a refusal the tool threw as it is, and records a generic line without the message', async () => {
    run.mockRejectedValue(new ToolRefusal('Managed indexes are turned off. An admin can turn them on in Settings → Features.'));
    registerSetupTool(server as never, connection, setup());
    const res = await call('make_thing');
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe('Managed indexes are turned off. An admin can turn them on in Settings → Features. Nothing was changed.');
    const entry = record.mock.calls[0][0];
    expect(entry).toMatchObject({ outcome: 'refused', summary: 'Refused: make thing' });
    expect(JSON.stringify(entry)).not.toContain('turned off');
    expect(logs.some((l) => l.level === 'error')).toBe(false);
  });

  it('tells the role\'s refusal as one, whatever the error says', async () => {
    run.mockRejectedValue(new AccessDeniedError('Your role does not hold documents:edit'));
    registerSetupTool(server as never, connection, setup());
    const res = await call('make_thing');
    expect(res.content[0].text).toBe('Your role does not allow this change. Nothing was changed.');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'refused', summary: "Refused: your role can't make thing" }));
  });

  it('tells an error below 500 as it is and records it as failed with a generic line', async () => {
    run.mockRejectedValue(new NotFoundError('Field with ID 9 not found'));
    registerSetupTool(server as never, connection, setup());
    const res = await call('make_thing');
    expect(res.content[0].text).toBe('Field with ID 9 not found');
    const entry = record.mock.calls[0][0];
    expect(entry).toMatchObject({ outcome: 'failed', summary: 'Failed: make thing' });
    expect(JSON.stringify(entry)).not.toContain('Field with ID');
  });

  it('tells anything else, and a 5xx, generally, keeps the cause in the log and out of the answer and the record', async () => {
    registerSetupTool(server as never, connection, setup());
    for (const error of [new Error('relation "secret_table" does not exist'), new AppError('connect ECONNREFUSED 10.0.0.5:9200', { code: 'UPSTREAM_ERROR', status: 502 })]) {
      run.mockRejectedValueOnce(error);
      const res = await call('make_thing');
      expect(res.content[0].text).toBe('That change could not be made. Try again shortly.');
      expect(res.content[0].text).not.toContain('secret_table');
    }
    expect(JSON.stringify(record.mock.calls)).not.toMatch(/secret_table|ECONNREFUSED/);
    expect(logs.filter((l) => l.level === 'error')).toHaveLength(2);
  });
});

describe('a preview on a change tool that takes one', () => {
  const previewing = () => setup({ inputSchema: z.object({ preview: previewInput }) as never });

  it('that fails unexpectedly, on a connection without write access, is told generally as a look, logged as a failed preview, and writes no change record', async () => {
    paired.value = false;
    registerSetupTool(server as never, connection, previewing());
    for (const error of [new Error('relation "secret_table" does not exist'), new AppError('connect ECONNREFUSED 10.0.0.5:9200', { code: 'UPSTREAM_ERROR', status: 502 })]) {
      run.mockRejectedValueOnce(error);
      const res = await call('make_thing', { preview: true });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toBe('That could not be read. Try again shortly.');
    }
    expect(run).toHaveBeenCalledTimes(2);
    expect(record).not.toHaveBeenCalled();
    const errors = logs.filter((l) => l.level === 'error');
    expect(errors.map((l) => l.message)).toEqual(['Admin MCP: a preview failed', 'Admin MCP: a preview failed']);
    expect(JSON.stringify(logs.filter((l) => l.level !== 'error'))).not.toMatch(/a change failed/);
  });
});

describe('a read tool', () => {
  it('is registered read-only, and runs without write access and without a change record', async () => {
    paired.value = false;
    run.mockResolvedValue({ data: { n: 1 } });
    registerReadTool(server as never, connection, read());
    expect(registered.get('look_thing')!.config.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const res = await call('look_thing');
    expect(JSON.parse(res.content[0].text)).toEqual({ n: 1 });
    expect(run).toHaveBeenCalledWith({}, connection);
    expect(record).not.toHaveBeenCalled();
  });

  it('tells refusals and errors below 500 as they are, anything else generally, and records nothing', async () => {
    registerReadTool(server as never, connection, read());
    run.mockRejectedValueOnce(new ToolRefusal('Managed indexes are turned off.'));
    expect((await call('look_thing')).content[0].text).toBe('Managed indexes are turned off.');
    run.mockRejectedValueOnce(new AccessDeniedError('Your role does not hold search-indexes:view'));
    expect((await call('look_thing')).content[0].text).toBe('Your role does not allow this.');
    run.mockRejectedValueOnce(new Error('password authentication failed for user "interakt"'));
    const res = await call('look_thing');
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe('That could not be read. Try again shortly.');
    expect(record).not.toHaveBeenCalled();
  });
});

describe('request_write_access', () => {
  it('tells the app where the person enters the code, the way the user menu shows it', () => {
    registerRequestWriteAccess(server as never, connection);
    const description = String(registered.get('request_write_access')!.config.description);
    expect(description).toContain(`Connected AI apps (${CONNECTED_AI_APPS_WAY})`);
    expect(description).not.toContain('My account');
  });
});
