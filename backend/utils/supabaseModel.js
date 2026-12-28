/**
 * Mongoose-compatible Supabase PostgreSQL Model & Query Engine.
 *
 * Preserves all existing backend route, controller, middleware, cron, and model
 * logic verbatim while routing all persistence through Supabase PostgREST.
 *
 * Backed by the 30 PostgreSQL tables defined in supabase/migrations/0001_init.sql
 * (exact camelCase columns, text ObjectId primary keys, jsonb arrays/subdocs).
 */
const { supabase, generateId, isValidId, toId } = require('./supabaseClient');
const schemaColumns = require('./_schemaColumns.json');

const PAGE_SIZE = 1000;
const MODEL_REGISTRY = new Map();
const TABLE_TO_MODEL = new Map();

// -----------------------------------------------------------------------------
// ObjectId shim (behaves like mongoose.Types.ObjectId for string comparisons)
// -----------------------------------------------------------------------------
class ObjectId {
    constructor(value) {
        if (value === undefined || value === null || value === '') {
            this._id = generateId();
        } else {
            const s = toId(value);
            if (!isValidId(s)) {
                throw new Error(`Invalid ObjectId: ${String(value)}`);
            }
            this._id = String(s).toLowerCase();
        }
    }
    toHexString() { return this._id; }
    toString() { return this._id; }
    toJSON() { return this._id; }
    valueOf() { return this._id; }
    equals(other) { return other !== null && other !== undefined && String(toId(other)) === this._id; }
    static isValid(v) { return isValidId(v); }
}

// -----------------------------------------------------------------------------
// Utility helpers
// -----------------------------------------------------------------------------
function tableNameFor(modelName) {
    const lower = String(modelName).toLowerCase();
    if (schemaColumns[lower]) return lower;
    if (schemaColumns[lower + 's']) return lower + 's';
    if (lower.endsWith('y') && schemaColumns[lower.slice(0, -1) + 'ies']) {
        return lower.slice(0, -1) + 'ies';
    }
    if (schemaColumns[lower + 'es']) return lower + 'es';
    return lower + 's';
}

function isPlainObject(v) {
    if (v === null || typeof v !== 'object') return false;
    if (Array.isArray(v) || v instanceof Date || v instanceof RegExp || v instanceof ObjectId) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function deepClone(v) {
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof Date) return new Date(v.getTime());
    if (v instanceof RegExp) return new RegExp(v.source, v.flags);
    if (v instanceof ObjectId) return v.toHexString();
    if (Array.isArray(v)) return v.map(deepClone);
    const out = {};
    for (const k of Object.keys(v)) out[k] = deepClone(v[k]);
    return out;
}

function serializeValue(v) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (v instanceof ObjectId) return v.toHexString();
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
    if (Array.isArray(v)) return v.map(item => (item === undefined ? null : serializeValue(item)));
    if (typeof v === 'object') {
        if (typeof v.toHexString === 'function') return v.toHexString();
        if (typeof v.toObject === 'function' && !isPlainObject(v)) return serializeValue(v.toObject());
        if (v instanceof RegExp) return v.source;
        const out = {};
        for (const k of Object.keys(v)) {
            const sv = serializeValue(v[k]);
            if (sv !== undefined) out[k] = sv;
        }
        return out;
    }
    return v;
}

function toPlainId(v) {
    if (v === null || v === undefined) return v;
    if (v instanceof ObjectId) return v.toHexString();
    if (typeof v === 'object' && typeof v.toHexString === 'function') return v.toHexString();
    if (typeof v === 'object' && v._id !== undefined && v._id !== v && !(v instanceof Date) && !Array.isArray(v)) {
        return toPlainId(v._id);
    }
    return v;
}

function normalizeForComparison(v) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (v instanceof ObjectId) return v.toHexString();
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v)) {
        const ms = Date.parse(v);
        if (!Number.isNaN(ms)) return ms;
    }
    if (typeof v === 'object' && typeof v.toHexString === 'function') return v.toHexString();
    return v;
}

function valuesEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) {
        return (a === null || a === undefined) && (b === null || b === undefined);
    }
    const na = normalizeForComparison(a);
    const nb = normalizeForComparison(b);
    if (na === nb) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((x, i) => valuesEqual(x, b[i]));
    }
    if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
        const ka = Object.keys(a);
        const kb = Object.keys(b);
        return ka.length === kb.length && ka.every(k => valuesEqual(a[k], b[k]));
    }
    return false;
}

function getAtPath(obj, pathStr) {
    if (!obj || !pathStr) return undefined;
    const parts = String(pathStr).split('.');
    let cur = [obj];
    let hitArray = false;
    for (const part of parts) {
        const next = [];
        for (const item of cur) {
            if (item === null || item === undefined) continue;
            if (Array.isArray(item)) {
                const idx = /^\d+$/.test(part) ? Number(part) : -1;
                if (idx >= 0) {
                    if (idx < item.length) next.push(item[idx]);
                } else {
                    hitArray = true;
                    for (const el of item) {
                        if (el && typeof el === 'object' && part in el) {
                            next.push(el[part]);
                        }
                    }
                }
            } else if (typeof item === 'object') {
                if (part in item) next.push(item[part]);
            }
        }
        cur = next;
        if (!cur.length) return undefined;
    }
    if (hitArray) return cur;
    return cur.length === 1 ? cur[0] : cur;
}

function getDirectPath(obj, pathStr) {
    if (!obj || !pathStr) return undefined;
    const parts = String(pathStr).split('.');
    let cur = obj;
    for (const part of parts) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
        cur = cur[part];
    }
    return cur;
}

function setDirectPath(obj, pathStr, value) {
    const parts = String(pathStr).split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        const p = parts[i];
        if (!cur[p] || typeof cur[p] !== 'object') {
            cur[p] = /^\d+$/.test(parts[i + 1]) ? [] : {};
        }
        cur = cur[p];
    }
    cur[parts[parts.length - 1]] = value;
}

function deleteDirectPath(obj, pathStr) {
    const parts = String(pathStr).split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!cur || typeof cur !== 'object') return;
        cur = cur[parts[i]];
    }
    if (cur && typeof cur === 'object') {
        delete cur[parts[parts.length - 1]];
    }
}

// -----------------------------------------------------------------------------
// Query evaluation (MongoDB semantics)
// -----------------------------------------------------------------------------
function matchRegex(val, pattern, options = '') {
    if (val === undefined || val === null) return false;
    const rx = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), String(options || ''));
    if (Array.isArray(val)) return val.some(v => matchRegex(v, rx));
    return rx.test(String(val));
}

function compareValues(a, b) {
    const na = normalizeForComparison(a);
    const nb = normalizeForComparison(b);
    if (na === nb) return 0;
    if (na === undefined || na === null) return -1;
    if (nb === undefined || nb === null) return 1;
    if (typeof na === 'number' && typeof nb === 'number') return na - nb;
    if (typeof na === 'boolean' && typeof nb === 'boolean') return Number(na) - Number(nb);
    return String(na).localeCompare(String(nb));
}

function matchConditionOnSingle(val, cond) {
    if (cond instanceof RegExp) return matchRegex(val, cond);
    if (cond instanceof ObjectId) return valuesEqual(val, cond.toHexString());
    if (cond instanceof Date) return valuesEqual(val, cond);
    if (!isPlainObject(cond) || !Object.keys(cond).some(k => k.startsWith('$'))) {
        return valuesEqual(val, toPlainId(cond));
    }

    for (const [op, target] of Object.entries(cond)) {
        if (op === '$options') continue;
        switch (op) {
            case '$eq':
                if (!valuesEqual(val, toPlainId(target))) return false;
                break;
            case '$ne':
                if (valuesEqual(val, toPlainId(target))) return false;
                break;
            case '$in': {
                const list = (target || []).map(toPlainId);
                if (!list.some(t => (t instanceof RegExp ? matchRegex(val, t) : valuesEqual(val, t)))) {
                    return false;
                }
                break;
            }
            case '$nin': {
                const list = (target || []).map(toPlainId);
                if (list.some(t => (t instanceof RegExp ? matchRegex(val, t) : valuesEqual(val, t)))) {
                    return false;
                }
                break;
            }
            case '$gt':
                if (val === undefined || val === null || !(normalizeForComparison(val) > normalizeForComparison(target))) return false;
                break;
            case '$gte':
                if (val === undefined || val === null || !(normalizeForComparison(val) >= normalizeForComparison(target))) return false;
                break;
            case '$lt':
                if (val === undefined || val === null || !(normalizeForComparison(val) < normalizeForComparison(target))) return false;
                break;
            case '$lte':
                if (val === undefined || val === null || !(normalizeForComparison(val) <= normalizeForComparison(target))) return false;
                break;
            case '$regex':
                if (!matchRegex(val, target, cond.$options || '')) return false;
                break;
            case '$exists': {
                const exists = val !== undefined;
                if (Boolean(target) !== exists) return false;
                break;
            }
            case '$not':
                if (matchConditionOnSingle(val, target)) return false;
                break;
            case '$size':
                if (!Array.isArray(val) || val.length !== target) return false;
                break;
            case '$all':
                if (!Array.isArray(val)) return false;
                if (!target.every(t => val.some(el => valuesEqual(el, toPlainId(t))))) return false;
                break;
            case '$elemMatch':
                if (!Array.isArray(val)) return false;
                if (!val.some(el => (isPlainObject(target) && Object.keys(target).some(k => !k.startsWith('$'))
                    ? matchesFilter(el, target)
                    : matchConditionOnSingle(el, target)))) return false;
                break;
            default:
                // Unknown operator — don't falsely drop valid rows unless critical
                break;
        }
    }
    return true;
}

function matchCondition(val, cond, wasArrayPath = false) {
    // Special handling for array-level operators
    if (isPlainObject(cond) && Object.keys(cond).some(k => k === '$size' || k === '$all' || k === '$elemMatch')) {
        return matchConditionOnSingle(val, cond);
    }
    if (isPlainObject(cond) && '$exists' in cond && Object.keys(cond).length === 1) {
        const exists = Array.isArray(val) && wasArrayPath ? val.length > 0 : val !== undefined;
        return Boolean(cond.$exists) === exists;
    }
    if (isPlainObject(cond) && '$nin' in cond) {
        const list = (cond.$nin || []).map(toPlainId);
        if (Array.isArray(val)) {
            if (val.some(el => list.some(t => valuesEqual(el, t)))) return false;
            const rest = { ...cond };
            delete rest.$nin;
            if (!Object.keys(rest).length) return true;
            return matchCondition(val, rest, wasArrayPath);
        }
    }
    if (isPlainObject(cond) && '$ne' in cond && Array.isArray(val)) {
        if (val.some(el => valuesEqual(el, toPlainId(cond.$ne)))) return false;
        const rest = { ...cond };
        delete rest.$ne;
        if (!Object.keys(rest).length) return true;
        return matchCondition(val, rest, wasArrayPath);
    }
    if (Array.isArray(val)) {
        // Direct match against array itself first (e.g. comparing whole array or empty array)
        if (Array.isArray(cond) && valuesEqual(val, cond)) return true;
        if (val.some(el => matchConditionOnSingle(el, cond))) return true;
        // For $ne / $nin on empty array, wait — handled above
        if (cond === null || (isPlainObject(cond) && cond.$eq === null)) return false;
        return false;
    }
    return matchConditionOnSingle(val, cond);
}

function evalExpr(expr, doc, vars = {}) {
    if (expr === null || expr === undefined) return expr;
    if (typeof expr === 'string') {
        if (expr === '$$NOW') return new Date();
        if (expr.startsWith('$$')) {
            const rest = expr.slice(2);
            const dot = rest.indexOf('.');
            if (dot === -1) return vars[rest];
            return getDirectPath(vars[rest.slice(0, dot)], rest.slice(dot + 1));
        }
        if (expr.startsWith('$')) {
            return getAtPath(doc, expr.slice(1));
        }
        return expr;
    }
    if (typeof expr !== 'object' || expr instanceof Date || expr instanceof ObjectId) return expr;
    if (Array.isArray(expr)) return expr.map(e => evalExpr(e, doc, vars));

    const keys = Object.keys(expr);
    if (!keys.length) return {};
    const op = keys[0];
    if (!op.startsWith('$')) {
        const out = {};
        for (const k of keys) out[k] = evalExpr(expr[k], doc, vars);
        return out;
    }
    const arg = expr[op];
    switch (op) {
        case '$literal': return arg;
        case '$eq': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return valuesEqual(a, b);
        }
        case '$ne': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return !valuesEqual(a, b);
        }
        case '$gt': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return a !== null && a !== undefined && b !== null && b !== undefined && normalizeForComparison(a) > normalizeForComparison(b);
        }
        case '$gte': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return a !== null && a !== undefined && b !== null && b !== undefined && normalizeForComparison(a) >= normalizeForComparison(b);
        }
        case '$lt': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return a !== null && a !== undefined && b !== null && b !== undefined && normalizeForComparison(a) < normalizeForComparison(b);
        }
        case '$lte': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return a !== null && a !== undefined && b !== null && b !== undefined && normalizeForComparison(a) <= normalizeForComparison(b);
        }
        case '$and': return (arg || []).every(x => Boolean(evalExpr(x, doc, vars)));
        case '$or': return (arg || []).some(x => Boolean(evalExpr(x, doc, vars)));
        case '$not': {
            const v = Array.isArray(arg) ? arg[0] : arg;
            return !evalExpr(v, doc, vars);
        }
        case '$in': {
            const [needle, haystack] = arg.map(x => evalExpr(x, doc, vars));
            if (!Array.isArray(haystack)) return false;
            return haystack.some(el => valuesEqual(el, needle));
        }
        case '$cond': {
            if (Array.isArray(arg)) {
                return evalExpr(arg[0], doc, vars) ? evalExpr(arg[1], doc, vars) : evalExpr(arg[2], doc, vars);
            }
            return evalExpr(arg.if, doc, vars) ? evalExpr(arg.then, doc, vars) : evalExpr(arg.else, doc, vars);
        }
        case '$ifNull': {
            for (const x of arg) {
                const v = evalExpr(x, doc, vars);
                if (v !== null && v !== undefined) return v;
            }
            return null;
        }
        case '$size': {
            const arr = evalExpr(arg, doc, vars);
            return Array.isArray(arr) ? arr.length : 0;
        }
        case '$filter': {
            const input = evalExpr(arg.input, doc, vars);
            if (!Array.isArray(input)) return [];
            const asName = arg.as || 'this';
            return input.filter(item => Boolean(evalExpr(arg.cond, doc, { ...vars, [asName]: item })));
        }
        case '$map': {
            const input = evalExpr(arg.input, doc, vars);
            if (!Array.isArray(input)) return [];
            const asName = arg.as || 'this';
            return input.map(item => evalExpr(arg.in, doc, { ...vars, [asName]: item }));
        }
        case '$substrCP':
        case '$substr': {
            const [str, start, len] = arg.map(x => evalExpr(x, doc, vars));
            if (str === null || str === undefined) return '';
            const s = str instanceof Date ? str.toISOString() : String(str);
            return s.slice(Number(start) || 0, (Number(start) || 0) + (Number(len) || 0));
        }
        case '$dateFromString': {
            const raw = evalExpr(arg.dateString, doc, vars);
            if (raw === null || raw === undefined || raw === '') return arg.onNull ?? null;
            const d = new Date(raw);
            return Number.isNaN(d.getTime()) ? (arg.onError ?? null) : d;
        }
        case '$dateTrunc': {
            const raw = evalExpr(arg.date, doc, vars);
            if (!raw) return null;
            const d = new Date(raw);
            if (Number.isNaN(d.getTime())) return null;
            const unit = arg.unit || 'day';
            if (unit === 'day') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
            if (unit === 'month') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
            if (unit === 'year') return new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
            return d;
        }
        case '$toString': {
            const v = evalExpr(arg, doc, vars);
            return v === null || v === undefined ? null : String(toPlainId(v));
        }
        case '$add': return arg.reduce((s, x) => s + (Number(evalExpr(x, doc, vars)) || 0), 0);
        case '$subtract': {
            const [a, b] = arg.map(x => evalExpr(x, doc, vars));
            return (Number(a) || 0) - (Number(b) || 0);
        }
        case '$multiply': return arg.reduce((p, x) => p * (Number(evalExpr(x, doc, vars)) || 0), 1);
        case '$sum': {
            const v = evalExpr(arg, doc, vars);
            if (Array.isArray(v)) return v.reduce((s, x) => s + (Number(x) || 0), 0);
            return Number(v) || 0;
        }
        default:
            return evalExpr(arg, doc, vars);
    }
}

function matchesFilter(doc, filter, vars = {}) {
    if (!filter || !Object.keys(filter).length) return true;
    for (const [key, cond] of Object.entries(filter)) {
        if (cond === undefined) continue;
        if (key === '$and') {
            if (!Array.isArray(cond) || !cond.every(sub => matchesFilter(doc, sub, vars))) return false;
        } else if (key === '$or') {
            if (!Array.isArray(cond) || !cond.some(sub => matchesFilter(doc, sub, vars))) return false;
        } else if (key === '$nor') {
            if (Array.isArray(cond) && cond.some(sub => matchesFilter(doc, sub, vars))) return false;
        } else if (key === '$expr') {
            if (!evalExpr(cond, doc, vars)) return false;
        } else {
            // Positional dot lookup (e.g. 'assignedCourses.0' with $exists)
            const parts = key.split('.');
            const hasArrayIndex = parts.some(p => /^\d+$/.test(p));
            const val = hasArrayIndex ? getDirectPath(doc, key) : getAtPath(doc, key);
            const isDottedArray = parts.length > 1 && Array.isArray(doc[parts[0]]);
            if (!matchCondition(val, cond, isDottedArray)) return false;
        }
    }
    return true;
}

// -----------------------------------------------------------------------------
// Field projection (.select)
// -----------------------------------------------------------------------------
function parseSelect(spec) {
    if (!spec) return null;
    const include = new Set();
    const exclude = new Set();
    const forceInclude = new Set();
    let mode = null; // 'include' | 'exclude'

    if (typeof spec === 'string') {
        for (const raw of spec.trim().split(/\s+/)) {
            if (!raw) continue;
            if (raw.startsWith('+')) {
                forceInclude.add(raw.slice(1));
            } else if (raw.startsWith('-')) {
                exclude.add(raw.slice(1));
                if (!mode) mode = 'exclude';
            } else {
                include.add(raw);
                mode = 'include';
            }
        }
    } else if (Array.isArray(spec)) {
        for (const f of spec) {
            if (typeof f !== 'string') continue;
            if (f.startsWith('+')) forceInclude.add(f.slice(1));
            else if (f.startsWith('-')) { exclude.add(f.slice(1)); if (!mode) mode = 'exclude'; }
            else { include.add(f); mode = 'include'; }
        }
    } else if (typeof spec === 'object') {
        for (const [k, v] of Object.entries(spec)) {
            if (v) { include.add(k); mode = 'include'; }
            else { exclude.add(k); if (!mode) mode = 'exclude'; }
        }
    }
    return { include, exclude, forceInclude, mode };
}

function applyProjection(row, selectSpec, hiddenFields) {
    const out = { ...row };
    const parsed = parseSelect(selectSpec);

    if (!parsed) {
        for (const h of hiddenFields) delete out[h];
        return out;
    }

    if (parsed.mode === 'include') {
        const result = {};
        if (!parsed.exclude.has('_id') && '_id' in out) result._id = out._id;
        for (const field of parsed.include) {
            if (field.includes('.')) {
                const v = getDirectPath(out, field);
                if (v !== undefined) setDirectPath(result, field, deepClone(v));
            } else if (field in out) {
                result[field] = out[field];
            }
        }
        for (const field of parsed.forceInclude) {
            if (field in out) result[field] = out[field];
        }
        return result;
    }

    // exclude mode (or only +hidden)
    for (const h of hiddenFields) {
        if (!parsed.forceInclude.has(h)) delete out[h];
    }
    for (const field of parsed.exclude) {
        if (field.includes('.')) deleteDirectPath(out, field);
        else delete out[field];
    }
    return out;
}

// -----------------------------------------------------------------------------
// Sorting
// -----------------------------------------------------------------------------
function parseSort(spec) {
    if (!spec) return [];
    if (typeof spec === 'string') {
        return spec.trim().split(/\s+/).filter(Boolean).map(tok => {
            if (tok.startsWith('-')) return { field: tok.slice(1), dir: -1 };
            return { field: tok.replace(/^\+/, ''), dir: 1 };
        });
    }
    if (typeof spec === 'object') {
        return Object.entries(spec).map(([field, dir]) => ({
            field,
            dir: (dir === -1 || dir === 'desc' || dir === 'descending') ? -1 : 1,
        }));
    }
    return [];
}

function sortRows(rows, spec) {
    const entries = parseSort(spec);
    if (!entries.length) return rows;
    return rows.slice().sort((a, b) => {
        for (const { field, dir } of entries) {
            const c = compareValues(getDirectPath(a, field), getDirectPath(b, field));
            if (c !== 0) return c * dir;
        }
        return 0;
    });
}

// -----------------------------------------------------------------------------
// Schema metadata extraction
// -----------------------------------------------------------------------------
function extractRefMap(definition, prefix = '', refs = {}, hidden = new Set(), defaults = {}) {
    if (!definition || typeof definition !== 'object') return { refs, hidden, defaults };

    for (const [key, raw] of Object.entries(definition)) {
        const full = prefix ? `${prefix}.${key}` : key;
        if (raw === null || raw === undefined) continue;

        if (Array.isArray(raw)) {
            if (raw.length === 1) {
                const item = raw[0];
                if (item && typeof item === 'object' && item.ref) {
                    refs[full] = { model: item.ref, isArray: true };
                } else if (item && item.__isSchema && item.definition) {
                    extractRefMap(item.definition, full, refs, hidden, defaults);
                } else if (isPlainObject(item) && !item.type) {
                    extractRefMap(item, full, refs, hidden, defaults);
                }
            }
            if (!prefix) defaults[key] = () => [];
            continue;
        }

        if (raw.__isSchema && raw.definition) {
            extractRefMap(raw.definition, full, refs, hidden, defaults);
            continue;
        }

        if (isPlainObject(raw)) {
            const isFieldDescriptor = 'type' in raw || 'default' in raw || 'ref' in raw || 'select' in raw || 'enum' in raw || 'required' in raw;
            if (isFieldDescriptor) {
                if (raw.ref) refs[full] = { model: raw.ref, isArray: Array.isArray(raw.type) };
                if (raw.select === false && !prefix) hidden.add(key);
                if ('default' in raw && !prefix) defaults[key] = raw.default;
                if (Array.isArray(raw.type) && raw.type.length === 1 && raw.type[0] && raw.type[0].ref) {
                    refs[full] = { model: raw.type[0].ref, isArray: true };
                }
            } else {
                extractRefMap(raw, full, refs, hidden, defaults);
            }
        } else if (typeof raw === 'function') {
            if (raw === Array && !prefix) defaults[key] = () => [];
        }
    }
    return { refs, hidden, defaults };
}

function hydrateRow(row, colTypes) {
    if (!row) return null;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
        if (k === 'payload' && !colTypes._keepPayload) continue;
        if (v !== null && colTypes[k] === 'date') {
            const d = new Date(v);
            out[k] = Number.isNaN(d.getTime()) ? v : d;
        } else {
            out[k] = v;
        }
    }
    return out;
}

function prepareWriteRow(obj, colTypes) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (!(k in colTypes)) continue;
        if (v === undefined) continue;
        if (v === null) {
            out[k] = null;
        } else if (colTypes[k] === 'date') {
            const d = v instanceof Date ? v : new Date(v);
            out[k] = Number.isNaN(d.getTime()) ? null : d.toISOString();
        } else if (colTypes[k] === 'number') {
            const n = Number(v);
            out[k] = Number.isNaN(n) ? null : n;
        } else if (colTypes[k] === 'bool') {
            out[k] = Boolean(v);
        } else if (colTypes[k] === 'text') {
            out[k] = typeof v === 'object' ? toId(v) : String(v);
        } else if (colTypes[k] === 'jsonb') {
            out[k] = serializeValue(v);
        } else {
            out[k] = serializeValue(v);
        }
    }
    return out;
}

// -----------------------------------------------------------------------------
// Update operator engine ($set, $unset, $inc, $push, $addToSet, $pull, etc.)
// -----------------------------------------------------------------------------
function findMatchedArrayIndex(doc, filter, arrayField) {
    if (!filter) return -1;
    const arr = doc[arrayField];
    if (!Array.isArray(arr)) return -1;
    const subCond = {};
    for (const [k, v] of Object.entries(filter)) {
        if (k.startsWith(arrayField + '.')) {
            subCond[k.slice(arrayField.length + 1)] = v;
        }
    }
    if (!Object.keys(subCond).length) return -1;
    return arr.findIndex(el => matchesFilter(el, subCond));
}

function applyUpdate(doc, update, filter = null, isInsert = false) {
    const next = deepClone(doc);
    if (!update || typeof update !== 'object') return next;

    const hasOps = Object.keys(update).some(k => k.startsWith('$'));
    const ops = hasOps ? update : { $set: update };

    const resolvePositionalPath = (pathStr) => {
        if (!pathStr.includes('.$.') && !pathStr.endsWith('.$')) return pathStr;
        const parts = pathStr.split('.$');
        const arrayField = parts[0];
        const idx = findMatchedArrayIndex(next, filter, arrayField);
        if (idx === -1) return null;
        return `${arrayField}.${idx}${parts[1] || ''}`;
    };

    if (isInsert && ops.$setOnInsert) {
        for (const [k, v] of Object.entries(ops.$setOnInsert)) {
            setDirectPath(next, k, serializeValue(v));
        }
    }

    if (ops.$set) {
        for (const [k, v] of Object.entries(ops.$set)) {
            const rp = resolvePositionalPath(k);
            if (!rp) continue;
            setDirectPath(next, rp, v instanceof Date ? new Date(v.getTime()) : serializeValue(v));
        }
    }

    if (ops.$unset) {
        for (const k of Object.keys(ops.$unset)) {
            const rp = resolvePositionalPath(k);
            if (rp) deleteDirectPath(next, rp);
        }
    }

    if (ops.$inc) {
        for (const [k, delta] of Object.entries(ops.$inc)) {
            const rp = resolvePositionalPath(k);
            if (!rp) continue;
            const cur = Number(getDirectPath(next, rp)) || 0;
            setDirectPath(next, rp, cur + Number(delta));
        }
    }

    if (ops.$currentDate) {
        for (const k of Object.keys(ops.$currentDate)) {
            setDirectPath(next, k, new Date());
        }
    }

    if (ops.$push) {
        for (const [k, val] of Object.entries(ops.$push)) {
            const rp = resolvePositionalPath(k);
            if (!rp) continue;
            let arr = getDirectPath(next, rp);
            if (!Array.isArray(arr)) arr = [];
            if (isPlainObject(val) && '$each' in val) {
                const items = (val.$each || []).map(serializeValue);
                if (typeof val.$position === 'number') {
                    arr.splice(val.$position, 0, ...items);
                } else {
                    arr.push(...items);
                }
                if (typeof val.$slice === 'number') {
                    arr = val.$slice >= 0 ? arr.slice(0, val.$slice) : arr.slice(val.$slice);
                }
            } else {
                arr.push(serializeValue(val));
            }
            setDirectPath(next, rp, arr);
        }
    }

    if (ops.$addToSet) {
        for (const [k, val] of Object.entries(ops.$addToSet)) {
            const rp = resolvePositionalPath(k);
            if (!rp) continue;
            let arr = getDirectPath(next, rp);
            if (!Array.isArray(arr)) arr = [];
            const items = (isPlainObject(val) && '$each' in val) ? val.$each : [val];
            for (const item of items) {
                const sv = serializeValue(item);
                if (!arr.some(existing => valuesEqual(existing, sv))) {
                    arr.push(sv);
                }
            }
            setDirectPath(next, rp, arr);
        }
    }

    if (ops.$pull) {
        for (const [k, cond] of Object.entries(ops.$pull)) {
            const rp = resolvePositionalPath(k);
            if (!rp) continue;
            const arr = getDirectPath(next, rp);
            if (!Array.isArray(arr)) continue;
            const filtered = arr.filter(el => {
                if (isPlainObject(cond) && Object.keys(cond).some(ck => !ck.startsWith('$'))) {
                    return !matchesFilter(el, cond);
                }
                return !matchConditionOnSingle(el, cond);
            });
            setDirectPath(next, rp, filtered);
        }
    }

    if (ops.$pop) {
        for (const [k, dir] of Object.entries(ops.$pop)) {
            const rp = resolvePositionalPath(k);
            if (!rp) continue;
            const arr = getDirectPath(next, rp);
            if (!Array.isArray(arr)) continue;
            if (dir === -1) arr.shift();
            else arr.pop();
            setDirectPath(next, rp, arr);
        }
    }

    return next;
}

// -----------------------------------------------------------------------------
// PostgREST query pushdown helper
// -----------------------------------------------------------------------------
function applyPushdownFilters(qb, filter, colTypes) {
    if (!filter || typeof filter !== 'object') return { qb, fullyPushed: true };
    let fullyPushed = true;

    for (const [key, rawCond] of Object.entries(filter)) {
        if (rawCond === undefined) continue;
        if (key.startsWith('$') || key.includes('.')) {
            fullyPushed = false;
            continue;
        }
        const colType = colTypes[key];
        if (!colType) {
            fullyPushed = false;
            continue;
        }

        const cond = rawCond instanceof ObjectId ? rawCond.toHexString() : rawCond;

        if (cond === null) {
            qb = qb.is(key, null);
        } else if (cond instanceof RegExp) {
            fullyPushed = false;
        } else if (isPlainObject(cond)) {
            for (const [op, val] of Object.entries(cond)) {
                const sv = colType === 'date' && val instanceof Date ? val.toISOString() : toPlainId(val);
                if (colType === 'jsonb') {
                    fullyPushed = false;
                    continue;
                }
                switch (op) {
                    case '$eq':
                        qb = sv === null ? qb.is(key, null) : qb.eq(key, sv);
                        break;
                    case '$ne':
                        if (sv === null) qb = qb.not(key, 'is', null);
                        else {
                            // Postgres != excludes NULLs whereas MongoDB $ne includes NULLs
                            fullyPushed = false;
                        }
                        break;
                    case '$in': {
                        const list = (val || []).map(x => (colType === 'date' && x instanceof Date ? x.toISOString() : toPlainId(x))).filter(x => x !== null && x !== undefined);
                        if (list.length === 0) {
                            fullyPushed = false;
                        } else if (list.some(x => x instanceof RegExp)) {
                            fullyPushed = false;
                        } else if (list.length === (val || []).length && list.length <= 250) {
                            qb = qb.in(key, list);
                        } else {
                            fullyPushed = false;
                        }
                        break;
                    }
                    case '$gt': qb = qb.gt(key, sv); break;
                    case '$gte': qb = qb.gte(key, sv); break;
                    case '$lt': qb = qb.lt(key, sv); break;
                    case '$lte': qb = qb.lte(key, sv); break;
                    default:
                        fullyPushed = false;
                        break;
                }
            }
        } else if (colType === 'jsonb') {
            // Simple scalar equality on a jsonb array column (e.g. Course.find({ teachers: id }))
            if (typeof cond === 'string' || typeof cond === 'number' || typeof cond === 'boolean') {
                qb = qb.contains(key, [cond]);
            } else {
                fullyPushed = false;
            }
        } else {
            const sv = colType === 'date' && cond instanceof Date ? cond.toISOString() : toPlainId(cond);
            qb = qb.eq(key, sv);
        }
    }

    return { qb, fullyPushed };
}

async function fetchMatchingRows(table, colTypes, filter, { sort = null, skip = 0, limit = 0 } = {}) {
    if (!supabase) throw new Error('Supabase client is not configured');

    // Empty $in short-circuit
    if (filter) {
        for (const [k, v] of Object.entries(filter)) {
            if (!k.startsWith('$') && isPlainObject(v) && Array.isArray(v.$in) && v.$in.length === 0) {
                return [];
            }
        }
    }

    const canPushSort = sort && parseSort(sort).every(s => !s.field.includes('.') && colTypes[s.field] && colTypes[s.field] !== 'jsonb');
    const probe = applyPushdownFilters(supabase.from(table).select('*'), filter, colTypes);
    const allPushed = probe.fullyPushed;

    // Fast single-page pushdown path when PostgREST handles filter (+ sort/limit)
    if (allPushed && limit > 0 && (canPushSort || !sort)) {
        let qb = probe.qb;
        if (canPushSort) {
            for (const s of parseSort(sort)) {
                qb = qb.order(s.field, { ascending: s.dir === 1, nullsFirst: s.dir === 1 });
            }
        }
        qb = qb.range(skip, skip + limit - 1);
        const { data, error } = await qb;
        if (error) throw error;
        return (data || []).map(r => hydrateRow(r, colTypes));
    }

    // Paged fetch (handles PostgREST 1000-row cap safely for large tables like attendances)
    const rows = [];
    for (let from = 0; ; from += PAGE_SIZE) {
        let qb = applyPushdownFilters(supabase.from(table).select('*'), filter, colTypes).qb;
        if (allPushed && canPushSort) {
            for (const s of parseSort(sort)) {
                qb = qb.order(s.field, { ascending: s.dir === 1, nullsFirst: s.dir === 1 });
            }
        }
        qb = qb.range(from, from + PAGE_SIZE - 1);
        const { data, error } = await qb;
        if (error) throw error;
        if (!data || data.length === 0) break;
        for (const r of data) rows.push(hydrateRow(r, colTypes));
        if (data.length < PAGE_SIZE) break;
    }

    let result = allPushed ? rows : rows.filter(r => matchesFilter(r, filter));
    if (sort) result = sortRows(result, sort);
    if (skip > 0) result = result.slice(skip);
    if (limit > 0) result = result.slice(0, limit);
    return result;
}

// -----------------------------------------------------------------------------
// Batch Populate Engine
// -----------------------------------------------------------------------------
async function applyPopulates(docs, specs, modelMeta) {
    if (!docs.length || !specs.length) return docs;

    for (const rawSpec of specs) {
        const spec = typeof rawSpec === 'string' ? { path: rawSpec } : rawSpec;
        if (!spec || !spec.path) continue;

        // Handle space-separated multiple paths like .populate('user course')
        if (typeof rawSpec === 'string' && rawSpec.includes(' ')) {
            const subSpecs = rawSpec.split(/\s+/).filter(Boolean).map(p => ({ path: p }));
            await applyPopulates(docs, subSpecs, modelMeta);
            continue;
        }

        const pathStr = spec.path;
        let targetModelName = spec.model;
        if (!targetModelName) {
            const refInfo = modelMeta.refs[pathStr];
            if (refInfo) targetModelName = refInfo.model;
        }
        if (!targetModelName) continue;

        const TargetModel = MODEL_REGISTRY.get(targetModelName);
        if (!TargetModel) continue;

        // Collect all referenced IDs across all docs
        const idSet = new Set();
        const collectIds = (obj, parts) => {
            if (!obj || !parts.length) return;
            const [head, ...rest] = parts;
            const val = obj[head];
            if (val === undefined || val === null) return;
            if (!rest.length) {
                if (Array.isArray(val)) {
                    for (const el of val) {
                        const id = toId(el);
                        if (typeof id === 'string' && id) idSet.add(id);
                    }
                } else {
                    const id = toId(val);
                    if (typeof id === 'string' && id) idSet.add(id);
                }
            } else if (Array.isArray(val)) {
                for (const el of val) collectIds(el, rest);
            } else if (typeof val === 'object') {
                collectIds(val, rest);
            }
        };

        const parts = pathStr.split('.');
        for (const d of docs) collectIds(d, parts);

        const ids = Array.from(idSet);
        const byId = new Map();
        if (ids.length) {
            // Chunk .in() queries to keep URL lengths well below PostgREST limits
            const CHUNK = 200;
            for (let i = 0; i < ids.length; i += CHUNK) {
                const chunk = ids.slice(i, i + CHUNK);
                let q = TargetModel.find({ _id: { $in: chunk } });
                if (spec.select) q = q.select(spec.select);
                if (spec.populate) q = q.populate(spec.populate);
                const fetched = await q.lean();
                for (const item of fetched) {
                    byId.set(String(item._id), item);
                }
            }
        }

        const replaceIds = (obj, pParts) => {
            if (!obj || !pParts.length) return;
            const [head, ...rest] = pParts;
            const val = obj[head];
            if (val === undefined || val === null) return;
            if (!rest.length) {
                if (Array.isArray(val)) {
                    obj[head] = val.map(el => byId.get(String(toId(el))) || null).filter(Boolean);
                } else {
                    obj[head] = byId.get(String(toId(val))) || null;
                }
            } else if (Array.isArray(val)) {
                for (const el of val) replaceIds(el, rest);
            } else if (typeof val === 'object') {
                replaceIds(val, rest);
            }
        };

        for (const d of docs) replaceIds(d, parts);
    }

    return docs;
}

// -----------------------------------------------------------------------------
// Aggregation pipeline engine (covers all stages used by the LMS backend)
// -----------------------------------------------------------------------------
async function runAggregation(model, pipeline) {
    let docs = await fetchMatchingRows(model.tableName, model.colTypes, {});
    const colTypes = model.colTypes;

    for (const stage of (pipeline || [])) {
        if (stage.$match) {
            docs = docs.filter(d => matchesFilter(d, stage.$match));
        } else if (stage.$lookup) {
            const { from, localField, foreignField, as, let: letDefs, pipeline: subPipeline } = stage.$lookup;
            const foreignTable = String(from).toLowerCase();
            const ForeignModel = TABLE_TO_MODEL.get(foreignTable);
            const foreignRows = ForeignModel
                ? await fetchMatchingRows(ForeignModel.tableName, ForeignModel.colTypes, {})
                : await fetchMatchingRows(foreignTable, schemaColumns[foreignTable] || { _id: 'text' }, {});

            for (const doc of docs) {
                if (subPipeline) {
                    const vars = {};
                    if (letDefs) {
                        for (const [vn, ve] of Object.entries(letDefs)) {
                            vars[vn] = evalExpr(ve, doc, {});
                        }
                    }
                    let sub = foreignRows.map(r => deepClone(r));
                    for (const sp of subPipeline) {
                        if (sp.$match) sub = sub.filter(r => matchesFilter(r, sp.$match, vars));
                        else if (sp.$project) sub = sub.map(r => projectAggDoc(r, sp.$project, vars));
                        else if (sp.$sort) sub = sortRows(sub, sp.$sort);
                        else if (sp.$skip) sub = sub.slice(sp.$skip);
                        else if (sp.$limit) sub = sub.slice(0, sp.$limit);
                    }
                    doc[as] = sub;
                } else {
                    const lv = getAtPath(doc, localField);
                    doc[as] = foreignRows.filter(fr => {
                        const fv = getAtPath(fr, foreignField);
                        if (Array.isArray(fv)) return fv.some(el => valuesEqual(el, toPlainId(lv)));
                        if (Array.isArray(lv)) return lv.some(el => valuesEqual(fv, toPlainId(el)));
                        return valuesEqual(fv, toPlainId(lv));
                    }).map(r => deepClone(r));
                }
            }
        } else if (stage.$unwind) {
            const cfg = typeof stage.$unwind === 'string'
                ? { path: stage.$unwind, preserveNullAndEmptyArrays: false }
                : stage.$unwind;
            const field = cfg.path.replace(/^\$/, '');
            const next = [];
            for (const doc of docs) {
                const arr = getDirectPath(doc, field);
                if (Array.isArray(arr) && arr.length > 0) {
                    for (const item of arr) {
                        const clone = deepClone(doc);
                        setDirectPath(clone, field, item);
                        next.push(clone);
                    }
                } else if (cfg.preserveNullAndEmptyArrays) {
                    const clone = deepClone(doc);
                    deleteDirectPath(clone, field);
                    next.push(clone);
                }
            }
            docs = next;
        } else if (stage.$group) {
            const { _id: idExpr, ...accumulators } = stage.$group;
            const groups = new Map();
            for (const doc of docs) {
                const rawKey = evalExpr(idExpr, doc);
                const keyStr = JSON.stringify(rawKey === undefined ? null : rawKey);
                if (!groups.has(keyStr)) {
                    const row = { _id: rawKey === undefined ? null : rawKey };
                    for (const accName of Object.keys(accumulators)) {
                        const spec = accumulators[accName];
                        const op = Object.keys(spec)[0];
                        if (op === '$sum' || op === '$avg') row[accName] = 0;
                        else if (op === '$push' || op === '$addToSet') row[accName] = [];
                        else row[accName] = null;
                    }
                    groups.set(keyStr, { row, count: 0 });
                }
                const g = groups.get(keyStr);
                g.count++;
                for (const [accName, spec] of Object.entries(accumulators)) {
                    const op = Object.keys(spec)[0];
                    const val = evalExpr(spec[op], doc);
                    switch (op) {
                        case '$sum': g.row[accName] += Number(val) || 0; break;
                        case '$avg': g.row[accName] += Number(val) || 0; break;
                        case '$min':
                            if (g.row[accName] === null || compareValues(val, g.row[accName]) < 0) g.row[accName] = val;
                            break;
                        case '$max':
                            if (g.row[accName] === null || compareValues(val, g.row[accName]) > 0) g.row[accName] = val;
                            break;
                        case '$first':
                            if (g.count === 1) g.row[accName] = val;
                            break;
                        case '$last':
                            g.row[accName] = val;
                            break;
                        case '$push':
                            if (val !== undefined) g.row[accName].push(val);
                            break;
                        case '$addToSet':
                            if (val !== undefined && !g.row[accName].some(x => valuesEqual(x, val))) g.row[accName].push(val);
                            break;
                        default: break;
                    }
                }
            }
            const out = [];
            for (const g of groups.values()) {
                for (const [accName, spec] of Object.entries(accumulators)) {
                    if (Object.keys(spec)[0] === '$avg' && g.count > 0) g.row[accName] /= g.count;
                }
                out.push(g.row);
            }
            docs = out;
        } else if (stage.$addFields || stage.$set) {
            const fields = stage.$addFields || stage.$set;
            for (const doc of docs) {
                for (const [k, expr] of Object.entries(fields)) {
                    setDirectPath(doc, k, evalExpr(expr, doc));
                }
            }
        } else if (stage.$project) {
            docs = docs.map(d => projectAggDoc(d, stage.$project));
        } else if (stage.$sort) {
            docs = sortRows(docs, stage.$sort);
        } else if (stage.$skip) {
            docs = docs.slice(stage.$skip);
        } else if (stage.$limit) {
            docs = docs.slice(0, stage.$limit);
        } else if (stage.$count) {
            docs = docs.length > 0 ? [{ [stage.$count]: docs.length }] : [];
        } else if (stage.$replaceRoot) {
            docs = docs.map(d => evalExpr(stage.$replaceRoot.newRoot, d) || {});
        }
    }

    // Preserve Date hydration on top-level fields if missing
    void colTypes;
    return docs;
}

function projectAggDoc(doc, proj, vars = {}) {
    const keys = Object.keys(proj);
    const hasInclude = keys.some(k => k !== '_id' && Boolean(proj[k]));
    const hasExclude = keys.some(k => k !== '_id' && (proj[k] === 0 || proj[k] === false));

    if (!hasInclude && hasExclude) {
        const out = deepClone(doc);
        for (const [k, v] of Object.entries(proj)) {
            if (v === 0 || v === false) deleteDirectPath(out, k);
        }
        return out;
    }

    const out = {};
    if (proj._id !== 0 && proj._id !== false && '_id' in doc) {
        out._id = doc._id;
    }
    for (const [k, v] of Object.entries(proj)) {
        if (k === '_id') {
            if (v === 0 || v === false) delete out._id;
            else if (v !== 1 && v !== true) out._id = evalExpr(v, doc, vars);
            continue;
        }
        if (v === 1 || v === true) {
            const val = getDirectPath(doc, k);
            if (val !== undefined) setDirectPath(out, k, deepClone(val));
        } else if (v === 0 || v === false) {
            continue;
        } else {
            setDirectPath(out, k, evalExpr(v, doc, vars));
        }
    }
    return out;
}

// -----------------------------------------------------------------------------
// Chainable Mongoose-like Query (Thenable)
// -----------------------------------------------------------------------------
class SupabaseQuery {
    constructor(model, mode, filter = {}, extra = {}) {
        this._model = model;
        this._mode = mode; // 'find' | 'findOne' | 'findOneAndUpdate' | 'findOneAndDelete' | 'count'
        this._filter = filter || {};
        this._extra = extra;
        this._select = null;
        this._sort = null;
        this._skip = 0;
        this._limit = 0;
        this._populates = [];
        this._lean = false;
    }

    select(fields) { this._select = fields; return this; }
    sort(spec) { this._sort = spec; return this; }
    skip(n) { this._skip = Math.max(0, Number(n) || 0); return this; }
    limit(n) { this._limit = Math.max(0, Number(n) || 0); return this; }
    lean() { this._lean = true; return this; }
    collation() { return this; }
    session() { return this; }
    hint() { return this; }
    maxTimeMS() { return this; }
    allowDiskUse() { return this; }

    populate(pathOrSpec, select) {
        if (Array.isArray(pathOrSpec)) {
            for (const p of pathOrSpec) this.populate(p);
        } else if (typeof pathOrSpec === 'string') {
            this._populates.push(select ? { path: pathOrSpec, select } : pathOrSpec);
        } else if (pathOrSpec && typeof pathOrSpec === 'object') {
            this._populates.push(pathOrSpec);
        }
        return this;
    }

    async exec() {
        const m = this._model;
        if (this._mode === 'count') {
            return m._countDocuments(this._filter);
        }
        if (this._mode === 'findOneAndUpdate') {
            const raw = await m._findOneAndUpdate(this._filter, this._extra.update, this._extra.options);
            if (!raw) return null;
            await applyPopulates([raw], this._populates, m);
            const projected = applyProjection(raw, this._select, m.hiddenFields);
            return this._lean ? projected : m._wrapDoc(projected, false);
        }
        if (this._mode === 'findOneAndDelete') {
            const raw = await m._findOneAndDelete(this._filter);
            if (!raw) return null;
            const projected = applyProjection(raw, this._select, m.hiddenFields);
            return this._lean ? projected : m._wrapDoc(projected, false);
        }

        const isOne = this._mode === 'findOne';
        const rows = await fetchMatchingRows(m.tableName, m.colTypes, this._filter, {
            sort: this._sort,
            skip: this._skip,
            limit: isOne ? 1 : this._limit,
        });

        await applyPopulates(rows, this._populates, m);
        const projected = rows.map(r => applyProjection(r, this._select, m.hiddenFields));

        if (isOne) {
            if (!projected.length) return null;
            return this._lean ? projected[0] : m._wrapDoc(projected[0], false);
        }
        return this._lean ? projected : projected.map(r => m._wrapDoc(r, false));
    }

    then(resolve, reject) { return this.exec().then(resolve, reject); }
    catch(reject) { return this.exec().catch(reject); }
    finally(cb) { return this.exec().finally(cb); }
}

// -----------------------------------------------------------------------------
// Document & Model factory
// -----------------------------------------------------------------------------
function applySchemaDefaults(data, model, isNew) {
    const out = deepClone(data || {});
    if (isNew && !out._id) out._id = generateId();
    for (const [k, def] of Object.entries(model.defaults)) {
        if (out[k] === undefined) {
            out[k] = typeof def === 'function' ? def.call(out) : deepClone(def);
        }
    }
    if (model.timestamps) {
        const now = new Date();
        if (isNew && out.createdAt === undefined) out.createdAt = now;
        if (out.updatedAt === undefined) out.updatedAt = now;
    }
    return out;
}

function createModel(modelName, schema) {
    const tableName = tableNameFor(modelName);
    const colTypes = schemaColumns[tableName] || { _id: 'text' };
    const { refs, hidden, defaults } = extractRefMap(schema.definition || {});
    const timestamps = Boolean(schema.options?.timestamps);
    const preSaveHooks = (schema._hooks?.preSave) || [];
    const methods = schema.methods || {};
    const statics = schema.statics || {};
    const virtuals = schema.virtuals || {};

    class Document {
        constructor(data = {}, isNew = true) {
            const initialized = isNew ? applySchemaDefaults(data, Model, true) : deepClone(data);
            Object.defineProperty(this, '_isNew', { value: isNew, writable: true, enumerable: false });
            Object.defineProperty(this, '_modified', { value: new Set(isNew ? Object.keys(initialized) : []), writable: false, enumerable: false });
            Object.defineProperty(this, '$__', { value: { modelName }, writable: false, enumerable: false });

            for (const [k, v] of Object.entries(initialized)) {
                this[k] = v;
            }
            if (this._id === undefined) this._id = generateId();

            // Attach custom virtual getters
            for (const [vName, vObj] of Object.entries(virtuals)) {
                if (vObj.getter && !(vName in this)) {
                    Object.defineProperty(this, vName, {
                        get: () => vObj.getter.call(this),
                        enumerable: false,
                        configurable: true,
                    });
                }
            }
            if (!('id' in this)) {
                Object.defineProperty(this, 'id', {
                    get: () => (this._id !== undefined && this._id !== null ? String(this._id) : undefined),
                    enumerable: false,
                    configurable: true,
                });
            }
        }

        get(p) { return getDirectPath(this, p); }
        set(p, v) {
            if (typeof p === 'object' && p !== null) {
                for (const [k, val] of Object.entries(p)) {
                    setDirectPath(this, k, val);
                    this._modified.add(k.split('.')[0]);
                }
            } else {
                setDirectPath(this, p, v);
                this._modified.add(String(p).split('.')[0]);
            }
            return this;
        }
        markModified(p) { this._modified.add(String(p).split('.')[0]); }
        isModified(p) { return p ? this._modified.has(String(p).split('.')[0]) : this._modified.size > 0; }
        equals(other) { return other !== null && other !== undefined && String(toId(this._id)) === String(toId(other)); }

        toObject(opts = {}) {
            const out = {};
            for (const k of Object.keys(this)) {
                out[k] = deepClone(this[k]);
            }
            if (opts.virtuals) {
                for (const [vName, vObj] of Object.entries(virtuals)) {
                    if (vObj.getter) out[vName] = vObj.getter.call(this);
                }
            }
            return out;
        }

        toJSON() {
            return this.toObject({ virtuals: Boolean(schema.options?.toJSON?.virtuals) });
        }

        async populate(pathOrSpec, select) {
            const specs = Array.isArray(pathOrSpec)
                ? pathOrSpec
                : [typeof pathOrSpec === 'string' && select ? { path: pathOrSpec, select } : pathOrSpec];
            await applyPopulates([this], specs, Model);
            return this;
        }

        async save() {
            // Run pre('save') hooks (supporting both sync/async and next callback)
            for (const fn of preSaveHooks) {
                if (fn.length >= 1) {
                    await new Promise((resolve, reject) => {
                        const res = fn.call(this, (err) => (err ? reject(err) : resolve()));
                        if (res && typeof res.then === 'function') res.then(resolve, reject);
                    });
                } else {
                    await fn.call(this);
                }
            }

            if (timestamps) {
                const now = new Date();
                if (this._isNew && !this.createdAt) this.createdAt = now;
                this.updatedAt = now;
            }
            if (!this._id) this._id = generateId();

            const payload = prepareWriteRow(this.toObject(), colTypes);
            const { data, error } = this._isNew
                ? await supabase.from(tableName).insert(payload).select('*').single()
                : await supabase.from(tableName).upsert(payload, { onConflict: '_id' }).select('*').single();

            if (error) throw error;
            const hydrated = hydrateRow(data, colTypes);
            for (const [k, v] of Object.entries(hydrated)) {
                this[k] = v;
            }
            this._isNew = false;
            this._modified.clear();
            return this;
        }

        async deleteOne() {
            const { error } = await supabase.from(tableName).delete().eq('_id', String(toId(this._id)));
            if (error) throw error;
            return { acknowledged: true, deletedCount: 1 };
        }

        async remove() {
            return this.deleteOne();
        }
    }

    // Attach custom instance methods
    for (const [mName, fn] of Object.entries(methods)) {
        Document.prototype[mName] = fn;
    }

    // Model constructor (allows both `new Model(doc)` and static calls)
    function Model(data = {}) {
        return new Document(data, true);
    }
    Model.prototype = Document.prototype;
    Model.modelName = modelName;
    Model.tableName = tableName;
    Model.colTypes = colTypes;
    Model.schema = schema;
    Model.refs = refs;
    Model.hiddenFields = hidden;
    Model.defaults = defaults;
    Model.timestamps = timestamps;

    Model._wrapDoc = (row, isNew = false) => new Document(row, isNew);

    Model.find = (filter = {}, projection = null) => {
        const q = new SupabaseQuery(Model, 'find', filter);
        if (projection) q.select(projection);
        return q;
    };

    Model.findOne = (filter = {}, projection = null) => {
        const q = new SupabaseQuery(Model, 'findOne', filter);
        if (projection) q.select(projection);
        return q;
    };

    Model.findById = (id, projection = null) => {
        if (id === undefined || id === null || id === '') {
            const q = new SupabaseQuery(Model, 'findOne', { _id: '__never__' });
            if (projection) q.select(projection);
            return q;
        }
        return Model.findOne({ _id: String(toId(id)) }, projection);
    };

    Model.create = async (input) => {
        if (Array.isArray(input)) {
            const docs = [];
            for (const item of input) {
                const d = new Document(item, true);
                await d.save();
                docs.push(d);
            }
            return docs;
        }
        const doc = new Document(input, true);
        await doc.save();
        return doc;
    };

    Model.insertMany = async (docs = []) => {
        if (!Array.isArray(docs) || !docs.length) return [];
        const prepared = [];
        for (const item of docs) {
            const d = new Document(item, true);
            for (const fn of preSaveHooks) {
                if (fn.length >= 1) {
                    await new Promise((resolve, reject) => {
                        const res = fn.call(d, (err) => (err ? reject(err) : resolve()));
                        if (res && typeof res.then === 'function') res.then(resolve, reject);
                    });
                } else {
                    await fn.call(d);
                }
            }
            prepared.push(prepareWriteRow(d.toObject(), colTypes));
        }
        const { data, error } = await supabase.from(tableName).insert(prepared).select('*');
        if (error) throw error;
        return (data || []).map(r => new Document(hydrateRow(r, colTypes), false));
    };

    Model._findOneAndUpdate = async (filter, update, options = {}) => {
        const existing = await fetchMatchingRows(tableName, colTypes, filter, { limit: 1 });
        const returnAfter = options.new === true || options.returnDocument === 'after';

        if (!existing.length) {
            if (!options.upsert) return null;
            const base = {};
            for (const [k, v] of Object.entries(filter || {})) {
                if (!k.startsWith('$') && !k.includes('.') && !isPlainObject(v) && !(v instanceof RegExp)) {
                    base[k] = toPlainId(v);
                }
            }
            const withDefaults = applySchemaDefaults(base, Model, true);
            const docData = applyUpdate(withDefaults, update, filter, true);
            if (!docData._id) docData._id = generateId();
            const payload = prepareWriteRow(docData, colTypes);
            const { data, error } = await supabase.from(tableName).upsert(payload, { onConflict: '_id' }).select('*').single();
            if (error) throw error;
            return returnAfter ? hydrateRow(data, colTypes) : null;
        }

        const before = existing[0];
        const next = applyUpdate(before, update, filter, false);
        if (timestamps) next.updatedAt = new Date();
        next._id = before._id;
        const payload = prepareWriteRow(next, colTypes);
        const { data, error } = await supabase
            .from(tableName)
            .update(payload)
            .eq('_id', String(before._id))
            .select('*')
            .single();
        if (error) throw error;
        return returnAfter ? hydrateRow(data, colTypes) : before;
    };

    Model.findOneAndUpdate = (filter, update, options = {}) =>
        new SupabaseQuery(Model, 'findOneAndUpdate', filter, { update, options });

    Model.findByIdAndUpdate = (id, update, options = {}) =>
        Model.findOneAndUpdate({ _id: String(toId(id)) }, update, options);

    Model._findOneAndDelete = async (filter) => {
        const existing = await fetchMatchingRows(tableName, colTypes, filter, { limit: 1 });
        if (!existing.length) return null;
        const target = existing[0];
        const { error } = await supabase.from(tableName).delete().eq('_id', String(target._id));
        if (error) throw error;
        return target;
    };

    Model.findOneAndDelete = (filter) =>
        new SupabaseQuery(Model, 'findOneAndDelete', filter);

    Model.findByIdAndDelete = (id) =>
        Model.findOneAndDelete({ _id: String(toId(id)) });

    Model.findByIdAndRemove = (id) =>
        Model.findOneAndDelete({ _id: String(toId(id)) });

    Model.updateOne = async (filter, update, options = {}) => {
        const existing = await fetchMatchingRows(tableName, colTypes, filter, { limit: 1 });
        if (!existing.length) {
            if (!options.upsert) {
                return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
            }
            const inserted = await Model._findOneAndUpdate(filter, update, { ...options, new: true });
            return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: inserted?._id || null };
        }
        const before = existing[0];
        const next = applyUpdate(before, update, filter, false);
        if (timestamps) next.updatedAt = new Date();
        next._id = before._id;
        const payload = prepareWriteRow(next, colTypes);
        const { error } = await supabase.from(tableName).update(payload).eq('_id', String(before._id));
        if (error) throw error;
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
    };

    Model.updateMany = async (filter, update) => {
        const existing = await fetchMatchingRows(tableName, colTypes, filter);
        if (!existing.length) {
            return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        }
        let modifiedCount = 0;
        const rows = existing.map(before => {
            const next = applyUpdate(before, update, filter, false);
            if (timestamps) next.updatedAt = new Date();
            next._id = before._id;
            return prepareWriteRow(next, colTypes);
        });
        const CHUNK = 200;
        for (let i = 0; i < rows.length; i += CHUNK) {
            const batch = rows.slice(i, i + CHUNK);
            const { error } = await supabase.from(tableName).upsert(batch, { onConflict: '_id' });
            if (error) throw error;
            modifiedCount += batch.length;
        }
        return { acknowledged: true, matchedCount: existing.length, modifiedCount };
    };

    Model.deleteOne = async (filter) => {
        const target = await Model._findOneAndDelete(filter);
        return { acknowledged: true, deletedCount: target ? 1 : 0 };
    };

    Model.deleteMany = async (filter = {}) => {
        const existing = await fetchMatchingRows(tableName, colTypes, filter);
        if (!existing.length) return { acknowledged: true, deletedCount: 0 };
        const ids = existing.map(r => String(r._id));
        const CHUNK = 200;
        for (let i = 0; i < ids.length; i += CHUNK) {
            const { error } = await supabase.from(tableName).delete().in('_id', ids.slice(i, i + CHUNK));
            if (error) throw error;
        }
        return { acknowledged: true, deletedCount: ids.length };
    };

    Model._countDocuments = async (filter = {}) => {
        const probe = applyPushdownFilters(
            supabase.from(tableName).select('_id', { head: true, count: 'exact' }),
            filter,
            colTypes
        );
        if (probe.fullyPushed) {
            const { count, error } = await probe.qb;
            if (error) throw error;
            return count || 0;
        }
        const rows = await fetchMatchingRows(tableName, colTypes, filter);
        return rows.length;
    };

    Model.countDocuments = (filter = {}) => Model._countDocuments(filter);

    Model.estimatedDocumentCount = async () => Model._countDocuments({});

    Model.exists = async (filter = {}) => {
        const rows = await fetchMatchingRows(tableName, colTypes, filter, { limit: 1 });
        return rows.length ? { _id: rows[0]._id } : null;
    };

    Model.distinct = async (field, filter = {}) => {
        const rows = await fetchMatchingRows(tableName, colTypes, filter);
        const out = [];
        for (const row of rows) {
            const v = getAtPath(row, field);
            const items = Array.isArray(v) ? v : [v];
            for (const item of items) {
                if (item === undefined || item === null) continue;
                if (!out.some(existing => valuesEqual(existing, item))) {
                    out.push(item);
                }
            }
        }
        return out;
    };

    Model.aggregate = async (pipeline = []) => runAggregation(Model, pipeline);

    Model.bulkWrite = async (operations = []) => {
        let matchedCount = 0;
        let modifiedCount = 0;
        let insertedCount = 0;
        let deletedCount = 0;
        let upsertedCount = 0;
        for (const op of operations) {
            if (op.insertOne) {
                await Model.create(op.insertOne.document);
                insertedCount++;
            } else if (op.updateOne) {
                const res = await Model.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
                matchedCount += res.matchedCount;
                modifiedCount += res.modifiedCount;
                upsertedCount += res.upsertedCount || 0;
            } else if (op.updateMany) {
                const res = await Model.updateMany(op.updateMany.filter, op.updateMany.update);
                matchedCount += res.matchedCount;
                modifiedCount += res.modifiedCount;
            } else if (op.deleteOne) {
                const res = await Model.deleteOne(op.deleteOne.filter);
                deletedCount += res.deletedCount;
            } else if (op.deleteMany) {
                const res = await Model.deleteMany(op.deleteMany.filter);
                deletedCount += res.deletedCount;
            } else if (op.replaceOne) {
                const res = await Model.updateOne(op.replaceOne.filter, { $set: op.replaceOne.replacement }, { upsert: op.replaceOne.upsert });
                matchedCount += res.matchedCount;
                modifiedCount += res.modifiedCount;
            }
        }
        return { acknowledged: true, matchedCount, modifiedCount, insertedCount, deletedCount, upsertedCount };
    };

    // Attach custom statics
    for (const [sName, fn] of Object.entries(statics)) {
        Model[sName] = fn.bind(Model);
    }

    MODEL_REGISTRY.set(modelName, Model);
    TABLE_TO_MODEL.set(tableName, Model);
    return Model;
}

module.exports = {
    ObjectId,
    createModel,
    MODEL_REGISTRY,
    TABLE_TO_MODEL,
    tableNameFor,
    matchesFilter,
    applyUpdate,
};
