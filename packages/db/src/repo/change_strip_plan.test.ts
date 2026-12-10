// Planning memory of the change strips (watershedStorageChange,
// nationalStorageChange), measured on the statements they actually send.
//
// Each bucket's reading is a dam_reading() LATERAL over the observations
// hypertable. When the planner cannot see the bucket's moment as a constant
// (it was written `anchor::TIMESTAMPTZ - interval`), it plans every chunk and
// prunes only at executor startup; when several buckets share one statement,
// it does that once per bucket. On production (225 chunks) that took a
// backend to 450-640 MB per watershed page and the database container past
// its memory limit (matsubo/dam#141). These tests seed a dam across ~80
// chunks, capture the statements through postgres.js's debug hook, replay
// them under EXPLAIN (MEMORY) with the same parameters, and bound the
// planner's memory.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../client.ts';
import { upsertDamByExternalId } from './dams.ts';
import { nationalStorageChange, upsertWatershed, watershedStorageChange } from './watersheds.ts';

const NDI = 'CHANGE-STRIP-PLAN';
const WS_CODE = 'TEST-CHANGE-STRIP-PLAN';
const DAY = 86_400_000;
const YEARS = 3;
const TIMEOUT = 60_000;
const RECENT = `NOW() - INTERVAL '3 days', NOW() + INTERVAL '1 day'`;

let watershedId: bigint;

async function cleanup(): Promise<void> {
  await sql`
    DELETE FROM observations WHERE dam_id IN (
      SELECT id FROM dams WHERE external_ids ->> 'ndi' = ${NDI}
    )`;
  await sql`DELETE FROM dams WHERE external_ids ->> 'ndi' = ${NDI}`;
  await sql`DELETE FROM watersheds WHERE code = ${WS_CODE}`;
}

type Captured = { text: string; parameters: unknown[] };

/** The dam_reading() statements `run` sends, with their parameters. */
async function captureReadings(run: () => Promise<unknown>): Promise<Captured[]> {
  const captured: Captured[] = [];
  const options = sql.options as { debug: unknown };
  const before = options.debug;
  options.debug = (_conn: number, text: string, parameters: unknown[]) => {
    if (text.includes('dam_reading(')) captured.push({ text, parameters });
  };
  try {
    await run();
  } finally {
    options.debug = before;
  }
  return captured;
}

/** Planner memory (kB) of one captured statement, replayed with its parameters. */
async function planningMemoryKb(s: Captured): Promise<number> {
  const [row] = await sql.unsafe<{ 'QUERY PLAN': [{ Planning: { 'Memory Used': number } }] }[]>(
    `EXPLAIN (MEMORY, FORMAT JSON) ${s.text}`,
    s.parameters as never[],
  );
  const used = row?.['QUERY PLAN'][0].Planning['Memory Used'];
  if (used === undefined) throw new Error(`no planning memory in EXPLAIN for: ${s.text}`);
  return used;
}

async function chunkCount(): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::INT AS n FROM timescaledb_information.chunks WHERE hypertable_name = 'observations'
  `;
  return row?.n ?? 0;
}

beforeAll(async () => {
  await cleanup();
  watershedId = await upsertWatershed({
    code: WS_CODE,
    slug: 'test-change-strip-plan',
    name: 'Change Strip Plan Test',
    kind: 'other',
    // Far offshore so it never overlaps a real watershed polygon.
    boundaryGeoJSON: {
      type: 'MultiPolygon',
      coordinates: [
        [
          [
            [166.0, 30.0],
            [167.0, 30.0],
            [167.0, 31.0],
            [166.0, 31.0],
            [166.0, 30.0],
          ],
        ],
      ],
    },
  });
  const damId = await upsertDamByExternalId('ndi', {
    slug: 'change-strip-plan-test',
    name: 'Change Strip Plan Test',
    prefCode: '13',
    watershedId,
    lat: 30.5,
    lng: 166.5,
    externalIds: { ndi: NDI },
  });
  await sql`UPDATE dams SET active_capacity_m3 = 5000000 WHERE id = ${damId}`;
  // One volume every 3 days for 3 years: ~80 of the hypertable's 14-day chunks.
  const now = Date.now();
  const rows = [];
  for (let d = 0; d < YEARS * 365; d += 3) {
    rows.push({
      dam_id: damId,
      observed_at: new Date(now - d * DAY),
      source_id: 'test',
      storage_volume_m3: 1_000_000 + d,
    });
  }
  await sql`INSERT INTO observations ${sql(rows)}`;
  // nationalStorageChange takes its anchor day from obs_daily.
  await sql.unsafe(`CALL refresh_continuous_aggregate('obs_daily', ${RECENT})`);
}, TIMEOUT);

afterAll(async () => {
  await cleanup();
  await sql.unsafe(`CALL refresh_continuous_aggregate('obs_daily', ${RECENT})`);
});

describe('change strip planning memory', () => {
  test(
    'the national strip plans only the chunks inside its 2-day window',
    async () => {
      expect(await chunkCount()).toBeGreaterThanOrEqual(70);
      const statements = await captureReadings(() => nationalStorageChange());
      expect(statements.length).toBeGreaterThan(0);
      for (const s of statements) {
        // ~0.4 MB with the bucket's moment bound as a constant; 4+ MB per
        // bucket when every chunk is planned (79 chunks, pg18).
        expect(await planningMemoryKb(s)).toBeLessThan(1024);
      }
    },
    TIMEOUT,
  );

  test(
    'a watershed strip statement plans the hypertable at most once',
    async () => {
      const chunks = await chunkCount();
      expect(chunks).toBeGreaterThanOrEqual(70);
      const statements = await captureReadings(() => watershedStorageChange(watershedId));
      expect(statements.length).toBeGreaterThan(0);
      for (const s of statements) {
        // No window, so one reading plans every chunk: ~70-90 kB per chunk.
        // Nine readings in one statement plan them nine times.
        expect(await planningMemoryKb(s)).toBeLessThan(chunks * 150);
      }
    },
    TIMEOUT,
  );
});
