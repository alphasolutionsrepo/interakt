// src/middleware.edge-imports.test.ts

/**
 * The middleware runs on the edge runtime, where Node's crypto module and the sign-in library
 * can't load: one import of them anywhere in its graph stops the whole server (every request
 * answers 500). This walks the middleware's import graph the way the bundler would and fails on
 * either. Type-only imports are skipped; they don't reach the bundle.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname);
const NOT_ON_EDGE = new Set(['crypto', 'node:crypto', 'oidc-provider']);
const IMPORT = /^\s*(import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm;

function resolveLocal(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : resolve(dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && candidate.match(/\.tsx?$/)) return candidate;
  }
  return null;
}

/** Every package an entry file reaches through local imports, with the chain that reached it */
function packagesReachedFrom(entry: string): Map<string, string[]> {
  const reached = new Map<string, string[]>();
  const seen = new Set<string>();
  const walk = (file: string, chain: string[]) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const spec = match[2] ?? match[3];
      if (!spec) continue;
      if (spec.startsWith('.') || spec.startsWith('@/')) {
        const next = resolveLocal(file, spec);
        if (next) walk(next, [...chain, next.slice(SRC.length + 1)]);
      } else if (!reached.has(spec)) {
        reached.set(spec, chain);
      }
    }
  };
  walk(join(SRC, 'middleware.ts'), ['middleware.ts']);
  return reached;
}

describe('the middleware import graph', () => {
  it('reaches neither Node crypto nor the sign-in library', () => {
    const offending = [...packagesReachedFrom(join(SRC, 'middleware.ts'))]
      .filter(([pkg]) => NOT_ON_EDGE.has(pkg))
      .map(([pkg, chain]) => `${pkg} via ${chain.join(' → ')}`);
    expect(offending).toEqual([]);
  });
});
