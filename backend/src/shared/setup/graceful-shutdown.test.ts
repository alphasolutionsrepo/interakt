// src/shared/setup/graceful-shutdown.test.ts

/**
 * On SIGTERM/SIGINT one handler runs the shutdown steps in order and then exits. A step that fails
 * or hangs doesn't stop the others, a second signal or the time limit exits at once, and
 * installing twice registers the handlers once.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installShutdownHandlers, runShutdownSteps, type ShutdownStep } from './graceful-shutdown';

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const hang = () => new Promise<void>(() => {});

describe('runShutdownSteps', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs the steps one after the other, in order', async () => {
    const calls: string[] = [];
    const step = (name: string): ShutdownStep => ({
      name,
      run: async () => {
        calls.push(`${name}:start`);
        await Promise.resolve();
        calls.push(`${name}:end`);
      },
    });
    await expect(runShutdownSteps([step('a'), step('b'), step('c')], 1000)).resolves.toBe(true);
    expect(calls).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  });

  it('keeps going when a step throws', async () => {
    const after = vi.fn(async () => {});
    const done = await runShutdownSteps(
      [{ name: 'bad', run: async () => { throw new Error('boom'); } }, { name: 'after', run: after }],
      1000,
    );
    expect(after).toHaveBeenCalledOnce();
    expect(done).toBe(true);
  });

  it('moves on from a step that hangs past its own limit', async () => {
    const after = vi.fn(async () => {});
    const result = runShutdownSteps([{ name: 'slow', run: hang, timeoutMs: 100 }, { name: 'after', run: after }], 10_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
    expect(after).toHaveBeenCalledOnce();
  });

  it('stops waiting when the overall time runs out and skips what is left', async () => {
    const after = vi.fn(async () => {});
    const result = runShutdownSteps([{ name: 'slow', run: hang }, { name: 'after', run: after }], 500);
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toBe(false);
    expect(after).not.toHaveBeenCalled();
  });
});

describe('installShutdownHandlers', () => {
  const globalRef = globalThis as { __interaktShutdown?: unknown };
  let on: ReturnType<typeof vi.spyOn>;
  const handlers = (signal: string) => on.mock.calls.filter(([s]) => s === signal).map(([, fn]) => fn as () => void);

  beforeEach(() => {
    delete globalRef.__interaktShutdown;
    process.env.NEXT_MANUAL_SIG_HANDLE = 'true';
    on = vi.spyOn(process, 'on').mockImplementation(() => process);
  });
  afterEach(() => {
    delete process.env.NEXT_MANUAL_SIG_HANDLE;
    delete globalRef.__interaktShutdown;
    on.mockRestore();
    vi.useRealTimers();
  });

  it('registers one SIGTERM and one SIGINT handler, however often it is called', () => {
    expect(installShutdownHandlers(() => [], { exit: vi.fn() })).toBe(true);
    expect(installShutdownHandlers(() => [], { exit: vi.fn() })).toBe(false);
    expect(handlers('SIGTERM')).toHaveLength(1);
    expect(handlers('SIGINT')).toHaveLength(1);
  });

  it('leaves signals to Next.js when it is not told to hand them over', () => {
    delete process.env.NEXT_MANUAL_SIG_HANDLE;
    expect(installShutdownHandlers(() => [], { exit: vi.fn() })).toBe(false);
    expect(on).not.toHaveBeenCalled();
  });

  it('runs the steps on SIGTERM and exits 0 only afterwards', async () => {
    const calls: string[] = [];
    const exit = vi.fn(() => void calls.push('exit'));
    installShutdownHandlers(() => [{ name: 'a', run: async () => void calls.push('a') }, { name: 'b', run: async () => void calls.push('b') }], { exit });
    handlers('SIGTERM')[0]();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(calls).toEqual(['a', 'b', 'exit']);
  });

  it('exits at once on a second signal, without running the steps again', async () => {
    const run = vi.fn(hang);
    const exit = vi.fn();
    installShutdownHandlers(() => [{ name: 'slow', run }], { exit });
    handlers('SIGTERM')[0]();
    expect(exit).not.toHaveBeenCalled();
    handlers('SIGINT')[0]();
    expect(exit).toHaveBeenCalledWith(130);
    expect(run).toHaveBeenCalledOnce();
  });

  it('exits 1 when the time limit runs out', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    installShutdownHandlers(() => [{ name: 'slow', run: hang }], { exit, totalTimeoutMs: 200 });
    handlers('SIGTERM')[0]();
    await vi.advanceTimersByTimeAsync(200);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
