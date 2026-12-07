import fs from "node:fs";
import path from "node:path";
import { BufferJSON, initAuthCreds, proto, useMultiFileAuthState } from "@whiskeysockets/baileys";
import { AUTH_DIR } from "./config.js";
import { getDbInstance } from "./db.js";

/**
 * Baileys Auth State backed by MongoDB when connected (survives Render restarts),
 * falling back seamlessly to multi-file local storage in ./auth_info/<accountId>.
 */
export async function usePersistentAuthState(accountId = "primary") {
  const localDir = path.join(AUTH_DIR, accountId);
  fs.mkdirSync(localDir, { recursive: true });

  const db = getDbInstance();
  if (!db) {
    return useMultiFileAuthState(localDir);
  }

  const col = db.collection("wa_auth");

  const readData = async (keyId) => {
    try {
      const doc = await col.findOne({ _id: `${accountId}:${keyId}` });
      if (!doc?.data) return null;
      return JSON.parse(doc.data, BufferJSON.reviver);
    } catch {
      return null;
    }
  };

  const writeData = async (keyId, data) => {
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    await col.updateOne(
      { _id: `${accountId}:${keyId}` },
      { $set: { _id: `${accountId}:${keyId}`, accountId, data: serialized, updatedAt: new Date() } },
      { upsert: true }
    );
  };

  const removeData = async (keyId) => {
    await col.deleteOne({ _id: `${accountId}:${keyId}` });
  };

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                tasks.push(writeData(key, value));
              } else {
                tasks.push(removeData(key));
              }
            }
          }
          await Promise.all(tasks);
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

