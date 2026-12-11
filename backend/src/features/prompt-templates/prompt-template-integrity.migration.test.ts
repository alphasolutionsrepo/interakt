// src/features/prompt-templates/prompt-template-integrity.migration.test.ts

/**
 * Migration 0055 adds the unique index on (step, version) and the one-default-per-step index.
 * Runs the migrations on a real Postgres (PGlite): everything before 0055 with prompt templates
 * as production holds them (and, separately, as a race could have left them: repeated version
 * numbers, two defaults), then 0055.
 */

import fs from 'fs';
import path from 'path';

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../db/schema';

let seederDb: unknown;
vi.mock('@/db/index', () => ({ get db() { return seederDb; } }));

const MIGRATIONS = path.resolve(__dirname, '../../../db/drizzle');
const MIGRATION = '0055_prompt_template_integrity';

const sqlOf = (tag: string) =>
  fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`), 'utf8')
    .replace(/\bvector\(\d+\)/g, 'real[]')
    .replace(/^CREATE INDEX[^;]*USING hnsw[^;]*;(--> statement-breakpoint)?$/gm, '')
    .replaceAll('--> statement-breakpoint', '');

async function before(): Promise<PGlite> {
  const client = new PGlite();
  const { entries } = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
  for (const { tag } of entries.slice(0, entries.findIndex((e) => e.tag === MIGRATION))) await client.exec(sqlOf(tag));
  return client;
}

const META = `'{"variables":[],"sections":[]}'`;
const row = (id: string, step: string, version: number, isDefault: boolean, created: string, updated = created) =>
  `INSERT INTO prompt_templates (id, step, version, content, metadata, status, is_system_default, created_at, updated_at)
   VALUES ('${id}', '${step}', ${version}, 'c-${id}', ${META}, 'active', ${isDefault}, '${created}', '${updated}');`;

const A = '00000000-0000-4000-8000-0000000000';
const summary = async (client: PGlite, step: string) =>
  (await client.query<{ id: string; version: number; is_system_default: boolean }>(
    `SELECT id, version, is_system_default FROM prompt_templates WHERE step = '${step}' ORDER BY version, created_at, id`,
  )).rows.map((r) => [r.id.slice(-2), r.version, r.is_system_default]);

describe('migration 0055: one number per version and one default per step', () => {
  let production: PGlite;
  let raced: PGlite;
  let rolledBack: PGlite;
  let renumbered: PGlite;
  beforeAll(async () => {
    production = await before();
    raced = await before();
    rolledBack = await before();
    renumbered = await before();
    // What production holds: v1 of every step, with v2 as the default for two of them
    await production.exec([
      row(`${A}01`, 'turn_planner', 1, false, '2026-11-01'),
      row(`${A}02`, 'turn_planner', 2, true, '2026-11-02'),
      row(`${A}03`, 'param_extraction', 1, false, '2026-11-01'),
      row(`${A}04`, 'param_extraction', 2, true, '2026-11-02'),
      row(`${A}05`, 'response_synthesis', 1, true, '2026-11-01'),
    ].join('\n'));
    // What two writers at once could have left: v2 twice, v3 twice, and two defaults
    await raced.exec([
      row(`${A}11`, 'turn_planner', 1, false, '2026-11-01'),
      row(`${A}12`, 'turn_planner', 2, true, '2026-11-02', '2026-11-02'),
      row(`${A}13`, 'turn_planner', 2, true, '2026-11-03', '2026-11-05'), // later copy of v2, updated most recently
      row(`${A}14`, 'turn_planner', 3, false, '2026-11-04'),
      row(`${A}15`, 'turn_planner', 3, false, '2026-11-06'),
      row(`${A}16`, 'response_synthesis', 1, true, '2026-11-01'),
    ].join('\n'));
    // Rollbacks made before this migration recorded nobody: turn_planner went back to v1 (not its highest),
    // response_synthesis is at its highest version, and param_extraction was never rolled back
    await rolledBack.exec([
      row(`${A}21`, 'turn_planner', 1, true, '2026-11-01', '2026-11-20'),
      row(`${A}22`, 'turn_planner', 2, false, '2026-11-02'),
      row(`${A}23`, 'response_synthesis', 1, false, '2026-11-01'),
      row(`${A}24`, 'response_synthesis', 2, true, '2026-11-02'),
      row(`${A}25`, 'param_extraction', 1, true, '2026-11-01'),
      // A newer version a person saved and never made live: says nothing about who chose the default
      row(`${A}26`, 'response_synthesis_direct', 1, true, '2026-11-01'),
      row(`${A}27`, 'response_synthesis_direct', 2, false, '2026-11-03'),
      `UPDATE prompt_templates SET created_by = '${A}99' WHERE id = '${A}27';`,
    ].join('\n'));
    // A default seeded twice at once: the second copy of v1 (created later, so it gets renumbered to v2) is no
    // "newer shipped version" of the first, and nobody rolled back to anything
    await renumbered.exec([
      row(`${A}31`, 'turn_planner', 1, true, '2026-11-01'),
      row(`${A}32`, 'turn_planner', 1, false, '2026-11-02'),
    ].join('\n'));
    await production.exec(sqlOf(MIGRATION));
    await renumbered.exec(sqlOf(MIGRATION));
    await rolledBack.exec(sqlOf(MIGRATION));
    await raced.exec(sqlOf(MIGRATION));
  }, 120_000);
  afterAll(async () => { await production.close(); await raced.close(); await rolledBack.close(); await renumbered.close(); });

  it('leaves production-shaped data as it is', async () => {
    expect(await summary(production, 'turn_planner')).toEqual([['01', 1, false], ['02', 2, true]]);
    expect(await summary(production, 'param_extraction')).toEqual([['03', 1, false], ['04', 2, true]]);
    expect(await summary(production, 'response_synthesis')).toEqual([['05', 1, true]]);
  });

  it('numbers repeated versions after the step\'s highest, oldest first, keeping the oldest in place', async () => {
    const rows = await summary(raced, 'turn_planner');
    expect(rows.map((r) => r[1])).toEqual([1, 2, 3, 4, 5]); // no repeats
    expect(rows.find((r) => r[0] === '12')![1]).toBe(2); // the oldest v2 keeps its number
    expect(rows.find((r) => r[0] === '14')![1]).toBe(3); // the oldest v3 too
    expect(rows.find((r) => r[0] === '13')![1]).toBe(4); // the repeats follow, oldest first
    expect(rows.find((r) => r[0] === '15')![1]).toBe(5);
  });

  it('keeps exactly one default for the step, the most recently updated', async () => {
    const defaults = (await summary(raced, 'turn_planner')).filter((r) => r[2]);
    expect(defaults.map((r) => r[0])).toEqual(['13']);
    expect((await summary(raced, 'response_synthesis')).filter((r) => r[2])).toHaveLength(1);
  });

  it('adds the columns for who made a version the default, and who set an override', async () => {
    for (const client of [production, raced]) {
      const { rows } = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE (table_name = 'prompt_templates' AND column_name IN ('promoted_by', 'promoted_at')) OR (table_name = 'ai_experience_prompt_overrides' AND column_name = 'updated_by')`,
      );
      expect(rows.map((r) => r.column_name).sort()).toEqual(['promoted_at', 'promoted_by', 'updated_by']);
    }
  });

  it('marks a default with a newer shipped version as chosen (promoted_at = updated_at), and no other: not one with only a newer version a person saved', async () => {
    const { rows } = await rolledBack.query<{ id: string; promoted_at: Date | null; updated_at: Date }>(
      `SELECT id, promoted_at, updated_at FROM prompt_templates ORDER BY id`,
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id.slice(-2), r]));
    expect(byId['21'].promoted_at).toEqual(byId['21'].updated_at);
    for (const id of ['22', '23', '24', '25', '26', '27']) expect(byId[id].promoted_at).toBeNull();
  });

  it('does not mark a default as chosen when its only newer row was renumbered by this migration', async () => {
    expect(await summary(renumbered, 'turn_planner')).toEqual([['31', 1, true], ['32', 2, false]]); // the repeat was renumbered
    const { rows } = await renumbered.query<{ promoted_at: Date | null }>(`SELECT promoted_at FROM prompt_templates`);
    expect(rows.map((r) => r.promoted_at)).toEqual([null, null]);
  });

  it('keeps that rolled-back default when the seeder runs with newer shipped text, and upgrades an untouched one', async () => {
    const { SYSTEM_DEFAULT_TEMPLATES } = await import('./prompt-template.defaults');
    const { seedSystemDefaults } = await import('./prompt-template.service');
    // The seeder against this database. Every step's v1 content differs from the shipped text, so it would supersede an untouched default
    seederDb = drizzle(rolledBack, { schema });
    // The seeder also seeds the search steps, which the migration after 0055 adds to the step list
    await rolledBack.exec(sqlOf('0056_search_prompt_steps'));
    for (const step of ['turn_planner', 'response_synthesis', 'param_extraction']) {
      expect(SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === step)).toBeDefined();
    }
    await seedSystemDefaults();

    // Full ids: a new version's id is random, and its last characters can match a fixture's
    const defaults = async (step: string) =>
      (await rolledBack.query<{ id: string; content: string }>(`SELECT id, content FROM prompt_templates WHERE step = '${step}' AND is_system_default`)).rows;
    const shipped = (step: string) => SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === step)!.content;
    expect((await defaults('turn_planner')).map((r) => r.id)).toEqual([`${A}21`]); // the rollback stays
    // ...and the newer shipped text is saved once, as a version that is not live, for an Admin to choose
    const notLive = (await rolledBack.query<{ content: string }>(`SELECT content FROM prompt_templates WHERE step = 'turn_planner' AND NOT is_system_default AND content = $1`, [shipped('turn_planner')])).rows;
    expect(notLive).toHaveLength(1);
    // Untouched defaults (the highest version, or the only one) are upgraded to the shipped text
    for (const [step, old] of [['response_synthesis', `${A}24`], ['param_extraction', `${A}25`]]) {
      const [now] = await defaults(step);
      expect(now.id).not.toBe(old);
      expect(now.content).toBe(shipped(step));
    }
  });

  it('refuses a repeated version and a second default from then on', async () => {
    await expect(production.exec(row(`${A}91`, 'turn_planner', 2, false, '2026-12-01'))).rejects.toThrow();
    await expect(production.exec(row(`${A}92`, 'turn_planner', 9, true, '2026-12-01'))).rejects.toThrow();
    await production.exec(row(`${A}93`, 'turn_planner', 9, false, '2026-12-01'));
  });
});
