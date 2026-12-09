import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { openAuthStateStore } from './auth-state-store.js';
import { openAuthDataStore } from './user-data-store.js';

export const useMultiFileAuthState = async (folder) => {
    const [authStateStore, userDataStore] = await Promise.all([
        openAuthStateStore(folder),
        openAuthDataStore(folder),
    ]);
    const creds = authStateStore.getCredentials() || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    if (type === 'bid-mapping') {
                        for (const id of ids) data[id] = userDataStore.getBidMapping(id);
                        return data;
                    }

                    for (const id of ids) {
                        let value = authStateStore.getKey(type, id);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }
                    return data;
                },
                set: async (data) => {
                    const authData = {};
                    for (const [category, entries] of Object.entries(data)) {
                        if (category === 'bid-mapping') {
                            userDataStore.setBidMappingEntries(Object.entries(entries));
                        } else {
                            authData[category] = entries;
                        }
                    }
                    authStateStore.setKeyData(authData);
                },
            },
        },
        saveCreds: async () => authStateStore.saveCredentials(creds),
    };
};
