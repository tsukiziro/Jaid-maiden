import fs from "node:fs";
import path from "node:path";
import { BufferJSON, initAuthCreds, proto, useMultiFileAuthState } from "@whiskeysockets/baileys";
import { AUTH_DIR } from "./config.js";
import { getDbInstance } from "./db.js";

/**
 * High-speed Baileys Auth State backed by MongoDB + in-memory cache + bulkWrite
 * (prevents thousands of sequential Atlas round-trips from stalling Baileys).
 * Falls back cleanly to ./auth_info/<accountId> when MongoDB is unavailable.
 */
export async function usePersistentAuthState(accountId = "primary") {
  const localDir = path.join(AUTH_DIR, accountId);
  fs.mkdirSync(localDir, { recursive: true });

  const db = getDbInstance();
  if (!db) {
    return useMultiFileAuthState(localDir);
  }

  const col = db.collection("wa_auth");
  const cache = new Map(); // keyId -> deserialized object | null

  // Preload all existing auth docs for this account in 1 query for instant RAM reads
  try {
    const docs = await col.find({ accountId }).toArray();
    for (const doc of docs) {
      const keyId = doc._id.startsWith(`${accountId}:`)
        ? doc._id.slice(accountId.length + 1)
        : doc._id;
      if (doc.data) {
        cache.set(keyId, JSON.parse(doc.data, BufferJSON.reviver));
      }
    }
    console.log(`[Auth:${accountId}] Preloaded ${cache.size} auth keys from MongoDB.`);
  } catch (err) {
    console.warn(`[Auth:${accountId}] Preload warning:`, err.message);
  }

  const readData = async (keyId) => {
    if (cache.has(keyId)) return cache.get(keyId);
    try {
      const doc = await col.findOne({ _id: `${accountId}:${keyId}` });
      if (!doc?.data) {
        cache.set(keyId, null);
        return null;
      }
      const parsed = JSON.parse(doc.data, BufferJSON.reviver);
      cache.set(keyId, parsed);
      return parsed;
    } catch {
      return null;
    }
  };

  const writeData = async (keyId, data) => {
    cache.set(keyId, data);
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    await col.updateOne(
      { _id: `${accountId}:${keyId}` },
      {
        $set: {
          _id: `${accountId}:${keyId}`,
          accountId,
          data: serialized,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
  };

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          const missing = [];
          for (const id of ids) {
            const key = `${type}-${id}`;
            if (cache.has(key)) {
              let value = cache.get(key);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            } else {
              missing.push(id);
            }
          }
          if (missing.length > 0) {
            await Promise.all(
              missing.map(async (id) => {
                let value = await readData(`${type}-${id}`);
                if (type === "app-state-sync-key" && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                data[id] = value;
              })
            );
          }
          return data;
        },
        set: async (data) => {
          const ops = [];
          const now = new Date();
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const keyId = `${category}-${id}`;
              const fullId = `${accountId}:${keyId}`;
              if (value) {
                cache.set(keyId, value);
                ops.push({
                  updateOne: {
                    filter: { _id: fullId },
                    update: {
                      $set: {
                        _id: fullId,
                        accountId,
                        data: JSON.stringify(value, BufferJSON.replacer),
                        updatedAt: now,
                      },
                    },
                    upsert: true,
                  },
                });
              } else {
                cache.delete(keyId);
                ops.push({
                  deleteOne: { filter: { _id: fullId } },
                });
              }
            }
          }
          if (ops.length > 0) {
            // Chunk bulkWrite into batches of 500 to stay well within Atlas limits
            for (let i = 0; i < ops.length; i += 500) {
              await col.bulkWrite(ops.slice(i, i + 500), { ordered: false }).catch((err) => {
                console.warn(`[Auth:${accountId}] bulkWrite warning:`, err.message);
              });
            }
          }
        },
      },
    },
    saveCreds: async () => {
      await writeData("creds", creds);
    },
  };
}

export async function clearPersistentAuthState(accountId) {
  const localDir = path.join(AUTH_DIR, accountId);
  fs.rmSync(localDir, { recursive: true, force: true });

  const db = getDbInstance();
  if (db) {
    await db.collection("wa_auth").deleteMany({ accountId }).catch(() => {});
  }
}
