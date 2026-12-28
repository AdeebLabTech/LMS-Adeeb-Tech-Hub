/**
 * One-off cleanup: remove `absent` records from attendance rows that fall on
 * the student weekly off days (Friday = 5, Saturday = 6, PKT calendar).
 *
 * - Reads every attendance row (paged).
 * - Backs up every row it changes to backups/attendance-fri-sat-unmark-<ts>.json
 * - PATCHes the row with the absent records removed (present records untouched).
 *
 * Usage: node cleanup_fri_sat_absent.mjs [--dry-run]
 */
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = 'https://dturzpjbrgutsrmmrugh.supabase.co/rest/v1';
const KEY = 'sb_publishable_eIHd0B2R46OqRZ5xyygTtA_ocpmBlRC';
const PKT = 5 * 3600 * 1000;
const PAGE = 1000;
const OFF_DAYS = [5, 6]; // Friday, Saturday
const DRY = process.argv.includes('--dry-run');

const baseHeaders = {
    apikey: KEY,
    Authorization: `Bearer ${KEY}`,
    'Content-Type': 'application/json',
};

async function req(path, { method = 'GET', headers = {}, body } = {}) {
    const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { ...baseHeaders, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
}

const dowOf = (iso) => new Date(new Date(iso).getTime() + PKT).getUTCDay();

// 1. Read everything (paged).
const rows = [];
let from = 0;
for (;;) {
    const h = { Range: `${from}-${from + PAGE - 1}` };
    const batch = await req('/attendances?select=_id,date,isLocked,records&order=date.asc', { headers: h });
    rows.push(...batch);
    if (batch.length < PAGE) break;
    from += PAGE;
}
console.log(`read ${rows.length} attendance rows`);

// 2. Find Friday/Saturday rows carrying absent records.
const targets = [];
for (const r of rows) {
    if (!OFF_DAYS.includes(dowOf(r.date))) continue;
    const recs = Array.isArray(r.records) ? r.records : [];
    const keep = recs.filter((rec) => rec?.status !== 'absent');
    if (keep.length === recs.length) continue;
    targets.push({ _id: r._id, date: r.date, isLocked: r.isLocked === true, before: recs, after: keep });
}

const removed = targets.reduce((n, t) => n + (t.before.length - t.after.length), 0);
const locked = targets.filter((t) => t.isLocked).length;
const emptied = targets.filter((t) => t.after.length === 0).length;
console.log(`rows to clean: ${targets.length} | absent records to remove: ${removed}`);
console.log(`  of which locked rows: ${locked} | rows left with zero records: ${emptied}`);

if (DRY) {
    console.log('DRY RUN — nothing written.');
    process.exit(0);
}
if (!targets.length) {
    console.log('Nothing to do.');
    process.exit(0);
}

// 3. Backup first.
mkdirSync('backups', { recursive: true });
const backupPath = `backups/attendance-fri-sat-unmark-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(
    backupPath,
    JSON.stringify(
        { createdAt: new Date().toISOString(), reason: 'Friday/Saturday absent records removed', rows: targets },
        null,
        2
    )
);
console.log(`backup written: ${backupPath}`);

// 4. PATCH each row (concurrency 8).
const now = new Date().toISOString();
let done = 0;
let failed = 0;
const queue = [...targets];

async function worker() {
    for (;;) {
        const t = queue.shift();
        if (!t) return;
        try {
            await req(`/attendances?_id=eq.${t._id}`, {
                method: 'PATCH',
                headers: { Prefer: 'return=minimal' },
                body: { records: t.after, updatedAt: now },
            });
            done++;
        } catch (err) {
            failed++;
            console.error(`FAILED ${t._id} (${t.date}): ${err.message}`);
        }
        if ((done + failed) % 100 === 0) console.log(`  progress ${done + failed}/${targets.length}`);
    }
}

await Promise.all(Array.from({ length: 8 }, worker));
console.log(`DONE. updated=${done} failed=${failed} removedAbsentRecords=${removed}`);
if (failed) process.exit(1);
