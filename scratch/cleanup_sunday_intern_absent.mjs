/**
 * One-off cleanup (internship portal): remove `absent` records recorded on
 * Sunday for users whose role is `intern` — Sunday is one of the three intern
 * weekly off days (internHolidayDays = [Friday, Saturday, Sunday]).
 *
 * Student-role records on Sunday are NEVER touched (Sunday is a working day
 * for students; studentHolidayDays = [Fri, Sat]).
 *
 * - Reads every attendance row (paged) + every intern user id.
 * - Backs up changed rows to backups/attendance-sunday-intern-unmark-<ts>.json
 * - PATCHes each changed row with the absent intern records removed.
 *
 * Usage: node cleanup_sunday_intern_absent.mjs [--dry-run]
 */
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = 'https://dturzpjbrgutsrmmrugh.supabase.co/rest/v1';
const KEY = 'sb_publishable_eIHd0B2R46OqRZ5xyygTtA_ocpmBlRC';
const PKT = 5 * 3600 * 1000;
const PAGE = 1000;
const OFF_DAY = 0; // Sunday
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

async function all(path) {
    const out = [];
    let offset = 0;
    for (;;) {
        const sep = path.includes('?') ? '&' : '?';
        const batch = await req(`${path}${sep}limit=${PAGE}&offset=${offset}`);
        out.push(...batch);
        if (batch.length < PAGE) break;
        offset += PAGE;
    }
    return out;
}

const dowOf = (iso) => new Date(new Date(iso).getTime() + PKT).getUTCDay();

// 1. Intern user ids.
const interns = await all('/users?select=_id&role=eq.intern');
const internIds = new Set(interns.map((u) => String(u._id)));
console.log(`intern users: ${internIds.size}`);

// 2. Read everything.
const rows = await all('/attendances?select=_id,date,isLocked,records&order=date.asc');
console.log(`attendance rows: ${rows.length}`);

// 3. Find Sunday rows with absent intern records.
const targets = [];
for (const r of rows) {
    if (dowOf(r.date) !== OFF_DAY) continue;
    const recs = Array.isArray(r.records) ? r.records : [];
    const keep = recs.filter((rec) => !(rec?.status === 'absent' && internIds.has(String(rec?.user?._id ?? rec?.user))));
    if (keep.length === recs.length) continue;
    targets.push({ _id: r._id, date: r.date, isLocked: r.isLocked === true, before: recs, after: keep });
}

const removed = targets.reduce((n, t) => n + (t.before.length - t.after.length), 0);
const locked = targets.filter((t) => t.isLocked).length;
const emptied = targets.filter((t) => t.after.length === 0).length;
console.log(`rows to clean: ${targets.length} | Sunday absent intern records to remove: ${removed}`);
console.log(`  of which locked rows: ${locked} | rows left with zero records: ${emptied}`);

if (DRY) {
    console.log('DRY RUN — nothing written.');
    process.exit(0);
}
if (!targets.length) {
    console.log('Nothing to do.');
    process.exit(0);
}

// 4. Backup first.
mkdirSync('backups', { recursive: true });
const backupPath = `backups/attendance-sunday-intern-unmark-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(
    backupPath,
    JSON.stringify(
        { createdAt: new Date().toISOString(), reason: 'Sunday absent records removed for intern-role users', rows: targets },
        null,
        2
    )
);
console.log(`backup written: ${backupPath}`);

// 5. PATCH each row (concurrency 8).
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
        if ((done + failed) % 50 === 0) console.log(`  progress ${done + failed}/${targets.length}`);
    }
}

await Promise.all(Array.from({ length: 8 }, worker));
console.log(`DONE. updated=${done} failed=${failed} removedAbsentRecords=${removed}`);
if (failed) process.exit(1);
