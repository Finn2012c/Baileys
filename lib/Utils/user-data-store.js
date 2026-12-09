import { DatabaseSync } from 'node:sqlite';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openAuthStateStore } from './auth-state-store.js';

const stores = new Map();

class AuthUserDataStore {
    constructor(databasePath) {
        this.database = new DatabaseSync(databasePath);
        this.database.exec(`
            PRAGMA foreign_keys = ON;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS user_mappings (
                jid TEXT PRIMARY KEY NOT NULL,
                lid TEXT NOT NULL UNIQUE,
                username TEXT,
                mapped_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS member_labels (
                group_jid TEXT NOT NULL,
                label TEXT NOT NULL,
                observed_at INTEGER NOT NULL,
                source TEXT NOT NULL,
                participant_bid TEXT NOT NULL,
                PRIMARY KEY (group_jid, label, observed_at, participant_bid)
            );
        `);
        this.migrateMemberLabelTables();
        this.database.exec(`
            CREATE INDEX IF NOT EXISTS member_labels_participant_lookup
                ON member_labels (group_jid, participant_bid);
        `);
        this.transaction(() => this.canonicalizeMemberLabelBids());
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

    migrateMemberLabelTables() {
        const tableExists = (name) => Boolean(this.database.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name));
        const hasParticipants = tableExists('member_label_participants');
        const hasObservations = tableExists('member_label_observations');
        if (!hasParticipants && !hasObservations) return;

        const participantColumn = hasParticipants
            ? this.database.prepare('PRAGMA table_info(member_label_participants)')
                .all()
                .map((column) => column.name)
                .find((name) => name === 'participant_bid' || name === 'participant_jid')
            : null;
        if (hasParticipants && !participantColumn) {
            throw new Error('Unbekannte Teilnehmer-Spalte in member_label_participants.');
        }

        this.transaction(() => {
            if (hasParticipants) {
                const observationColumns = hasObservations
                    ? this.database.prepare('PRAGMA table_info(member_label_observations)')
                        .all().map(({ name }) => name)
                    : [];
                const source = observationColumns.includes('source')
                    ? "COALESCE(observation.source, 'unknown')"
                    : "'unknown'";
                const observationJoin = hasObservations
                    ? `LEFT JOIN member_label_observations AS observation
                         ON observation.group_jid = participant.group_jid
                        AND observation.label = participant.label
                        AND observation.observed_at = participant.observed_at`
                    : '';
                this.database.exec(`
                    INSERT OR IGNORE INTO member_labels
                        (group_jid, label, observed_at, source, participant_bid)
                    SELECT participant.group_jid,
                           participant.label,
                           participant.observed_at,
                           ${source},
                           participant.${participantColumn}
                    FROM member_label_participants AS participant
                    ${observationJoin}
                `);
            }
            this.database.exec(`
                DROP TABLE IF EXISTS member_label_participants;
                DROP TABLE IF EXISTS member_label_observations;
                DROP INDEX IF EXISTS member_label_participant_lookup;
            `);
        });
    }

    getBidMapping(id) {
        const separator = id.indexOf(':');
        if (separator < 0) return null;

        const side = id.slice(0, separator);
        const user = id.slice(separator + 1);
        let row;
        if (side === 'jid') {
            row = this.database.prepare('SELECT lid FROM user_mappings WHERE jid = ?').get(user);
            return row?.lid ?? null;
        }
        if (side === 'lid') {
            row = this.database.prepare('SELECT jid FROM user_mappings WHERE lid = ?').get(user);
            return row?.jid ?? null;
        }
        if (side === 'username') {
            row = this.database.prepare('SELECT username FROM user_mappings WHERE jid = ?').get(user);
            return row?.username ?? null;
        }
        return null;
    }

    setBidMappingEntries(entries) {
        const pairs = new Map();
        const usernames = new Map();
        const deletions = [];

        for (const [id, value] of entries) {
            const separator = id.indexOf(':');
            if (separator < 0) continue;

            const side = id.slice(0, separator);
            const user = id.slice(separator + 1);
            if (side === 'username') {
                usernames.set(user, typeof value === 'string' ? value.trim() || null : null);
            } else if (side === 'jid') {
                if (!value) deletions.push({ side, user });
                else pairs.set(user, { jid: user, lid: value });
            } else if (side === 'lid') {
                if (!value) deletions.push({ side, user });
                else pairs.set(value, { jid: value, lid: user });
            }
        }

        this.transaction(() => {
            for (const { side, user } of deletions) {
                this.database.prepare(`DELETE FROM user_mappings WHERE ${side} = ?`).run(user);
            }
            for (const mapping of pairs.values()) {
                this.writeUserMapping(mapping);
            }
            const updateUsername = this.database.prepare(
                'UPDATE user_mappings SET username = ? WHERE jid = ?',
            );
            for (const [jid, username] of usernames) {
                updateUsername.run(username, jid);
            }
        });
    }

    getUserMappingByJid(jid) {
        return this.database.prepare(
            'SELECT jid, lid, username, mapped_at AS mappedAt FROM user_mappings WHERE jid = ?',
        ).get(jid) ?? null;
    }

    getParticipantBid(participantJid) {
        if (typeof participantJid !== 'string') return null;
        if (/^.+jid-.+lid$/.test(participantJid)) return participantJid;

        const separator = participantJid.lastIndexOf('@');
        if (separator < 1) return null;
        const user = participantJid.slice(0, separator).split(':', 1)[0];
        const server = participantJid.slice(separator + 1);
        let mapping;
        if (server === 'lid' || server === 'hosted.lid') {
            mapping = this.database.prepare(
                'SELECT jid, lid FROM user_mappings WHERE lid = ?',
            ).get(user);
        } else if (
            server === 's.whatsapp.net' ||
            server === 'hosted' ||
            server === 'c.us'
        ) {
            mapping = this.database.prepare(
                'SELECT jid, lid FROM user_mappings WHERE jid = ?',
            ).get(user);
        }

        return mapping ? `${mapping.jid}jid-${mapping.lid}lid` : null;
    }

    setMemberLabel(groupJid, participantJids, label, observedAt = Date.now(), source = 'unknown') {
        this.transaction(() => {
            this.writeMemberLabel(groupJid, participantJids, label, observedAt, source);
        });
    }

    getMemberLabel(groupJid, participantJids) {
        const identifiers = [...new Set(
            participantJids
                .filter((jid) => typeof jid === 'string' && jid)
                .flatMap((jid) => [jid, this.getParticipantBid(jid)].filter(Boolean)),
        )];
        if (!groupJid || !identifiers.length) return undefined;

        const placeholders = identifiers.map(() => '?').join(', ');
        const row = this.database.prepare(`
            SELECT label
            FROM member_labels
            WHERE group_jid = ?
              AND participant_bid IN (${placeholders})
            ORDER BY observed_at DESC
            LIMIT 1
        `).get(groupJid, ...identifiers);
        return row?.label;
    }

    importLegacyData(mappings, memberLabels) {
        this.transaction(() => {
            for (const mapping of mappings) this.writeUserMapping(mapping);
            for (const record of memberLabels) {
                this.writeMemberLabel(
                    record.groupJid,
                    record.participantJids,
                    record.label,
                    record.observedAt,
                    record.source,
                );
            }
        });
    }

    close() {
        this.database.close();
    }

    writeUserMapping({ jid, lid, username = null, mappedAt = new Date().toISOString() }) {
        this.database.prepare(
            'DELETE FROM user_mappings WHERE lid = ? AND jid != ?',
        ).run(lid, jid);
        this.database.prepare(`
            INSERT INTO user_mappings (jid, lid, username, mapped_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
                lid = excluded.lid,
                username = COALESCE(excluded.username, user_mappings.username),
                mapped_at = excluded.mapped_at
        `).run(jid, lid, username, mappedAt);
        this.canonicalizeMemberLabelBids(jid, lid);
    }

    canonicalizeMemberLabelBids(jid, lid) {
        const bid = jid && lid ? `${jid}jid-${lid}lid` : null;
        const rows = jid && lid
            ? this.database.prepare(`
                SELECT group_jid AS groupJid, label, observed_at AS observedAt,
                       source, participant_bid AS participantBid
                FROM member_labels
                WHERE participant_bid IN (?, ?, ?, ?, ?)
            `).all(
                `${jid}@s.whatsapp.net`,
                `${jid}@hosted`,
                `${jid}@c.us`,
                `${lid}@lid`,
                `${lid}@hosted.lid`,
            )
            : this.database.prepare(`
                SELECT group_jid AS groupJid, label, observed_at AS observedAt,
                       source, participant_bid AS participantBid
                FROM member_labels
            `).all();
        const insert = this.database.prepare(`
            INSERT OR IGNORE INTO member_labels
                (group_jid, label, observed_at, source, participant_bid)
            VALUES (?, ?, ?, ?, ?)
        `);
        const remove = this.database.prepare(`
            DELETE FROM member_labels
            WHERE group_jid = ? AND label = ? AND observed_at = ? AND participant_bid = ?
        `);

        for (const row of rows) {
            const resolvedBid = bid && this.matchesMapping(row.participantBid, jid, lid)
                ? bid
                : this.getParticipantBid(row.participantBid);
            if (!resolvedBid || resolvedBid === row.participantBid) continue;

            insert.run(row.groupJid, row.label, row.observedAt, row.source, resolvedBid);
            remove.run(row.groupJid, row.label, row.observedAt, row.participantBid);
        }
    }

    matchesMapping(participantJid, jid, lid) {
        const separator = participantJid.lastIndexOf('@');
        if (separator < 1) return false;
        const user = participantJid.slice(0, separator).split(':', 1)[0];
        const server = participantJid.slice(separator + 1);
        return (
            (user === jid && ['s.whatsapp.net', 'hosted', 'c.us'].includes(server)) ||
            (user === lid && ['lid', 'hosted.lid'].includes(server))
        );
    }

    writeMemberLabel(groupJid, participantJids, label, observedAt, source) {
        const participants = [...new Set(
            participantJids
                .filter((jid) => typeof jid === 'string' && jid)
                .map((jid) => this.getParticipantBid(jid) || jid),
        )];
        if (!groupJid || !participants.length) return;

        const cleanLabel = typeof label === 'string' ? label.trim() : '';
        const timestamp = Number.isFinite(observedAt) ? Math.trunc(observedAt) : Date.now();
        const labelSource = typeof source === 'string' && source ? source : 'unknown';
        const deleteParticipant = this.database.prepare(`
            DELETE FROM member_labels
            WHERE group_jid = ? AND participant_bid = ?
        `);
        const insertLabel = this.database.prepare(`
            INSERT OR IGNORE INTO member_labels
                (group_jid, label, observed_at, source, participant_bid)
            VALUES (?, ?, ?, ?, ?)
        `);

        for (const participantBid of participants) {
            deleteParticipant.run(groupJid, participantBid);
            if (cleanLabel) {
                insertLabel.run(groupJid, cleanLabel, timestamp, labelSource, participantBid);
            }
        }
    }
}

function readLegacyUserDatabase(databasePath) {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const tableExists = (name) => Boolean(database.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name));
        const columnsFor = (name) => new Set(
            database.prepare(`PRAGMA table_info(${name})`).all().map(({ name }) => name),
        );
        const mappings = [];
        const memberLabels = [];
        let recognized = false;

        if (tableExists('user_mappings')) {
            recognized = true;
            const columns = columnsFor('user_mappings');
            const username = columns.has('username') ? 'username' : 'NULL';
            const mappedAt = columns.has('mapped_at')
                ? 'mapped_at'
                : columns.has('mappedAt')
                    ? 'mappedAt'
                    : 'NULL';
            mappings.push(...database.prepare(`
                SELECT jid, lid, ${username} AS username, ${mappedAt} AS mappedAt
                FROM user_mappings
            `).all().map((row) => ({
                jid: row.jid,
                lid: row.lid,
                username: row.username ?? null,
                mappedAt: row.mappedAt ?? new Date().toISOString(),
            })));
        }

        if (tableExists('member_labels')) {
            recognized = true;
            const columns = columnsFor('member_labels');
            const participantColumn = columns.has('participant_bid')
                ? 'participant_bid'
                : columns.has('participant_jid')
                    ? 'participant_jid'
                    : null;
            if (!participantColumn) {
                throw new Error(`Unbekannte Teilnehmer-Spalte in ${databasePath}: member_labels`);
            }
            const source = columns.has('source') ? 'source' : "'unknown'";
            memberLabels.push(...database.prepare(`
                SELECT group_jid AS groupJid, label, observed_at AS observedAt,
                       ${source} AS source, ${participantColumn} AS participant
                FROM member_labels
            `).all().map((row) => ({
                groupJid: row.groupJid,
                label: row.label,
                observedAt: row.observedAt,
                source: row.source,
                participantJids: [row.participant],
            })));
        }

        if (tableExists('member_label_participants')) {
            recognized = true;
            const participantColumns = columnsFor('member_label_participants');
            const participantColumn = participantColumns.has('participant_bid')
                ? 'participant_bid'
                : participantColumns.has('participant_jid')
                    ? 'participant_jid'
                    : null;
            if (!participantColumn) {
                throw new Error(
                    `Unbekannte Teilnehmer-Spalte in ${databasePath}: member_label_participants`,
                );
            }
            const hasObservations = tableExists('member_label_observations');
            const observationColumns = hasObservations
                ? columnsFor('member_label_observations')
                : new Set();
            const source = observationColumns.has('source')
                ? "COALESCE(observation.source, 'unknown')"
                : "'unknown'";
            const join = hasObservations
                ? `LEFT JOIN member_label_observations AS observation
                     ON observation.group_jid = participant.group_jid
                    AND observation.label = participant.label
                    AND observation.observed_at = participant.observed_at`
                : '';
            memberLabels.push(...database.prepare(`
                SELECT participant.group_jid AS groupJid,
                       participant.label,
                       participant.observed_at AS observedAt,
                       ${source} AS source,
                       participant.${participantColumn} AS participant
                FROM member_label_participants AS participant
                ${join}
            `).all().map((row) => ({
                groupJid: row.groupJid,
                label: row.label,
                observedAt: row.observedAt,
                source: row.source,
                participantJids: [row.participant],
            })));
        }

        return recognized ? { mappings, memberLabels } : null;
    } finally {
        database.close();
    }
}

async function exists(filePath) {
    try {
        await stat(filePath);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

async function migrateLegacyUserData(folder, userStore, authStore) {
    const userFolder = join(folder, 'users');
    const legacyFiles = [];
    const mappings = [];
    const memberLabels = [];
    const authSnapshot = authStore.getUserDataSnapshot();
    mappings.push(...authSnapshot.mappings);
    memberLabels.push(...authSnapshot.memberLabels);

    for (const directory of [folder, userFolder]) {
        let entries;
        try {
            entries = await readdir(directory, { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }

        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            if (!entry.name.includes('jid-') || !entry.name.endsWith('lid.json')) continue;

            const filePath = join(directory, entry.name);
            const mapping = JSON.parse(await readFile(filePath, 'utf8'));
            if (typeof mapping?.jid !== 'string' || typeof mapping?.lid !== 'string') {
                throw new Error(`Ungültige PN/LID-Zuordnung in ${filePath}`);
            }
            mappings.push({
                jid: mapping.jid,
                lid: mapping.lid,
                username: typeof mapping.username === 'string' ? mapping.username : null,
                mappedAt: typeof mapping.mappedAt === 'string'
                    ? mapping.mappedAt
                    : new Date().toISOString(),
            });
            legacyFiles.push(filePath);
        }
    }

    const memberLabelPath = join(folder, 'member-labels.json');
    try {
        const records = JSON.parse(await readFile(memberLabelPath, 'utf8'));
        if (!Array.isArray(records)) {
            throw new Error(`Ungültiges Memberlabel-Format in ${memberLabelPath}`);
        }
        memberLabels.push(...records.map((record) => {
            const participantJids = Array.isArray(record?.participantJids)
                ? record.participantJids
                : [record?.participantJid];
            if (
                typeof record?.groupJid !== 'string' ||
                typeof record?.label !== 'string' ||
                !participantJids.some((jid) => typeof jid === 'string' && jid)
            ) {
                throw new Error(`Ungültiger Memberlabel-Eintrag in ${memberLabelPath}`);
            }
            return {
                groupJid: record.groupJid,
                participantJids,
                label: record.label,
                observedAt: record.observedAt,
                source: record.source,
            };
        }));
        legacyFiles.push(memberLabelPath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    let legacyDatabasePath;
    const rootDatabasePath = join(folder, 'users.sqlite');
    if (await exists(rootDatabasePath)) {
        const legacyData = readLegacyUserDatabase(rootDatabasePath);
        if (!legacyData) {
            throw new Error(`Keine unterstützten Benutzerdaten-Tabellen in ${rootDatabasePath}`);
        }
        mappings.push(...legacyData.mappings);
        memberLabels.push(...legacyData.memberLabels);
        legacyDatabasePath = rootDatabasePath;
    }

    if (mappings.length || memberLabels.length) {
        userStore.importLegacyData(mappings, memberLabels);
    }

    authStore.clearUserData();
    await Promise.all(legacyFiles.map((filePath) => rm(filePath)));
    if (legacyDatabasePath) {
        await Promise.all(['', '-wal', '-shm'].map((suffix) => (
            rm(`${legacyDatabasePath}${suffix}`, { force: true })
        )));
    }
}

export async function openAuthDataStore(folder) {
    const directory = resolve(folder);
    let initialization = stores.get(directory);
    if (!initialization) {
        initialization = (async () => {
            const userFolder = join(directory, 'users');
            await mkdir(userFolder, { recursive: true });
            const authStore = await openAuthStateStore(directory);
            const userStore = new AuthUserDataStore(join(userFolder, 'users.sqlite'));
            try {
                await migrateLegacyUserData(directory, userStore, authStore);
                return userStore;
            } catch (error) {
                userStore.close();
                throw error;
            }
        })();
        stores.set(directory, initialization);
        initialization.catch(() => stores.delete(directory));
    }
    return initialization;
}

export async function closeAuthDataStore(folder) {
    const directory = resolve(folder);
    const initialization = stores.get(directory);
    if (!initialization) return;

    const store = await initialization;
    store.close();
    stores.delete(directory);
}
