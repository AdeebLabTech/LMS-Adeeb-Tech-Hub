/**
 * MongoDB (EJSON backup) -> Supabase Postgres data migration.
 *
 * Usage: node migrateData.js [backupDir]
 *   backupDir defaults to the newest backend/backups/mongo-* folder.
 *
 * Dependency-free: uses native fetch against PostgREST with the secret key.
 * Re-runnable: upserts on _id (merge-duplicates).
 */
const fs = require('fs');
const path = require('path');

// --- config -----------------------------------------------------------------
const root = path.join(__dirname, '..');
const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#')) env[m[1]] = m[2];
}
const URL_BASE = env.SUPABASE_URL;
const SECRET = env.SUPABASE_SECRET_KEY;
if (!URL_BASE || !SECRET) {
    console.error('SUPABASE_URL / SUPABASE_SECRET_KEY missing in supabase/.env');
    process.exit(1);
}

const backupDir = process.argv[2] || (() => {
    const dir = path.join(root, 'backend', 'backups');
    const dirs = fs.readdirSync(dir).filter(d => d.startsWith('mongo-')).sort();
    if (!dirs.length) throw new Error('No mongo-* backup found in backend/backups');
    return path.join(dir, dirs[dirs.length - 1]);
})();

const sqlFile = path.join(__dirname, 'migrations', '0001_init.sql');
const BATCH = 400;
const SKIP_DBS = ['sample_mflix', 'lms']; // sample data + empty db

// --- parse table columns from the generated DDL -----------------------------
function parseColumns(sql) {
    const tables = {};
    // Strip -- line comments first (they may contain commas/parens that
    // would otherwise corrupt the column splitter below).
    sql = sql.replace(/--[^\n]*/g, '');
    const re = /CREATE TABLE (?:IF NOT EXISTS )?([a-z0-9_]+)\s*\(/gi;
    let m;
    while ((m = re.exec(sql))) {
        const name = m[1];
        let depth = 1, i = re.lastIndex, body = '';
        while (i < sql.length && depth > 0) {
            const c = sql[i];
            if (c === '(') depth++;
            else if (c === ')') { depth--; if (!depth) break; }
            body += c;
            i++;
        }
        const cols = [];
        let level = 0, cur = '';
        const flush = () => {
            const line = cur.trim();
            cur = '';
            if (!line) return;
            const first = line.split(/\s+/)[0].replace(/^"|"$/g, '').toLowerCase();
            if (/^(primary|unique|constraint|check|foreign|like|exclude)$/i.test(first)) return;
            cols.push(first);
        };
        for (const c of body) {
            if (c === '(') level++;
            if (c === ')') level--;
            if (c === ',' && level === 0) flush();
            else cur += c;
        }
        flush();
        tables[name] = cols;
    }
    return tables;
}

// --- EJSON -> plain JS ------------------------------------------------------
function ejsonToPlain(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map(ejsonToPlain);
    if (typeof v === 'object') {
        const keys = Object.keys(v);
        if (keys.length === 1) {
            const k = keys[0];
            const x = v[k];
            if (k === '$oid') return String(x);
            if (k === '$date') {
                if (typeof x === 'object' && x.$numberLong !== undefined) return new Date(Number(x.$numberLong)).toISOString();
                return new Date(x).toISOString();
            }
            if (k === '$numberInt' || k === '$numberLong' || k === '$numberDouble') return Number(x);
            if (k === '$numberDecimal') return parseFloat(x);
            if (k === '$binary') return typeof x === 'object' ? x.base64 : String(x);
            if (k === '$regularExpression') return typeof x === 'object' ? x.pattern : String(x);
            if (k === '$code') return String(x);
            if (k === '$timestamp') return new Date((x.t || 0) * 1000).toISOString();
            if (k === '$ref') return ejsonToPlain(x.$id); // DBRef -> id
            if (k === '$minKey' || k === '$maxKey') return null;
        }
        if (v._bsontype === 'ObjectId') return v.toHexString();
        if (v._bsontype === 'Date' || v instanceof Date) return new Date(v).toISOString();
        if (v._bsontype) { // Int32/Double/Long/Decimal128/Binary
            if (typeof v.valueOf === 'function' && typeof v.valueOf() === 'number') return v.valueOf();
            return String(v);
        }
        const out = {};
        for (const k of Object.keys(v)) out[k] = ejsonToPlain(v[k]);
        return out;
    }
    return String(v);
}

// --- PostgREST helpers ------------------------------------------------------
async function rest(method, table, { query = '', body, headers = {} } = {}) {
    const res = await fetch(`${URL_BASE}/rest/v1/${table}${query}`, {
        method,
        headers: {
            apikey: SECRET,
            Authorization: `Bearer ${SECRET}`,
            'Content-Type': 'application/json',
            ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`${method} ${table} -> ${res.status}: ${text.slice(0, 500)}`);
    }
    return res;
}

async function countRows(table) {
    const res = await rest('GET', table, {
        query: '?select=_id&limit=1',
        headers: { Prefer: 'count=exact' },
    });
    const cr = res.headers.get('content-range');
    return cr && cr.includes('/') ? Number(cr.split('/')[1]) : null;
}

// --- main -------------------------------------------------------------------
async function main() {
    if (!fs.existsSync(sqlFile)) {
        console.error(`Schema SQL not found: ${sqlFile}. Run the migration SQL first.`);
        process.exit(1);
    }
    const columns = parseColumns(fs.readFileSync(sqlFile, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));

    console.log(`Backup:  ${backupDir}`);
    console.log(`Target:  ${URL_BASE}\n`);

    let totalIn = 0, totalSkip = 0;
    const report = [];

    for (const db of manifest.databases) {
        if (SKIP_DBS.includes(db.name)) {
            console.log(`Skipping database: ${db.name}`);
            continue;
        }
        for (const coll of db.collections) {
            const cols = columns[coll.name];
            if (!cols) {
                console.log(`!! No table for collection ${db.name}.${coll.name} — SKIPPED`);
                totalSkip += coll.count;
                continue;
            }
            const file = path.join(backupDir, coll.file);
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            const colSet = new Set(cols);
            let rows = raw.map(doc => {
                const plain = ejsonToPlain(doc);
                const row = {};
                for (const k of Object.keys(plain)) {
                    if (colSet.has(k.toLowerCase())) row[k] = plain[k];
                }
                if (plain._id !== undefined) row._id = String(plain._id);
                return row;
            }).filter(r => r._id);

            // PostgREST requires identical key sets across a bulk insert
            // (PGRST102 "All object keys must match") -> pad to the union.
            const union = new Set();
            for (const r of rows) for (const k of Object.keys(r)) union.add(k);
            for (const r of rows) for (const k of union) if (!(k in r)) r[k] = null;

            let inserted = 0;
            for (let i = 0; i < rows.length; i += BATCH) {
                const chunk = rows.slice(i, i + BATCH);
                await rest('POST', coll.name, {
                    query: '?on_conflict=_id',
                    body: chunk,
                    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
                });
                inserted += chunk.length;
                process.stdout.write(`\r  ${coll.name}: ${inserted}/${rows.length}   `);
            }
            const actual = await countRows(coll.name);
            const ok = actual === rows.length ? 'OK' : `MISMATCH (db=${actual})`;
            console.log(`\n  ${coll.name}: ${rows.length} migrated -> ${actual} rows [${ok}]`);
            totalIn += inserted;
            report.push({ table: coll.name, expected: rows.length, actual, status: ok });
        }
    }

    const summary = path.join(__dirname, 'migration-report.json');
    fs.writeFileSync(summary, JSON.stringify({ at: new Date().toISOString(), backupDir, report }, null, 2));
    console.log(`\nDone. ${totalIn} rows migrated, ${totalSkip} skipped. Report: ${summary}`);
    const bad = report.filter(r => r.status !== 'OK');
    if (bad.length) {
        console.error('Tables with mismatches:', bad.map(b => b.table).join(', '));
        process.exit(2);
    }
}

main().catch(err => {
    console.error('\nMigration failed:', err.message);
    process.exit(1);
});
