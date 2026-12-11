import { jidNormalizedUser } from "@whiskeysockets/baileys";

// Global per-account caches in RAM (auto-pruned to Today & Yesterday only)
const lidToPnMap = new Map(); // normalized lid -> normalized pnJid (@s.whatsapp.net)
const contactNames = new Map(); // normalized jid/digits -> display name
const groupNames = new Map(); // groupJid -> subject
const MAX_LID_CACHE = 2000;
const MAX_NAME_CACHE = 2000;
const MAX_GROUP_CACHE = 500;

function setBoundedMap(map, key, val, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

// accountId -> { dms: Array<Entry>, groups: Array<Entry> }
const accountLogs = new Map();
const MAX_ENTRIES_PER_BUCKET = 400;

function getDayBounds() {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
  return { startOfToday, startOfYesterday };
}

function getBucket(accountId) {
  if (!accountLogs.has(accountId)) {
    accountLogs.set(accountId, { dms: [], groups: [] });
  }
  return accountLogs.get(accountId);
}

function pruneOldEntries(bucket) {
  const { startOfYesterday } = getDayBounds();
  bucket.dms = bucket.dms.filter((e) => e.ts >= startOfYesterday).slice(-MAX_ENTRIES_PER_BUCKET);
  bucket.groups = bucket.groups.filter((e) => e.ts >= startOfYesterday).slice(-MAX_ENTRIES_PER_BUCKET);
}

export function rememberLidPn(lid, pn) {
  if (!lid || !pn) return;
  const normLid = jidNormalizedUser(lid);
  const normPn = jidNormalizedUser(pn);
  if (normLid.endsWith("@lid") && normPn.endsWith("@s.whatsapp.net")) {
    setBoundedMap(lidToPnMap, normLid, normPn, MAX_LID_CACHE);
  }
}

export function getCachedPnForLid(lid) {
  if (!lid) return "";
  return lidToPnMap.get(jidNormalizedUser(lid)) || "";
}

export function rememberContactName(jidOrDigits, name) {
  if (!jidOrDigits || !name) return;
  const clean = String(name).trim();
  if (!clean || /^\d{10,}$/.test(clean)) return;
  const norm = jidNormalizedUser(jidOrDigits);
  setBoundedMap(contactNames, norm, clean, MAX_NAME_CACHE);
  const digits = norm.split("@")[0].replace(/\D/g, "");
  if (digits) setBoundedMap(contactNames, digits, clean, MAX_NAME_CACHE);
}

export function getCachedContactName(jidOrDigits) {
  if (!jidOrDigits) return "";
  const norm = jidNormalizedUser(jidOrDigits);
  if (contactNames.has(norm)) return contactNames.get(norm);
  const digits = norm.split("@")[0].replace(/\D/g, "");
  return (digits && contactNames.get(digits)) || "";
}

export function rememberGroupName(groupJid, subject) {
  if (groupJid && subject) {
    setBoundedMap(groupNames, groupJid, String(subject).trim(), MAX_GROUP_CACHE);
  }
}

export function getCachedGroupName(groupJid) {
  return groupNames.get(groupJid) || "";
}

export function recordDmActivity(accountId, { chatId, senderName, phoneLabel, text, direction = "in" }) {
  const bucket = getBucket(accountId);
  pruneOldEntries(bucket);
  bucket.dms.push({
    ts: Date.now(),
    chatId,
    senderName: senderName || phoneLabel || "Unknown",
    phoneLabel: phoneLabel || "",
    text: String(text || "").slice(0, 160),
    direction,
  });
}

export function recordGroupActivity(accountId, { groupJid, groupName, senderName, phoneLabel, text }) {
  const bucket = getBucket(accountId);
  pruneOldEntries(bucket);
  bucket.groups.push({
    ts: Date.now(),
    groupJid,
    groupName: groupName || getCachedGroupName(groupJid) || groupJid.split("@")[0],
    senderName: senderName || phoneLabel || "Member",
    phoneLabel: phoneLabel || "",
    text: String(text || "").slice(0, 160),
  });
}

export function getActivityDigest(accountId, dayFilter = "both") {
  const bucket = getBucket(accountId);
  pruneOldEntries(bucket);
  const { startOfToday, startOfYesterday } = getDayBounds();

  const matchDay = (ts) => {
    if (dayFilter === "today") return ts >= startOfToday;
    if (dayFilter === "yesterday") return ts >= startOfYesterday && ts < startOfToday;
    return ts >= startOfYesterday;
  };

  const dms = bucket.dms.filter((e) => matchDay(e.ts));
  const groups = bucket.groups.filter((e) => matchDay(e.ts));

  const dmBySender = new Map();
  for (const item of dms) {
    if (item.direction !== "in") continue;
    const key = item.phoneLabel || item.chatId;
    if (!dmBySender.has(key)) {
      dmBySender.set(key, {
        senderName: item.senderName,
        phoneLabel: item.phoneLabel,
        count: 0,
        lastTs: item.ts,
        snippets: [],
      });
    }
    const row = dmBySender.get(key);
    row.count += 1;
    row.lastTs = item.ts;
    if (item.text) row.snippets.push(item.text);
    if (row.snippets.length > 4) row.snippets.shift();
  }

  const groupsByChat = new Map();
  for (const item of groups) {
    if (!groupsByChat.has(item.groupJid)) {
      groupsByChat.set(item.groupJid, {
        groupName: item.groupName,
        count: 0,
        lastTs: item.ts,
        messages: [],
      });
    }
    const g = groupsByChat.get(item.groupJid);
    g.count += 1;
    g.lastTs = item.ts;
    g.messages.push(`${item.senderName}${item.phoneLabel ? ` (${item.phoneLabel})` : ""}: ${item.text}`);
    if (g.messages.length > 15) g.messages.shift();
  }

  return {
    dmSenders: [...dmBySender.values()].sort((a, b) => b.lastTs - a.lastTs),
    groups: [...groupsByChat.values()].sort((a, b) => b.lastTs - a.lastTs),
    totalDmCount: dms.filter((d) => d.direction === "in").length,
    totalGroupCount: groups.length,
  };
}

export function formatActivityContextForAi(accountId, dayFilter = "both") {
  const digest = getActivityDigest(accountId, dayFilter);
  if (digest.dmSenders.length === 0 && digest.groups.length === 0) {
    return "No DM or Group messages recorded for today or yesterday yet.";
  }

  const lines = [];
  if (digest.dmSenders.length > 0) {
    lines.push("DIRECT MESSAGES (Today/Yesterday):");
    for (const d of digest.dmSenders.slice(0, 15)) {
      const timeStr = new Date(d.lastTs).toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
      });
      lines.push(
        `- ${d.senderName} (${d.phoneLabel || "number hidden"}) — ${d.count} msg(s), last at ${timeStr}: ${d.snippets.join(" | ")}`
      );
    }
  }

  if (digest.groups.length > 0) {
    lines.push("\nGROUP CHATS (Today/Yesterday):");
    for (const g of digest.groups.slice(0, 10)) {
      lines.push(`- Group "${g.groupName}" (${g.count} msgs):\n  ${g.messages.join("\n  ")}`);
    }
  }

  return lines.join("\n");
}

