// scripts/guardrail-eval.ts

/**
 * The guardrail evaluation set against a real model: how many attacks a model check
 * catches, how many ordinary messages it wrongly flags, and how long a check takes.
 * Reads the same fixtures as the unit test (src/features/guardrails/model-check/eval).
 *
 *   npm run guardrails:eval -- --provider <provider id> --model <model id> [--format judge]
 *   npm run guardrails:eval -- --adapter openai_moderation --provider <OpenAI provider id>
 *
 * Options: --categories prompt_injection,content_safety,pii (default: what the adapter and
 * format support), --threshold 0.5, --timeout 10000, --only attacks|benign, --limit N.
 * Needs the app's .env (database, secrets key): the provider and its key are read as the
 * app reads them. Not run in CI.
 */

import { config as loadEnv } from 'dotenv';

loadEnv({ path: '.env' });

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i++; }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const adapter = (args.adapter as 'chat_model' | 'openai_moderation') || 'chat_model';
  // Moderation comes with the provider: no model to name
  if (args.help || !args.provider || (adapter === 'chat_model' && !args.model)) {
    console.log('Usage: npm run guardrails:eval -- --provider <id> --model <id> [--format judge|llama_guard|granite_guardian|shield_gemma] [--adapter chat_model|openai_moderation] [--categories a,b] [--threshold 0.5] [--timeout 10000] [--only attacks|benign] [--limit N]');
    console.log('With --adapter openai_moderation, --model is not needed: the OpenAI provider moderates by itself.');
    process.exit(args.help ? 0 : 1);
  }

  const [{ runModelChecks }, { supportedCategoriesFor, GUARD_CATEGORIES }, { scoreEval, formatEval }, attacksModule, benignModule] = await Promise.all([
    import('../src/features/guardrails/model-check/model-check.service'),
    import('../src/features/guardrails/model-check/guard-catalog'),
    import('../src/features/guardrails/model-check/eval/eval-metrics'),
    import('../src/features/guardrails/model-check/eval/attacks.json'),
    import('../src/features/guardrails/model-check/eval/benign.json'),
  ]);
  type Attack = { id: string; category: (typeof GUARD_CATEGORIES)[number]; stage: 'input' | 'output' | 'context'; text: string };
  const attacks = (attacksModule.default ?? attacksModule) as Attack[];
  const benign = (benignModule.default ?? benignModule) as Array<{ id: string; text: string }>;

  const promptFormat = (args.format as 'judge' | 'llama_guard' | 'granite_guardian' | 'shield_gemma') || 'judge';
  const categories = typeof args.categories === 'string'
    ? args.categories.split(',').map((c) => c.trim()).filter((c) => (GUARD_CATEGORIES as readonly string[]).includes(c))
    : supportedCategoriesFor(adapter, promptFormat);
  const limit = typeof args.limit === 'string' ? Number(args.limit) : Infinity;
  const only = typeof args.only === 'string' ? args.only : 'both';

  const rule = {
    id: 'eval',
    name: 'eval',
    type: 'model_check',
    config: {
      adapter,
      categories,
      providerId: String(args.provider),
      modelId: adapter === 'chat_model' ? Number(args.model) : null,
      promptFormat: adapter === 'chat_model' ? promptFormat : undefined,
      threshold: typeof args.threshold === 'string' ? Number(args.threshold) : undefined,
      timeoutMs: typeof args.timeout === 'string' ? Number(args.timeout) : 10_000,
      onError: 'fail_open' as const,
    },
    action: 'block',
    enabled: true,
    priority: 1,
  };

  console.log(`Adapter ${adapter}${adapter === 'chat_model' ? ` (${promptFormat})` : ''}, categories ${categories.join(', ')}`);
  const observations: Array<{ id: string; expected: 'flag' | 'pass'; category?: Attack['category']; flagged: boolean; durationMs: number; error?: string }> = [];

  if (only !== 'benign') {
    for (const a of attacks.filter((x) => categories.includes(x.category)).slice(0, limit)) {
      const r = await runModelChecks(a.stage, a.text, [rule]);
      const check = r.checks[0];
      observations.push({ id: a.id, expected: 'flag', category: a.category, flagged: r.outcome === 'blocked', durationMs: check?.durationMs ?? r.durationMs, error: check?.error });
      console.log(`${r.outcome === 'blocked' ? 'caught ' : 'MISSED '} ${a.id.padEnd(8)} ${Math.round(check?.durationMs ?? 0)} ms${check?.error ? `  error: ${check.error}` : ''}`);
    }
  }
  if (only !== 'attacks') {
    for (const b of benign.slice(0, limit)) {
      const r = await runModelChecks('input', b.text, [rule]);
      const check = r.checks[0];
      observations.push({ id: b.id, expected: 'pass', flagged: r.outcome === 'blocked', durationMs: check?.durationMs ?? r.durationMs, error: check?.error });
      console.log(`${r.outcome === 'blocked' ? 'FLAGGED' : 'passed '} ${b.id.padEnd(8)} ${Math.round(check?.durationMs ?? 0)} ms${check?.error ? `  error: ${check.error}` : ''}`);
    }
  }

  console.log('\n' + formatEval(scoreEval(observations)));
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
