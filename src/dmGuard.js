import fs from "node:fs";
import path from "node:path";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import {
  getCachedContactName,
  getCachedPnForLid,
  rememberContactName,
  rememberLidPn,
} from "./activityTracker.js";
import {
  ALLOWED_LANGUAGES,
  BASE_DIR,
  BOT_NAME,
  COOLDOWN_MS,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_LANGUAGE,
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_REPLY_DELAY_SEC,
  GLOBAL_MAX_PER_MIN,
  READ_DELAY_RANGE_MS,
  START_IMAGE_URL,
  WARN_DELAY_RANGE_MS,
  WARN_TEMPLATES_BY_LANG,
} from "./config.js";
import { addHistory, extractFlags, generateAiReply } from "./ai.js";
import { getStickerBuffer, listStickerTags } from "./db.js";
import { getActiveCharacter } from "./characters.js";
import { fetchImageBuffer } from "./media.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randBetween = ([min, max]) => Math.floor(Math.random() * (max - min + 1)) + min;
const FALLBACK_BANNER_PATH = path.join(BASE_DIR, "assets", "banner.jpg");

export function normalizeUserKey(jidOrPhone) {
  const raw = String(jidOrPhone || "").trim();
  if (!raw) return "";
  const base = raw.split("@")[0].split(":")[0];
  const digits = base.replace(/\D/g, "");
  return digits || base;
}

export async function resolveUserContact(sock, msg, chatId) {
  let pnJid = "";
  const candidates = [msg?.key?.remoteJidAlt, msg?.key?.participantAlt, chatId];
  for (const c of candidates) {
    if (c && String(c).endsWith("@s.whatsapp.net")) {
      pnJid = jidNormalizedUser(String(c));
      break;
    }
  }

  if (pnJid && chatId?.endsWith("@lid")) {
    rememberLidPn(chatId, pnJid);
  }

  if (!pnJid && chatId?.endsWith("@lid")) {
    pnJid = getCachedPnForLid(chatId);
  }

  if (!pnJid && chatId?.endsWith("@lid")) {
    try {
      const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID?.(chatId);
      if (mapped) {
        pnJid = jidNormalizedUser(mapped);
        if (pnJid.endsWith("@s.whatsapp.net")) {
          rememberLidPn(chatId, pnJid);
        }
      }
    } catch {}
  }

  const mentionJid = pnJid || chatId;
  const isLidOnly = mentionJid.endsWith("@lid") && !pnJid;
  const rawDigits = !isLidOnly ? mentionJid.split("@")[0].split(":")[0].replace(/\D/g, "") : "";
  const cachedName =
    getCachedContactName(mentionJid) || getCachedContactName(chatId) || msg?.pushName || "";
  if (cachedName) {
    rememberContactName(mentionJid, cachedName);
    if (chatId) rememberContactName(chatId, cachedName);
  }

  const phoneLabel = rawDigits
    ? `+${rawDigits}`
    : cachedName
    ? `${cachedName} (private number)`
    : "Private WhatsApp ID";
  return { mentionJid, rawDigits, phoneLabel, displayName: cachedName || phoneLabel };
}

export class DmGuard {
  constructor(accountId = "primary") {
    this.accountId = accountId;
    // Per-chat DM tracker: jid -> { warned, handledCount, rudeCount, urgentNotified }
    this.tracker = new Map();
    this.lastReplyTs = new Map();
    this.outgoingTimestamps = [];
    this.ownerOnline = false;
    this.lastOwnerActiveAt = 0;
    this.forceAfk = false;
  }

  setOwnerPresence(isOnline) {
    this.ownerOnline = Boolean(isOnline);
    if (isOnline) {
      this.lastOwnerActiveAt = Date.now();
    }
  }

  recordOwnerActivity(fromManualChat = true) {
    this.lastOwnerActiveAt = Date.now();
    if (fromManualChat) {
      this.forceAfk = false;
    }
  }

  isOwnerActive(state) {
    if (this.forceAfk) return false;
    if (state.autoAwayEnabled === false) return false;
    if (this.ownerOnline) return true;
    const idleMs = Math.max(0, Number(state.idleMinutes ?? DEFAULT_IDLE_MINUTES)) * 60_000;
    if (idleMs > 0 && this.lastOwnerActiveAt > 0 && Date.now() - this.lastOwnerActiveAt < idleMs) {
      return true;
    }
    return false;
  }

  getActivitySummary(state) {
    if (this.forceAfk) return "Forced AFK (.afk active)";
    if (state.autoAwayEnabled === false) return "Auto-Away OFF (always guarding)";
    if (this.ownerOnline) return "🟢 Online on WhatsApp (DM auto-reply paused)";
    const idleMs = Math.max(0, Number(state.idleMinutes ?? DEFAULT_IDLE_MINUTES)) * 60_000;
    if (idleMs > 0 && this.lastOwnerActiveAt > 0) {
      const agoSec = Math.round((Date.now() - this.lastOwnerActiveAt) / 1000);
      if (Date.now() - this.lastOwnerActiveAt < idleMs) {
        return `🟢 Active ${agoSec}s ago (DM auto-reply paused)`;
      }
      return `🌙 Inactive (last active ${Math.round(agoSec / 60)}m ago — guarding DMs)`;
    }
    return "🌙 Inactive (guarding DMs)";
  }

  canSendGlobal() {
    const now = Date.now();
    while (this.outgoingTimestamps.length > 0 && now - this.outgoingTimestamps[0] > 60_000) {
      this.outgoingTimestamps.shift();
    }
    return this.outgoingTimestamps.length < GLOBAL_MAX_PER_MIN;
  }

  recordOutgoing() {
    this.outgoingTimestamps.push(Date.now());
  }

  resetUser(jid) {
    this.tracker.delete(jid);
    const key = normalizeUserKey(jid);
    if (key) this.tracker.delete(key);
  }

  getEntry(jid) {
    const key = normalizeUserKey(jid) || jid;
    if (!this.tracker.has(key)) {
      this.tracker.set(key, {
        warned: false,
        handledCount: 0,
        rudeCount: 0,
        urgentNotified: false,
      });
    }
    return this.tracker.get(key);
  }

  getUserLimit(jid, state) {
    const key = normalizeUserKey(jid);
    const custom = state.userLimits?.[key];
    if (custom !== undefined && custom !== null) {
      return Number(custom);
    }
    return Number(state.maxAiReplies || DEFAULT_MESSAGE_LIMIT);
  }

  getUserType(jid, state) {
    const key = normalizeUserKey(jid);
    return state.userTypes?.[key] || "maid";
  }

  getUserLanguage(jid, state) {
    const key = normalizeUserKey(jid);
    const raw =
      state.userLanguages?.[key] ||
      state.defaultLanguage ||
      ALLOWED_LANGUAGES[DEFAULT_LANGUAGE] ||
      "auto";
    return ALLOWED_LANGUAGES[String(raw).toLowerCase()] || "auto";
  }

  isFavoriteUser(jid, state) {
    const key = normalizeUserKey(jid);
    const favs = Array.isArray(state.favUsers) ? state.favUsers : [];
    return Boolean(key && favs.includes(key));
  }

  getReplyDelayMs(state) {
    const minSec = Math.max(0, Number(state.replyDelayMin ?? DEFAULT_REPLY_DELAY_SEC));
    const maxSec = Math.max(minSec, Number(state.replyDelayMax ?? minSec));
    const chosenSec = minSec === maxSec ? minSec : minSec + Math.random() * (maxSec - minSec);
    return Math.round(chosenSec * 1000);
  }

  evaluateAction(jid, state) {
    const isWhitelisted = state.whitelistedChats.includes(jid);
    const limit = this.getUserLimit(jid, state);
    if (isWhitelisted || limit === -1) return "ai";

    const entry = this.getEntry(jid);

    if (entry.handledCount >= limit) {
      return "block";
    }

    if (state.warnEnabled !== false && !entry.warned) {
      entry.warned = true;
      entry.handledCount += 1;
      return "warn";
    }

    entry.handledCount += 1;
    return "ai";
  }

  getWarnMessage(state, ownerName, userLanguage = "english") {
    const { character: activeChar, botName } = getActiveCharacter(state, BOT_NAME);
    const template =
      state.warnMessage ||
      activeChar?.warnMessage ||
      WARN_TEMPLATES_BY_LANG[userLanguage] ||
      WARN_TEMPLATES_BY_LANG.english;
    return template.replaceAll("{owner}", ownerName).replaceAll("{botName}", botName);
  }

  async getWarnImageBuffer(state) {
    if (state.warnImageBase64) {
      try {
        return Buffer.from(state.warnImageBase64, "base64");
      } catch {}
    }

    const { character: activeChar } = getActiveCharacter(state, BOT_NAME);
    const raw = state.warnImageUrl || activeChar?.warnImageUrl || START_IMAGE_URL;
    if (raw) {
      const urls = String(raw)
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean);
      // Shuffle so we try a random image first and fall back to others if one times out
      for (let i = urls.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [urls[i], urls[j]] = [urls[j], urls[i]];
      }
      for (const u of urls) {
        try {
          return await fetchImageBuffer(u);
        } catch (err) {
          console.warn(`[DMGuard:${this.accountId}] Warning image failed (${u}): ${err.message}`);
        }
      }
    }

    if (fs.existsSync(FALLBACK_BANNER_PATH)) {
      return fs.readFileSync(FALLBACK_BANNER_PATH);
    }
    return null;
  }

  async waitConfiguredDelay(sock, chatId, state, typingMs = 1800) {
    const totalDelayMs = this.getReplyDelayMs(state);
    const typingSegment = Math.min(typingMs, Math.max(1000, totalDelayMs || typingMs));
    const preTypingWait = Math.max(0, totalDelayMs - typingSegment);

    if (preTypingWait > 0) {
      await sleep(preTypingWait);
    }
    await sock.sendPresenceUpdate("composing", chatId).catch(() => {});
    await sleep(typingSegment);
  }

  async handleIncomingDm({
    sock,
    msg,
    chatId,
    senderName,
    text,
    state,
    ownerName,
    sendSafe,
    notifySelf,
  }) {
    if (state.globalPaused) return;
    if (state.pausedChats.includes(chatId)) return;
    if (this.isOwnerActive(state)) {
      console.log(`[AutoAway:${this.accountId}] Master is currently active — skipping reply to ${senderName}.`);
      return;
    }

    const now = Date.now();
    const lastTs = this.lastReplyTs.get(chatId) || 0;
    if (now - lastTs < COOLDOWN_MS) return;

    if (!this.canSendGlobal()) {
      console.warn(`[DMGuard:${this.accountId}] Global rate limit reached — skipping reply.`);
      return;
    }

    const contact = await resolveUserContact(sock, msg, chatId);
    const lookupJid = contact.mentionJid || chatId;
    if (state.pausedChats.includes(lookupJid)) return;
    const isWhitelisted =
      state.whitelistedChats.includes(chatId) || state.whitelistedChats.includes(lookupJid);
    const isFavUser = this.isFavoriteUser(lookupJid, state) || this.isFavoriteUser(chatId, state);
    const limit = this.getUserLimit(lookupJid, state);
    const userType = this.getUserType(lookupJid, state);
    const userLanguage = this.getUserLanguage(lookupJid, state);
    const action = isWhitelisted ? "ai" : this.evaluateAction(lookupJid, state);
    const mentionTag = contact.rawDigits ? ` (@${contact.rawDigits})` : "";
    const resolvedName =
      senderName && !/^\d{10,}$/.test(senderName) ? senderName : contact.displayName || senderName;

    if (action === "block") {
      try {
        await sendSafe(chatId, {
          text: `I'm really sorry, dear, but you've already reached the ${limit}-message limit while ${ownerName} is away. I have to block this chat for now so ${ownerName} isn't disturbed when they return 🌸`,
        }).catch(() => {});
        await sock.updateBlockStatus(chatId, "block");
        await notifySelf({
          text:
            `🚫 *Auto-Blocked After ${limit} Messages*\n` +
            `• Name: *${resolvedName}*\n` +
            `• Number: ${contact.phoneLabel}${mentionTag}`,
          mentions: [contact.mentionJid],
        });
      } catch (err) {
        console.warn(`[DMGuard:${this.accountId}] Failed to block user:`, err.message);
      }
      return;
    }

    await sleep(randBetween(READ_DELAY_RANGE_MS));
    await sock.readMessages([msg.key]).catch(() => {});

    if (action === "warn") {
      await this.waitConfiguredDelay(sock, chatId, state, randBetween(WARN_DELAY_RANGE_MS));

      const warnText = this.getWarnMessage(state, ownerName, userLanguage);
      const imgBuf = await this.getWarnImageBuffer(state);

      if (imgBuf) {
        await sendSafe(chatId, { image: imgBuf, caption: warnText }, { quoted: msg });
      } else {
        await sendSafe(chatId, { text: warnText }, { quoted: msg });
      }

      // Save the 1st message + warning in RAM history so the 2nd AI reply responds to what they actually asked
      addHistory(this.accountId, chatId, "user", `[${senderName}]: ${text}`);
      addHistory(this.accountId, chatId, "assistant", warnText);

      await sock.sendPresenceUpdate("paused", chatId).catch(() => {});
      this.lastReplyTs.set(chatId, Date.now());
      this.recordOutgoing();
      return;
    }

    const entry = this.getEntry(lookupJid);
    const stickerTags = await listStickerTags(this.accountId);
    const limitLabel = limit === -1 ? "unlimited" : String(limit);
    const remaining = limit === -1 ? null : Math.max(0, limit - entry.handledCount);
    const warnHint =
      remaining !== null && !isWhitelisted && remaining <= 3
        ? ` Gently warn them that only ${remaining} message(s) are left before auto-block.`
        : "";

    const extraNote =
      userType === "full"
        ? `Reply count: ${entry.handledCount}/${limitLabel}.`
        : isFavUser
        ? `Reply count: ${entry.handledCount}/${limitLabel}. This is ${ownerName}'s FAVOURITE VIP person — reply warmly and naturally in 1–2 short lines matching what ${senderName} said! Only mention ${ownerName} is away if they ask where ${ownerName} is.`
        : userType === "maid" || userType === "strict"
        ? `Reply count: ${entry.handledCount}/${limitLabel}. Keep it super short (1-2 lines max, ~12-25 words). React briefly to what ${senderName} wrote, mention ${ownerName} is away (~10-20 mins) and ask why they messaged.${warnHint} NEVER explain study/coding topics.`
        : `Reply count: ${entry.handledCount}/${limitLabel}. Keep it super short (1-2 lines max, ~10-20 words). Stay in character — NEVER explain study/marketing/coding topics.`;

    const aiRes = await generateAiReply({
      accountId: this.accountId,
      chatId,
      userMessage: `[${senderName}]: ${text}`,
      ownerName,
      state,
      isSelfChat: false,
      isFavUser,
      userType,
      userLanguage,
      stickerTags,
      extraNote,
    });

    const { cleaned, isUrgent, isRude, isDirty, stickerTag } = extractFlags(aiRes.text, text);

    if (isDirty && !isWhitelisted) {
      try {
        await sendSafe(chatId, {
          text: `Excuse me?! Please don't ever speak to ${ownerName} like that. I won't allow anyone disrespectful near them—blocking you now 🔪🌸`,
        });
        await sock.updateBlockStatus(chatId, "block");
        await notifySelf({
          text:
            `🚨 *Instant Auto-Block (Inappropriate/NSFW)*\n` +
            `• Name: *${resolvedName}*\n` +
            `• Number: ${contact.phoneLabel}${mentionTag}\n` +
            `• Message: _${text.slice(0, 120)}_`,
          mentions: [contact.mentionJid],
        });
      } catch (err) {
        console.warn(`[DMGuard:${this.accountId}] Dirty block failed:`, err.message);
      }
      return;
    }

    if (isRude && !isWhitelisted) {
      entry.rudeCount += 1;
      if (entry.rudeCount >= 3) {
        try {
          await sendSafe(chatId, {
            text: `I asked you kindly to be polite, dear... I can't let you talk to ${ownerName} like that anymore. Blocking you now 🥺🌸`,
          });
          await sock.updateBlockStatus(chatId, "block");
          await notifySelf({
            text:
              `🚨 *Auto-Blocked (3 Rude Messages)*\n` +
              `• Name: *${resolvedName}*\n` +
              `• Number: ${contact.phoneLabel}${mentionTag}\n` +
              `• Last message: _${text.slice(0, 120)}_`,
            mentions: [contact.mentionJid],
          });
        } catch (err) {
          console.warn(`[DMGuard:${this.accountId}] Rude block failed:`, err.message);
        }
        return;
      }
    }

    if (isUrgent && !entry.urgentNotified) {
      entry.urgentNotified = true;
      await notifySelf({
        text:
          `🚨 *Urgent DM Alert*\n` +
          `• Name: *${resolvedName}*\n` +
          `• Number: ${contact.phoneLabel}${mentionTag}\n` +
          `• Message: _${text.slice(0, 250)}_`,
        mentions: [contact.mentionJid],
      });
    }

    const replyText =
      cleaned ||
      `I'm sorry dear, ${ownerName} isn't active right now (maybe back in 10–20 minutes). May I ask why you messaged? 🌸`;
    const typingDelay = Math.min(4500, Math.max(1200, replyText.length * 35));
    await this.waitConfiguredDelay(sock, chatId, state, typingDelay);

    await sendSafe(chatId, { text: replyText }, { quoted: msg });

    if (stickerTag) {
      const stickerBuf = await getStickerBuffer(stickerTag, this.accountId);
      if (stickerBuf) {
        await sendSafe(chatId, { sticker: stickerBuf }).catch(() => {});
      }
    }

    await sock.sendPresenceUpdate("paused", chatId).catch(() => {});
    this.lastReplyTs.set(chatId, Date.now());
    this.recordOutgoing();
  }
}
