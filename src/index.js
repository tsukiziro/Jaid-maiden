import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcodeTerminal from "qrcode-terminal";
import {
  ADMIN_ID,
  BOT_NAME,
  DEFAULT_OWNER_NAME,
  MAX_PROMOTED_ACCOUNTS,
  PAIRING_PHONE,
} from "./config.js";
import {
  closeDb,
  connectDb,
  demoteUser,
  listPromotedUsers,
  loadBotState,
  promoteUser,
} from "./db.js";
import { clearPersistentAuthState, usePersistentAuthState } from "./mongoAuth.js";
import { generateAiReply, transcribeVoiceNote } from "./ai.js";
import { DmGuard, resolveUserContact } from "./dmGuard.js";
import {
  getCachedGroupName,
  recordDmActivity,
  recordGroupActivity,
  rememberContactName,
  rememberGroupName,
  rememberLidPn,
} from "./activityTracker.js";
import { handleOwnerCommand } from "./commands.js";
import {
  getPublicBaseUrl,
  pushWebLog,
  removeWebAccount,
  setWebAccountManager,
  setWebConnectionState,
  setWebPairingCode,
  setWebQr,
  startWebServer,
  touchWebActivity,
  waitForAccountAuth,
} from "./web.js";

const logger = pino({ level: "warn" });

function logInfo(msg) {
  console.log(msg);
  pushWebLog(msg);
}

function logWarn(msg) {
  console.warn(msg);
  pushWebLog(msg);
}

function extractIncomingText(msg) {
  const m = msg.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    ""
  ).trim();
}

function describeMediaMetadata(msg) {
  const m = msg.message;
  if (!m) return "";
  if (m.imageMessage) {
    const cap = m.imageMessage.caption?.trim();
    return cap ? `[Sent a photo with caption: "${cap}"]` : "[Sent a photo]";
  }
  if (m.videoMessage) {
    const cap = m.videoMessage.caption?.trim();
    const kind = m.videoMessage.gifPlayback ? "GIF" : "video";
    const secs = m.videoMessage.seconds ? ` (${m.videoMessage.seconds}s)` : "";
    return cap ? `[Sent a ${kind}${secs}: "${cap}"]` : `[Sent a ${kind}${secs}]`;
  }
  const doc = m.documentMessage || m.documentWithCaptionMessage?.message?.documentMessage;
  if (doc) {
    const fname = doc.fileName || "unknown_file";
    const mime = doc.mimetype || "";
    const isApk = /\.apk$/i.test(fname) || mime.includes("android.package-archive");
    const cap = doc.caption?.trim();
    const kind = isApk ? "an APK app file" : "a file/document";
    return `[Sent ${kind}: "${fname}"${mime ? ` (${mime})` : ""}${cap ? ` — caption: "${cap}"` : ""}]`;
  }
  if (m.stickerMessage) {
    return "[Sent a sticker]";
  }
  if (m.contactMessage || m.contactsArrayMessage) {
    const name = m.contactMessage?.displayName || "a contact";
    return `[Shared contact: ${name}]`;
  }
  if (m.locationMessage || m.liveLocationMessage) {
    return "[Shared a location]";
  }
  return "";
}

function isDirectChat(jid) {
  if (!jid) return false;
  if (jid === "status@broadcast") return false;
  if (jid.endsWith("@g.us")) return false;
  if (jid.endsWith("@broadcast")) return false;
  if (jid.endsWith("@newsletter")) return false;
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
}

function isSelfChatJid(jid, sock, msg = null) {
  if (!jid || !sock?.user) return false;
  const norm = jidNormalizedUser(jid);
  const alt = msg?.key?.remoteJidAlt ? jidNormalizedUser(msg.key.remoteJidAlt) : "";
  const myPhoneJid = sock.user.id ? jidNormalizedUser(sock.user.id) : "";
  const myLid = sock.user.lid ? jidNormalizedUser(sock.user.lid) : "";
  return (
    (myPhoneJid && (norm === myPhoneJid || alt === myPhoneJid)) ||
    (myLid && (norm === myLid || alt === myLid))
  );
}

function getOwnPhone(sock) {
  if (!sock?.user?.id) return "";
  return jidNormalizedUser(sock.user.id).split("@")[0].replace(/\D/g, "");
}

class AccountManager {
  constructor() {
    this.sessions = new Map();
  }

  async startAccount(accountId, { pairingPhone = "" } = {}) {
    if (this.sessions.has(accountId)) {
      return { status: "already_running", pairingCode: null };
    }

    const state = await loadBotState(accountId);
    const dmGuard = new DmGuard(accountId);
    let stopped = false;
    let booting = false;
    let activeSock = null;
    let generatedPairingCode = null;
    let loggedOutCount = 0;

    const record = {
      get sock() {
        return activeSock;
      },
      state,
      dmGuard,
      stop: async () => {
        stopped = true;
        try {
          activeSock?.ev.removeAllListeners();
          activeSock?.end(undefined);
        } catch {}
        this.sessions.delete(accountId);
        removeWebAccount(accountId);
      },
    };
    this.sessions.set(accountId, record);

    const boot = async () => {
      if (stopped || booting) return;
      booting = true;
      try {
        if (activeSock) {
          try {
            activeSock.ev.removeAllListeners();
            activeSock.end(undefined);
          } catch {}
          activeSock = null;
        }

        const { state: authState, saveCreds } = await usePersistentAuthState(accountId);
        const { version } = await fetchLatestBaileysVersion();

        const sock = makeWASocket({
          version,
          auth: authState,
          logger,
          browser: Browsers.ubuntu("Chrome"),
          markOnlineOnConnect: false,
          syncFullHistory: false,
          keepAliveIntervalMs: 25_000,
          connectTimeoutMs: 30_000,
          defaultQueryTimeoutMs: 30_000,
        });
        activeSock = sock;

        const botSentIds = new Set();
        const trackBotId = (id) => {
          if (!id) return;
          botSentIds.add(id);
          if (botSentIds.size > 1000) {
            const first = botSentIds.values().next().value;
            botSentIds.delete(first);
          }
        };

        const sendSafe = async (jid, content, options = {}) => {
          const sent = await sock.sendMessage(jid, content, options);
          trackBotId(sent?.key?.id);
          return sent;
        };

        const notifySelf = async (payload) => {
          const myJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
          if (!myJid) return;
          const content = typeof payload === "string" ? { text: payload } : payload;
          await sendSafe(myJid, content).catch((err) =>
            logWarn(`[NotifySelf:${accountId}] Failed: ${err.message}`)
          );
        };

        if (!authState.creds.registered && pairingPhone) {
          await new Promise((r) => setTimeout(r, 2500));
          try {
            generatedPairingCode = await sock.requestPairingCode(pairingPhone);
            setWebPairingCode(accountId, generatedPairingCode);
            logInfo(`📱 [${accountId}] PAIRING CODE: ${generatedPairingCode}`);
          } catch (err) {
            logWarn(`[Pairing:${accountId}] Failed: ${err.message}`);
          }
        }

        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("contacts.upsert", (contacts) => {
          for (const c of contacts || []) {
            if (c.lid && c.id?.endsWith("@s.whatsapp.net")) rememberLidPn(c.lid, c.id);
            if (c.lid && c.phoneNumber) rememberLidPn(c.lid, `${c.phoneNumber.replace(/\D/g, "")}@s.whatsapp.net`);
            const cName = c.name || c.notify || c.verifiedName;
            if (c.id && cName) rememberContactName(c.id, cName);
            if (c.lid && cName) rememberContactName(c.lid, cName);
          }
        });

        sock.ev.on("contacts.update", (contacts) => {
          for (const c of contacts || []) {
            if (c.lid && c.id?.endsWith("@s.whatsapp.net")) rememberLidPn(c.lid, c.id);
            const cName = c.name || c.notify || c.verifiedName;
            if (c.id && cName) rememberContactName(c.id, cName);
            if (c.lid && cName) rememberContactName(c.lid, cName);
          }
        });

        sock.ev.on("lid-mapping.update", (mappings) => {
          for (const m of Array.isArray(mappings) ? mappings : [mappings]) {
            if (m?.lid && m?.pn) rememberLidPn(m.lid, m.pn);
          }
        });

        sock.ev.on("connection.update", async (update) => {
          const { connection, lastDisconnect, qr } = update;

          if (qr && !pairingPhone) {
            loggedOutCount = 0;
            setWebQr(accountId, qr);
            const portalUrl = `${getPublicBaseUrl()}/?account=${encodeURIComponent(accountId)}`;
            logInfo(`📱 [${accountId}] Scan QR -> ${portalUrl}`);
            if (accountId === "primary") {
              qrcodeTerminal.generate(qr, { small: true });
            }
          }

          if (connection === "open") {
            loggedOutCount = 0;
            const ownerName = sock.user?.name || DEFAULT_OWNER_NAME;
            setWebConnectionState(accountId, "connected", ownerName);
            logInfo(`✅ [${BOT_NAME}:${accountId}] Connected as "${ownerName}" (${sock.user?.id})`);
            const myPhoneJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
            const myLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : "";
            if (myPhoneJid) sock.presenceSubscribe(myPhoneJid).catch(() => {});
            if (myLid) sock.presenceSubscribe(myLid).catch(() => {});
            if (accountId === "primary") {
              logInfo(`💬 Send .help in your WhatsApp Self-Chat ('Message Yourself') anytime!`);
            }
          }

          if (connection === "close") {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errMsg = lastDisconnect?.error?.message || `code:${statusCode ?? "unknown"}`;
            setWebConnectionState(accountId, "disconnected", null, errMsg);
            const shouldReconnect = !stopped && statusCode !== DisconnectReason.loggedOut;
            logWarn(
              `[Connection:${accountId}] Closed (${errMsg}). Reconnecting: ${shouldReconnect}`
            );
            if (shouldReconnect) {
              setTimeout(() => boot(), 3000);
            } else if (statusCode === DisconnectReason.loggedOut) {
              loggedOutCount += 1;
              logWarn(`[Connection:${accountId}] Logged out (401). Clearing auth state...`);
              await clearPersistentAuthState(accountId);
              if (!stopped && loggedOutCount <= 3) {
                logInfo(`[Connection:${accountId}] Starting fresh session for new QR code...`);
                setTimeout(() => boot(), 2000);
              } else {
                logWarn(`[Connection:${accountId}] Stopped after repeated 401 logouts.`);
              }
            }
          }
        });

        sock.ev.on("presence.update", ({ id, presences }) => {
          if (!sock?.user || stopped) return;
          const norm = id ? jidNormalizedUser(id) : "";
          const myPhoneJid = sock.user.id ? jidNormalizedUser(sock.user.id) : "";
          const myLid = sock.user.lid ? jidNormalizedUser(sock.user.lid) : "";
          if (!norm || (norm !== myPhoneJid && norm !== myLid)) return;

          const pInfo = presences?.[id] || presences?.[norm] || Object.values(presences || {})[0];
          const presence = pInfo?.lastKnownPresence;
          if (presence === "available" || presence === "composing" || presence === "recording") {
            dmGuard.setOwnerPresence(true);
          } else if (presence === "unavailable") {
            dmGuard.setOwnerPresence(false);
          }
        });

        sock.ev.on("messages.upsert", async ({ messages, type }) => {
          if (type !== "notify" || stopped) return;

          for (const msg of messages) {
            try {
              if (!msg.message) continue;
              const chatId = msg.key.remoteJid;
              if (botSentIds.has(msg.key.id)) continue;

              // Silently track group messages for Today/Yesterday summaries (NEVER reply in groups/channels!)
              if (chatId?.endsWith("@g.us")) {
                if (msg.key.fromMe) {
                  dmGuard.recordOwnerActivity(true);
                }
                const grpText = extractIncomingText(msg);
                if (grpText) {
                  let gName = getCachedGroupName(chatId);
                  if (!gName) {
                    try {
                      const meta = await sock.groupMetadata(chatId);
                      if (meta?.subject) {
                        gName = meta.subject;
                        rememberGroupName(chatId, gName);
                      }
                    } catch {}
                  }
                  const participant = msg.key.participant || "";
                  const pContact = participant
                    ? await resolveUserContact(sock, msg, participant)
                    : { phoneLabel: "", displayName: "Member" };
                  const sName = msg.key.fromMe
                    ? ownerName
                    : msg.pushName || pContact.displayName || "Member";
                  recordGroupActivity(accountId, {
                    groupJid: chatId,
                    groupName: gName,
                    senderName: sName,
                    phoneLabel: pContact.rawDigits ? `+${pContact.rawDigits}` : "",
                    text: grpText,
                  });
                }
              }

              // Strictly DM-only: ignore groups (@g.us), channels (@newsletter), broadcasts & statuses
              if (!isDirectChat(chatId)) continue;

              touchWebActivity(accountId);
              const ownerName = sock.user?.name || DEFAULT_OWNER_NAME;
              const myPhone = getOwnPhone(sock);
              const isAdmin =
                accountId === "primary" || (ADMIN_ID && myPhone === ADMIN_ID);
              const selfChat = isSelfChatJid(chatId, sock, msg);
              let text = extractIncomingText(msg);

              const audioMsg = msg.message?.audioMessage;
              if (!text && audioMsg) {
                try {
                  const buf = await downloadMediaMessage(msg, "buffer", {});
                  const transcript = await transcribeVoiceNote(buf, audioMsg.mimetype || "audio/ogg");
                  if (transcript) text = `[Voice Note]: ${transcript}`;
                } catch (err) {
                  logWarn(`[Voice:${accountId}] Skipped: ${err.message}`);
                }
              }

              if (!text) {
                text = describeMediaMetadata(msg);
              }

              if (msg.key.fromMe) {
                if (text.startsWith(".")) {
                  logInfo(`[Cmd:${accountId}] ${text.split(/\s+/)[0]} (selfChat=${selfChat})`);
                  const handled = await handleOwnerCommand({
                    accountId,
                    sock,
                    msg,
                    chatId,
                    rawText: text,
                    state,
                    ownerName,
                    isSelfChat: selfChat,
                    isAdmin,
                    dmGuard,
                    accountManager: this,
                    sendSafe,
                    notifySelf,
                  });
                  if (handled !== false) continue;
                }

                if (selfChat && text) {
                  if (state.selfChatAiEnabled === false) {
                    continue;
                  }
                  logInfo(`[SelfChat:${accountId}] Received message (${text.length} chars)`);
                  await sock.sendPresenceUpdate("composing", chatId).catch(() => {});
                  const wantsSearch =
                    /\b(news|latest|today|weather|score|price|rate|who is|who won|what happened|current|live|match|ipl|btc|bitcoin|gold|update|trending)\b/i.test(
                      text
                    );
                  const aiRes = await generateAiReply({
                    accountId,
                    chatId,
                    userMessage: `[Master ${ownerName}]: ${text}`,
                    ownerName,
                    state,
                    isSelfChat: true,
                    useWebSearch: wantsSearch,
                  });
                  await sendSafe(chatId, { text: aiRes.text }, { quoted: msg });
                  await sock.sendPresenceUpdate("paused", chatId).catch(() => {});
                  continue;
                }

                if (!selfChat) {
                  dmGuard.recordOwnerActivity(true);
                  const contact = await resolveUserContact(sock, msg, chatId);
                  dmGuard.resetUser(chatId);
                  if (contact.mentionJid) dmGuard.resetUser(contact.mentionJid);
                }
                continue;
              }

              if (!text) continue;

              const senderContact = await resolveUserContact(sock, msg, chatId);
              if (ADMIN_ID && senderContact.rawDigits === ADMIN_ID && text.startsWith(".")) {
                logInfo(`[RemoteAdmin:${accountId}] ${text.split(/\s+/)[0]} from ${senderContact.phoneLabel}`);
                const handled = await handleOwnerCommand({
                  accountId,
                  sock,
                  msg,
                  chatId,
                  rawText: text,
                  state,
                  ownerName,
                  isSelfChat: false,
                  isAdmin: true,
                  isRemoteAdmin: true,
                  dmGuard,
                  accountManager: this,
                  sendSafe,
                  notifySelf,
                });
                if (handled !== false) continue;
              }

              const senderName =
                msg.pushName && !/^\d{10,}$/.test(msg.pushName)
                  ? msg.pushName
                  : senderContact.displayName || msg.pushName || "User";
              if (senderName) rememberContactName(chatId, senderName);
              recordDmActivity(accountId, {
                chatId,
                senderName,
                phoneLabel: senderContact.rawDigits ? `+${senderContact.rawDigits}` : senderContact.phoneLabel,
                text,
              });
              logInfo(`[DM:${accountId}] From ${senderName} (${senderContact.phoneLabel})`);
              await dmGuard.handleIncomingDm({
                sock,
                msg,
                chatId,
                senderName,
                text,
                state,
                ownerName,
                sendSafe,
                notifySelf,
              });
            } catch (err) {
              logWarn(`[MessageHandler:${accountId}] Error: ${err.message}`);
            }
          }
        });
      } catch (err) {
        logWarn(`[Boot:${accountId}] Error: ${err.message}`);
        if (!stopped) setTimeout(() => boot(), 5000);
      } finally {
        booting = false;
      }
    };

    await boot();
    return {
      status: pairingPhone ? "pairing_requested" : "started",
      pairingCode: generatedPairingCode,
    };
  }

  async promoteAndStart(phone, { usePairing = false, plan = "premium", expiresAt = null, note = "" } = {}) {
    const cleanPhone = String(phone).replace(/\D/g, "");
    if (!cleanPhone) throw new Error("Invalid phone number");
    const existingPromoted = await listPromotedUsers();
    const alreadyExists = existingPromoted.some((u) => u.phone === cleanPhone);
    if (!alreadyExists && existingPromoted.length >= MAX_PROMOTED_ACCOUNTS) {
      throw new Error(
        `Promoted account limit reached (${MAX_PROMOTED_ACCOUNTS}) to protect server RAM. Demote an unused user or increase MAX_PROMOTED_ACCOUNTS.`
      );
    }
    await promoteUser(cleanPhone, ADMIN_ID || "primary", { plan, expiresAt, note });
    await this.startAccount(cleanPhone, {
      pairingPhone: usePairing ? cleanPhone : "",
    });
    const webState = await waitForAccountAuth(cleanPhone, 8000);
    return {
      status: webState.status,
      pairingCode: webState.pairingCode,
      qrBuffer: webState.qrBuffer,
      qrDataUrl: webState.qrDataUrl,
    };
  }

  async restartForPairing(accountId, pairingPhone = "") {
    const cleanAccount = String(accountId || "primary").trim();
    const cleanPhone = String(pairingPhone || "").replace(/\D/g, "");
    const existing = this.sessions.get(cleanAccount);
    if (existing) {
      await existing.stop();
    }
    await this.startAccount(cleanAccount, { pairingPhone: cleanPhone });
    const webState = await waitForAccountAuth(cleanAccount, 8000);
    return {
      status: webState.status,
      pairingCode: webState.pairingCode,
      qrDataUrl: webState.qrDataUrl,
    };
  }

  async logoutAndReset(accountId) {
    const cleanAccount = String(accountId || "primary").trim();
    const existing = this.sessions.get(cleanAccount);
    if (existing) {
      await existing.stop();
    }
    await clearPersistentAuthState(cleanAccount);
    await this.startAccount(cleanAccount);
    const webState = await waitForAccountAuth(cleanAccount, 8000);
    return {
      status: webState.status,
      qrDataUrl: webState.qrDataUrl,
    };
  }

  async demoteAndStop(phone) {
    const cleanPhone = String(phone).replace(/\D/g, "");
    const existing = this.sessions.get(cleanPhone);
    if (existing) {
      await existing.stop();
    }
    await clearPersistentAuthState(cleanPhone);
    return demoteUser(cleanPhone);
  }
}

async function main() {
  await connectDb();
  startWebServer();

  const manager = new AccountManager();
  setWebAccountManager(manager);
  await manager.startAccount("primary", { pairingPhone: PAIRING_PHONE });

  const promoted = await listPromotedUsers();
  for (const user of promoted) {
    if (user.phone) {
      await manager.startAccount(user.phone);
    }
  }
}

process.on("SIGINT", async () => {
  console.log(`\n[*] Shutting down ${BOT_NAME}...`);
  await closeDb();
  process.exit(0);
});

main().catch((err) => {
  console.error("[Fatal] Startup failed:", err);
  process.exit(1);
});
