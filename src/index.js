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
import { handleOwnerCommand } from "./commands.js";
import {
  getWebPort,
  removeWebAccount,
  setWebConnectionState,
  setWebPairingCode,
  setWebQr,
  startWebServer,
} from "./web.js";

const logger = pino({ level: "silent" });

function extractIncomingText(msg) {
  const m = msg.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  ).trim();
}

function isDirectChat(jid) {
  if (!jid) return false;
  if (jid === "status@broadcast") return false;
  if (jid.endsWith("@g.us")) return false;
  if (jid.endsWith("@broadcast")) return false;
  if (jid.endsWith("@newsletter")) return false;
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
}

function isSelfChatJid(jid, sock) {
  if (!jid || !sock?.user) return false;
  const norm = jidNormalizedUser(jid);
  const myPhoneJid = sock.user.id ? jidNormalizedUser(sock.user.id) : "";
  const myLid = sock.user.lid ? jidNormalizedUser(sock.user.lid) : "";
  return (myPhoneJid && norm === myPhoneJid) || (myLid && norm === myLid);
}

function getOwnPhone(sock) {
  if (!sock?.user?.id) return "";
  return jidNormalizedUser(sock.user.id).split("@")[0].replace(/\D/g, "");
}

class AccountManager {
  constructor() {
    this.sessions = new Map(); // accountId -> { sock, stop, state, dmGuard }
  }

  async startAccount(accountId, { pairingPhone = "" } = {}) {
    if (this.sessions.has(accountId)) {
      return { status: "already_running", pairingCode: null };
    }

    const state = await loadBotState(accountId);
    const dmGuard = new DmGuard(accountId);
    let stopped = false;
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
          activeSock?.end(undefined);
        } catch {}
        this.sessions.delete(accountId);
        removeWebAccount(accountId);
      },
    };
    this.sessions.set(accountId, record);

    const boot = async () => {
      if (stopped) return;
      const { state: authState, saveCreds } = await usePersistentAuthState(accountId);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: authState,
        logger,
        browser: Browsers.ubuntu("Chrome"),
        markOnlineOnConnect: false,
        syncFullHistory: false,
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
          console.warn(`[NotifySelf:${accountId}] Failed:`, err.message)
        );
      };

      if (!authState.creds.registered && pairingPhone) {
        await new Promise((r) => setTimeout(r, 2500));
        try {
          generatedPairingCode = await sock.requestPairingCode(pairingPhone);
          setWebPairingCode(accountId, generatedPairingCode);
          console.log(`\n📱 [${accountId}] PAIRING CODE: ${generatedPairingCode}\n`);
        } catch (err) {
          console.error(`[Pairing:${accountId}] Failed:`, err.message);
        }
      }

      sock.ev.on("creds.update", saveCreds);

      sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !pairingPhone) {
          loggedOutCount = 0;
          setWebQr(accountId, qr);
          console.log(`\n📱 [${accountId}] Scan QR in WhatsApp -> Linked Devices -> Link a Device`);
          console.log(`   Web Portal: http://localhost:${getWebPort()}/?account=${encodeURIComponent(accountId)}\n`);
          if (accountId === "primary") {
            qrcodeTerminal.generate(qr, { small: true });
          }
        }

        if (connection === "open") {
          loggedOutCount = 0;
          const ownerName = sock.user?.name || DEFAULT_OWNER_NAME;
          setWebConnectionState(accountId, "connected", ownerName);
          console.log(`✅ [${BOT_NAME}:${accountId}] Connected as "${ownerName}" (${sock.user?.id})`);
          if (accountId === "primary") {
            console.log(`💬 Send \`.help\` in your WhatsApp Self-Chat ('Message Yourself') anytime!\n`);
          }
        }

        if (connection === "close") {
          setWebConnectionState(accountId, "disconnected");
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const shouldReconnect = !stopped && statusCode !== DisconnectReason.loggedOut;
          console.warn(
            `[Connection:${accountId}] Closed (code: ${statusCode ?? "unknown"}). Reconnecting: ${shouldReconnect}`
          );
          if (shouldReconnect) {
            setTimeout(() => boot(), 3000);
          } else if (statusCode === DisconnectReason.loggedOut) {
            loggedOutCount += 1;
            console.error(`[Connection:${accountId}] Logged out (401). Clearing auth state...`);
            await clearPersistentAuthState(accountId);
            if (!stopped && loggedOutCount <= 3) {
              console.log(`[Connection:${accountId}] Starting fresh session for new QR code...`);
              setTimeout(() => boot(), 2000);
            } else {
              console.error(`[Connection:${accountId}] Stopped after repeated 401 logouts. Restart manually with npm start.`);
            }
          }
        }
      });

      sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (type !== "notify" || stopped) return;

        for (const msg of messages) {
          try {
            if (!msg.message) continue;
            const chatId = msg.key.remoteJid;
            if (!isDirectChat(chatId)) continue;
            if (botSentIds.has(msg.key.id)) continue;

            const ownerName = sock.user?.name || DEFAULT_OWNER_NAME;
            const myPhone = getOwnPhone(sock);
            const isAdmin =
              accountId === "primary" || (ADMIN_ID && myPhone === ADMIN_ID);
            const selfChat = isSelfChatJid(chatId, sock);
            let text = extractIncomingText(msg);

            const audioMsg = msg.message?.audioMessage;
            if (!text && audioMsg) {
              try {
                const buf = await downloadMediaMessage(msg, "buffer", {});
                const transcript = await transcribeVoiceNote(buf, audioMsg.mimetype || "audio/ogg");
                if (transcript) text = `[Voice Note]: ${transcript}`;
              } catch (err) {
                console.warn(`[Voice:${accountId}] Skipped:`, err.message);
              }
            }

            if (!text && msg.message?.stickerMessage) {
              text = "[Sent a sticker]";
            }

            if (msg.key.fromMe) {
              if (text.startsWith(".")) {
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
                await sock.sendPresenceUpdate("composing", chatId).catch(() => {});
                const aiRes = await generateAiReply({
                  accountId,
                  chatId,
                  userMessage: `[Master ${ownerName}]: ${text}`,
                  ownerName,
                  state,
                  isSelfChat: true,
                });
                await sendSafe(chatId, { text: aiRes.text }, { quoted: msg });
                await sock.sendPresenceUpdate("paused", chatId).catch(() => {});
                continue;
              }

              // Owner manually replied to a contact -> reset 10-message counter
              if (!selfChat) {
                const contact = await resolveUserContact(sock, msg, chatId);
                dmGuard.resetUser(chatId);
                if (contact.mentionJid) dmGuard.resetUser(contact.mentionJid);
              }
              continue;
            }

            if (!text) continue;

            // Allow configured ADMIN_ID to run admin commands remotely via DM if primary is another number
            const senderContact = await resolveUserContact(sock, msg, chatId);
            if (ADMIN_ID && senderContact.rawDigits === ADMIN_ID && text.startsWith(".")) {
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

            const senderName = msg.pushName || chatId.split("@")[0];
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
            console.error(`[MessageHandler:${accountId}] Error:`, err);
          }
        }
      });
    };

    await boot();
    return {
      status: pairingPhone ? "pairing_requested" : "started",
      pairingCode: generatedPairingCode,
    };
  }

  async promoteAndStart(phone, { usePairing = false } = {}) {
    const cleanPhone = String(phone).replace(/\D/g, "");
    await promoteUser(cleanPhone, ADMIN_ID || "primary");
    return this.startAccount(cleanPhone, {
      pairingPhone: usePairing ? cleanPhone : "",
    });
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
