// src/shared/setup/graceful-shutdown.ts

import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('shutdown');

export interface ShutdownStep {
  name: string;
  run: () => Promise<unknown>;
  /** Longest this step may take before the next one starts (default: whatever time is left) */
  timeoutMs?: number;
}

export interface ShutdownOptions {
  /** The whole shutdown must end within this time (default 25 s, inside a 30 s container grace period) */
  totalTimeoutMs?: number;
  /** Ends the process; tests replace it */
  exit?: (code: number) => void;
}

const DEFAULT_TOTAL_TIMEOUT_MS = 25_000;
const SIGNAL_NUMBERS = { SIGINT: 2, SIGTERM: 15 } as const;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<'done' | 'timeout'> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), Math.max(ms, 0));
  });
  return Promise.race([work.then(() => 'done' as const), limit]).finally(() => clearTimeout(timer));
}

/**
 * Run the steps in order. A step that throws or runs out of time is logged and the next one still
 * runs. Returns false when the overall time ran out before every step finished.
 */
export async function runShutdownSteps(steps: ShutdownStep[], totalTimeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + totalTimeoutMs;
  let complete = true;
  for (const step of steps) {
    const left = deadline - Date.now();
    if (left <= 0) {
      logger.warn('Shutdown time ran out before this step', { step: step.name });
      complete = false;
      continue;
    }
    const limit = Math.min(step.timeoutMs ?? left, left);
    try {
      const outcome = await withTimeout(step.run(), limit);
      if (outcome === 'timeout') {
        logger.warn('Shutdown step took too long, moving on', { step: step.name, limitMs: limit });
        complete = false;
      }
    } catch (error) {
      logger.error('Shutdown step failed', error as Error, { step: step.name });
    }
  }
  return complete;
}

interface ShutdownGlobal {
  installed: boolean;
  running: boolean;
}
// On globalThis for the same reason as the jobs engine: instrumentation can be evaluated in more than one module copy
const globalRef = globalThis as typeof globalThis & { __interaktShutdown?: ShutdownGlobal };

/**
 * The one SIGTERM/SIGINT handler. The first signal runs the steps and then exits; a second signal,
 * or the time limit running out, exits at once. Only installs when NEXT_MANUAL_SIG_HANDLE is set
 * (the Docker image and `npm run start` set it): without it Next.js has its own handler that exits straight away and the
 * two would race. Calling it again does nothing. Returns whether it installed.
 */
export function installShutdownHandlers(
  getSteps: () => ShutdownStep[],
  { totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS, exit = code => process.exit(code) }: ShutdownOptions = {},
): boolean {
  if (!process.env.NEXT_MANUAL_SIG_HANDLE) return false;
  const state = (globalRef.__interaktShutdown ??= { installed: false, running: false });
  if (state.installed) return false;
  state.installed = true;

  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    if (state.running) {
      logger.warn('Second signal received, exiting now', { signal });
      exit(128 + SIGNAL_NUMBERS[signal]);
      return;
    }
    state.running = true;
    logger.info('Shutting down', { signal });
    void runShutdownSteps(getSteps(), totalTimeoutMs)
      .then(complete => {
        logger.info(complete ? 'Shutdown complete' : 'Shutdown ended early: time ran out');
        exit(complete ? 0 : 1);
      })
      .catch(() => exit(1));
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  return true;
}
