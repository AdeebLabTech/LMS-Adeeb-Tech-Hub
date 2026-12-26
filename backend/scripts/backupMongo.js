/**
 * MongoDB backup -> JSON (EJSON extended JSON, preserves ObjectId/Date types)
 * Usage: node scripts/backupMongo.js [outputDir]
 */
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');
const { EJSON } = require('bson');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) {
    console.error('MONGODB_URI not found in backend/.env');
    process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outRoot = process.argv[2] || path.join(__dirname, '..', 'backups', `mongo-${stamp}`);

const run = async () => {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 20000 });
    await client.connect();
    console.log('Connected to MongoDB Atlas');

    const dbs = await client.db().admin().listDatabases();
    const targets = dbs.databases.filter(d => !['admin', 'local', 'config'].includes(d.name));
    const manifest = { backedUpAt: new Date().toISOString(), databases: [] };

    for (const { name: dbName } of targets) {
        const db = client.db(dbName);
        const collections = await db.listCollections().toArray();
        if (!collections.length) continue;

        const dbDir = path.join(outRoot, dbName);
        fs.mkdirSync(dbDir, { recursive: true });
        const dbEntry = { name: dbName, collections: [] };

        for (const { name: collName } of collections) {
            const coll = db.collection(collName);
            const cursor = coll.find({}, { sort: { _id: 1 } });
            const docs = [];
            for await (const doc of cursor) docs.push(doc);

            const file = path.join(dbDir, `${collName}.json`);
            fs.writeFileSync(file, EJSON.stringify(docs, { canonical: true, relaxed: false }), 'utf8');
            dbEntry.collections.push({ name: collName, count: docs.length, file: path.relative(outRoot, file) });
            console.log(`  ${dbName}.${collName}: ${docs.length} docs`);
        }
        manifest.databases.push(dbEntry);
    }

    fs.writeFileSync(path.join(outRoot, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await client.close();

    const total = manifest.databases.reduce(
        (n, d) => n + d.collections.reduce((m, c) => m + c.count, 0), 0);
    console.log(`\nBackup complete: ${manifest.databases.length} database(s), ${total} document(s)`);
    console.log(`Location: ${outRoot}`);
};

run().catch(err => {
    console.error('Backup failed:', err.message);
    process.exit(1);
});
