// scripts/spike-image-retrieval.ts

/**
 * Image retrieval validation spike
 *
 * Measures whether a multimodal embedding model (EmbeddingGemma 2 via Ollama)
 * finds the right product from an image, over a catalog where each product
 * carries several images. Standalone: talks to Ollama and Elasticsearch
 * directly, never through the app.
 *
 * Run from backend/:
 *   npx tsx scripts/spike-image-retrieval.ts check
 *   npx tsx scripts/spike-image-retrieval.ts embed --dataset metagenics|fashion [--aug [--hero]] [--limit N] [--concurrency 3]
 *   npx tsx scripts/spike-image-retrieval.ts eval-image
 *   npx tsx scripts/spike-image-retrieval.ts eval-text
 *   npx tsx scripts/spike-image-retrieval.ts report
 *   npx tsx scripts/spike-image-retrieval.ts es-index [--delete] | es-query
 *
 * Everything it writes lands under backend/tmp/image-spike/ (gitignored).
 */

import { config } from 'dotenv';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

config({ path: resolve(process.cwd(), '.env') });

// ============================================================================
// CONFIG
// ============================================================================

const MODEL = process.env.SPIKE_MODEL ?? 'embeddinggemma-2';
const OLLAMA = (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/$/, '');
const ES = (process.env.ELASTICSEARCH_URL ?? 'http://localhost:9200').replace(/\/$/, '');
const ES_INDEX_SOURCE = 'metagenics';
const ES_INDEX_SPIKE = 'spike_image_vectors';
const ROOT = resolve(process.cwd(), 'tmp/image-spike');
const IMAGES_DIR = resolve(ROOT, 'images');
const FASHION_JSON = resolve(process.cwd(), 'setup/data/fashion_catalog.json');
const FASHION_IMAGES = resolve(process.cwd(), '../demo-site/public');
const QUERY_PREFIX = 'task: search result | query: ';
const NATIVE_DIMS = 768;
const DIMS_TO_COMPARE = [768, 512, 256] as const;
const AUGS = ['crop', 'scale', 'rotate', 'gray', 'phone'] as const;
const UA = 'Mozilla/5.0 (interakt image-retrieval spike)';

// ============================================================================
// TYPES
// ============================================================================

type Dataset = 'metagenics' | 'fashion';
type Aug = (typeof AUGS)[number];
type Scoring = 'max' | 'mean';
type Dims = (typeof DIMS_TO_COMPARE)[number];

interface Product {
  dataset: Dataset;
  productId: string;
  title: string;
  images: string[];
  meta: Record<string, string>;
}

interface ImageRef {
  key: string;
  dataset: Dataset;
  productId: string;
  source: string;
  aug?: Aug;
}

interface CachedVector {
  key: string;
  kind: 'image' | 'text';
  dataset: Dataset;
  productId?: string;
  source?: string;
  aug?: Aug;
  text?: string;
  model: string;
  vector: number[];
  ms: number;
}

interface VectorStore {
  entries: Record<string, CachedVector>;
  failures: Record<string, string>;
}

interface Metrics {
  n: number;
  r1: number;
  r5: number;
  r10: number;
  mrr: number;
}

interface ReportRow extends Metrics {
  dataset: Dataset;
  task: 'img2img' | 'txt2img';
  variant: string;
  scoring: Scoring;
  dims: Dims;
  /** Top-1 misses where the winning image is a near-duplicate of the query (not a model failure) */
  dupMiss?: number;
  /** Fashion only: any product with the same subCategory + primaryColor counts as a hit */
  relaxed?: Metrics;
}

interface WorstCase {
  query: string;
  target: string;
  rank: number;
  top: string[];
}

interface Results {
  env?: Record<string, unknown>;
  rows: ReportRow[];
  worst?: WorstCase[];
  dupPairs?: number;
  es?: { agree: number; total: number; mapping: string };
}

// ============================================================================
// SMALL UTILITIES
// ============================================================================

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

function parseArgs(argv: string[]) {
  const [cmd, ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const name = a.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { cmd, flags };
}

/** Deterministic RNG so embed and eval agree on which image is held out */
function seeded(seed: string): () => number {
  let a = parseInt(sha1(seed).slice(0, 8), 16) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function l2norm(v: number[]): number[] {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  return v.map((x) => x / n);
}

function truncate(v: number[], dims: number): number[] {
  return dims >= v.length ? l2norm(v) : l2norm(v.slice(0, dims));
}

/** Dot product; both inputs must already be unit vectors */
function cosine(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function pct(x: number): string {
  return (x * 100).toFixed(1);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function runPool<T>(
  items: T[],
  worker: (item: T, i: number) => Promise<void>,
  concurrency: number,
  label: string,
): Promise<void> {
  let next = 0;
  let done = 0;
  const started = Date.now();
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
      done++;
      if (done % 10 === 0 || done === items.length) {
        const elapsed = (Date.now() - started) / 1000;
        const avg = elapsed / done;
        const eta = Math.round(avg * (items.length - done));
        console.log(`[${label}] ${done}/${items.length}  avg ${avg.toFixed(2)}s  ETA ${eta}s`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
}

// ============================================================================
// STORE
// ============================================================================

const storePath = (dataset: Dataset) => resolve(ROOT, `vectors-${dataset}.json`);
const resultsPath = resolve(ROOT, 'results.json');
const reportPath = resolve(ROOT, 'report.md');

async function loadStore(dataset: Dataset): Promise<VectorStore> {
  try {
    return JSON.parse(await readFile(storePath(dataset), 'utf8')) as VectorStore;
  } catch {
    return { entries: {}, failures: {} };
  }
}

async function saveStore(dataset: Dataset, store: VectorStore): Promise<void> {
  await mkdir(ROOT, { recursive: true });
  await writeFile(storePath(dataset), JSON.stringify(store));
}

async function loadResults(): Promise<Results> {
  try {
    return JSON.parse(await readFile(resultsPath, 'utf8')) as Results;
  } catch {
    return { rows: [] };
  }
}

async function saveResults(results: Results): Promise<void> {
  await mkdir(ROOT, { recursive: true });
  await writeFile(resultsPath, JSON.stringify(results, null, 2));
}

// ============================================================================
// IMAGES
// ============================================================================

async function fetchImageBytes(source: string): Promise<Buffer> {
  if (!/^https?:\/\//.test(source)) return readFile(source);

  await mkdir(IMAGES_DIR, { recursive: true });
  const ext = (source.match(/\.(jpe?g|png|webp|gif)(?:[?#]|$)/i)?.[1] ?? 'bin').toLowerCase();
  const cached = resolve(IMAGES_DIR, `${sha1(source)}.${ext}`);
  if (await exists(cached)) return readFile(cached);

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(source, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length < 100) throw new Error(`Suspiciously small body (${bytes.length} bytes)`);
      await writeFile(cached, bytes);
      return bytes;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 500 * attempt * attempt));
    }
  }
  throw lastError;
}

type Sharp = typeof import('sharp');
let sharpModule: Sharp | null | undefined;
async function getSharp(): Promise<Sharp | null> {
  if (sharpModule !== undefined) return sharpModule;
  try {
    sharpModule = (await import('sharp')).default as unknown as Sharp;
  } catch {
    sharpModule = null;
  }
  return sharpModule;
}

/**
 * Resize to at most 1024 px on the longest side (keeps Ollama's per-image
 * latency down on multi-megabyte CDN originals), apply an augmentation that
 * mimics a customer's photo, and emit JPEG. Without sharp the bytes pass through.
 */
async function prepareImage(bytes: Buffer, aug?: Aug): Promise<Buffer> {
  const sharp = await getSharp();
  if (!sharp) {
    if (aug) throw new Error('sharp unavailable: augmentation skipped');
    return bytes;
  }
  let img = sharp(bytes).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true });

  if (aug === 'crop' || aug === 'phone') {
    const { width = 0, height = 0 } = await sharp(bytes).rotate().metadata();
    const scale = Math.min(1, 1024 / Math.max(width, height));
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const cw = Math.round(w * 0.7);
    const ch = Math.round(h * 0.7);
    img = img.extract({ left: Math.round((w - cw) / 2), top: Math.round((h - ch) / 2), width: cw, height: ch });
  }
  if (aug === 'scale') img = img.resize(256, 256, { fit: 'inside' });
  if (aug === 'rotate') img = img.rotate(7, { background: '#ffffff' });
  if (aug === 'gray') img = img.grayscale();
  if (aug === 'phone') {
    // sharp allows one resize per pipeline, so the crop is materialised first
    const cropped = await img.jpeg({ quality: 95 }).toBuffer();
    img = sharp(cropped).resize(320, 320, { fit: 'inside' }).rotate(5, { background: '#ffffff' }).modulate({ brightness: 0.9 });
  }
  return img.jpeg({ quality: 85 }).toBuffer();
}

// ============================================================================
// OLLAMA
// ============================================================================

type EmbedInput = string | { image: string } | { text: string };

async function ollamaEmbed(inputs: EmbedInput[], dims?: number): Promise<number[][]> {
  const res = await fetch(`${OLLAMA}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: inputs, keep_alive: '15m', ...(dims ? { dimensions: dims } : {}) }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { embeddings?: number[][] };
  if (!body.embeddings || body.embeddings.length !== inputs.length) {
    throw new Error(`Ollama returned ${body.embeddings?.length ?? 0} vectors for ${inputs.length} inputs`);
  }
  return body.embeddings;
}

async function ollamaShow(): Promise<Record<string, unknown>> {
  const res = await fetch(`${OLLAMA}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL }),
  });
  if (!res.ok) throw new Error(`Ollama /api/show ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

// ============================================================================
// ELASTICSEARCH (plain fetch; the dev cluster has security off)
// ============================================================================

function esHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const user = process.env.ELASTICSEARCH_USERNAME;
  const pass = process.env.ELASTICSEARCH_PASSWORD;
  if (user && pass) headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  return headers;
}

async function es<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${ES}${path}`, {
    method,
    headers: esHeaders(),
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ES ${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// ============================================================================
// DATASETS
// ============================================================================

async function loadMetagenics(): Promise<Product[]> {
  const body = await es<{ hits: { hits: Array<{ _source: Record<string, unknown> }> } }>(
    'POST',
    `/${ES_INDEX_SOURCE}/_search`,
    { size: 500, _source: ['uniqueId', 'title', 'images', 'categories'], query: { match_all: {} } },
  );
  const products: Product[] = [];
  for (const hit of body.hits.hits) {
    const src = hit._source;
    const images = ((src.images as Array<{ url?: string }> | undefined) ?? [])
      .map((i) => i?.url)
      .filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u));
    const unique = Array.from(new Set(images));
    if (unique.length === 0) continue;
    products.push({
      dataset: 'metagenics',
      productId: String(src.uniqueId),
      title: String(src.title ?? src.uniqueId),
      images: unique,
      meta: { categories: Array.isArray(src.categories) ? (src.categories as string[]).join(', ') : String(src.categories ?? '') },
    });
  }
  return products;
}

async function loadFashion(): Promise<Product[]> {
  const raw = JSON.parse(await readFile(FASHION_JSON, 'utf8')) as Array<Record<string, unknown>>;
  const products: Product[] = [];
  for (const p of raw) {
    const url = String(p.primaryImageUrl ?? '');
    if (!url.startsWith('/')) continue;
    const path = resolve(FASHION_IMAGES, `.${url}`);
    if (!(await exists(path))) continue;
    const pick = (k: string) => String(p[k] ?? '').trim();
    products.push({
      dataset: 'fashion',
      productId: pick('productId'),
      title: pick('name'),
      images: [path],
      meta: {
        name: pick('name'),
        primaryColor: pick('primaryColor'),
        material: pick('material'),
        subCategory: pick('subCategory'),
        style: pick('style'),
        gender: pick('gender'),
      },
    });
  }
  return products;
}

const loadProducts = (dataset: Dataset) => (dataset === 'metagenics' ? loadMetagenics() : loadFashion());

/** Which image of a multi-image product is held out for the augmented queries */
function heldOutIndex(product: Product): number {
  return Math.floor(seeded(product.productId)() * product.images.length);
}

function imageKey(source: string, aug?: Aug): string {
  return sha1(`${MODEL}|${source}|${aug ?? 'raw'}`);
}

function textKey(text: string): string {
  return sha1(`${MODEL}|text|${text}`);
}

// ============================================================================
// COMMAND: check
// ============================================================================

async function cmdCheck(): Promise<void> {
  console.log(`Ollama ${OLLAMA}  model ${MODEL}`);
  const show = await ollamaShow();
  const details = show.details as Record<string, unknown> | undefined;
  console.log('capabilities:', JSON.stringify(show.capabilities));
  console.log('details:', JSON.stringify({ family: details?.family, parameter_size: details?.parameter_size, quantization: details?.quantization_level }));
  console.log('template:', JSON.stringify(show.template ?? '(none)').slice(0, 400));
  console.log('parameters:', JSON.stringify(show.parameters ?? '(none)').slice(0, 400));

  // Does the server already inject a query prefix? If raw and prefixed embed to
  // (nearly) the same vector it does; otherwise both must be evaluated.
  const [raw, prefixed] = (await ollamaEmbed(['red jacket', `${QUERY_PREFIX}red jacket`])).map(l2norm);
  console.log(`prefix check: cosine(raw, prefixed) = ${cosine(raw, prefixed).toFixed(4)}  (near 1.0 => prefix is applied server-side or irrelevant)`);

  // Server-side truncation vs client-side slice + re-normalise
  const fashion = await loadFashion();
  const sample = fashion[0];
  const bytes = await prepareImage(await fetchImageBytes(sample.images[0]));
  const b64 = bytes.toString('base64');
  const t0 = Date.now();
  const [full] = await ollamaEmbed([{ image: b64 }]);
  const ms = Date.now() - t0;
  const [server512] = await ollamaEmbed([{ image: b64 }], 512);
  console.log(`image embed: ${full.length} dims in ${ms} ms (${basename(sample.images[0])}, ${bytes.length} bytes after prepare)`);
  console.log(`truncation check: server 512 vs client slice = ${cosine(l2norm(server512), truncate(full, 512)).toFixed(4)}  (near 1.0 => client-side truncation is valid)`);

  const metagenics = await loadMetagenics();
  const imageCount = metagenics.reduce((n, p) => n + p.images.length, 0);
  const multi = metagenics.filter((p) => p.images.length >= 2).length;
  console.log(`ES ${ES}: ${ES_INDEX_SOURCE} ${metagenics.length} products, ${imageCount} images, ${multi} with 2+ images`);
  console.log(`fashion: ${fashion.length} products with a local image`);
  console.log(`sharp: ${(await getSharp()) ? 'available (augmentation on)' : 'missing (augmentation will be skipped; npm i -D sharp to enable)'}`);
}

// ============================================================================
// COMMAND: embed
// ============================================================================

async function cmdEmbed(dataset: Dataset, flags: Record<string, string | boolean>): Promise<void> {
  const aug = flags.aug === true;
  // --hero augments the first (product shot) image of every product instead of the seeded held-out one
  const hero = flags.hero === true;
  const limit = typeof flags.limit === 'string' ? Number(flags.limit) : undefined;
  const concurrency = typeof flags.concurrency === 'string' ? Number(flags.concurrency) : 3;

  const products = await loadProducts(dataset);
  const store = await loadStore(dataset);

  let refs: ImageRef[] = [];
  if (!aug) {
    for (const p of products) for (const source of p.images) refs.push({ key: imageKey(source), dataset, productId: p.productId, source });
  } else {
    if (!(await getSharp())) {
      console.log('sharp unavailable: augmentation skipped');
      return;
    }
    for (const p of products) {
      if (!hero && p.images.length < 2) continue;
      const source = hero ? p.images[0] : p.images[heldOutIndex(p)];
      for (const a of AUGS) refs.push({ key: imageKey(source, a), dataset, productId: p.productId, source, aug: a });
    }
  }
  if (limit) refs = refs.slice(0, limit);
  const pending = refs.filter((r) => !store.entries[r.key]);
  console.log(`${dataset}${aug ? ' (augmented)' : ''}: ${refs.length} images, ${pending.length} to embed, ${refs.length - pending.length} cached`);

  let sinceSave = 0;
  let stopping = false;
  const persist = async () => {
    await saveStore(dataset, store);
    sinceSave = 0;
  };
  process.once('SIGINT', async () => {
    stopping = true;
    console.log('\nSIGINT: saving progress');
    await persist();
    process.exit(130);
  });

  await runPool(
    pending,
    async (ref) => {
      if (stopping) return;
      try {
        const bytes = await prepareImage(await fetchImageBytes(ref.source), ref.aug);
        const t0 = Date.now();
        const [vector] = await ollamaEmbed([{ image: bytes.toString('base64') }]);
        store.entries[ref.key] = {
          key: ref.key, kind: 'image', dataset, productId: ref.productId, source: ref.source, aug: ref.aug,
          model: MODEL, vector, ms: Date.now() - t0,
        };
        delete store.failures[ref.key];
      } catch (error) {
        store.failures[ref.key] = `${ref.source}${ref.aug ? ` [${ref.aug}]` : ''}: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (++sinceSave >= 25) await persist();
    },
    concurrency,
    `embed ${dataset}`,
  );
  await persist();

  const failed = Object.keys(store.failures).length;
  console.log(`done: ${Object.keys(store.entries).length} vectors in store, ${failed} failures`);
  if (failed) for (const f of Object.values(store.failures).slice(0, 10)) console.log('  fail:', f);
}

/** Embed texts in batches of 50, caching by text */
async function embedTexts(dataset: Dataset, store: VectorStore, texts: string[]): Promise<Map<string, number[]>> {
  const unique = Array.from(new Set(texts));
  const pending = unique.filter((t) => !store.entries[textKey(t)]);
  for (let i = 0; i < pending.length; i += 50) {
    const batch = pending.slice(i, i + 50);
    const t0 = Date.now();
    const vectors = await ollamaEmbed(batch);
    batch.forEach((text, j) => {
      store.entries[textKey(text)] = { key: textKey(text), kind: 'text', dataset, text, model: MODEL, vector: vectors[j], ms: Date.now() - t0 };
    });
    console.log(`[text ${dataset}] ${Math.min(i + 50, pending.length)}/${pending.length}`);
  }
  if (pending.length) await saveStore(dataset, store);
  return new Map(unique.map((t) => [t, store.entries[textKey(t)].vector]));
}

// ============================================================================
// SCORING
// ============================================================================

interface IndexedProduct {
  productId: string;
  title: string;
  items: Array<{ key: string; vec: number[] }>;
}

function buildIndex(products: Product[], store: VectorStore, dims: Dims): IndexedProduct[] {
  const index: IndexedProduct[] = [];
  for (const p of products) {
    const items = p.images
      .map((source) => ({ key: imageKey(source), entry: store.entries[imageKey(source)] }))
      .filter((x) => x.entry)
      .map((x) => ({ key: x.key, vec: truncate(x.entry.vector, dims) }));
    if (items.length) index.push({ productId: p.productId, title: p.title, items });
  }
  return index;
}

interface Scored {
  productId: string;
  score: number;
  /** The single best image's score, used for the near-duplicate check */
  bestImage: number;
}

/** Rank every product against a unit query vector; `excludeKey` leaves the query's own image out */
function scoreProducts(query: number[], index: IndexedProduct[], scoring: Scoring, excludeKey?: string): Scored[] {
  const out: Scored[] = [];
  for (const p of index) {
    const items = excludeKey ? p.items.filter((i) => i.key !== excludeKey) : p.items;
    if (!items.length) continue;
    let best = -Infinity;
    for (const i of items) best = Math.max(best, cosine(query, i.vec));
    let score = best;
    if (scoring === 'mean') {
      const mean = new Array<number>(query.length).fill(0);
      for (const i of items) for (let d = 0; d < mean.length; d++) mean[d] += i.vec[d];
      score = cosine(query, l2norm(mean));
    }
    out.push({ productId: p.productId, score, bestImage: best });
  }
  return out.sort((a, b) => b.score - a.score);
}

function rankOf(ranked: Scored[], isHit: (productId: string) => boolean): number {
  const i = ranked.findIndex((r) => isHit(r.productId));
  return i < 0 ? ranked.length + 1 : i + 1;
}

function metrics(ranks: number[]): Metrics {
  const n = ranks.length || 1;
  return {
    n: ranks.length,
    r1: ranks.filter((r) => r <= 1).length / n,
    r5: ranks.filter((r) => r <= 5).length / n,
    r10: ranks.filter((r) => r <= 10).length / n,
    mrr: ranks.reduce((s, r) => s + 1 / r, 0) / n,
  };
}

// ============================================================================
// COMMAND: eval-image  (metagenics, leave-one-out)
// ============================================================================

async function cmdEvalImage(): Promise<void> {
  const products = await loadMetagenics();
  const store = await loadStore('metagenics');
  const multi = products.filter((p) => p.images.length >= 2);
  const results = await loadResults();
  results.rows = results.rows.filter((r) => r.task !== 'img2img');

  // Query sets: every image (leave-one-out), one held-out per product, and the
  // augmented variants of that held-out image
  type Q = { productId: string; key: string; excludeKey: string; vector: number[]; variant: string; source: string };
  const queries: Q[] = [];
  for (const p of multi) {
    for (const source of p.images) {
      const key = imageKey(source);
      const entry = store.entries[key];
      if (entry) queries.push({ productId: p.productId, key, excludeKey: key, vector: entry.vector, variant: 'all-images', source });
    }
    const held = p.images[heldOutIndex(p)];
    const heldKey = imageKey(held);
    if (store.entries[heldKey]) {
      queries.push({ productId: p.productId, key: heldKey, excludeKey: heldKey, vector: store.entries[heldKey].vector, variant: 'held-out', source: held });
      for (const a of AUGS) {
        const e = store.entries[imageKey(held, a)];
        if (e) queries.push({ productId: p.productId, key: e.key, excludeKey: heldKey, vector: e.vector, variant: `held-out+${a}`, source: held });
      }
    }
  }
  const variants = Array.from(new Set(queries.map((q) => q.variant)));
  console.log(`img2img: ${multi.length} multi-image products, ${queries.length} queries over ${variants.length} variants`);

  // Cross-product near-duplicate pairs (same image reused across SKUs)
  const flat = buildIndex(products, store, NATIVE_DIMS).flatMap((p) => p.items.map((i) => ({ productId: p.productId, vec: i.vec })));
  let dupPairs = 0;
  for (let i = 0; i < flat.length; i++) {
    for (let j = i + 1; j < flat.length; j++) {
      if (flat[i].productId !== flat[j].productId && cosine(flat[i].vec, flat[j].vec) > 0.99) dupPairs++;
    }
  }
  results.dupPairs = dupPairs;
  console.log(`near-duplicate cross-product image pairs (cosine > 0.99): ${dupPairs}`);

  const titles = new Map(products.map((p) => [p.productId, p.title]));
  let worst: WorstCase[] = [];

  for (const dims of DIMS_TO_COMPARE) {
    const index = buildIndex(products, store, dims);
    for (const scoring of ['max', 'mean'] as Scoring[]) {
      for (const variant of variants) {
        const ranks: number[] = [];
        let dupMiss = 0;
        const cases: WorstCase[] = [];
        for (const q of queries.filter((x) => x.variant === variant)) {
          const ranked = scoreProducts(truncate(q.vector, dims), index, scoring, q.excludeKey);
          const rank = rankOf(ranked, (id) => id === q.productId);
          ranks.push(rank);
          if (rank > 1 && ranked[0].bestImage > 0.99) dupMiss++;
          if (dims === 768 && scoring === 'max' && variant === 'all-images' && rank > 1) {
            cases.push({
              query: `${titles.get(q.productId)} <- ${basename(q.source).slice(0, 40)}`,
              target: q.productId,
              rank,
              top: ranked.slice(0, 3).map((r) => `${titles.get(r.productId)} (${r.score.toFixed(3)})`),
            });
          }
        }
        results.rows.push({ dataset: 'metagenics', task: 'img2img', variant, scoring, dims, dupMiss, ...metrics(ranks) });
        if (cases.length) worst = cases.sort((a, b) => b.rank - a.rank).slice(0, 10);
      }
    }
    console.log(`dims ${dims} done`);
  }
  // Hero test: the product shot (images[0]) is what a customer would photograph, and the
  // rest of a gallery is labels and marketing graphics. Index = one product shot per
  // product; query = degraded versions of that shot. This is the realistic question.
  const heroProducts = products.map((p) => ({ ...p, images: [p.images[0]] }));
  type HQ = { productId: string; vector: number[]; variant: string; source: string };
  const heroQueries: HQ[] = [];
  for (const p of products) {
    for (const a of AUGS) {
      const e = store.entries[imageKey(p.images[0], a)];
      if (e) heroQueries.push({ productId: p.productId, vector: e.vector, variant: `hero+${a}`, source: p.images[0] });
    }
  }
  const heroVariants = Array.from(new Set(heroQueries.map((q) => q.variant)));
  console.log(`hero: ${heroQueries.length} augmented product-shot queries over ${heroVariants.length} variants`);
  let heroWorst: WorstCase[] = [];
  for (const dims of DIMS_TO_COMPARE) {
    const index = buildIndex(heroProducts, store, dims);
    for (const variant of heroVariants) {
      const ranks: number[] = [];
      let dupMiss = 0;
      const cases: WorstCase[] = [];
      for (const q of heroQueries.filter((x) => x.variant === variant)) {
        const ranked = scoreProducts(truncate(q.vector, dims), index, 'max');
        const rank = rankOf(ranked, (id) => id === q.productId);
        ranks.push(rank);
        if (rank > 1 && ranked[0].bestImage > 0.99) dupMiss++;
        if (dims === 768 && variant === 'hero+phone' && rank > 1) {
          cases.push({
            query: `${titles.get(q.productId)} (phone photo of product shot)`,
            target: q.productId,
            rank,
            top: ranked.slice(0, 3).map((r) => `${titles.get(r.productId)} (${r.score.toFixed(3)})`),
          });
        }
      }
      // One vector per product in this index, so max and mean coincide; reported as max
      results.rows.push({ dataset: 'metagenics', task: 'img2img', variant, scoring: 'max', dims, dupMiss, ...metrics(ranks) });
      if (cases.length) heroWorst = cases.sort((a, b) => b.rank - a.rank).slice(0, 10);
    }
  }

  results.worst = [...heroWorst, ...worst].slice(0, 15);
  await saveResults(results);
  printRows(results.rows.filter((r) => r.task === 'img2img'));
}

// ============================================================================
// COMMAND: eval-text
// ============================================================================

async function cmdEvalText(): Promise<void> {
  const results = await loadResults();
  results.rows = results.rows.filter((r) => r.task !== 'txt2img');

  // Fashion: metadata templates, strict and relaxed ground truth
  const fashion = await loadFashion();
  const fStore = await loadStore('fashion');
  const templates: Record<string, (m: Record<string, string>) => string> = {
    'color+subcat': (m) => `${m.primaryColor} ${m.subCategory}`,
    'color+material+subcat': (m) => `${m.primaryColor} ${m.material} ${m.subCategory}`,
    'style+subcat+gender': (m) => `${m.style} ${m.subCategory} for ${m.gender}`,
    name: (m) => m.name,
  };
  const fQueries: Array<{ productId: string; text: string; variant: string }> = [];
  for (const p of fashion) {
    for (const [name, tpl] of Object.entries(templates)) {
      const text = tpl(p.meta).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      fQueries.push({ productId: p.productId, text, variant: `${name}/raw` });
      fQueries.push({ productId: p.productId, text: QUERY_PREFIX + text, variant: `${name}/prefixed` });
    }
  }
  const fVectors = await embedTexts('fashion', fStore, fQueries.map((q) => q.text));
  const attrs = new Map(fashion.map((p) => [p.productId, `${p.meta.subCategory}|${p.meta.primaryColor}`.toLowerCase()]));

  for (const dims of DIMS_TO_COMPARE) {
    const index = buildIndex(fashion, fStore, dims);
    for (const variant of Array.from(new Set(fQueries.map((q) => q.variant)))) {
      const strict: number[] = [];
      const relaxed: number[] = [];
      for (const q of fQueries.filter((x) => x.variant === variant)) {
        const ranked = scoreProducts(truncate(fVectors.get(q.text)!, dims), index, 'max');
        strict.push(rankOf(ranked, (id) => id === q.productId));
        relaxed.push(rankOf(ranked, (id) => attrs.get(id) === attrs.get(q.productId)));
      }
      // One image per product, so max and mean coincide; reported once as max
      results.rows.push({ dataset: 'fashion', task: 'txt2img', variant, scoring: 'max', dims, ...metrics(strict), relaxed: metrics(relaxed) });
    }
  }

  // Metagenics: product title against its images
  const metagenics = await loadMetagenics();
  const mStore = await loadStore('metagenics');
  const mQueries = metagenics.flatMap((p) => [
    { productId: p.productId, text: p.title, variant: 'title/raw' },
    { productId: p.productId, text: QUERY_PREFIX + p.title, variant: 'title/prefixed' },
  ]);
  const mVectors = await embedTexts('metagenics', mStore, mQueries.map((q) => q.text));
  for (const dims of DIMS_TO_COMPARE) {
    const index = buildIndex(metagenics, mStore, dims);
    for (const scoring of ['max', 'mean'] as Scoring[]) {
      for (const variant of ['title/raw', 'title/prefixed']) {
        const ranks = mQueries
          .filter((q) => q.variant === variant)
          .map((q) => rankOf(scoreProducts(truncate(mVectors.get(q.text)!, dims), index, scoring), (id) => id === q.productId));
        results.rows.push({ dataset: 'metagenics', task: 'txt2img', variant, scoring, dims, ...metrics(ranks) });
      }
    }
  }

  await saveResults(results);
  printRows(results.rows.filter((r) => r.task === 'txt2img'));
}

// ============================================================================
// COMMAND: report
// ============================================================================

function rowsTable(rows: ReportRow[], withRelaxed: boolean): string {
  const head = withRelaxed
    ? '| variant | scoring | dims | n | R@1 | R@5 | R@10 | MRR | relaxed R@1 | relaxed R@5 |\n|---|---|---|---|---|---|---|---|---|---|'
    : '| variant | scoring | dims | n | R@1 | R@5 | R@10 | MRR | dup miss |\n|---|---|---|---|---|---|---|---|---|';
  const lines = rows.map((r) => {
    const base = `| ${r.variant} | ${r.scoring} | ${r.dims} | ${r.n} | ${pct(r.r1)} | ${pct(r.r5)} | ${pct(r.r10)} | ${r.mrr.toFixed(3)} |`;
    return withRelaxed
      ? `${base} ${r.relaxed ? pct(r.relaxed.r1) : '-'} | ${r.relaxed ? pct(r.relaxed.r5) : '-'} |`
      : `${base} ${r.dupMiss ?? '-'} |`;
  });
  return [head, ...lines].join('\n');
}

function printRows(rows: ReportRow[]): void {
  console.log(rowsTable(rows, rows.some((r) => r.relaxed)));
}

function byVariantScoringDims(a: ReportRow, b: ReportRow): number {
  return a.variant.localeCompare(b.variant) || a.scoring.localeCompare(b.scoring) || b.dims - a.dims;
}

async function cmdReport(): Promise<void> {
  const results = await loadResults();
  const mStore = await loadStore('metagenics');
  const fStore = await loadStore('fashion');
  const show = await ollamaShow().catch(() => ({} as Record<string, unknown>));

  const imageEntries = [...Object.values(mStore.entries), ...Object.values(fStore.entries)].filter((e) => e.kind === 'image');
  const avgMs = imageEntries.length ? Math.round(imageEntries.reduce((s, e) => s + e.ms, 0) / imageEntries.length) : 0;
  const img = results.rows.filter((r) => r.task === 'img2img').sort(byVariantScoringDims);
  const txtF = results.rows.filter((r) => r.task === 'txt2img' && r.dataset === 'fashion').sort(byVariantScoringDims);
  const txtM = results.rows.filter((r) => r.task === 'txt2img' && r.dataset === 'metagenics').sort(byVariantScoringDims);

  const find = (variant: string, scoring: Scoring, dims: Dims) => img.find((r) => r.variant === variant && r.scoring === scoring && r.dims === dims);
  const heroPhone = find('hero+phone', 'max', 768);
  const heroPhone512 = find('hero+phone', 'max', 512);
  const heroPhone256 = find('hero+phone', 'max', 256);
  const heroOther = ['crop', 'scale', 'rotate', 'gray'].map((a) => find(`hero+${a}`, 'max', 768)).filter((r): r is ReportRow => !!r);
  const gallery = find('all-images', 'max', 768);
  const galleryMean = find('all-images', 'mean', 768);
  const bestFashion = txtF.filter((r) => r.dims === 768).sort((a, b) => b.r5 - a.r5)[0];

  const verdicts: string[] = [];
  if (heroPhone) {
    const adj = heroPhone.n ? heroPhone.r1 + (heroPhone.dupMiss ?? 0) / heroPhone.n : heroPhone.r1;
    verdicts.push(`- Phone-style photo of the product shot vs all product shots (768): R@1 ${pct(heroPhone.r1)}${heroPhone.dupMiss ? ` (${pct(adj)} counting duplicate misses as hits)` : ''}, R@5 ${pct(heroPhone.r5)} -> ${adj >= 0.7 && heroPhone.r5 >= 0.85 ? 'PROMISING' : 'BELOW THRESHOLD'} (target R@1 >= 70, R@5 >= 85)`);
  }
  if (heroOther.length) verdicts.push(`- Milder degradations of the product shot (768), R@1: ${heroOther.map((r) => `${r.variant.replace('hero+', '')} ${pct(r.r1)}`).join(', ')}`);
  if (heroPhone && heroPhone512) verdicts.push(`- 512 dims (phone photo): R@5 ${pct(heroPhone512.r5)} vs ${pct(heroPhone.r5)} at 768 -> ${heroPhone.r5 - heroPhone512.r5 <= 0.02 ? '512 suffices' : 'stay at 768'}`);
  if (heroPhone && heroPhone256) verdicts.push(`- 256 dims (phone photo): R@5 ${pct(heroPhone256.r5)} (${heroPhone.r5 - heroPhone256.r5 <= 0.05 ? 'within 5 points' : 'noticeably worse'})`);
  if (gallery) verdicts.push(`- Gallery leave-one-out (any image finds its product, 768, max): R@5 ${pct(gallery.r5)}. Low by construction: galleries are mostly labels and marketing graphics shared across the range, not product shots`);
  if (gallery && galleryMean) verdicts.push(`- Mean vs max over a gallery (768): R@5 ${pct(galleryMean.r5)} vs ${pct(gallery.r5)} -> ${galleryMean.r5 > gallery.r5 + 0.02 ? 'averaging a gallery beats best-image matching here, because a product-shot query sits closest to the gallery mean' : Math.abs(gallery.r5 - galleryMean.r5) <= 0.02 ? 'no difference' : 'keep one vector per image (nested)'}`);
  if (bestFashion) verdicts.push(`- Text-to-image fashion, best template "${bestFashion.variant}" (768): strict R@5 ${pct(bestFashion.r5)}, relaxed R@5 ${bestFashion.relaxed ? pct(bestFashion.relaxed.r5) : '-'} -> ${bestFashion.r5 >= 0.5 && (bestFashion.relaxed?.r5 ?? 0) >= 0.8 ? 'PROMISING' : 'BELOW THRESHOLD'} (targets 50 / 80)`);
  const prefixDelta = txtF.filter((r) => r.dims === 768 && r.variant.endsWith('/raw')).map((raw) => {
    const pre = txtF.find((r) => r.dims === 768 && r.variant === raw.variant.replace('/raw', '/prefixed'));
    return pre ? pre.r5 - raw.r5 : 0;
  });
  if (prefixDelta.length) {
    const avg = prefixDelta.reduce((s, d) => s + d, 0) / prefixDelta.length;
    verdicts.push(`- Query prefix "${QUERY_PREFIX.trim()}": average R@5 change ${avg >= 0 ? '+' : ''}${pct(avg)} points -> ${Math.abs(avg) < 0.01 ? 'no effect' : avg > 0 ? 'use the prefix for text queries' : 'skip the prefix'}`);
  }

  const md = `# Image retrieval spike report

Generated ${new Date().toISOString()}

## Environment

- Model: ${MODEL} via ${OLLAMA} (${JSON.stringify((show.details as Record<string, unknown> | undefined)?.parameter_size ?? '?')}, capabilities ${JSON.stringify(show.capabilities ?? '?')})
- Image vectors cached: ${imageEntries.length}, average ${avgMs} ms per image embed
- Fetch or embed failures: metagenics ${Object.keys(mStore.failures).length}, fashion ${Object.keys(fStore.failures).length}
- Near-duplicate cross-product image pairs (cosine > 0.99): ${results.dupPairs ?? 'not computed'}
- Images are embedded without a prefix; text queries are tried raw and with the EmbeddingGemma query prefix

## Verdict

${verdicts.length ? verdicts.join('\n') : '- No evaluation results yet'}

## Image-to-image (metagenics)

Two protocols:

- **hero+aug**: the index holds one product shot (the first image) per product. The query is a degraded copy of a product's shot: crop (70% centre), scale (256 px), rotate (7 deg), gray, or phone (crop + 320 px + 5 deg + darker). This stands in for a customer photographing a product.
- **all-images / held-out**: leave-one-out over whole galleries. One image is removed from the index and must find its product via the remaining images. Galleries are mostly supplement-facts labels and marketing graphics, so this is a much harder and less realistic question.

"dup miss" counts top-1 misses where the winning image is a near-duplicate of the query, which is data ambiguity rather than a model failure.

${img.length ? rowsTable(img, false) : '_not run_'}

## Text-to-image (fashion, metadata templates)

Strict = the source product. Relaxed = any product with the same subCategory and primaryColor. Fashion metadata is synthetic and sometimes contradictory, so treat these as a lower bound.

${txtF.length ? rowsTable(txtF, true) : '_not run_'}

## Text-to-image (metagenics, product title)

${txtM.length ? rowsTable(txtM, false) : '_not run_'}

## Worst image-to-image queries (hero+phone first, then gallery leave-one-out; 768, max)

${(results.worst ?? []).map((w) => `- rank ${w.rank}: ${w.query}\n  top: ${w.top.join(' | ')}`).join('\n') || '_none_'}

## Elasticsearch nested kNN check

${results.es ? `Mapping: ${results.es.mapping}. Top-1 agreed with in-memory max scoring on ${results.es.agree}/${results.es.total} held-out queries.` : '_not run_'}
`;
  await writeFile(reportPath, md);
  console.log(md);
  console.log(`\nwritten: ${reportPath}`);
}

// ============================================================================
// COMMANDS: es-index / es-query (optional)
// ============================================================================

async function cmdEsIndex(flags: Record<string, string | boolean>): Promise<void> {
  if (flags.delete === true) {
    await es('DELETE', `/${ES_INDEX_SPIKE}`).catch((e) => console.log(String(e)));
    console.log(`deleted ${ES_INDEX_SPIKE}`);
    return;
  }
  const products = await loadMetagenics();
  const store = await loadStore('metagenics');

  // A plain multi-valued dense_vector is rejected by ES; nested is the supported shape
  const mapping = {
    mappings: {
      properties: {
        productId: { type: 'keyword' },
        title: { type: 'text' },
        images: {
          type: 'nested',
          properties: {
            url: { type: 'keyword' },
            vector: { type: 'dense_vector', dims: NATIVE_DIMS, index: true, similarity: 'cosine' },
          },
        },
      },
    },
  };
  await es('DELETE', `/${ES_INDEX_SPIKE}`).catch(() => undefined);
  await es('PUT', `/${ES_INDEX_SPIKE}`, mapping);

  // The held-out image stays out of the index so es-query can use it as the query
  const lines: string[] = [];
  let docs = 0;
  for (const p of products) {
    const held = p.images.length >= 2 ? heldOutIndex(p) : -1;
    const images = p.images
      .map((source, i) => ({ source, entry: store.entries[imageKey(source)], i }))
      .filter((x) => x.entry && x.i !== held)
      .map((x) => ({ url: x.source, vector: x.entry.vector }));
    if (!images.length) continue;
    lines.push(JSON.stringify({ index: { _index: ES_INDEX_SPIKE, _id: p.productId } }));
    lines.push(JSON.stringify({ productId: p.productId, title: p.title, images }));
    docs++;
  }
  const bulk = await es<{ errors: boolean; items: unknown[] }>('POST', '/_bulk?refresh=true', lines.join('\n') + '\n');
  console.log(`indexed ${docs} products into ${ES_INDEX_SPIKE}${bulk.errors ? ' WITH ERRORS' : ''}`);
}

async function cmdEsQuery(): Promise<void> {
  const products = await loadMetagenics();
  const store = await loadStore('metagenics');
  // Same subset as es-index: every multi-image product's held-out image is absent
  const withoutHeldOut = products.map((p) =>
    p.images.length >= 2 ? { ...p, images: p.images.filter((_, i) => i !== heldOutIndex(p)) } : p,
  );
  const index = buildIndex(withoutHeldOut, store, NATIVE_DIMS);
  const titles = new Map(products.map((p) => [p.productId, p.title]));
  const multi = products.filter((p) => p.images.length >= 2 && store.entries[imageKey(p.images[heldOutIndex(p)])]).slice(0, 20);

  let agree = 0;
  for (const p of multi) {
    const heldKey = imageKey(p.images[heldOutIndex(p)]);
    const vector = store.entries[heldKey].vector;
    const body = await es<{ hits: { hits: Array<{ _id: string; _score: number }> } }>('POST', `/${ES_INDEX_SPIKE}/_search`, {
      size: 5,
      _source: ['productId', 'title'],
      knn: { field: 'images.vector', query_vector: vector, k: 10, num_candidates: 500, inner_hits: { size: 1, _source: ['images.url'] } },
    });
    const esTop = body.hits.hits[0]?._id;
    const mem = scoreProducts(l2norm(vector), index, 'max');
    const memTop = mem[0]?.productId;
    // ES cosine similarity is reported as (1 + cos) / 2
    const esCos = body.hits.hits[0] ? body.hits.hits[0]._score * 2 - 1 : NaN;
    const memCos = mem[0]?.score ?? NaN;
    const esInMem = mem.find((m) => m.productId === esTop)?.score ?? NaN;
    const ok = esTop === memTop || Math.abs(memCos - esInMem) < 1e-3;
    if (ok) agree++;
    console.log(
      `${esTop === memTop ? 'agree ' : ok ? 'tie   ' : 'DIFFER'} target=${p.title.slice(0, 36)} es=${titles.get(esTop ?? '')?.slice(0, 32)} (${esCos.toFixed(4)}) mem=${titles.get(memTop ?? '')?.slice(0, 32)} (${memCos.toFixed(4)}, es pick scores ${esInMem.toFixed(4)})`,
    );
  }
  const results = await loadResults();
  results.es = { agree, total: multi.length, mapping: 'nested images.vector dense_vector(768, cosine, HNSW)' };
  await saveResults(results);
  console.log(`ES nested kNN top-1 agreed with in-memory max on ${agree}/${multi.length}`);
}

// ============================================================================
// MAIN
// ============================================================================

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const dataset = (flags.dataset as Dataset | undefined) ?? 'metagenics';
  if (!['metagenics', 'fashion'].includes(dataset)) throw new Error(`unknown dataset ${dataset}`);

  switch (cmd) {
    case 'check': return cmdCheck();
    case 'embed': return cmdEmbed(dataset, flags);
    case 'eval-image': return cmdEvalImage();
    case 'eval-text': return cmdEvalText();
    case 'report': return cmdReport();
    case 'es-index': return cmdEsIndex(flags);
    case 'es-query': return cmdEsQuery();
    default:
      console.log('usage: check | embed --dataset metagenics|fashion [--aug [--hero]] [--limit N] [--concurrency N] | eval-image | eval-text | report | es-index [--delete] | es-query');
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
