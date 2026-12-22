#!/usr/bin/env node
/**
 * Builds the TrailerDock id map: IMDb id -> Apple TV, AlloCiné, MUBI, iTunes, ComingSoon.it, Filmweb, TMDB, TVDB, TVmaze,
 * plus the title's original language (Wikidata P364, as an ISO 639-1 code).
 * Sources: Wikidata (CC0, via QLever-backed SPARQL endpoints) and the Wikidata-Fetcher CSVs (Unlicense).
 *
 * Usage: node scripts/build-idmap.mjs [--out dist] [--prev prev] [--cache .cache]
 *   --prev   directory with the previous release's idmap.tsv.gz and manifest.json (optional; guards, carry-over, diff)
 *   --cache  per-property results of the last 12 hours; an interrupted or throttled build resumes from here
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';

const REPO = 'https://github.com/mclgoerg/trailerdock-data';
const USER_AGENT = `trailerdock-data/1 (${REPO}; id-map build, one polite query per 30 s)`;
const SCHEMA = 1;
const ENDPOINTS = [
  'https://query-next.wikidata.org/sparql',
  'https://qlever.dev/api/wikidata',
  'https://qlever.cs.uni-freiburg.de/api/wikidata',
];
const FETCHER_BASE = 'https://raw.githubusercontent.com/0xConstant1/Wikidata-Fetcher/refs/heads/main/data';
const ATTRIBUTION =
  'Identifier data from Wikidata (CC0 1.0), queried through QLever / Wikimedia query-next, merged with the ' +
  'Wikidata-Fetcher TVDB/TVmaze CSVs (Unlicense, github.com/0xConstant1/Wikidata-Fetcher). Dedicated to the public ' +
  `domain under CC0 1.0. Built by ${REPO}.`;

const COLUMNS = [
  'apple_movie', 'apple_show', 'allocine', 'allocine_series', 'mubi', 'itunes', 'comingsoon',
  'comingsoon_series', 'filmweb', 'tmdb_movie', 'tmdb_tv', 'tvdb', 'tvmaze', 'original_language',
];
/** Attributes of a title, not ids: they never create a row of their own and hold one value at most (the first, sorted). */
const ATTRIBUTE_COLUMNS = new Set(['original_language']);
const HEADER = ['imdb', 'type', ...COLUMNS];
const NUMERIC = /^\d+$/;
const APPLE = /^umc\.cmc\.[a-z0-9]+$/i;
/** Loose on purpose: a wrong pattern would silently drop every row of a column. */
const TOKEN = /^[\w.-]{1,60}$/;
const IMDB = /^tt\d{5,12}$/;
const LANGUAGE = /^[a-z]{2}$/;
/** Wikidata properties; `kind` says whether a hit marks the title as a movie or a series. */
const PROPS = [
  { prop: 'P9586', column: 'apple_movie', valid: APPLE, kind: 'movie' },
  { prop: 'P9751', column: 'apple_show', valid: APPLE, kind: 'series' },
  { prop: 'P1265', column: 'allocine', valid: NUMERIC, kind: 'movie' },
  { prop: 'P1267', column: 'allocine_series', valid: NUMERIC, kind: 'series' },
  { prop: 'P7299', column: 'mubi', valid: NUMERIC },
  { prop: 'P6398', column: 'itunes', valid: NUMERIC, kind: 'movie' },
  { prop: 'P7132', column: 'comingsoon', valid: TOKEN, kind: 'movie' },
  { prop: 'P11871', column: 'comingsoon_series', valid: TOKEN, kind: 'series' },
  { prop: 'P5032', column: 'filmweb', valid: NUMERIC },
  { prop: 'P4947', column: 'tmdb_movie', valid: NUMERIC, kind: 'movie' },
  { prop: 'P4983', column: 'tmdb_tv', valid: NUMERIC, kind: 'series' },
  // The value is a language item; its ISO 639-1 code (P218) is the cell. Languages without one are skipped.
  { prop: 'P364', column: 'original_language', valid: LANGUAGE, languageItem: true },
];
/** The Wikidata-Fetcher CSVs contribute to these columns; if they fail, all of them are carried over. */
const FETCHER_COLUMNS = ['tmdb_movie', 'tmdb_tv', 'tvdb', 'tvmaze'];

const GAP_MS = 30_000;
const RETRY_AFTER_MAX_MS = 15 * 60_000;
const TRIES_PER_ENDPOINT = 3;
const COLUMN_FLOOR = 0.8;
const TOTAL_FLOOR = 0.9;
const CACHE_TTL_MS = 12 * 3600_000;

const { values: opts } = parseArgs({
  options: { out: { type: 'string', default: 'dist' }, prev: { type: 'string', default: 'prev' }, cache: { type: 'string', default: '.cache' } },
});

const log = (line) => console.error(`[${new Date().toISOString()}] ${line}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let lastQuery = 0;

class Throttled extends Error {
  constructor(waitMs) {
    super(`throttled (Retry-After ${Math.round(waitMs / 1000)} s)`);
    this.waitMs = waitMs;
  }
}

function retryAfterMs(res) {
  const raw = res.headers.get('Retry-After');
  if (!raw) return 60_000;
  const sec = Number(raw);
  if (Number.isFinite(sec)) return Math.max(1, sec) * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(1000, date - Date.now()) : 60_000;
}

const query = (prop, languageItem) =>
  languageItem
    ? `PREFIX wdt: <http://www.wikidata.org/prop/direct/> SELECT ?imdb ?v WHERE { ?item wdt:P345 ?imdb ; wdt:${prop} ?language . ?language wdt:P218 ?v . FILTER(isLiteral(?v)) }`
    : `PREFIX wdt: <http://www.wikidata.org/prop/direct/> SELECT ?imdb ?v WHERE { ?item wdt:P345 ?imdb ; wdt:${prop} ?v . FILTER(isLiteral(?v)) }`;

async function queryOnce(endpoint, prop, languageItem) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ format: 'json', query: query(prop, languageItem) }).toString();
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json' },
    signal: AbortSignal.timeout(180_000),
  });
  if (res.status === 429 || res.status === 503) throw new Throttled(retryAfterMs(res));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = (await res.json())?.results?.bindings;
  if (!Array.isArray(rows)) throw new Error('answer without bindings');
  return rows.map((r) => [r.imdb?.value ?? '', r.v?.value ?? '']).filter(([a, b]) => a && b);
}

/** One property: endpoints in order; a Retry-After up to 15 min is waited out, retries are bounded. */
async function fetchProperty(prop, languageItem) {
  let lastError;
  for (const endpoint of ENDPOINTS) {
    for (let tries = 1; tries <= TRIES_PER_ENDPOINT; tries += 1) {
      const wait = lastQuery + GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      const t0 = Date.now();
      try {
        const rows = await queryOnce(endpoint, prop, languageItem);
        lastQuery = Date.now();
        log(`${prop}: ${rows.length} rows from ${new URL(endpoint).host} in ${Date.now() - t0} ms`);
        return { rows, endpoint };
      } catch (error) {
        lastQuery = Date.now();
        lastError = error;
        if (error instanceof Throttled && error.waitMs <= RETRY_AFTER_MAX_MS && tries < TRIES_PER_ENDPOINT) {
          log(`${prop}: ${new URL(endpoint).host} asks to wait ${Math.round(error.waitMs / 1000)} s`);
          await sleep(error.waitMs + 2000);
          continue;
        }
        log(`${prop}: ${new URL(endpoint).host} failed (${error.message}), ${error instanceof Throttled ? 'next endpoint' : tries < TRIES_PER_ENDPOINT ? 'retrying' : 'next endpoint'}`);
        if (error instanceof Throttled) break;
        if (tries < TRIES_PER_ENDPOINT) await sleep(10_000 * tries);
      }
    }
  }
  throw lastError ?? new Error('no endpoint answered');
}

async function cached(name, produce) {
  const file = join(opts.cache, `${name}.json`);
  if (existsSync(file)) {
    try {
      const hit = JSON.parse(await readFile(file, 'utf8'));
      if (Date.now() - hit.at < CACHE_TTL_MS) {
        log(`${name}: resumed from cache (${hit.value.rows.length} rows)`);
        return hit.value;
      }
    } catch {
      // unreadable cache entry: fetch again
    }
  }
  const value = await produce();
  await writeFile(file, JSON.stringify({ at: Date.now(), value }));
  return value;
}

/** Wikidata-Fetcher CSV: header names are matched case-insensitively without underscores. */
function parseCsv(text) {
  const lines = text.split(/\r?\n/);
  const header = (lines.shift() ?? '').split(',').map((h) => h.trim().toLowerCase().replace(/_/g, ''));
  const at = (name) => header.indexOf(name);
  const idx = { imdb: at('imdbid'), tmdb: at('tmdbid'), tvdb: at('tvdbid'), tvmaze: at('tvmazeid') };
  if (idx.imdb < 0) throw new Error('CSV without imdbId column');
  const rows = [];
  for (const line of lines) {
    if (!line) continue;
    const cells = line.split(',').map((c) => c.trim());
    rows.push({ imdb: cells[idx.imdb], tmdb: cells[idx.tmdb], tvdb: cells[idx.tvdb], tvmaze: cells[idx.tvmaze] });
  }
  return rows;
}

async function fetchCsv(file) {
  const res = await fetch(`${FETCHER_BASE}/${file}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  const rows = parseCsv(await res.text());
  if (rows.length < 1000) throw new Error(`${file}: implausibly small (${rows.length} rows)`);
  return rows;
}

async function fetchFetcher() {
  const [movies, series] = await Promise.all([fetchCsv('movie_mappings.csv'), fetchCsv('tv_mappings.csv')]);
  log(`Wikidata-Fetcher CSVs: ${movies.length} movie rows, ${series.length} tv rows`);
  return { movies, series };
}

function parsePrevious(dir) {
  const file = join(dir, 'idmap.tsv.gz');
  if (!existsSync(file)) return undefined;
  const lines = gunzipSync(readFileSync(file)).toString('utf8').split('\n');
  const header = lines.shift().split('\t');
  const rows = new Map();
  for (const line of lines) {
    if (!line) continue;
    const cells = line.split('\t');
    rows.set(cells[0], Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ''])));
  }
  return rows;
}

async function main() {
  const started = Date.now();
  await mkdir(opts.out, { recursive: true });
  await mkdir(opts.cache, { recursive: true });
  const prev = parsePrevious(opts.prev);
  log(prev ? `previous release: ${prev.size} rows` : 'no previous release (first build, guards off)');

  // column -> Map(imdb -> Set(values)); kinds: imdb -> Set('movie' | 'series')
  const data = Object.fromEntries(COLUMNS.map((c) => [c, new Map()]));
  const kinds = new Map();
  const add = (column, imdb, value) => {
    const m = data[column];
    if (!m.has(imdb)) m.set(imdb, new Set());
    m.get(imdb).add(value);
  };
  const mark = (imdb, kind) => {
    if (!kind) return;
    if (!kinds.has(imdb)) kinds.set(imdb, new Set());
    kinds.get(imdb).add(kind);
  };

  const failed = new Set();
  const endpointsUsed = new Set();
  const rawCounts = {};
  for (const { prop, column, valid, kind, languageItem } of PROPS) {
    try {
      const { rows, endpoint } = await cached(`wd-${prop}`, () => fetchProperty(prop, languageItem));
      endpointsUsed.add(endpoint);
      for (const [imdb, v] of rows) {
        if (!IMDB.test(imdb) || !valid.test(v)) continue;
        add(column, imdb, v);
        mark(imdb, kind);
      }
      rawCounts[prop] = rows.length;
    } catch (error) {
      log(`${prop} (${column}) failed for good: ${error.message}`);
      failed.add(column);
    }
  }

  let fetcherOk = true;
  try {
    const { movies, series } = await fetchFetcher();
    for (const r of movies) {
      if (!IMDB.test(r.imdb ?? '')) continue;
      if (NUMERIC.test(r.tmdb ?? '')) { add('tmdb_movie', r.imdb, r.tmdb); mark(r.imdb, 'movie'); }
      if (NUMERIC.test(r.tvdb ?? '')) add('tvdb', r.imdb, r.tvdb);
    }
    for (const r of series) {
      if (!IMDB.test(r.imdb ?? '')) continue;
      if (NUMERIC.test(r.tmdb ?? '')) { add('tmdb_tv', r.imdb, r.tmdb); mark(r.imdb, 'series'); }
      if (NUMERIC.test(r.tvdb ?? '')) add('tvdb', r.imdb, r.tvdb);
      if (NUMERIC.test(r.tvmaze ?? '')) add('tvmaze', r.imdb, r.tvmaze);
    }
  } catch (error) {
    fetcherOk = false;
    log(`Wikidata-Fetcher CSVs failed: ${error.message}`);
  }
  if (!fetcherOk) for (const c of FETCHER_COLUMNS) failed.add(c);
  const carried = [...failed].sort();

  // Carry over missing columns from the previous release (tmdb columns: union with what was fetched).
  if (carried.length) {
    if (!prev) throw new Error(`first build is incomplete (missing: ${carried.join(', ')}); nothing to carry over`);
    for (const column of carried) {
      for (const [imdb, row] of prev) {
        for (const v of (row[column] ?? '').split(',').filter(Boolean)) add(column, imdb, v);
        if (row.type === 'movie' || row.type === 'series') mark(imdb, row.type);
      }
    }
    log(`partial build, columns carried over: ${carried.join(', ')}`);
  }

  // Assemble rows.
  const ids = new Set();
  for (const c of COLUMNS) if (!ATTRIBUTE_COLUMNS.has(c)) for (const imdb of data[c].keys()) ids.add(imdb);
  const sorted = [...ids].sort();
  const counts = Object.fromEntries(COLUMNS.map((c) => [c, [...data[c].keys()].filter((imdb) => ids.has(imdb)).length]));
  const typeOf = (imdb) => {
    const k = kinds.get(imdb);
    if (!k) return 'unknown';
    return k.size === 2 ? 'both' : [...k][0];
  };
  const cell = (c, imdb) => {
    const values = [...(data[c].get(imdb) ?? [])].sort((a, b) => (NUMERIC.test(a) && NUMERIC.test(b) ? a - b : a < b ? -1 : a > b ? 1 : 0));
    return (ATTRIBUTE_COLUMNS.has(c) ? values.slice(0, 1) : values).join(',');
  };
  const lines = [HEADER.join('\t')];
  for (const imdb of sorted) lines.push([imdb, typeOf(imdb), ...COLUMNS.map((c) => cell(c, imdb))].join('\t'));
  const tsv = `${lines.join('\n')}\n`;

  // Guards against a bad source day.
  if (prev) {
    const prevCounts = Object.fromEntries(COLUMNS.map((c) => [c, [...prev.values()].filter((r) => r[c]).length]));
    const problems = [];
    for (const c of COLUMNS) {
      if (carried.includes(c)) continue;
      if (prevCounts[c] > 0 && counts[c] < prevCounts[c] * COLUMN_FLOOR)
        problems.push(`${c}: ${counts[c]} < ${COLUMN_FLOOR * 100}% of ${prevCounts[c]}`);
    }
    if (sorted.length < prev.size * TOTAL_FLOOR) problems.push(`rows: ${sorted.length} < ${TOTAL_FLOOR * 100}% of ${prev.size}`);
    if (problems.length) throw new Error(`refusing to publish: ${problems.join('; ')}`);
  } else if (sorted.length < 1000) {
    throw new Error(`implausibly small first build (${sorted.length} rows)`);
  }

  const gz = gzipSync(Buffer.from(tsv), { level: 9 });
  const added = prev ? sorted.filter((id) => !prev.has(id)) : [];
  const removed = prev ? [...prev.keys()].filter((id) => !ids.has(id)).sort() : [];
  const manifest = {
    schema: SCHEMA,
    built_at: new Date().toISOString(),
    build_seconds: Math.round((Date.now() - started) / 1000),
    partial: carried.length > 0,
    carried_over_columns: carried,
    sources: {
      wikidata: [...endpointsUsed].sort(),
      wikidata_properties: Object.fromEntries(PROPS.map((p) => [p.column, p.languageItem ? `${p.prop}+P218` : p.prop])),
      wikidata_fetcher: fetcherOk ? FETCHER_BASE : null,
    },
    rows: sorted.length,
    columns: HEADER,
    column_counts: counts,
    file: 'idmap.tsv.gz',
    sha256: createHash('sha256').update(gz).digest('hex'),
    bytes: gz.length,
    attribution: ATTRIBUTION,
  };
  const diff = {
    schema: SCHEMA,
    built_at: manifest.built_at,
    previous_rows: prev?.size ?? null,
    added_count: added.length,
    removed_count: removed.length,
    added,
    removed,
  };
  await writeFile(join(opts.out, 'idmap.tsv.gz'), gz);
  await writeFile(join(opts.out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(opts.out, 'diff.json'), `${JSON.stringify(diff)}\n`);
  log(`done: ${sorted.length} rows, ${gz.length} bytes, ${manifest.build_seconds} s${carried.length ? `, partial (${carried.join(', ')})` : ''}`);
  console.log(JSON.stringify({ rows: sorted.length, column_counts: counts, build_seconds: manifest.build_seconds, partial: manifest.partial }));
}

main().catch((error) => {
  console.error(`build failed: ${error.message}`);
  process.exit(1);
});
