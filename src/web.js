import http from "node:http";
import QRCode from "qrcode";
import {
  getActivityDigest,
  getCachedContactName,
  getCachedPnForLid,
  rememberLidPn,
} from "./activityTracker.js";
import { isAuthConfigured, signJwt, verifyAdminCredentials, verifyJwt } from "./auth.js";
import { mergeBuiltinCharacters } from "./characters.js";
import {
  ALLOWED_LANGUAGES,
  BOT_NAME,
  CORS_ORIGIN,
  MAX_PROMOTED_ACCOUNTS,
  PORT,
} from "./config.js";
import {
  addNote,
  addTask,
  completeTask,
  deleteNote,
  getLastMongoError,
  getNotes,
  getPendingTasks,
  isMongoConnected,
  listPromotedUsers,
  listStickerTags,
  loadBotState,
  saveBotState,
} from "./db.js";
import { normalizeUserKey } from "./dmGuard.js";

// Per-account web state: accountId -> { status, user, qrDataUrl, qrBuffer, pairingCode, lastEventAt, lastError }
const accountsWeb = new Map();
const recentLogs = [];
let activePort = PORT;
const startedAt = Date.now();
let accountManagerRef = null;

export function setWebAccountManager(manager) {
  accountManagerRef = manager;
}

export function pushWebLog(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  recentLogs.push(line);
  if (recentLogs.length > 120) recentLogs.shift();
}

function ensureEntry(accountId) {
  if (!accountsWeb.has(accountId)) {
    accountsWeb.set(accountId, {
      status: "initializing",
      user: null,
      qrDataUrl: null,
      qrBuffer: null,
      pairingCode: null,
      lastEventAt: null,
      lastError: null,
    });
  }
  return accountsWeb.get(accountId);
}

export function setWebQr(accountId, qrString) {
  const entry = ensureEntry(accountId);
  if (!qrString) {
    entry.qrDataUrl = null;
    entry.qrBuffer = null;
    return;
  }
  entry.status = "awaiting_qr";
  entry.lastEventAt = new Date().toISOString();
  QRCode.toDataURL(qrString, { margin: 2, scale: 8 })
    .then((url) => {
      entry.qrDataUrl = url;
    })
    .catch(() => {});
  QRCode.toBuffer(qrString, { margin: 2, scale: 8 })
    .then((buf) => {
      entry.qrBuffer = buf;
    })
    .catch(() => {});
}

export function setWebPairingCode(accountId, code) {
  const entry = ensureEntry(accountId);
  entry.pairingCode = code || null;
}

export function setWebConnectionState(accountId, status, user = null, lastError = null) {
  const entry = ensureEntry(accountId);
  entry.status = status;
  entry.lastEventAt = new Date().toISOString();
  if (user) entry.user = user;
  if (lastError !== null) entry.lastError = lastError;
  if (status === "connected") {
    entry.qrDataUrl = null;
    entry.qrBuffer = null;
    entry.pairingCode = null;
    entry.lastError = null;
  }
}

export function touchWebActivity(accountId) {
  const entry = ensureEntry(accountId);
  entry.lastEventAt = new Date().toISOString();
}

export function removeWebAccount(accountId) {
  accountsWeb.delete(accountId);
}

export function getWebAccountStatus(accountId) {
  return ensureEntry(accountId);
}

export function getWebPort() {
  return activePort;
}

export function getPublicBaseUrl() {
  const envUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "")
    .trim()
    .replace(/\/+$/, "");
  return envUrl || `http://localhost:${activePort}`;
}

export async function waitForAccountAuth(accountId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entry = ensureEntry(accountId);
    if (entry.status === "connected" || entry.pairingCode || entry.qrBuffer) {
      return entry;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return ensureEntry(accountId);
}

function getCorsOrigin(reqOrigin) {
  if (!CORS_ORIGIN || CORS_ORIGIN === "*") return "*";
  const allowed = CORS_ORIGIN.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (reqOrigin && allowed.includes(reqOrigin)) return reqOrigin;
  return allowed[0] || "*";
}

function sendJson(req, res, statusCode, data) {
  const origin = getCorsOrigin(req.headers.origin);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function requireAdminAuth(req, res) {
  if (!isAuthConfigured()) {
    sendJson(req, res, 503, {
      error: "ADMIN_PASS is not configured on the server. Set ADMIN_PASS in Render Environment.",
    });
    return null;
  }
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const claims = verifyJwt(token);
  if (!claims) {
    sendJson(req, res, 401, { error: "Unauthorized — invalid or expired token" });
    return null;
  }
  return claims;
}

async function getLiveOrStoredState(accountId) {
  const session = accountManagerRef?.sessions?.get(accountId);
  if (session?.state) {
    return { state: session.state, isLive: true, session };
  }
  const state = await loadBotState(accountId);
  return { state, isLive: false, session: null };
}

async function resolveContactsMeta(state, session, accountId) {
  const sock = session?.sock;
  const resolveLidToPn = async (raw) => {
    const str = String(raw || "").trim();
    if (!str) return "";
    if (str.endsWith("@s.whatsapp.net")) return str;
    const lidCandidate = str.endsWith("@lid") ? str : str.length >= 14 ? `${str}@lid` : "";
    if (!lidCandidate) return "";
    let pn = getCachedPnForLid(lidCandidate);
    if (!pn && sock?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const mapped = await sock.signalRepository.lidMapping.getPNForLID(lidCandidate);
        if (mapped && String(mapped).includes("@s.whatsapp.net")) {
          pn = String(mapped).split(":")[0];
          if (!pn.endsWith("@s.whatsapp.net")) pn = `${pn}@s.whatsapp.net`;
          rememberLidPn(lidCandidate, pn);
        }
      } catch {}
    }
    return pn || "";
  };

  let migrated = false;
  const normalizeList = async (list) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const str = String(item || "").trim();
      if (!str) continue;
      if (str.endsWith("@lid")) {
        const pn = await resolveLidToPn(str);
        if (pn) {
          migrated = true;
          if (!out.includes(pn)) out.push(pn);
          continue;
        }
      }
      if (!out.includes(str)) out.push(str);
    }
    return out;
  };

  state.pausedChats = await normalizeList(state.pausedChats);
  state.whitelistedChats = await normalizeList(state.whitelistedChats);
  if (migrated) {
    await saveBotState(state, accountId);
  }

  const allRaw = [
    ...(state.favUsers || []),
    ...(state.pausedChats || []),
    ...(state.whitelistedChats || []),
    ...Object.keys(state.userTypes || {}),
    ...Object.keys(state.userLimits || {}),
    ...Object.keys(state.userLanguages || {}),
  ];

  const meta = {};
  for (const raw of allRaw) {
    const key = normalizeUserKey(raw);
    if (!key || meta[key]) continue;
    const str = String(raw);
    const isExplicitLid = str.endsWith("@lid");
    let pn = str.endsWith("@s.whatsapp.net") ? str : await resolveLidToPn(str);
    const digits = pn ? normalizeUserKey(pn) : key;
    const name =
      getCachedContactName(pn || str) ||
      getCachedContactName(digits) ||
      getCachedContactName(key) ||
      "";
    const looksLid = (isExplicitLid || key.length >= 14) && !pn;
    meta[key] = {
      key,
      digits,
      phoneLabel: looksLid ? name || "Private WhatsApp ID" : `+${digits}`,
      name,
      isLid: looksLid,
    };
  }
  return meta;
}

function applyStatePatch(state, patch = {}) {
  if (patch.globalPaused !== undefined) state.globalPaused = Boolean(patch.globalPaused);
  if (patch.warnEnabled !== undefined) state.warnEnabled = Boolean(patch.warnEnabled);
  if (patch.autoAwayEnabled !== undefined) state.autoAwayEnabled = Boolean(patch.autoAwayEnabled);
  if (patch.selfChatAiEnabled !== undefined) {
    state.selfChatAiEnabled = Boolean(patch.selfChatAiEnabled);
  }
  if (patch.customPersona !== undefined) {
    state.customPersona = patch.customPersona ? String(patch.customPersona).trim() : null;
  }
  if (patch.warnMessage !== undefined) {
    state.warnMessage = patch.warnMessage ? String(patch.warnMessage).trim() : null;
  }
  if (patch.warnImageUrl !== undefined) {
    state.warnImageUrl = patch.warnImageUrl ? String(patch.warnImageUrl).trim() : null;
    // Keep MongoDB free of base64 image bloat when URL is managed via dashboard
    state.warnImageBase64 = null;
  }
  if (patch.afkReason !== undefined) {
    state.afkReason = patch.afkReason ? String(patch.afkReason).trim() : null;
  }
  if (patch.maxAiReplies !== undefined) {
    const n = Math.min(50, Math.max(1, Number(patch.maxAiReplies) || 10));
    state.maxAiReplies = n;
  }
  if (patch.idleMinutes !== undefined) {
    state.idleMinutes = Math.min(120, Math.max(0, Number(patch.idleMinutes) || 0));
  }
  if (patch.replyDelayMin !== undefined) {
    state.replyDelayMin = Math.min(60, Math.max(0, Number(patch.replyDelayMin) || 0));
  }
  if (patch.replyDelayMax !== undefined) {
    state.replyDelayMax = Math.min(
      60,
      Math.max(Number(state.replyDelayMin || 0), Number(patch.replyDelayMax) || 0)
    );
  }
  if (patch.defaultLanguage !== undefined) {
    const lang = ALLOWED_LANGUAGES[String(patch.defaultLanguage).trim().toLowerCase()];
    if (lang) state.defaultLanguage = lang;
  }
  if (Array.isArray(patch.favUsers)) {
    state.favUsers = [...new Set(patch.favUsers.map((x) => normalizeUserKey(x)).filter(Boolean))];
  }
  if (Array.isArray(patch.pausedChats)) {
    state.pausedChats = [...new Set(patch.pausedChats.map((x) => String(x).trim()).filter(Boolean))];
  }
  if (Array.isArray(patch.whitelistedChats)) {
    state.whitelistedChats = [
      ...new Set(patch.whitelistedChats.map((x) => String(x).trim()).filter(Boolean)),
    ];
  }
  if (patch.userLimits && typeof patch.userLimits === "object") {
    state.userLimits = patch.userLimits;
  }
  if (patch.userTypes && typeof patch.userTypes === "object") {
    state.userTypes = patch.userTypes;
  }
  if (patch.userLanguages && typeof patch.userLanguages === "object") {
    state.userLanguages = patch.userLanguages;
  }
  if (patch.activeCharacterId !== undefined) {
    state.activeCharacterId = patch.activeCharacterId ? String(patch.activeCharacterId) : null;
  }
  if (Array.isArray(patch.characters)) {
    state.characters = mergeBuiltinCharacters(patch.characters);
  }
}

async function handleApiRequest(req, res, reqUrl) {
  if (req.method === "OPTIONS") {
    const origin = getCorsOrigin(req.headers.origin);
    res.writeHead(204, {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      Vary: "Origin",
    });
    res.end();
    return;
  }

  const pathname = reqUrl.pathname;

  if (pathname === "/api/auth/login" && req.method === "POST") {
    if (!isAuthConfigured()) {
      sendJson(req, res, 503, {
        error: "ADMIN_PASS is not set in Render Environment variables.",
      });
      return;
    }
    const body = await readJsonBody(req);
    if (!verifyAdminCredentials(body.username, body.password)) {
      sendJson(req, res, 401, { error: "Invalid Admin ID or Password" });
      return;
    }
    const { token, expiresIn } = signJwt({ service: "whatsapp" });
    sendJson(req, res, 200, {
      ok: true,
      token,
      expiresIn,
      user: body.username,
      service: "whatsapp",
      bot: BOT_NAME,
    });
    return;
  }

  const claims = requireAdminAuth(req, res);
  if (!claims) return;

  if (pathname === "/api/auth/verify" && req.method === "GET") {
    sendJson(req, res, 200, { ok: true, user: claims.sub, service: "whatsapp", bot: BOT_NAME });
    return;
  }

  if (pathname === "/api/status" && req.method === "GET") {
    const mem = process.memoryUsage();
    const promoted = await listPromotedUsers();
    const accounts = [];
    const seenIds = new Set();

    for (const [id, info] of accountsWeb.entries()) {
      seenIds.add(id);
      const sess = accountManagerRef?.sessions?.get(id);
      accounts.push({
        accountId: id,
        status: info.status,
        user: info.user,
        qrDataUrl: info.qrDataUrl,
        pairingCode: info.pairingCode,
        lastEventAt: info.lastEventAt,
        lastError: info.lastError,
        globalPaused: Boolean(sess?.state?.globalPaused),
        afkReason: sess?.state?.afkReason || null,
      });
    }
    for (const u of promoted) {
      if (u.phone && !seenIds.has(u.phone)) {
        accounts.push({
          accountId: u.phone,
          status: "offline",
          user: null,
          qrDataUrl: null,
          pairingCode: null,
          lastEventAt: null,
          lastError: null,
          globalPaused: false,
          afkReason: null,
        });
      }
    }

    sendJson(req, res, 200, {
      ok: true,
      service: "whatsapp",
      bot: BOT_NAME,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      mongoConnected: isMongoConnected(),
      mongoError: getLastMongoError() || null,
      maxPromotedAccounts: MAX_PROMOTED_ACCOUNTS,
      promotedCount: promoted.length,
      memory: {
        rssMb: Math.round(mem.rss / (1024 * 1024)),
        heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
        limitMb: 512,
      },
      accounts,
    });
    return;
  }

  if (pathname === "/api/logs" && req.method === "GET") {
    sendJson(req, res, 200, { ok: true, logs: recentLogs.slice(-100) });
    return;
  }

  if (pathname === "/api/users" && req.method === "GET") {
    const promoted = await listPromotedUsers();
    const users = promoted.map((u) => {
      const web = accountsWeb.get(u.phone);
      return {
        ...u,
        status: web?.status || "offline",
        userName: web?.user || null,
        qrDataUrl: web?.qrDataUrl || null,
        pairingCode: web?.pairingCode || null,
        lastEventAt: web?.lastEventAt || null,
      };
    });
    sendJson(req, res, 200, { ok: true, maxPromotedAccounts: MAX_PROMOTED_ACCOUNTS, users });
    return;
  }

  if (pathname === "/api/users/promote" && req.method === "POST") {
    if (!accountManagerRef) {
      sendJson(req, res, 503, { error: "AccountManager not ready yet" });
      return;
    }
    const body = await readJsonBody(req);
    const cleanPhone = String(body.phone || "").replace(/\D/g, "");
    if (!cleanPhone || cleanPhone.length < 7) {
      sendJson(req, res, 400, { error: "Valid phone number with country code required" });
      return;
    }
    const resPromo = await accountManagerRef.promoteAndStart(cleanPhone, {
      usePairing: Boolean(body.usePairing),
      plan: body.plan || "premium",
      expiresAt: body.expiresAt || null,
      note: body.note || "",
    });
    sendJson(req, res, 200, {
      ok: true,
      phone: cleanPhone,
      status: resPromo.status,
      pairingCode: resPromo.pairingCode,
      qrDataUrl: resPromo.qrDataUrl || accountsWeb.get(cleanPhone)?.qrDataUrl || null,
    });
    return;
  }

  if (pathname === "/api/users/demote" && req.method === "POST") {
    if (!accountManagerRef) {
      sendJson(req, res, 503, { error: "AccountManager not ready yet" });
      return;
    }
    const body = await readJsonBody(req);
    const cleanPhone = String(body.phone || "").replace(/\D/g, "");
    if (!cleanPhone) {
      sendJson(req, res, 400, { error: "phone is required" });
      return;
    }
    const removed = await accountManagerRef.demoteAndStop(cleanPhone);
    sendJson(req, res, 200, { ok: true, phone: cleanPhone, removed });
    return;
  }

  // Account-scoped routes: /api/accounts/:id/...
  const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)(\/.*)?$/);
  if (accMatch) {
    const accountId = decodeURIComponent(accMatch[1]);
    const sub = accMatch[2] || "";

    if (sub === "/state" && req.method === "GET") {
      const { state, isLive, session } = await getLiveOrStoredState(accountId);
      state.characters = mergeBuiltinCharacters(state.characters);
      const contactMeta = await resolveContactsMeta(state, session, accountId);
      const [notes, tasks, stickerTags] = await Promise.all([
        getNotes(accountId),
        getPendingTasks(accountId),
        listStickerTags(accountId),
      ]);
      const digest = getActivityDigest(accountId, "both");
      const web = accountsWeb.get(accountId);
      sendJson(req, res, 200, {
        ok: true,
        accountId,
        isLive,
        connection: web
          ? {
              status: web.status,
              user: web.user,
              qrDataUrl: web.qrDataUrl,
              pairingCode: web.pairingCode,
              lastError: web.lastError,
            }
          : null,
        state: { ...state, warnImageBase64: undefined },
        contactMeta,
        notes,
        tasks,
        stickerTags,
        digest,
      });
      return;
    }

    if (sub === "/state" && (req.method === "PATCH" || req.method === "PUT")) {
      const body = await readJsonBody(req);
      const { state, session } = await getLiveOrStoredState(accountId);
      applyStatePatch(state, body);
      if (body.forceAfk !== undefined && session?.dmGuard) {
        session.dmGuard.forceAfk = Boolean(body.forceAfk);
      }
      await saveBotState(state, accountId);
      sendJson(req, res, 200, {
        ok: true,
        accountId,
        state: { ...state, warnImageBase64: undefined },
      });
      return;
    }

    if (sub === "/contacts" && req.method === "POST") {
      const body = await readJsonBody(req);
      const key = normalizeUserKey(body.contact);
      if (!key) {
        sendJson(req, res, 400, { error: "contact (phone number or JID) is required" });
        return;
      }
      const { state, session } = await getLiveOrStoredState(accountId);
      const jid = key.includes("@") ? key : `${key}@s.whatsapp.net`;

      state.favUsers = Array.isArray(state.favUsers) ? state.favUsers : [];
      state.pausedChats = Array.isArray(state.pausedChats) ? state.pausedChats : [];
      state.whitelistedChats = Array.isArray(state.whitelistedChats) ? state.whitelistedChats : [];
      state.userTypes = state.userTypes || {};
      state.userLimits = state.userLimits || {};
      state.userLanguages = state.userLanguages || {};

      if (body.remove === true) {
        const dropSet = new Set([key, ...(Array.isArray(body.rawKeys) ? body.rawKeys.map(normalizeUserKey) : [])]);
        state.favUsers = state.favUsers.filter((x) => !dropSet.has(normalizeUserKey(x)));
        state.pausedChats = state.pausedChats.filter((x) => !dropSet.has(normalizeUserKey(x)));
        state.whitelistedChats = state.whitelistedChats.filter((x) => !dropSet.has(normalizeUserKey(x)));
        for (const k of dropSet) {
          delete state.userTypes[k];
          delete state.userLimits[k];
          delete state.userLanguages[k];
        }
      } else {
        if (body.isFav !== undefined) {
          state.favUsers = state.favUsers.filter((x) => x !== key);
          if (body.isFav) state.favUsers.push(key);
        }
        if (body.isPaused !== undefined) {
          state.pausedChats = state.pausedChats.filter((x) => normalizeUserKey(x) !== key);
          if (body.isPaused) state.pausedChats.push(jid);
        }
        if (body.isWhitelisted !== undefined) {
          state.whitelistedChats = state.whitelistedChats.filter((x) => normalizeUserKey(x) !== key);
          if (body.isWhitelisted) state.whitelistedChats.push(jid);
        }
        if (body.userType !== undefined) {
          const val = String(body.userType || "").trim();
          if (!val || val.toLowerCase() === "maid" || val.toLowerCase() === "reset") {
            delete state.userTypes[key];
          } else {
            state.userTypes[key] = val;
          }
        }
        if (body.userLimit !== undefined) {
          if (body.userLimit === null || body.userLimit === "" || body.userLimit === "reset") {
            delete state.userLimits[key];
          } else {
            const num = Number(body.userLimit);
            state.userLimits[key] = num === -1 ? -1 : Math.min(50, Math.max(1, num || 10));
          }
        }
        if (body.userLanguage !== undefined) {
          const rawLang = String(body.userLanguage || "").trim().toLowerCase();
          if (!rawLang || rawLang === "default" || rawLang === "reset") {
            delete state.userLanguages[key];
          } else if (ALLOWED_LANGUAGES[rawLang]) {
            state.userLanguages[key] = ALLOWED_LANGUAGES[rawLang];
          }
        }
      }

      await saveBotState(state, accountId);
      const contactMeta = await resolveContactsMeta(state, session, accountId);
      sendJson(req, res, 200, {
        ok: true,
        accountId,
        key,
        contactMeta,
        state: { ...state, warnImageBase64: undefined },
      });
      return;
    }

    if (sub === "/characters" && req.method === "POST") {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      const personality = String(body.personality || "").trim();
      if (!name || !personality) {
        sendJson(req, res, 400, { error: "Character name and personality are required" });
        return;
      }
      const { state } = await getLiveOrStoredState(accountId);
      state.characters = mergeBuiltinCharacters(state.characters);
      const charId =
        String(body.id || "").trim() ||
        `char_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${Date.now().toString(36)}`;
      const idx = state.characters.findIndex((c) => c.id === charId);
      const record = {
        id: charId,
        name,
        title: String(body.title || "Custom Character").trim(),
        tagline: String(body.tagline || "").trim(),
        personality,
        warnMessage: String(body.warnMessage || "").trim(),
        warnImageUrl: String(body.warnImageUrl || "").trim(),
        isBuiltin: idx >= 0 ? Boolean(state.characters[idx].isBuiltin) : false,
        userEdited: true,
        presetVersion: 2,
      };
      if (idx >= 0) {
        state.characters[idx] = record;
      } else {
        state.characters.push(record);
      }
      if (state.activeCharacterId === charId) {
        state.customPersona = record.personality;
        state.warnMessage = record.warnMessage || null;
        if (record.warnImageUrl) {
          state.warnImageUrl = record.warnImageUrl;
          state.warnImageBase64 = null;
        }
      }
      await saveBotState(state, accountId);
      sendJson(req, res, 200, { ok: true, character: record, state: { ...state, warnImageBase64: undefined } });
      return;
    }

    if (sub === "/characters/activate" && req.method === "POST") {
      const body = await readJsonBody(req);
      const charId = String(body.id || "").trim();
      const { state } = await getLiveOrStoredState(accountId);
      state.characters = mergeBuiltinCharacters(state.characters);
      const found = state.characters.find((c) => c.id === charId);
      if (!found) {
        sendJson(req, res, 404, { error: "Character not found" });
        return;
      }
      state.activeCharacterId = found.id;
      state.customPersona = found.personality || null;
      state.warnMessage = found.warnMessage || null;
      state.warnImageUrl = found.warnImageUrl || null;
      state.warnImageBase64 = null;
      await saveBotState(state, accountId);
      sendJson(req, res, 200, { ok: true, activeCharacterId: found.id, state: { ...state, warnImageBase64: undefined } });
      return;
    }

    if (sub === "/characters" && req.method === "DELETE") {
      const body = await readJsonBody(req);
      const charId = String(body.id || "").trim();
      const { state } = await getLiveOrStoredState(accountId);
      state.characters = mergeBuiltinCharacters(state.characters);
      const target = state.characters.find((c) => c.id === charId);
      if (!target) {
        sendJson(req, res, 404, { error: "Character not found" });
        return;
      }
      if (target.isBuiltin) {
        sendJson(req, res, 400, { error: "Built-in characters cannot be deleted (you can edit them)" });
        return;
      }
      state.characters = state.characters.filter((c) => c.id !== charId);
      if (state.activeCharacterId === charId) {
        state.activeCharacterId = "yuna";
      }
      await saveBotState(state, accountId);
      sendJson(req, res, 200, { ok: true, state: { ...state, warnImageBase64: undefined } });
      return;
    }

    if (sub === "/pair" && req.method === "POST") {
      if (!accountManagerRef) {
        sendJson(req, res, 503, { error: "AccountManager not ready yet" });
        return;
      }
      const body = await readJsonBody(req);
      const cleanPhone = String(body.phone || (accountId !== "primary" ? accountId : "")).replace(
        /\D/g,
        ""
      );
      const resPair = await accountManagerRef.restartForPairing(accountId, cleanPhone);
      sendJson(req, res, 200, {
        ok: true,
        accountId,
        status: resPair.status,
        pairingCode: resPair.pairingCode,
        qrDataUrl: resPair.qrDataUrl || accountsWeb.get(accountId)?.qrDataUrl || null,
      });
      return;
    }

    if (sub === "/logout" && req.method === "POST") {
      if (!accountManagerRef) {
        sendJson(req, res, 503, { error: "AccountManager not ready yet" });
        return;
      }
      const resLogout = await accountManagerRef.logoutAndReset(accountId);
      sendJson(req, res, 200, {
        ok: true,
        accountId,
        status: resLogout.status,
        qrDataUrl: resLogout.qrDataUrl || accountsWeb.get(accountId)?.qrDataUrl || null,
      });
      return;
    }

    if (sub === "/notes" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.title || !body.content) {
        sendJson(req, res, 400, { error: "title and content are required" });
        return;
      }
      const id = await addNote(String(body.title), String(body.content), accountId);
      const notes = await getNotes(accountId);
      sendJson(req, res, 200, { ok: true, id, notes });
      return;
    }

    if (sub === "/notes" && req.method === "DELETE") {
      const body = await readJsonBody(req);
      if (!body.title) {
        sendJson(req, res, 400, { error: "title is required" });
        return;
      }
      const deleted = await deleteNote(String(body.title), accountId);
      const notes = await getNotes(accountId);
      sendJson(req, res, 200, { ok: true, deleted, notes });
      return;
    }

    if (sub === "/tasks" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.task) {
        sendJson(req, res, 400, { error: "task is required" });
        return;
      }
      const id = await addTask(String(body.task), String(body.dueTime || ""), accountId);
      const tasks = await getPendingTasks(accountId);
      sendJson(req, res, 200, { ok: true, id, tasks });
      return;
    }

    if (sub === "/tasks/done" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.id) {
        sendJson(req, res, 400, { error: "task id is required" });
        return;
      }
      const completed = await completeTask(String(body.id), accountId);
      const tasks = await getPendingTasks(accountId);
      sendJson(req, res, 200, { ok: true, completed, tasks });
      return;
    }
  }

  sendJson(req, res, 404, { error: "API route not found" });
}

export function startWebServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (reqUrl.pathname.startsWith("/api/")) {
      handleApiRequest(req, res, reqUrl).catch((err) => {
        console.warn("[WebAPI] Error:", err.message);
        if (!res.headersSent) {
          sendJson(req, res, 500, { error: err.message || "Internal server error" });
        }
      });
      return;
    }

    if (reqUrl.pathname === "/health") {
      const summary = {};
      for (const [id, info] of accountsWeb.entries()) {
        summary[id] = {
          status: info.status,
          user: info.user,
          lastEventAt: info.lastEventAt,
          lastError: info.lastError,
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          bot: BOT_NAME,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          accounts: summary,
        })
      );
      return;
    }

    if (reqUrl.pathname === "/logs") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(recentLogs.join("\n") || "No logs yet.");
      return;
    }

    const selectedAccount = reqUrl.searchParams.get("account") || "primary";
    const current = ensureEntry(selectedAccount);

    const accountTabs = [...accountsWeb.entries()]
      .map(([id, info]) => {
        const activeStyle =
          id === selectedAccount
            ? "background:#ec4899;color:#fff;"
            : "background:#334155;color:#e2e8f0;";
        const badge = info.status === "connected" ? "🟢" : info.status === "awaiting_qr" ? "🟡" : "⚪";
        return `<a href="/?account=${encodeURIComponent(id)}" style="text-decoration:none;padding:6px 12px;border-radius:8px;font-size:13px;${activeStyle}">${badge} ${id}</a>`;
      })
      .join(" ");

    let bodyHtml = "";
    if (current.status === "connected") {
      bodyHtml = `<div style="padding:16px;background:#064e3b;border-radius:10px;color:#6ee7b7;">
        ✅ <strong>${selectedAccount}</strong> connected as <strong>${current.user || "Owner"}</strong>
      </div>`;
    } else if (current.pairingCode) {
      bodyHtml = `<p>Enter this Pairing Code in WhatsApp &rarr; <strong>Linked Devices</strong> &rarr; <strong>Link with phone number</strong>:</p>
        <div style="font-size:28px;font-weight:700;letter-spacing:4px;padding:16px;background:#0f172a;border-radius:10px;color:#f472b6;">
          ${current.pairingCode}
        </div>`;
    } else if (current.qrDataUrl) {
      bodyHtml = `<p>Scan QR for account <strong>${selectedAccount}</strong> in WhatsApp &rarr; <strong>Linked Devices</strong>:</p>
        <img src="${current.qrDataUrl}" alt="WhatsApp QR Code" style="border:8px solid #fff;border-radius:12px;max-width:300px;" />
        <p style="color:#94a3b8;font-size:13px;">Page refreshes every 5 seconds.</p>`;
    } else {
      bodyHtml = `<p style="color:#cbd5e1;">Account <strong>${selectedAccount}</strong> status: <strong>${current.status}</strong> — waiting for QR/session...</p>`;
    }

    const autoRefresh = current.status !== "connected" ? `<meta http-equiv="refresh" content="5">` : "";

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${BOT_NAME} — WhatsApp Guard</title>
  ${autoRefresh}
</head>
<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;">
  <div style="text-align:center;max-width:480px;width:100%;padding:28px;background:#1e293b;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,0.4);">
    <h1 style="margin:0 0 14px;">🌸 ${BOT_NAME}</h1>
    <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:20px;">
      ${accountTabs}
    </div>
    ${bodyHtml}
  </div>
</body>
</html>`);
  });

  let currentPort = PORT;
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      currentPort += 1;
      activePort = currentPort;
      console.warn(`[Web] Port ${currentPort - 1} in use, trying ${currentPort}...`);
      setTimeout(() => server.listen(currentPort, "0.0.0.0"), 200);
    } else {
      console.warn("[Web] Server error:", err.message);
    }
  });

  server.listen(currentPort, "0.0.0.0", () => {
    activePort = currentPort;
    console.log(`[Web] Health & QR portal running at http://localhost:${currentPort}`);
  });

  return server;
}
