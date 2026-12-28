/**
 * Drop-in Mongoose-compatible shim backed by Supabase PostgreSQL.
 *
 * Allows all 30 existing backend models (and route helpers using
 * mongoose.Types.ObjectId) to keep their exact schema definitions, defaults,
 * hooks, methods, statics, and virtuals with a single import swap.
 */
const EventEmitter = require('events');
const { checkSupabaseConnection, isSupabaseConfigured, isValidId } = require('./supabaseClient');
const { ObjectId, createModel, MODEL_REGISTRY } = require('./supabaseModel');

class Schema {
    constructor(definition = {}, options = {}) {
        this.__isSchema = true;
        this.definition = definition;
        this.options = options;
        this.methods = {};
        this.statics = {};
        this.virtuals = {};
        this.indexes = [];
        this._hooks = { preSave: [], postSave: [] };
    }

    index(fields, options) {
        this.indexes.push({ fields, options });
        return this;
    }

    pre(event, fn) {
        if (event === 'save') this._hooks.preSave.push(fn);
        return this;
    }

    post(event, fn) {
        if (event === 'save') this._hooks.postSave.push(fn);
        return this;
    }

    virtual(name) {
        const entry = { getter: null, setter: null };
        this.virtuals[name] = entry;
        return {
            get(fn) { entry.getter = fn; return this; },
            set(fn) { entry.setter = fn; return this; },
        };
    }

    plugin() {
        return this;
    }
}

Schema.Types = {
    ObjectId,
    Mixed: Object,
    String,
    Number,
    Boolean,
    Date,
    Array,
    Map,
    Buffer,
};

const connection = new EventEmitter();
connection.readyState = 0; // 0=disconnected, 1=connected, 2=connecting, 3=disconnecting
connection.close = async () => {
    connection.readyState = 0;
    connection.emit('disconnected');
};

async function connect() {
    if (!isSupabaseConfigured()) {
        connection.readyState = 0;
        const err = new Error('Missing SUPABASE_URL or Supabase API key in backend/.env');
        connection.emit('error', err);
        throw err;
    }
    connection.readyState = 2;
    const status = await checkSupabaseConnection();
    if (!status.ok) {
        connection.readyState = 0;
        const err = new Error(`Supabase connection failed: ${status.error}`);
        connection.emit('error', err);
        throw err;
    }
    const wasDown = connection.readyState !== 1;
    connection.readyState = 1;
    if (wasDown) connection.emit('connected');
    return { connection };
}

async function disconnect() {
    connection.readyState = 0;
    connection.emit('disconnected');
}

const models = {};

function model(name, schema) {
    if (!schema) return models[name] || MODEL_REGISTRY.get(name);
    const created = createModel(name, schema);
    models[name] = created;
    return created;
}

module.exports = {
    Schema,
    model,
    models,
    Types: { ObjectId },
    connection,
    connect,
    disconnect,
    isValidObjectId: isValidId,
    set: () => {},
    plugin: () => {},
};
