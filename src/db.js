import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { MongoClient, ObjectId } from "mongodb";
import {
  ALLOWED_LANGUAGES,
  DATA_DIR,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_LANGUAGE,
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_REPLY_DELAY_SEC,
  MONGO_DB_NAME,
  MONGO_URI,
} from "./config.js";
import { DEFAULT_CHARACTERS, mergeBuiltinCharacters, syncStateBuiltinPresets } from "./characters.js";

const LOCAL_STATE_FILE = path.join(DATA_DIR, "state.json");
const LOCAL_PROMOTED_FILE = path.join(DATA_DIR, "promoted_users.json");
const LOCAL_NOTES_FILE = path.join(DATA_DIR, "notes.json");
const LOCAL_TASKS_FILE = path.join(DATA_DIR, "tasks.json");
const LOCAL_STICKERS_FILE = path.join(DATA_DIR, "stickers.json");

let client = null;
let db = null;
let mongoConnected = false;
let lastMongoError = "";

export function makeDefaultBotState() {
  return {
    globalPaused: false,
    pausedChats: [],
    whitelistedChats: [],
    favUsers: [],
    customPersona: null,
    warnEnabled: true,
    warnMessage: null,
    warnImageUrl: null,
    warnImageBase64: null,
    maxAiReplies: DEFAULT_MESSAGE_LIMIT,
    replyDelayMin: DEFAULT_REPLY_DELAY_SEC,
    replyDelayMax: DEFAULT_REPLY_DELAY_SEC,
    autoAwayEnabled: true,
    selfChatAiEnabled: true,
    idleMinutes: DEFAULT_IDLE_MINUTES,
    defaultLanguage: ALLOWED_LANGUAGES[DEFAULT_LANGUAGE] || "english",
    userLimits: {},
    userTypes: {},
    userLanguages: {},
    afkReason: null,
    activeCharacterId: "yuna",
    characters: DEFAULT_CHARACTERS.map((c) => ({ ...c })),
  };
}

function readJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (err) {
    console.warn(`[DB] Failed reading ${filePath}:`, err.message);
  }
  return structuredClone(fallback);
}

function writeJson(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.warn(`[DB] Failed writing ${filePath}:`, err.message);
  }
}

export async function connectDb() {
  if (db) return db;
  if (!MONGO_URI) {
    lastMongoError = "MONGO_URI is empty";
    console.log("[DB] No MONGO_URI configured — using local JSON persistence in ./data");
    return null;
  }
  try {
    if (MONGO_URI.startsWith("mongodb+srv://")) {
      dns.setServers(["8.8.8.8", "1.1.1.1"]);
    }
    client = new MongoClient(MONGO_URI, {
      maxPoolSize: 8,
      serverSelectionTimeoutMS: 6000,
    });
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    db = client.db(MONGO_DB_NAME);
    mongoConnected = true;
    lastMongoError = "";
    console.log(`[DB] Connected to MongoDB Atlas (${MONGO_DB_NAME})`);
    return db;
  } catch (err) {
    lastMongoError = err.message;
    console.warn(`[DB] MongoDB unavailable (${err.message}) — falling back to local JSON.`);
    console.warn("[DB] Tip: If using MongoDB Atlas, whitelist 0.0.0.0/0 in Atlas -> Network Access and ensure the cluster is not paused.");
    client = null;
    db = null;
    mongoConnected = false;
    return null;
  }
}

export function getDbInstance() {
  return db;
}

export function isMongoConnected() {
  return mongoConnected;
}

export function getLastMongoError() {
  return lastMongoError;
}

export async function closeDb() {
  if (client) {
    await client.close().catch(() => {});
    client = null;
    db = null;
    mongoConnected = false;
  }
}

// ─── Per-Account Bot Config State ────────────────────────────────────────────
export async function loadBotState(accountId = "primary") {
  const defaults = makeDefaultBotState();
  const docId = `config_${accountId}`;
  if (db) {
    try {
      const doc = await db.collection("bot_state").findOne({ _id: docId });
      if (doc) {
        const merged = { ...defaults };
        for (const key of Object.keys(defaults)) {
          if (doc[key] !== undefined) merged[key] = doc[key];
        }
        if (syncStateBuiltinPresets(merged)) {
          await saveBotState(merged, accountId);
        }
        return merged;
      }
    } catch (err) {
      console.warn("[DB] loadBotState error:", err.message);
    }
  }
  const allLocal = readJson(LOCAL_STATE_FILE, {});
  const localMerged = { ...defaults, ...(allLocal[accountId] || {}) };
  syncStateBuiltinPresets(localMerged);
  return localMerged;
}

export async function saveBotState(state, accountId = "primary") {
  const docId = `config_${accountId}`;
  const payload = {
    globalPaused: Boolean(state.globalPaused),
    pausedChats: Array.isArray(state.pausedChats) ? state.pausedChats : [],
    whitelistedChats: Array.isArray(state.whitelistedChats) ? state.whitelistedChats : [],
    favUsers: Array.isArray(state.favUsers) ? state.favUsers : [],
    customPersona: state.customPersona ?? null,
    warnEnabled: state.warnEnabled !== false,
    warnMessage: state.warnMessage ?? null,
    warnImageUrl: state.warnImageUrl ?? null,
    warnImageBase64: state.warnImageBase64 ?? null,
    maxAiReplies: Number(state.maxAiReplies || DEFAULT_MESSAGE_LIMIT),
    replyDelayMin: Number(state.replyDelayMin ?? DEFAULT_REPLY_DELAY_SEC),
    replyDelayMax: Number(state.replyDelayMax ?? DEFAULT_REPLY_DELAY_SEC),
    autoAwayEnabled: state.autoAwayEnabled !== false,
    selfChatAiEnabled: state.selfChatAiEnabled !== false,
    idleMinutes: Number(state.idleMinutes ?? DEFAULT_IDLE_MINUTES),
    defaultLanguage: state.defaultLanguage || ALLOWED_LANGUAGES[DEFAULT_LANGUAGE] || "english",
    userLimits: state.userLimits && typeof state.userLimits === "object" ? state.userLimits : {},
    userTypes: state.userTypes && typeof state.userTypes === "object" ? state.userTypes : {},
    userLanguages:
      state.userLanguages && typeof state.userLanguages === "object" ? state.userLanguages : {},
    afkReason: state.afkReason ?? null,
    activeCharacterId: state.activeCharacterId ?? null,
    characters: mergeBuiltinCharacters(state.characters),
    updatedAt: new Date(),
  };

  const allLocal = readJson(LOCAL_STATE_FILE, {});
  allLocal[accountId] = payload;
  writeJson(LOCAL_STATE_FILE, allLocal);

  if (db) {
    try {
      await db.collection("bot_state").updateOne(
        { _id: docId },
        { $set: payload },
        { upsert: true }
      );
    } catch (err) {
      console.warn("[DB] saveBotState error:", err.message);
    }
  }
}

// ─── Promoted Users Registry (Admin-controlled multi-user access) ────────────
export async function promoteUser(phone, promotedBy = "admin", meta = {}) {
  const cleanPhone = String(phone).replace(/\D/g, "");
  if (!cleanPhone) throw new Error("Invalid phone number");
  const record = {
    _id: cleanPhone,
    phone: cleanPhone,
    promoted: true,
    promotedBy,
    plan: meta.plan || "premium",
    expiresAt: meta.expiresAt || null,
    note: meta.note || "",
    promotedAt: new Date().toISOString(),
  };

  const local = readJson(LOCAL_PROMOTED_FILE, {});
  local[cleanPhone] = record;
  writeJson(LOCAL_PROMOTED_FILE, local);

  if (db) {
    try {
      await db.collection("promoted_users").updateOne(
        { _id: cleanPhone },
        { $set: record },
        { upsert: true }
      );
    } catch (err) {
      console.warn("[DB] promoteUser error:", err.message);
    }
  }
  return record;
}

export async function demoteUser(phone) {
  const cleanPhone = String(phone).replace(/\D/g, "");
  const local = readJson(LOCAL_PROMOTED_FILE, {});
  const existedLocally = Boolean(local[cleanPhone]);
  delete local[cleanPhone];
  writeJson(LOCAL_PROMOTED_FILE, local);

  let existedDb = false;
  if (db) {
    try {
      const res = await db.collection("promoted_users").deleteOne({ _id: cleanPhone });
      existedDb = res.deletedCount > 0;
    } catch (err) {
      console.warn("[DB] demoteUser error:", err.message);
    }
  }
  return existedLocally || existedDb;
}

export async function listPromotedUsers() {
  if (db) {
    try {
      const docs = await db.collection("promoted_users").find({ promoted: true }).toArray();
      return docs;
    } catch (err) {
      console.warn("[DB] listPromotedUsers error:", err.message);
    }
  }
  const local = readJson(LOCAL_PROMOTED_FILE, {});
  return Object.values(local).filter((u) => u.promoted);
}

// ─── Secretary Notes (per-account) ───────────────────────────────────────────
export async function addNote(title, content, accountId = "primary") {
  const note = {
    accountId,
    title: title.trim(),
    content: content.trim(),
    createdAt: new Date().toISOString(),
  };
  if (db) {
    try {
      const res = await db.collection("notes").insertOne(note);
      return String(res.insertedId);
    } catch (err) {
      console.warn("[DB] addNote error:", err.message);
    }
  }
  const notes = readJson(LOCAL_NOTES_FILE, []);
  const id = String(Date.now());
  notes.unshift({ _id: id, ...note });
  writeJson(LOCAL_NOTES_FILE, notes);
  return id;
}

export async function getNotes(accountId = "primary") {
  if (db) {
    try {
      return await db
        .collection("notes")
        .find({ accountId })
        .sort({ createdAt: -1 })
        .toArray();
    } catch (err) {
      console.warn("[DB] getNotes error:", err.message);
    }
  }
  return readJson(LOCAL_NOTES_FILE, []).filter((n) => (n.accountId || "primary") === accountId);
}

export async function deleteNote(title, accountId = "primary") {
  const cleanTitle = title.trim();
  if (db) {
    try {
      const res = await db.collection("notes").deleteOne({ accountId, title: cleanTitle });
      return res.deletedCount > 0;
    } catch (err) {
      console.warn("[DB] deleteNote error:", err.message);
    }
  }
  const notes = readJson(LOCAL_NOTES_FILE, []);
  const filtered = notes.filter(
    (n) => !((n.accountId || "primary") === accountId && n.title.toLowerCase() === cleanTitle.toLowerCase())
  );
  if (filtered.length !== notes.length) {
    writeJson(LOCAL_NOTES_FILE, filtered);
    return true;
  }
  return false;
}

// ─── Secretary Tasks (per-account) ───────────────────────────────────────────
export async function addTask(taskText, dueTime = "", accountId = "primary") {
  const item = {
    accountId,
    task: taskText.trim(),
    dueTime: dueTime.trim(),
    completed: false,
    createdAt: new Date().toISOString(),
  };
  if (db) {
    try {
      const res = await db.collection("tasks").insertOne(item);
      return String(res.insertedId);
    } catch (err) {
      console.warn("[DB] addTask error:", err.message);
    }
  }
  const tasks = readJson(LOCAL_TASKS_FILE, []);
  const id = String(Date.now()).slice(-6);
  tasks.unshift({ _id: id, ...item });
  writeJson(LOCAL_TASKS_FILE, tasks);
  return id;
}

export async function getPendingTasks(accountId = "primary") {
  if (db) {
    try {
      return await db
        .collection("tasks")
        .find({ accountId, completed: false })
        .sort({ createdAt: -1 })
        .toArray();
    } catch (err) {
      console.warn("[DB] getPendingTasks error:", err.message);
    }
  }
  return readJson(LOCAL_TASKS_FILE, []).filter(
    (t) => (t.accountId || "primary") === accountId && !t.completed
  );
}

export async function completeTask(taskId, accountId = "primary") {
  const cleanId = taskId.trim();
  if (db) {
    try {
      const query = ObjectId.isValid(cleanId)
        ? { _id: new ObjectId(cleanId), accountId }
        : { _id: cleanId, accountId };
      const res = await db.collection("tasks").updateOne(query, { $set: { completed: true } });
      if (res.matchedCount > 0) return true;
    } catch (err) {
      console.warn("[DB] completeTask error:", err.message);
    }
  }
  const tasks = readJson(LOCAL_TASKS_FILE, []);
  let updated = false;
  for (const t of tasks) {
    if ((t.accountId || "primary") === accountId && String(t._id) === cleanId) {
      t.completed = true;
      updated = true;
    }
  }
  if (updated) writeJson(LOCAL_TASKS_FILE, tasks);
  return updated;
}

// ─── Stickers (per-account Base64 .webp) ─────────────────────────────────────
export async function saveStickerRecord(tag, base64Data, accountId = "primary") {
  const cleanTag = tag.trim().toLowerCase();
  const docId = `${accountId}:${cleanTag}`;
  const payload = {
    _id: docId,
    accountId,
    tag: cleanTag,
    data: base64Data,
    updatedAt: new Date().toISOString(),
  };
  if (db) {
    try {
      await db.collection("stickers").updateOne({ _id: docId }, { $set: payload }, { upsert: true });
    } catch (err) {
      console.warn("[DB] saveStickerRecord error:", err.message);
    }
  }
  const local = readJson(LOCAL_STICKERS_FILE, {});
  local[docId] = base64Data;
  writeJson(LOCAL_STICKERS_FILE, local);
}

export async function getStickerBuffer(tag, accountId = "primary") {
  const cleanTag = tag.trim().toLowerCase();
  const docId = `${accountId}:${cleanTag}`;
  if (db) {
    try {
      const doc = await db.collection("stickers").findOne({ _id: docId });
      if (doc?.data) return Buffer.from(doc.data, "base64");
    } catch (err) {
      console.warn("[DB] getStickerBuffer error:", err.message);
    }
  }
  const local = readJson(LOCAL_STICKERS_FILE, {});
  if (local[docId]) return Buffer.from(local[docId], "base64");
  return null;
}

export async function listStickerTags(accountId = "primary") {
  if (db) {
    try {
      const docs = await db
        .collection("stickers")
        .find({ accountId }, { projection: { tag: 1 } })
        .toArray();
      return docs.map((d) => d.tag);
    } catch (err) {
      console.warn("[DB] listStickerTags error:", err.message);
    }
  }
  const local = readJson(LOCAL_STICKERS_FILE, {});
  const prefix = `${accountId}:`;
  return Object.keys(local)
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length));
}

export async function deleteStickerRecord(tag, accountId = "primary") {
  const cleanTag = tag.trim().toLowerCase();
  const docId = `${accountId}:${cleanTag}`;
  let deleted = false;
  if (db) {
    try {
      const res = await db.collection("stickers").deleteOne({ _id: docId });
      deleted = res.deletedCount > 0;
    } catch (err) {
      console.warn("[DB] deleteStickerRecord error:", err.message);
    }
  }
  const local = readJson(LOCAL_STICKERS_FILE, {});
  if (local[docId]) {
    delete local[docId];
    writeJson(LOCAL_STICKERS_FILE, local);
    deleted = true;
  }
  return deleted;
}
