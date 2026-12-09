import { DatabaseSync } from 'node:sqlite';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BufferJSON } from './generics.js';

const stores = new Map();
const keyDirectories = {
    'app-state-sync-key': 'app-state-sync/key',
    'app-state-sync-version': 'app-state-sync/version',
    'device-list': 'device-list',
    'identity-key': 'identity-key',
    'pre-key': 'pre-key',
    'sender-key-memory': 'sender-key/memory',
    'sender-key': 'sender-key',
    session: 'session',
    tctoken: 'tctoken'
};
const keyTypesByPrefix = Object.keys(keyDirectories)
    .sort((left, right) => right.length - left.length);

const encodeKeyId = (id) => id.replace(/\//g, '__').replace(/:/g, '-');
const serialize = (value) => JSON.stringify(value, BufferJSON.replacer);
const deserialize = (value) => JSON.parse(value, BufferJSON.reviver);

class AuthStateStore {
    constructor(databasePath) {
        this.database = new DatabaseSync(databasePath);
        this.database.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS auth_credentials (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS auth_keys (
                category TEXT NOT NULL,
                key_id TEXT NOT NULL,
                value TEXT NOT NULL,
                PRIMARY KEY (category, key_id)
            );
        `);
    }

    transaction(callback) {
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const result = callback();
            this.database.exec('COMMIT');
            return result;
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    getCredentials() {
        const row = this.database.prepare(
            'SELECT value FROM auth_credentials WHERE singleton = 1',
        ).get();
        return row ? deserialize(row.value) : null;
    }

    saveCredentials(credentials) {
        this.database.prepare(`
            INSERT INTO auth_credentials (singleton, value)
            VALUES (1, ?)
            ON CONFLICT(singleton) DO UPDATE SET value = excluded.value
        `).run(serialize(credentials));
    }

    getKey(category, id) {
        const row = this.database.prepare(`
            SELECT value FROM auth_keys WHERE category = ? AND key_id = ?
        `).get(category, encodeKeyId(id));
        return row ? deserialize(row.value) : null;
    }

    setKeyData(data) {
        this.transaction(() => {
            const write = this.database.prepare(`
                INSERT INTO auth_keys (category, key_id, value)
                VALUES (?, ?, ?)
                ON CONFLICT(category, key_id) DO UPDATE SET value = excluded.value
            `);
            const remove = this.database.prepare(
                'DELETE FROM auth_keys WHERE category = ? AND key_id = ?',
            );
            for (const [category, entries] of Object.entries(data)) {
                for (const [id, value] of Object.entries(entries)) {
                    if (value) {
                        write.run(category, encodeKeyId(id), serialize(value));
                    } else {
                        remove.run(category, encodeKeyId(id));
                    }
                }
            }
        });
    }

    importLegacyCredentials(credentials) {
        this.database.prepare(`
            INSERT OR IGNORE INTO auth_credentials (singleton, value)
            VALUES (1, ?)
        `).run(serialize(credentials));
    }

    importLegacyKeys(entries) {
        this.transaction(() => {
            const insert = this.database.prepare(`
                INSERT OR IGNORE INTO auth_keys (category, key_id, value)
                VALUES (?, ?, ?)
            `);
            for (const { category, keyId, value } of entries) {
                insert.run(category, keyId, serialize(value));
            }
        });
    }

    getUserDataSnapshot() {
        const tableExists = (name) => Boolean(this.database.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name));
        const mappings = tableExists('user_mappings')
            ? this.database.prepare(`
                SELECT jid, lid, username, mapped_at AS mappedAt FROM user_mappings
            `).all()
            : [];
        const memberLabels = tableExists('member_labels')
            ? this.database.prepare(`
                SELECT group_jid AS groupJid, label, observed_at AS observedAt,
                       source, participant_bid AS participantBid
                FROM member_labels
            `).all().map((row) => ({
                groupJid: row.groupJid,
                label: row.label,
                observedAt: row.observedAt,
                source: row.source,
                participantJids: [row.participantBid],
            }))
            : [];
        return { mappings, memberLabels };
    }

    clearUserData() {
        const tableExists = (name) => Boolean(this.database.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name));
        this.transaction(() => {
            if (tableExists('member_labels')) this.database.exec('DROP TABLE member_labels');
            if (tableExists('user_mappings')) this.database.exec('DROP TABLE user_mappings');
            if (tableExists('member_label_participants')) {
                this.database.exec('DROP TABLE member_label_participants');
            }
            if (tableExists('member_label_observations')) {
                this.database.exec('DROP TABLE member_label_observations');
            }
        });
    }

    clearAuthState() {
        this.transaction(() => {
            this.database.exec('DELETE FROM auth_credentials; DELETE FROM auth_keys;');
        });
    }

    close() {
        this.database.close();
    }
}

async function readJsonFile(filePath) {
    return deserialize(await readFile(filePath, 'utf8'));
}

async function migrateLegacyFiles(folder, store) {
    const filesToRemove = [];
    let legacyCredentials;
    try {
        const credentialsPath = join(folder, 'creds.json');
        legacyCredentials = await readJsonFile(credentialsPath);
        filesToRemove.push(credentialsPath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const legacyKeys = [];
    for (const [category, relativeDirectory] of Object.entries(keyDirectories)) {
        const directory = join(folder, relativeDirectory);
        let entries;
        try {
            entries = await readdir(directory, { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            const filePath = join(directory, entry.name);
            legacyKeys.push({
                category,
                keyId: entry.name.slice(0, -'.json'.length),
                value: await readJsonFile(filePath),
            });
            filesToRemove.push(filePath);
        }
    }

    let rootEntries;
    try {
        rootEntries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        rootEntries = [];
    }
    for (const entry of rootEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const keyType = keyTypesByPrefix.find((type) => entry.name.startsWith(`${type}-`));
        if (!keyType) continue;

        const filePath = join(folder, entry.name);
        legacyKeys.push({
            category: keyType,
            keyId: entry.name.slice(keyType.length + 1, -'.json'.length),
            value: await readJsonFile(filePath),
        });
        filesToRemove.push(filePath);
    }

    if (legacyCredentials !== undefined) store.importLegacyCredentials(legacyCredentials);
    if (legacyKeys.length) store.importLegacyKeys(legacyKeys);
    await Promise.all(filesToRemove.map((filePath) => rm(filePath)));
}

export async function openAuthStateStore(folder) {
    const directory = resolve(folder);
    let initialization = stores.get(directory);
    if (!initialization) {
        initialization = (async () => {
            await mkdir(directory, { recursive: true });
            const store = new AuthStateStore(join(directory, 'auth.sqlite'));
            try {
                await migrateLegacyFiles(directory, store);
                return store;
            } catch (error) {
                store.close();
                throw error;
            }
        })();
        stores.set(directory, initialization);
        initialization.catch(() => stores.delete(directory));
    }
    return initialization;
}

export async function closeAuthStateStore(folder) {
    const directory = resolve(folder);
    const initialization = stores.get(directory);
    if (!initialization) return;

    const store = await initialization;
    store.close();
    stores.delete(directory);
}
