import fs from "node:fs";
import { downloadMediaMessage } from "@whiskeysockets/baileys";
import {
  ADMIN_ID,
  ALLOWED_LANGUAGES,
  BOT_NAME,
  DEFAULT_AFK_REASON,
  DEFAULT_LANGUAGE,
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_REPLY_DELAY_SEC,
  MAX_CACHED_CHATS,
  USER_TYPE_MODES,
  WARN_TEMPLATES_BY_LANG,
} from "./config.js";
import {
  clearHistory,
  generateAiReply,
  getAiStatus,
  getCachedChatCount,
  getHistory,
  summarizeText,
} from "./ai.js";
import {
  addNote,
  addTask,
  completeTask,
  deleteNote,
  deleteStickerRecord,
  getLastMongoError,
  getNotes,
  getPendingTasks,
  getStickerBuffer,
  isMongoConnected,
  listPromotedUsers,
  listStickerTags,
  saveBotState,
  saveStickerRecord,
} from "./db.js";
import { cleanupFile, downloadVideoWithYtDlp } from "./media.js";
import { normalizeUserKey, resolveUserContact } from "./dmGuard.js";
import { getActivityDigest, getCachedContactName } from "./activityTracker.js";
import { getPublicBaseUrl, getWebAccountStatus } from "./web.js";

function getQuotedMessage(msg) {
  const ctx =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.stickerMessage?.contextInfo ||
    msg.message?.documentMessage?.contextInfo;
  if (!ctx?.quotedMessage) return null;
  return {
    key: {
      remoteJid: msg.key.remoteJid,
      id: ctx.stanzaId,
      participant: ctx.participant,
      fromMe: false,
    },
    message: ctx.quotedMessage,
  };
}

function extractTextFromProto(m) {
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

export async function handleOwnerCommand({
  accountId,
  sock,
  msg,
  chatId,
  rawText,
  state,
  ownerName,
  isSelfChat,
  isAdmin,
  isRemoteAdmin = false,
  dmGuard,
  accountManager,
  sendSafe,
  notifySelf,
}) {
  const parts = rawText.slice(1).trim().split(/\s+/);
  const cmd = (parts[0] || "").toLowerCase();
  const arg = rawText.slice(1).trim().slice(cmd.length).trim();

  const KNOWN_COMMANDS = new Set([
    "ping", "help", "menu", "status", "setting", "settings", "promote", "demote", "users",
    "stop", "start", "resume", "stopall", "startall", "warnon", "warnoff",
    "whitelist", "unwhitelist", "noblock", "friend", "vip", "fav", "unfav", "favusers", "resetuser",
    "unblock", "clear", "recap", "setwarn",
    "setimg", "setlimit", "setdelay", "setlang", "lang", "userlimit", "setblock",
    "usertype", "userlang", "usercfg", "afk", "unafk", "autoaway", "setidle", "selfchat",
    "summary", "inbox", "groups", "persona",
    "ask", "search", "tr", "dl", "video", "note", "notes", "delnote",
    "task", "tasks", "done", "savesticker", "sticker", "stickers",
    "delsticker", "save", "info", "id", "del",
  ]);

  if (!KNOWN_COMMANDS.has(cmd)) {
    return false;
  }

  // Delete command message in external DMs so the other person never sees ".stop" etc.
  if (!isSelfChat && !isRemoteAdmin) {
    await sock.sendMessage(chatId, { delete: msg.key }).catch(() => {});
  }

  const quoteOpt = isSelfChat || isRemoteAdmin ? { quoted: msg } : {};

  const respond = async (text) => {
    if (isSelfChat || isRemoteAdmin) {
      await sendSafe(chatId, { text }, quoteOpt);
    } else {
      await notifySelf(text);
    }
  };

  if (cmd === "ping") {
    const start = Date.now();
    await respond(`🏓 *Pong!* (${Date.now() - start}ms) — ${BOT_NAME} is serving you, ${ownerName} 🌸`);
    return;
  }

  if (cmd === "menu") {
    const adminLine = isAdmin
      ? `\n👑 *Admin*\n\`.promote\` • \`.demote\` • \`.users\`\n`
      : "";
    const menuTxt =
      `🌸 *${BOT_NAME} — Menu*\n\n` +
      `🛡️ *DM Guard*\n` +
      `\`.stop\` • \`.start\` • \`.stopall\` • \`.startall\`\n` +
      `\`.whitelist\` • \`.unwhitelist\` • \`.unblock\`\n` +
      `\`.noblock\` • \`.resetuser\` • \`.afk\` • \`.unafk\`\n\n` +
      `⚙️ *Limits, Style & Lang*\n` +
      `\`.setlimit <n>\` • \`.setdelay <sec>\`\n` +
      `\`.setlang <1-4>\` • \`.setwarn\` • \`.setimg\`\n` +
      `\`.warnon\` • \`.warnoff\` • \`.persona\`\n` +
      `\`.autoaway <on|off>\` • \`.setidle <min>\`\n` +
      `\`.selfchat <on|off>\`\n\n` +
      `👤 *Per-User & Favourites*\n` +
      `\`.fav\` • \`.unfav\` • \`.favusers\`\n` +
      `\`.userlimit\` • \`.usertype\` • \`.userlang\` • \`.usercfg\`\n\n` +
      `📋 *Secretary & Summary*\n` +
      `\`.summary\` • \`.inbox\` • \`.groups\` • \`.recap\`\n` +
      `\`.note\` • \`.notes\` • \`.delnote\`\n` +
      `\`.task\` • \`.tasks\` • \`.done\`\n\n` +
      `🧰 *Tools & Settings*\n` +
      `\`.setting\` • \`.status\` • \`.ping\` • \`.info\` • \`.clear\`\n` +
      `\`.ask\` • \`.tr\` • \`.dl\` • \`.save\` • \`.del\`\n` +
      `\`.savesticker\` • \`.sticker\` • \`.stickers\`\n` +
      `${adminLine}\n` +
      `_Send \`.help\` for full command guide._`;
    await respond(menuTxt);
    return;
  }

  if (cmd === "help") {
    const adminSection = isAdmin
      ? `\n*Admin Controls (ADMIN_ID):*\n` +
        `• \`.promote <phone> [pair]\` — Promote user & launch their Jaid Maiden bot\n` +
        `• \`.demote <phone>\` — Remove user & disconnect their bot\n` +
        `• \`.users\` — List promoted users & connection status\n`
      : "";

    const helpTxt =
      `🌸 *${BOT_NAME} — Personal Maid & DM Guard*\n\n` +
      `*DM Guard & Away Mode:*\n` +
      `• \`.stop\` / \`.start\` — Pause or resume auto-reply in this chat\n` +
      `• \`.stopall\` / \`.startall\` — Pause or resume auto-reply everywhere\n` +
      `• \`.whitelist\` / \`.unwhitelist\` — Exempt DM from warnings & block\n` +
      `• \`.noblock [phone]\` (or \`.friend\`) — Never block this user & chat normally\n` +
      `• \`.fav [phone]\` / \`.unfav [phone]\` / \`.favusers\` — Favourite VIP users (treated extra warmly)\n` +
      `• \`.setting\` — View all current bot settings cleanly\n` +
      `• \`.resetuser [phone]\` — Reset a user back to default maid & block limit\n` +
      `• \`.unblock\` — Unblock user in this DM & reset counter\n` +
      `• \`.recap\` — Summarize recent DM messages to Self-Chat\n` +
      `• \`.setwarn <text|reset>\` — Customize away warning message\n` +
      `• \`.setimg <url|reset>\` — Set warning image (or reply to a photo with \`.setimg\`)\n` +
      `• \`.warnon\` / \`.warnoff\` — Toggle away warning notice\n` +
      `• \`.setlimit <1-50>\` — Set max messages before auto-block (default ${DEFAULT_MESSAGE_LIMIT})\n` +
      `• \`.setdelay <sec | min-max>\` — Set reply time delay in seconds (default ${DEFAULT_REPLY_DELAY_SEC}s)\n` +
      `• \`.setlang <1|2|3|4 | hindi|hindi+english|english|urdu>\` — Set default reply language\n` +
      `• \`.userlimit [phone] <n|unlimited|reset>\` (or \`.setblock\`) — Set per-user block limit\n` +
      `• \`.usertype [phone] <maid|strict|friendly|professional|full|custom|reset>\` — Set per-user chat type\n` +
      `• \`.userlang [phone] <1-4 | hindi|hindi+english|english|urdu|reset>\` — Set per-user language\n` +
      `• \`.usercfg [phone]\` — View per-user limits, types & languages\n` +
      `• \`.afk [reason]\` / \`.unafk\` — Force AFK mode on or off\n` +
      `• \`.autoaway <on|off>\` / \`.setidle <mins>\` — Auto-pause bot when you're active\n` +
      `• \`.selfchat <on|off>\` — Enable/disable AI chat in Self-Chat (commands always work)\n` +
      `• \`.summary [today|yesterday]\` (or \`.inbox\` / \`.groups\`) — Today/Yesterday DM & group summary\n\n` +
      `*Secretary (Notes & Tasks):*\n` +
      `• \`.note Title | Content\` — Save note\n` +
      `• \`.notes\` / \`.delnote Title\` — List or delete notes\n` +
      `• \`.task Desc [| Due]\` — Add task / reminder\n` +
      `• \`.tasks\` / \`.done <id>\` — View or complete tasks\n\n` +
      `*AI, Search, Media & Stickers:*\n` +
      `• \`.persona <text|reset>\` — Customize maid personality\n` +
      `• \`.ask <query>\` / \`.search <query>\` — Live web search + AI answer\n` +
      `• \`.tr [lang]\` — Reply to a message to translate it\n` +
      `• \`.dl <url>\` — Download & send video via yt-dlp\n` +
      `• \`.savesticker <tag>\` — Reply to a sticker to save it\n` +
      `• \`.sticker <tag>\` / \`.stickers\` / \`.delsticker <tag>\`\n` +
      `• \`.save\` — Reply to media to save it to Self-Chat\n` +
      `• \`.del\` — Reply to your message to delete it for everyone\n` +
      `• \`.info\` / \`.clear\` / \`.status\`\n` +
      `${adminSection}\n` +
      `💬 _Message yourself anytime to talk with ${BOT_NAME}!_`;
    await respond(helpTxt);
    return;
  }

  if (cmd === "setting" || cmd === "settings") {
    const delayTxt =
      state.replyDelayMin === state.replyDelayMax
        ? `${state.replyDelayMin}s`
        : `${state.replyDelayMin}-${state.replyDelayMax}s`;
    const imgSrc = state.warnImageBase64
      ? "Saved Photo ✅"
      : state.warnImageUrl
      ? "Custom URL ✅"
      : "Default Banner";
    const favCount = Array.isArray(state.favUsers) ? state.favUsers.length : 0;
    const ruleCount = new Set([
      ...Object.keys(state.userLimits || {}),
      ...Object.keys(state.userTypes || {}),
      ...Object.keys(state.userLanguages || {}),
    ]).size;

    const txt =
      `⚙️ *${BOT_NAME} — Settings*\n\n` +
      `• *Master Status:* ${dmGuard.getActivitySummary(state)}\n` +
      `• *Global Auto-Reply:* ${state.globalPaused ? "PAUSED 🛑" : "ACTIVE ✅"}\n` +
      `• *Auto-Away:* ${state.autoAwayEnabled !== false ? `ON (${state.idleMinutes ?? 2}m idle)` : "OFF"}\n` +
      `• *Self-Chat AI:* ${state.selfChatAiEnabled !== false ? "ON ✅" : "OFF 🔕"}\n` +
      `• *Away Warning:* ${state.warnEnabled !== false ? "ON 🔔" : "OFF 🔕"} (${imgSrc})\n` +
      `• *Msg Block Limit:* \`${state.maxAiReplies}\` msgs\n` +
      `• *Reply Delay:* \`${delayTxt}\`\n` +
      `• *Default Language:* \`${state.defaultLanguage || "english"}\`\n` +
      `• *Favourite Users:* \`${favCount}\` | *Whitelisted:* \`${state.whitelistedChats.length}\`\n` +
      `• *Paused Chats:* \`${state.pausedChats.length}\` | *User Rules:* \`${ruleCount}\`\n\n` +
      `_Quick change: \`.setlimit\`, \`.setdelay\`, \`.setlang\`, \`.autoaway\`, \`.selfchat\`, \`.favusers\`_`;
    await respond(txt);
    return;
  }

  if (cmd === "status") {
    const ai = getAiStatus();
    const tasks = await getPendingTasks(accountId);
    const stickers = await listStickerTags(accountId);
    const mongoTxt = isMongoConnected()
      ? "Connected ✅"
      : `Local JSON Fallback ⚠️${getLastMongoError() ? ` (${getLastMongoError().slice(0, 60)})` : ""}`;

    const delayTxt =
      state.replyDelayMin === state.replyDelayMax
        ? `${state.replyDelayMin}s`
        : `${state.replyDelayMin}-${state.replyDelayMax}s`;
    const customUsersCount = new Set([
      ...Object.keys(state.userLimits || {}),
      ...Object.keys(state.userTypes || {}),
      ...Object.keys(state.userLanguages || {}),
    ]).size;

    const txt =
      `🌸 *${BOT_NAME} Status*\n\n` +
      `• Account: *${ownerName}* (\`${accountId}\`)\n` +
      `• Role: *${isAdmin ? "Admin 👑" : "Promoted User"}*\n` +
      `• Global Auto-Reply: *${state.globalPaused ? "PAUSED 🛑" : "ACTIVE ✅"}*\n` +
      `• This Chat Paused: *${state.pausedChats.includes(chatId) ? "Yes ⏸️" : "No ▶️"}*\n` +
      `• DM Warning: *${state.warnEnabled !== false ? "ON 🔔" : "OFF 🔕"}* (Block after \`${state.maxAiReplies}\` msgs)\n` +
      `• Default Language: \`${state.defaultLanguage || "english"}\` | Delay: \`${delayTxt}\` | User Rules: \`${customUsersCount}\`\n` +
      `• Master Status: ${dmGuard.getActivitySummary(state)}\n` +
      `• Auto-Away: \`${state.autoAwayEnabled !== false ? `ON (${state.idleMinutes ?? 2}m idle)` : "OFF"}\` | Self-Chat AI: \`${state.selfChatAiEnabled !== false ? "ON" : "OFF"}\`\n` +
      `• AFK Mode: \`${state.afkReason || "OFF"}\`\n` +
      `• Paused / Whitelisted: \`${state.pausedChats.length}\` / \`${state.whitelistedChats.length}\`\n` +
      `• RAM Cached Chats: \`${getCachedChatCount(accountId)}/${MAX_CACHED_CHATS}\`\n` +
      `• MongoDB: *${mongoTxt}*\n` +
      `• Pending Tasks: \`${tasks.length}\` | Stickers: \`${stickers.length}\`\n` +
      `• AI Engines: Groq (${ai.groqReady ? "✅" : "❌"}), Gemini (${ai.geminiReady ? "✅" : "❌"})`;
    await respond(txt);
    return;
  }

  // ─── Admin Commands (Promoted Multi-User Management) ────────────────────────
  if (cmd === "promote" || cmd === "demote" || cmd === "users") {
    if (!isAdmin) {
      await respond(`❌ Sorry, only the configured Admin (\`${ADMIN_ID || "primary"}\`) can use \`.${cmd}\`.`);
      return;
    }

    if (cmd === "users") {
      const users = await listPromotedUsers();
      if (users.length === 0) {
        await respond("👥 No promoted users yet. Use `.promote <phone_with_country_code>` to add one.");
        return;
      }
      const lines = users.map((u, idx) => {
        const st = getWebAccountStatus(u.phone);
        const icon = st.status === "connected" ? "🟢" : st.status === "awaiting_qr" ? "🟡" : "⚪";
        return `${idx + 1}. ${icon} \`${u.phone}\` — *${st.status}*${st.user ? ` (${st.user})` : ""}`;
      });
      await respond(
        `👑 *Promoted Users (${users.length}):*\n\n${lines.join("\n")}\n\n` +
          `🔗 QR Portal: \`${getPublicBaseUrl()}/?account=<phone>\``
      );
      return;
    }

    if (cmd === "promote") {
      const tokens = arg.split(/\s+/).filter(Boolean);
      const usePairing = tokens.some((t) => t.toLowerCase() === "pair");
      let targetPhone = tokens.find((t) => /^\+?\d{7,15}$/.test(t)) || "";
      if (!targetPhone && !isSelfChat) {
        const contact = await resolveUserContact(sock, msg, chatId);
        targetPhone = contact.rawDigits || "";
      }
      targetPhone = targetPhone.replace(/\D/g, "");
      if (!targetPhone) {
        await respond("⚠️ Usage: `.promote <phone_with_country_code> [pair]`\nExample: `.promote 919876543210`");
        return;
      }

      const result = await accountManager.promoteAndStart(targetPhone, { usePairing });
      const portalUrl = `${getPublicBaseUrl()}/?account=${targetPhone}`;
      const caption =
        `✅ *Promoted User:* \`${targetPhone}\`\n` +
        `• Status: *${result.status}*\n` +
        (result.pairingCode ? `• Pairing Code: *${result.pairingCode}*\n` : "") +
        `• QR / Link Portal: ${portalUrl}\n\n` +
        `_Scan the QR code (or open the link / enter the pairing code) in WhatsApp → Linked Devices to run ${BOT_NAME} on their account!_`;

      if (result.qrBuffer && !usePairing) {
        if (!isSelfChat && !isRemoteAdmin) {
          // Send QR scanner + link directly in the user's DM where Admin typed .promote
          await sendSafe(chatId, { image: result.qrBuffer, caption });
          await notifySelf(`✅ Promoted \`${targetPhone}\` and sent their QR + link in DM.\n🔗 ${portalUrl}`);
        } else {
          await sendSafe(chatId, { image: result.qrBuffer, caption }, quoteOpt);
        }
      } else {
        if (!isSelfChat && !isRemoteAdmin) {
          await sendSafe(chatId, { text: caption });
          await notifySelf(`✅ Promoted \`${targetPhone}\` in DM.\n🔗 ${portalUrl}`);
        } else {
          await respond(caption);
        }
      }
      return;
    }

    if (cmd === "demote") {
      let targetPhone = arg.replace(/\D/g, "");
      if (!targetPhone && !isSelfChat) {
        const contact = await resolveUserContact(sock, msg, chatId);
        targetPhone = contact.rawDigits || "";
      }
      if (!targetPhone) {
        await respond("⚠️ Usage: `.demote <phone_with_country_code>`");
        return;
      }
      const removed = await accountManager.demoteAndStop(targetPhone);
      await respond(
        removed
          ? `🗑️ Demoted \`${targetPhone}\` and disconnected their ${BOT_NAME} session.`
          : `❌ User \`${targetPhone}\` was not found in promoted users.`
      );
      return;
    }
  }

  // ─── DM Guard Controls ──────────────────────────────────────────────────────
  const resolveTargetLabel = async () => {
    if (isSelfChat) return chatId;
    const contact = await resolveUserContact(sock, msg, chatId);
    return contact.phoneLabel || chatId;
  };

  if (cmd === "stop") {
    const contact = isSelfChat ? null : await resolveUserContact(sock, msg, chatId);
    const preferredId =
      contact?.mentionJid && contact.mentionJid.endsWith("@s.whatsapp.net")
        ? contact.mentionJid
        : chatId;
    if (preferredId !== chatId) {
      state.pausedChats = state.pausedChats.filter((id) => id !== chatId);
    }
    if (!state.pausedChats.includes(preferredId)) state.pausedChats.push(preferredId);
    await saveBotState(state, accountId);
    const label = contact?.phoneLabel || chatId;
    await respond(`⏸️ Stopped auto-reply for *${label}*. Send \`.start\` there to resume.`);
    return;
  }

  if (cmd === "start" || cmd === "resume") {
    const contact = isSelfChat ? null : await resolveUserContact(sock, msg, chatId);
    const drop = new Set([chatId, contact?.mentionJid].filter(Boolean));
    state.pausedChats = state.pausedChats.filter((id) => !drop.has(id));
    await saveBotState(state, accountId);
    const label = contact?.phoneLabel || chatId;
    await respond(`▶️ Resumed auto-reply for *${label}*.`);
    return;
  }

  if (cmd === "stopall") {
    state.globalPaused = true;
    await saveBotState(state, accountId);
    await respond("🛑 Global auto-reply *PAUSED* for all DMs.");
    return;
  }

  if (cmd === "startall") {
    state.globalPaused = false;
    await saveBotState(state, accountId);
    await respond("✅ Global auto-reply *ACTIVE* for all DMs.");
    return;
  }

  if (cmd === "warnon") {
    state.warnEnabled = true;
    await saveBotState(state, accountId);
    await respond("🔔 DM Guard warning enabled.");
    return;
  }

  if (cmd === "warnoff") {
    state.warnEnabled = false;
    await saveBotState(state, accountId);
    await respond("🔕 DM Guard warning disabled.");
    return;
  }

  if (cmd === "whitelist") {
    const contact = isSelfChat ? null : await resolveUserContact(sock, msg, chatId);
    const preferredId =
      contact?.mentionJid && contact.mentionJid.endsWith("@s.whatsapp.net")
        ? contact.mentionJid
        : chatId;
    if (preferredId !== chatId) {
      state.whitelistedChats = state.whitelistedChats.filter((id) => id !== chatId);
    }
    if (!state.whitelistedChats.includes(preferredId)) state.whitelistedChats.push(preferredId);
    dmGuard.resetUser(chatId);
    dmGuard.resetUser(preferredId);
    await saveBotState(state, accountId);
    const label = contact?.phoneLabel || chatId;
    await respond(`🛡️ Whitelisted *${label}* (exempt from warnings & auto-block).`);
    return;
  }

  if (cmd === "unwhitelist") {
    const contact = isSelfChat ? null : await resolveUserContact(sock, msg, chatId);
    const drop = new Set([chatId, contact?.mentionJid].filter(Boolean));
    state.whitelistedChats = state.whitelistedChats.filter((id) => !drop.has(id));
    await saveBotState(state, accountId);
    const label = contact?.phoneLabel || chatId;
    await respond(`Removed *${label}* from whitelist.`);
    return;
  }

  if (cmd === "unblock") {
    try {
      const contact = isSelfChat ? null : await resolveUserContact(sock, msg, chatId);
      await sock.updateBlockStatus(chatId, "unblock");
      dmGuard.resetUser(chatId);
      if (contact?.mentionJid) dmGuard.resetUser(contact.mentionJid);
      const label = contact?.phoneLabel || chatId;
      await respond(`🔓 Unblocked *${label}* and reset their message counter.`);
    } catch (err) {
      await respond(`❌ Could not unblock: ${err.message}`);
    }
    return;
  }

  if (cmd === "clear") {
    clearHistory(accountId, chatId);
    await respond(`🧹 Cleared RAM chat history for *${await resolveTargetLabel()}*.`);
    return;
  }

  if (cmd === "recap") {
    const label = await resolveTargetLabel();
    const hist = getHistory(accountId, chatId);
    if (hist.length === 0) {
      await notifySelf(`📭 No recent messages in RAM for *${label}*.`);
      return;
    }
    const transcript = hist.map((h) => `${h.role}: ${h.content}`).join("\n");
    const summary = await summarizeText(transcript, "groq");
    await notifySelf(`📋 *DM Recap (${label})*\n\n${summary}`);
    return;
  }

  if (cmd === "setwarn") {
    if (!arg) {
      const defLang = state.defaultLanguage || "english";
      const cur = (state.warnMessage || WARN_TEMPLATES_BY_LANG[defLang] || WARN_TEMPLATES_BY_LANG.english)
        .replaceAll("{owner}", ownerName)
        .replaceAll("{botName}", BOT_NAME);
      await respond(`Current warning message:\n\n${cur}\n\nUse \`.setwarn <text>\` or \`.setwarn reset\`.`);
      return;
    }
    if (arg.toLowerCase() === "reset") {
      state.warnMessage = null;
      await saveBotState(state, accountId);
      await respond("🔄 Reset DM warning message to default.");
    } else {
      state.warnMessage = arg;
      await saveBotState(state, accountId);
      await respond(`🔔 Updated DM warning message:\n\n${arg}`);
    }
    return;
  }

  if (cmd === "setimg") {
    const quoted = getQuotedMessage(msg);
    if (!arg && quoted?.message?.imageMessage) {
      try {
        const buf = await downloadMediaMessage(quoted, "buffer", {});
        state.warnImageBase64 = buf.toString("base64");
        state.warnImageUrl = null;
        await saveBotState(state, accountId);
        await respond("🖼️ Saved replied photo as your start/warning image!");
      } catch (err) {
        await respond(`❌ Could not save image: ${err.message}`);
      }
      return;
    }
    if (!arg) {
      const srcLabel = state.warnImageBase64
        ? "Saved WhatsApp Photo ✅"
        : state.warnImageUrl || "Default (.env START_IMAGE_URL / banner.jpg)";
      await respond(
        `🖼️ Current warning image:\n\`${srcLabel}\`\n\nUsage:\n• Reply to any photo with \`.setimg\`\n• \`.setimg <url>\`\n• \`.setimg reset\``
      );
      return;
    }
    if (arg.toLowerCase() === "reset") {
      state.warnImageUrl = null;
      state.warnImageBase64 = null;
      await saveBotState(state, accountId);
      await respond("🔄 Reset warning image to default.");
    } else {
      state.warnImageUrl = arg;
      state.warnImageBase64 = null;
      await saveBotState(state, accountId);
      await respond(`🖼️ Updated warning image URL:\n\`${arg}\``);
    }
    return;
  }

  if (cmd === "setlimit") {
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > 50) {
      await respond(`Usage: \`.setlimit <1-50>\` (default is \`${DEFAULT_MESSAGE_LIMIT}\`).`);
      return;
    }
    state.maxAiReplies = n;
    await saveBotState(state, accountId);
    await respond(`🔢 Updated DM block threshold to \`${n}\` messages.`);
    return;
  }

  if (cmd === "setdelay") {
    if (!arg) {
      const cur =
        state.replyDelayMin === state.replyDelayMax
          ? `${state.replyDelayMin}s`
          : `${state.replyDelayMin}-${state.replyDelayMax}s`;
      await respond(
        `⏱️ Current reply delay: \`${cur}\`\n\nUsage:\n• \`.setdelay 5\` (fixed 5s delay)\n• \`.setdelay 5-12\` (random 5–12s delay)\n• \`.setdelay 0\` (minimal typing delay only)`
      );
      return;
    }
    const match = arg.match(/^(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?$/);
    if (!match) {
      await respond("⚠️ Usage: `.setdelay <seconds>` or `.setdelay <min>-<max>` (0 to 120s).");
      return;
    }
    const minSec = Math.min(120, Math.max(0, Number(match[1])));
    const maxSec = match[2] !== undefined ? Math.min(120, Math.max(minSec, Number(match[2]))) : minSec;
    state.replyDelayMin = minSec;
    state.replyDelayMax = maxSec;
    await saveBotState(state, accountId);
    const label = minSec === maxSec ? `${minSec}s` : `${minSec}-${maxSec}s`;
    await respond(`⏱️ Updated DM reply time delay to \`${label}\`.`);
    return;
  }

  if (cmd === "fav") {
    let targetKey = arg ? normalizeUserKey(arg) : "";
    if (!targetKey && !isSelfChat) {
      const contact = await resolveUserContact(sock, msg, chatId);
      targetKey = contact.rawDigits || normalizeUserKey(chatId);
    }
    if (!targetKey) {
      await respond("⚠️ Usage:\n• Inside a DM: `.fav`\n• From Self-Chat: `.fav <phone>`");
      return;
    }
    state.favUsers = Array.isArray(state.favUsers) ? state.favUsers : [];
    if (!state.favUsers.includes(targetKey)) {
      state.favUsers.push(targetKey);
      await saveBotState(state, accountId);
    }
    const name = getCachedContactName(targetKey);
    const label = name ? `${name} (+${targetKey})` : `+${targetKey}`;
    await respond(
      `💖 Added *${label}* to *Favourite Users*!\n_Jaid Maiden will treat them extra warmly and sweetly._`
    );
    return;
  }

  if (cmd === "unfav") {
    let targetKey = arg ? normalizeUserKey(arg) : "";
    if (!targetKey && !isSelfChat) {
      const contact = await resolveUserContact(sock, msg, chatId);
      targetKey = contact.rawDigits || normalizeUserKey(chatId);
    }
    if (!targetKey) {
      await respond("⚠️ Usage:\n• Inside a DM: `.unfav`\n• From Self-Chat: `.unfav <phone>`");
      return;
    }
    state.favUsers = (state.favUsers || []).filter((id) => id !== targetKey);
    await saveBotState(state, accountId);
    await respond(`Removed \`+${targetKey}\` from Favourite Users.`);
    return;
  }

  if (cmd === "favusers") {
    const favs = Array.isArray(state.favUsers) ? state.favUsers : [];
    if (favs.length === 0) {
      await respond("💖 No favourite users yet.\nUse `.fav` inside a DM or `.fav <phone>` to add one!");
      return;
    }
    const lines = favs.map((k, idx) => {
      const name = getCachedContactName(k);
      return `${idx + 1}. 💖 ${name ? `*${name}* (\`+${k}\`)` : `\`+${k}\``}`;
    });
    await respond(`💖 *Favourite Users (${favs.length}):*\n\n${lines.join("\n")}`);
    return;
  }

  if (cmd === "noblock" || cmd === "friend" || cmd === "vip") {
    const targetKey = arg ? normalizeUserKey(arg) : !isSelfChat ? normalizeUserKey(chatId) : "";
    if (!targetKey) {
      await respond("⚠️ Usage:\n• Inside a DM: `.noblock`\n• From Self-Chat: `.noblock <phone>`");
      return;
    }
    const targetJid = arg && !chatId.startsWith(targetKey) ? `${targetKey}@s.whatsapp.net` : chatId;
    if (!state.whitelistedChats.includes(targetJid)) {
      state.whitelistedChats.push(targetJid);
    }
    state.userLimits = state.userLimits || {};
    state.userTypes = state.userTypes || {};
    state.userLimits[targetKey] = -1;
    state.userTypes[targetKey] = "friendly";
    dmGuard.resetUser(targetJid);
    await saveBotState(state, accountId);
    await respond(
      `💚 *No-Block + Normal Chat Enabled* for \`${targetKey}\`!\n• Never auto-blocks\n• Chat Type: \`friendly\``
    );
    return;
  }

  if (cmd === "resetuser") {
    const targetKey = arg ? normalizeUserKey(arg) : !isSelfChat ? normalizeUserKey(chatId) : "";
    if (!targetKey) {
      await respond("⚠️ Usage:\n• Inside a DM: `.resetuser`\n• From Self-Chat: `.resetuser <phone>`");
      return;
    }
    state.whitelistedChats = state.whitelistedChats.filter((id) => normalizeUserKey(id) !== targetKey);
    if (state.userLimits) delete state.userLimits[targetKey];
    if (state.userTypes) delete state.userTypes[targetKey];
    if (state.userLanguages) delete state.userLanguages[targetKey];
    dmGuard.resetUser(`${targetKey}@s.whatsapp.net`);
    dmGuard.resetUser(chatId);
    await saveBotState(state, accountId);
    await respond(
      `🔄 Reset \`${targetKey}\` back to default (\`maid\`, block after \`${state.maxAiReplies}\` msgs).`
    );
    return;
  }

  if (cmd === "userlimit" || cmd === "setblock") {
    const tokens = arg.split(/\s+/).filter(Boolean);
    let targetKey = isSelfChat ? "" : normalizeUserKey(chatId);
    let valToken = "";

    if (tokens.length >= 2) {
      targetKey = normalizeUserKey(tokens[0]);
      valToken = tokens[1].toLowerCase();
    } else if (tokens.length === 1 && !isSelfChat) {
      valToken = tokens[0].toLowerCase();
    }

    if (!targetKey || !valToken) {
      await respond(
        "⚠️ Usage:\n• Inside a DM: `.userlimit <1-100 | unlimited | reset>`\n• From Self-Chat: `.userlimit <phone> <1-100 | unlimited | reset>`"
      );
      return;
    }

    state.userLimits = state.userLimits || {};
    if (valToken === "reset" || valToken === "default") {
      delete state.userLimits[targetKey];
      await saveBotState(state, accountId);
      await respond(`🔄 Reset message limit for \`${targetKey}\` to default (\`${state.maxAiReplies}\`).`);
      return;
    }

    if (valToken === "unlimited" || valToken === "inf" || valToken === "-1") {
      state.userLimits[targetKey] = -1;
      await saveBotState(state, accountId);
      await respond(`♾️ Set message limit for \`${targetKey}\` to *unlimited* (no message-count block).`);
      return;
    }

    const n = Number(valToken);
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      await respond("⚠️ Limit must be `1-500`, `unlimited`, or `reset`.");
      return;
    }
    state.userLimits[targetKey] = n;
    await saveBotState(state, accountId);
    await respond(`🔢 User \`${targetKey}\` can now exchange up to \`${n}\` messages before block.`);
    return;
  }

  if (cmd === "usertype") {
    const tokens = arg.split(/\s+/).filter(Boolean);
    let targetKey = isSelfChat ? "" : normalizeUserKey(chatId);
    let modeVal = "";

    if (tokens.length >= 2 && /^\+?\d{7,15}$/.test(tokens[0])) {
      targetKey = normalizeUserKey(tokens[0]);
      modeVal = arg.slice(tokens[0].length).trim();
    } else if (tokens.length >= 1 && !isSelfChat) {
      modeVal = arg.trim();
    }

    if (!targetKey || !modeVal) {
      const modeList = Object.keys(USER_TYPE_MODES)
        .map((m) => `\`${m}\``)
        .join(", ");
      await respond(
        `⚠️ Usage:\n• Inside a DM: \`.usertype <mode | custom text | reset>\`\n• From Self-Chat: \`.usertype <phone> <mode | custom text | reset>\`\n\nAvailable presets: ${modeList}`
      );
      return;
    }

    state.userTypes = state.userTypes || {};
    if (modeVal.toLowerCase() === "reset" || modeVal.toLowerCase() === "default") {
      delete state.userTypes[targetKey];
      await saveBotState(state, accountId);
      await respond(`🔄 Reset chat type for \`${targetKey}\` to default (\`maid\`).`);
      return;
    }

    const normalizedPreset = USER_TYPE_MODES[modeVal.toLowerCase()] ? modeVal.toLowerCase() : modeVal;
    state.userTypes[targetKey] = normalizedPreset;
    await saveBotState(state, accountId);
    await respond(`🎭 Set conversation type for \`${targetKey}\` to:\n\`${normalizedPreset}\``);
    return;
  }

  if (cmd === "setlang" || cmd === "lang") {
    if (!arg) {
      await respond(
        `🌐 Current default language: \`${state.defaultLanguage || "english"}\`\n\n` +
          `Choose one:\n` +
          `1. \`hindi\`\n` +
          `2. \`hindi+english\`\n` +
          `3. \`english\`\n` +
          `4. \`urdu\`\n\n` +
          `Usage: \`.setlang 2\` or \`.setlang hindi+english\``
      );
      return;
    }
    if (arg.toLowerCase() === "reset") {
      state.defaultLanguage = ALLOWED_LANGUAGES[DEFAULT_LANGUAGE] || "english";
      await saveBotState(state, accountId);
      await respond(`🔄 Reset default language to \`${state.defaultLanguage}\`.`);
      return;
    }
    const chosen = ALLOWED_LANGUAGES[arg.trim().toLowerCase()];
    if (!chosen) {
      await respond(
        "❌ Only these 4 languages are allowed:\n1. `hindi`\n2. `hindi+english`\n3. `english`\n4. `urdu`"
      );
      return;
    }
    state.defaultLanguage = chosen;
    await saveBotState(state, accountId);
    await respond(`🌐 Default reply language set to *${chosen}*!`);
    return;
  }

  if (cmd === "userlang") {
    const tokens = arg.split(/\s+/).filter(Boolean);
    let targetKey = isSelfChat ? "" : normalizeUserKey(chatId);
    let langToken = "";

    if (tokens.length >= 2) {
      targetKey = normalizeUserKey(tokens[0]);
      langToken = tokens.slice(1).join("").toLowerCase();
    } else if (tokens.length === 1 && !isSelfChat) {
      langToken = tokens[0].toLowerCase();
    }

    if (!targetKey || !langToken) {
      await respond(
        "⚠️ Usage:\n" +
          "• Inside a DM: `.userlang <1|2|3|4 | hindi|hindi+english|english|urdu | reset>`\n" +
          "• From Self-Chat: `.userlang <phone> <1|2|3|4 | hindi|hindi+english|english|urdu | reset>`\n\n" +
          "Allowed languages:\n1. `hindi`\n2. `hindi+english`\n3. `english`\n4. `urdu`"
      );
      return;
    }

    state.userLanguages = state.userLanguages || {};
    if (langToken === "reset" || langToken === "default") {
      delete state.userLanguages[targetKey];
      await saveBotState(state, accountId);
      await respond(
        `🔄 Reset language for \`${targetKey}\` to default (\`${state.defaultLanguage || "english"}\`).`
      );
      return;
    }

    const chosen = ALLOWED_LANGUAGES[langToken];
    if (!chosen) {
      await respond(
        "❌ Only these 4 languages are supported:\n1. `hindi`\n2. `hindi+english`\n3. `english`\n4. `urdu`"
      );
      return;
    }

    state.userLanguages[targetKey] = chosen;
    await saveBotState(state, accountId);
    await respond(`🗣️ User \`${targetKey}\` will now get replies strictly in *${chosen}*!`);
    return;
  }

  if (cmd === "usercfg") {
    const targetKey = arg ? normalizeUserKey(arg) : !isSelfChat ? normalizeUserKey(chatId) : "";
    if (targetKey) {
      const limit = state.userLimits?.[targetKey];
      const limitStr = limit === -1 ? "unlimited" : limit !== undefined ? String(limit) : `${state.maxAiReplies} (default)`;
      const typeStr = state.userTypes?.[targetKey] || "maid (default)";
      const langStr = state.userLanguages?.[targetKey] || `${state.defaultLanguage || "english"} (default)`;
      await respond(
        `👤 *User Config (\`${targetKey}\`)*\n` +
          `• Message Limit: \`${limitStr}\`\n` +
          `• Chat Type: \`${typeStr}\`\n` +
          `• Language: \`${langStr}\``
      );
      return;
    }

    const keys = new Set([
      ...Object.keys(state.userLimits || {}),
      ...Object.keys(state.userTypes || {}),
      ...Object.keys(state.userLanguages || {}),
    ]);
    if (keys.size === 0) {
      await respond(
        `👤 No per-user overrides set.\n• Default limit: \`${state.maxAiReplies}\`\n• Default type: \`maid\`\n• Default language: \`${state.defaultLanguage || "english"}\``
      );
      return;
    }
    const lines = [...keys].map((k) => {
      const lim = state.userLimits?.[k];
      const limStr = lim === -1 ? "unlimited" : lim !== undefined ? String(lim) : `default(${state.maxAiReplies})`;
      const typStr = state.userTypes?.[k] || "maid";
      const lngStr = state.userLanguages?.[k] || state.defaultLanguage || "english";
      return `• \`${k}\` — Limit: \`${limStr}\` | Type: \`${typStr}\` | Lang: \`${lngStr}\``;
    });
    await respond(`👥 *Custom User Rules (${keys.size}):*\n\n${lines.join("\n")}`);
    return;
  }

  if (cmd === "afk") {
    dmGuard.forceAfk = true;
    state.afkReason = arg || DEFAULT_AFK_REASON;
    await saveBotState(state, accountId);
    await respond(`🌙 Forced AFK mode *ON*: \`${state.afkReason}\``);
    return;
  }

  if (cmd === "unafk") {
    dmGuard.forceAfk = false;
    state.afkReason = null;
    await saveBotState(state, accountId);
    await respond("👋 AFK mode *OFF*.");
    return;
  }

  if (cmd === "autoaway") {
    const val = arg.toLowerCase();
    if (val !== "on" && val !== "off") {
      await respond(
        `🤖 Auto-Away is currently *${state.autoAwayEnabled !== false ? "ON" : "OFF"}* (idle window: \`${state.idleMinutes ?? 2}\` min).\nUsage: \`.autoaway on\` or \`.autoaway off\``
      );
      return;
    }
    state.autoAwayEnabled = val === "on";
    await saveBotState(state, accountId);
    await respond(
      state.autoAwayEnabled
        ? `✅ Auto-Away *ON* — ${BOT_NAME} will automatically stay quiet when you're online or active within ${state.idleMinutes ?? 2}m.`
        : `🔔 Auto-Away *OFF* — ${BOT_NAME} will guard DMs even while you're online (unless paused with \`.stopall\`).`
    );
    return;
  }

  if (cmd === "setidle") {
    const mins = Number(arg);
    if (!Number.isFinite(mins) || mins < 0 || mins > 120) {
      await respond("⚠️ Usage: `.setidle <minutes>` (0 to 120, default `2`).");
      return;
    }
    state.idleMinutes = mins;
    await saveBotState(state, accountId);
    await respond(`⏱️ Auto-Away idle window set to \`${mins}\` minute(s).`);
    return;
  }

  if (cmd === "selfchat") {
    const val = arg.toLowerCase();
    if (val !== "on" && val !== "off") {
      await respond(
        `💬 Self-Chat AI is currently *${state.selfChatAiEnabled !== false ? "ON" : "OFF"}*.\nUsage: \`.selfchat on\` or \`.selfchat off\``
      );
      return;
    }
    state.selfChatAiEnabled = val === "on";
    await saveBotState(state, accountId);
    await respond(
      state.selfChatAiEnabled
        ? `✅ Self-Chat AI *ON* — ${BOT_NAME} will chat with you normally in Message Yourself.`
        : `🔕 Self-Chat AI *OFF* — Only \`.commands\` will run in Message Yourself until you send \`.selfchat on\`.`
    );
    return;
  }

  if (cmd === "summary" || cmd === "inbox" || cmd === "groups") {
    const low = arg.toLowerCase();
    const dayFilter =
      low === "today" || low === "aaj"
        ? "today"
        : low === "yesterday" || low === "kal"
        ? "yesterday"
        : "both";
    const digest = getActivityDigest(accountId, dayFilter);
    const label = dayFilter === "both" ? "Today & Yesterday" : dayFilter === "today" ? "Today" : "Yesterday";

    if (digest.dmSenders.length === 0 && digest.groups.length === 0) {
      await respond(`📭 No DMs or Group messages recorded for *${label}* yet.`);
      return;
    }

    const sections = [`📊 *WhatsApp Activity Summary (${label})*\n`];
    if (cmd !== "groups" && digest.dmSenders.length > 0) {
      sections.push(`*Direct Messages (${digest.totalDmCount}):*`);
      for (const d of digest.dmSenders.slice(0, 12)) {
        const lastSample = d.snippets[d.snippets.length - 1] || "";
        sections.push(
          `• *${d.senderName}* (${d.phoneLabel || "private"}) — ${d.count} msg(s)${lastSample ? `: _"${lastSample.slice(0, 70)}"_` : ""}`
        );
      }
      sections.push("");
    }

    if (cmd !== "inbox" && digest.groups.length > 0) {
      sections.push(`*Groups (${digest.groups.length} active):*`);
      for (const g of digest.groups.slice(0, 6)) {
        let gSummary = "";
        try {
          gSummary = await summarizeText(
            `Summarize this WhatsApp group "${g.groupName}" discussion in 1-2 short bullet lines:\n${g.messages.join("\n")}`,
            "groq"
          );
        } catch {
          gSummary = g.messages.slice(-2).join(" | ");
        }
        sections.push(`• *${g.groupName}* (${g.count} msgs):\n${gSummary}`);
      }
    }

    await respond(sections.join("\n"));
    return;
  }
  if (cmd === "persona") {
    if (!arg) {
      await respond("Usage: `.persona <new instructions>` or `.persona reset`");
      return;
    }
    if (arg.toLowerCase() === "reset") {
      state.customPersona = null;
      await saveBotState(state, accountId);
      await respond(`🔄 Reset personality to default ${BOT_NAME}.`);
    } else {
      state.customPersona = arg;
      await saveBotState(state, accountId);
      await respond(`🎭 Updated custom persona:\n\`${arg}\``);
    }
    return;
  }

  if (cmd === "ask" || cmd === "search") {
    if (!arg) {
      await respond(`⚠️ Usage: \`.${cmd} <query>\``);
      return;
    }
    const aiRes = await generateAiReply({
      accountId,
      chatId,
      userMessage: arg,
      ownerName,
      state,
      isSelfChat: true,
      useWebSearch: true,
      preferredEngine: "gemini",
      extraNote:
        "Answer clearly and concisely for Master using the live web search results.",
    });
    const sourcesBlock =
      aiRes.sources.length > 0 ? `\n\n🔗 *Sources:*\n${aiRes.sources.join("\n")}` : "";
    await sendSafe(chatId, { text: `🔍 *${arg}*\n\n${aiRes.text}${sourcesBlock}` }, quoteOpt);
    return;
  }

  if (cmd === "tr") {
    const quoted = getQuotedMessage(msg);
    const targetText = extractTextFromProto(quoted?.message);
    if (!targetText) {
      await respond("⚠️ Reply to a text message with `.tr [language]`.");
      return;
    }
    const targetLang = arg || "English";
    const aiRes = await generateAiReply({
      accountId,
      chatId,
      userMessage: `Translate the following text accurately into ${targetLang}. Output ONLY the translation:\n\n${targetText}`,
      ownerName,
      state,
      isSelfChat: true,
      extraNote: "Return only the clean translation.",
      saveToHistory: false,
    });
    await sendSafe(chatId, { text: aiRes.text }, quoteOpt);
    return;
  }

  if (cmd === "dl" || cmd === "video") {
    if (!arg) {
      await respond("⚠️ Usage: `.dl <video_url>`");
      return;
    }
    const statusMsg = await sendSafe(chatId, { text: `⏳ Downloading video from \`${arg}\`...` }, quoteOpt);
    let filePath = null;
    try {
      filePath = await downloadVideoWithYtDlp(arg, msg.key.id);
      const videoBuf = fs.readFileSync(filePath);
      await sendSafe(
        chatId,
        { video: videoBuf, caption: `🎥 Downloaded via ${BOT_NAME}\n🔗 ${arg}` },
        quoteOpt
      );
      if (statusMsg?.key) {
        await sock.sendMessage(chatId, { delete: statusMsg.key }).catch(() => {});
      }
    } catch (err) {
      await respond(`❌ Download failed: ${err.message}`);
    } finally {
      cleanupFile(filePath);
    }
    return;
  }

  // ─── Secretary: Notes ───────────────────────────────────────────────────────
  if (cmd === "note") {
    if (!arg.includes("|")) {
      await respond("⚠️ Format: `.note Title | Your note content`");
      return;
    }
    const [title, ...rest] = arg.split("|");
    await addNote(title, rest.join("|"), accountId);
    await respond(`📝 Note saved: *${title.trim()}*`);
    return;
  }

  if (cmd === "notes") {
    const notes = await getNotes(accountId);
    if (notes.length === 0) {
      await respond("📂 No saved notes found.");
      return;
    }
    const lines = notes.map((n, i) => `*${i + 1}. ${n.title}*\n${n.content}`).join("\n\n");
    await respond(`📑 *Saved Notes:*\n\n${lines}`);
    return;
  }

  if (cmd === "delnote") {
    if (!arg) {
      await respond("⚠️ Format: `.delnote Title`");
      return;
    }
    const ok = await deleteNote(arg, accountId);
    await respond(ok ? `🗑️ Note deleted: *${arg}*` : `❌ Note \`${arg}\` not found.`);
    return;
  }

  // ─── Secretary: Tasks ───────────────────────────────────────────────────────
  if (cmd === "task") {
    if (!arg) {
      await respond("⚠️ Format: `.task Finish report | by 5 PM`");
      return;
    }
    const [taskDesc, ...dueParts] = arg.split("|");
    const due = dueParts.join("|").trim();
    const id = await addTask(taskDesc, due, accountId);
    await respond(`✅ Task logged: *${taskDesc.trim()}*${due ? ` (Due: ${due})` : ""}\n🆔 ID: \`${id}\``);
    return;
  }

  if (cmd === "tasks") {
    const tasks = await getPendingTasks(accountId);
    if (tasks.length === 0) {
      await respond("🎉 No pending tasks!");
      return;
    }
    const lines = tasks
      .map((t) => `▫️ \`${t._id}\`: *${t.task}*${t.dueTime ? ` _(Due: ${t.dueTime})_` : ""}`)
      .join("\n");
    await respond(`📋 *Pending Tasks:*\n\n${lines}\n\n_Use \`.done <id>\` to complete._`);
    return;
  }

  if (cmd === "done") {
    if (!arg) {
      await respond("⚠️ Format: `.done <task_id>`");
      return;
    }
    const ok = await completeTask(arg, accountId);
    await respond(ok ? `✅ Task \`${arg}\` completed!` : `❌ Task \`${arg}\` not found.`);
    return;
  }

  // ─── Stickers ───────────────────────────────────────────────────────────────
  if (cmd === "savesticker") {
    const quoted = getQuotedMessage(msg);
    if (!quoted?.message?.stickerMessage) {
      await respond("⚠️ Reply to a sticker with `.savesticker <tag>`.");
      return;
    }
    if (!arg) {
      await respond("⚠️ Provide a tag name: `.savesticker happy`");
      return;
    }
    try {
      const buf = await downloadMediaMessage(quoted, "buffer", {});
      await saveStickerRecord(arg, buf.toString("base64"), accountId);
      await respond(`🎨 Sticker saved under tag \`${arg.toLowerCase()}\`.`);
    } catch (err) {
      await respond(`❌ Could not save sticker: ${err.message}`);
    }
    return;
  }

  if (cmd === "sticker") {
    if (!arg) {
      await respond("⚠️ Format: `.sticker <tag>`");
      return;
    }
    const buf = await getStickerBuffer(arg, accountId);
    if (!buf) {
      await respond(`❌ Sticker tag \`${arg}\` not found. Use \`.stickers\` to list.`);
      return;
    }
    await sendSafe(chatId, { sticker: buf }, quoteOpt);
    return;
  }

  if (cmd === "stickers") {
    const tags = await listStickerTags(accountId);
    await respond(
      tags.length > 0
        ? `🎨 *Saved Stickers:* ${tags.map((t) => `\`${t}\``).join(", ")}`
        : "📂 No stickers saved yet. Reply to a sticker with `.savesticker <tag>`."
    );
    return;
  }

  if (cmd === "delsticker") {
    if (!arg) {
      await respond("⚠️ Format: `.delsticker <tag>`");
      return;
    }
    const ok = await deleteStickerRecord(arg, accountId);
    await respond(ok ? `🗑️ Deleted sticker \`${arg}\`.` : `❌ Sticker \`${arg}\` not found.`);
    return;
  }

  if (cmd === "save") {
    const quoted = getQuotedMessage(msg);
    const qMsg = quoted?.message;
    if (!qMsg || (!qMsg.imageMessage && !qMsg.videoMessage && !qMsg.audioMessage && !qMsg.documentMessage)) {
      await respond("⚠️ Reply to an image, video, audio, or document with `.save`.");
      return;
    }
    try {
      const buf = await downloadMediaMessage(quoted, "buffer", {});
      const caption = extractTextFromProto(qMsg);
      if (qMsg.imageMessage) await notifySelf({ image: buf, caption });
      else if (qMsg.videoMessage) await notifySelf({ video: buf, caption });
      else if (qMsg.audioMessage) await notifySelf({ audio: buf, mimetype: "audio/mp4" });
      else if (qMsg.documentMessage) {
        await notifySelf({
          document: buf,
          fileName: qMsg.documentMessage.fileName || "file",
          mimetype: qMsg.documentMessage.mimetype || "application/octet-stream",
        });
      }
    } catch (err) {
      await respond(`❌ Failed to save media: ${err.message}`);
    }
    return;
  }

  if (cmd === "del") {
    const quoted = getQuotedMessage(msg);
    if (quoted?.key?.id) {
      await sock.sendMessage(chatId, {
        delete: { remoteJid: chatId, fromMe: true, id: quoted.key.id },
      }).catch(() => {});
    }
    return;
  }

  if (cmd === "info" || cmd === "id") {
    const quoted = getQuotedMessage(msg);
    const targetJid = quoted?.key?.participant || chatId;
    const contact = await resolveUserContact(sock, msg, targetJid);
    await respond(
      `🪪 *User Info*\n• Name: *${contact.displayName}*\n• Number: \`${contact.phoneLabel}\``
    );
  }
}
