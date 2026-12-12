import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Groq, { toFile } from "groq-sdk";
import { GoogleGenAI } from "@google/genai";
import { search as ddgSearch, SafeSearchType } from "duck-duck-scrape";
import { formatActivityContextForAi } from "./activityTracker.js";
import { getActiveCharacter } from "./characters.js";
import {
  BOT_NAME,
  DEFAULT_DM_SYSTEM_PROMPT,
  DEFAULT_SELF_SYSTEM_PROMPT,
  DIRTY_REGEX,
  GEMINI_API_KEY,
  GROQ_API_KEY,
  HUMAN_DM_CORE_RULES,
  HUMAN_FAV_VIP_RULES,
  LANGUAGE_INSTRUCTIONS,
  MAX_CACHED_CHATS,
  MAX_HISTORY,
  RUDE_REGEX,
  TIMEZONE,
  URGENT_REGEX,
  USER_TYPE_MODES,
} from "./config.js";

const execFileAsync = promisify(execFile);

const groq = GROQ_API_KEY ? new Groq({ apiKey: GROQ_API_KEY }) : null;
const gemini = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

const GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
const GEMINI_MODEL = "gemini-2.5-flash";

// RAM-only LRU chat histories (keyed by `${accountId}:${chatId}`)
const chatHistories = new Map();

function historyKey(accountId, chatId) {
  return `${accountId}:${chatId}`;
}

export function getHistory(accountId, chatId) {
  const key = historyKey(accountId, chatId);
  if (!chatHistories.has(key)) return [];
  const hist = chatHistories.get(key);
  chatHistories.delete(key);
  chatHistories.set(key, hist);
  return hist;
}

export function addHistory(accountId, chatId, role, content) {
  const key = historyKey(accountId, chatId);
  let hist = chatHistories.get(key);
  if (hist) {
    chatHistories.delete(key);
  } else {
    hist = [];
  }
  hist.push({ role, content });
  if (hist.length > MAX_HISTORY) {
    hist.splice(0, hist.length - MAX_HISTORY);
  }
  chatHistories.set(key, hist);

  while (chatHistories.size > MAX_CACHED_CHATS * 4) {
    const oldestKey = chatHistories.keys().next().value;
    chatHistories.delete(oldestKey);
  }
}

export function clearHistory(accountId, chatId) {
  if (chatId) {
    chatHistories.delete(historyKey(accountId, chatId));
  } else {
    for (const key of chatHistories.keys()) {
      if (key.startsWith(`${accountId}:`)) {
        chatHistories.delete(key);
      }
    }
  }
}

export function getCachedChatCount(accountId) {
  let count = 0;
  for (const key of chatHistories.keys()) {
    if (!accountId || key.startsWith(`${accountId}:`)) count += 1;
  }
  return count;
}

export function buildSystemPrompt({
  ownerName,
  state,
  isSelfChat = false,
  isFavUser = false,
  userType = null,
  userLanguage = null,
  extraNote = "",
  stickerTags = [],
}) {
  const { character: activeChar, botName } = getActiveCharacter(state, BOT_NAME);
  let prompt;
  if (isSelfChat) {
    const charFlavor = activeChar?.personality
      ? `\nYOUR CHARACTER PERSONALITY (${botName}):\n${activeChar.personality.replaceAll("{owner}", ownerName).replaceAll("{botName}", botName)}`
      : "";
    prompt =
      DEFAULT_SELF_SYSTEM_PROMPT.replaceAll("{owner}", ownerName).replaceAll("{botName}", botName) +
      charFlavor;
  } else if (userType && userType.toLowerCase() !== "maid") {
    const preset = USER_TYPE_MODES[userType.toLowerCase()];
    const modeInstruction = (preset || userType)
      .replaceAll("{owner}", ownerName)
      .replaceAll("{botName}", botName);
    prompt = `You are ${botName}, ${ownerName}'s personal companion looking after their WhatsApp.\nCONVERSATION MODE FOR THIS USER: ${modeInstruction}`;
  } else if (state.customPersona) {
    prompt = state.customPersona
      .replaceAll("{owner}", ownerName)
      .replaceAll("{botName}", botName);
  } else if (activeChar?.personality) {
    prompt = activeChar.personality
      .replaceAll("{owner}", ownerName)
      .replaceAll("{botName}", botName);
  } else {
    prompt = DEFAULT_DM_SYSTEM_PROMPT.replaceAll("{owner}", ownerName).replaceAll(
      "{botName}",
      botName
    );
  }

  if (!isSelfChat && (!userType || userType.toLowerCase() !== "full")) {
    if (isFavUser) {
      prompt += `\n${HUMAN_FAV_VIP_RULES.replaceAll("{owner}", ownerName)}`;
    } else {
      prompt += `\n${HUMAN_DM_CORE_RULES.replaceAll("{owner}", ownerName)}`;
    }
  }

  if (!isSelfChat && isFavUser) {
    prompt +=
      `\nSPECIAL FAVOURITE VIP: This person is someone ${ownerName} really loves/cherishes! ` +
      `Talk to them warmly, sweetly, and naturally according to their vibe — do NOT keep saying "${ownerName} is away, what do you want?" on every message. ` +
      `Only mention ${ownerName} is not around IF they actually ask where ${ownerName} is.`;
  }

  if (state.afkReason) {
    prompt += `\nCURRENT AWAY NOTE: ${ownerName} is away (${state.afkReason}).`;
  }

  if (!isSelfChat && userLanguage && LANGUAGE_INSTRUCTIONS[userLanguage]) {
    prompt += `\n${LANGUAGE_INSTRUCTIONS[userLanguage]}`;
  }

  if (!isSelfChat) {
    prompt +=
      "\nSIGNAL TAGS (append at the very end ONLY when applicable, never explain them):\n" +
      "- If the user's message is genuinely URGENT or an emergency, append `[URGENT]`.\n" +
      "- If the user is being rude, abusive, or insulting, append `[RUDE]`.\n" +
      "- If the user initiates dirty, sexual, explicit, or NSFW talk, append `[DIRTY]`.";
  }

  prompt += `\nIMPORTANT: NEVER include timestamps, dates, or 【...】 tags at the end of your replies unless the user explicitly asks what time or date it is.`;

  if (stickerTags.length > 0) {
    prompt += `\nAVAILABLE STICKER TAGS: ${stickerTags.join(", ")}. Include [STICKER: <tag>] only if appropriate.`;
  }

  if (extraNote) {
    prompt += `\n${extraNote}`;
  }

  return prompt;
}

export function extractFlags(replyText, userText = "") {
  const upper = replyText.toUpperCase();
  const isUrgent = upper.includes("[URGENT]") || URGENT_REGEX.test(userText);
  const isRude = upper.includes("[RUDE]") || RUDE_REGEX.test(userText);
  const isDirty = upper.includes("[DIRTY]") || DIRTY_REGEX.test(userText);

  let stickerTag = null;
  const stickerMatch = replyText.match(/\[STICKER:\s*([^\]]+)\]/i);
  if (stickerMatch) {
    stickerTag = stickerMatch[1].trim().toLowerCase();
  }

  const cleaned = replyText
    .replace(/\[(?:URGENT|RUDE|DIRTY)\]/gi, "")
    .replace(/\[STICKER:[^\]]*\]/gi, "")
    .trim();

  return { cleaned, isUrgent, isRude, isDirty, stickerTag };
}

export async function searchWeb(query, maxResults = 4) {
  try {
    const res = await ddgSearch(query, { safeSearch: SafeSearchType.MODERATE });
    const items = (res?.results || []).slice(0, maxResults);
    if (items.length > 0) {
      const summaryContext = items
        .map((r, i) => `[${i + 1}] ${r.title}\nSnippet: ${r.description || ""}\nURL: ${r.url}`)
        .join("\n\n");
      const sources = items.map((r, i) => `[${i + 1}] ${r.title}: ${r.url}`);
      return { summaryContext, sources };
    }
  } catch (err) {
    console.warn("[Search] duck-duck-scrape failed, trying Python ddgs fallback:", err.message);
  }

  try {
    const pyScript =
      "import json, sys; from ddgs import DDGS; " +
      "q = sys.argv[1]; n = int(sys.argv[2]); " +
      "print(json.dumps(list(DDGS().text(q, max_results=n))))";
    const { stdout } = await execFileAsync("python3", ["-c", pyScript, query, String(maxResults)], {
      timeout: 15_000,
    }).catch(() =>
      execFileAsync("python", ["-c", pyScript, query, String(maxResults)], { timeout: 15_000 })
    );
    const items = JSON.parse(stdout || "[]");
    if (items.length > 0) {
      const summaryContext = items
        .map((r, i) => `[${i + 1}] ${r.title}\nSnippet: ${r.body || ""}\nURL: ${r.href}`)
        .join("\n\n");
      const sources = items.map((r, i) => `[${i + 1}] ${r.title}: ${r.href}`);
      return { summaryContext, sources };
    }
  } catch (pyErr) {
    console.warn("[Search] Python ddgs fallback failed:", pyErr.message);
  }

  return { summaryContext: "", sources: [] };
}

export async function transcribeVoiceNote(audioBuffer, mimeType = "audio/ogg") {
  if (!groq || !audioBuffer?.length) return "";
  try {
    const ext = mimeType.includes("mp4") || mimeType.includes("m4a") ? "m4a" : "ogg";
    const file = await toFile(audioBuffer, `voice.${ext}`, { type: mimeType });
    const res = await groq.audio.transcriptions.create({
      file,
      model: "whisper-large-v3-turbo",
    });
    return (res?.text || "").trim();
  } catch (err) {
    console.warn("[AI] Voice transcription failed:", err.message);
    return "";
  }
}

async function callGroq(messages, temperature = 0.75, maxTokens = 550) {
  if (!groq) throw new Error("GROQ_API_KEY not configured");
  let lastErr;
  for (const model of GROQ_MODELS) {
    try {
      const completion = await groq.chat.completions.create({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
      });
      const text = completion.choices?.[0]?.message?.content?.trim();
      if (text) return text;
    } catch (err) {
      lastErr = err;
      console.warn(`[AI] Groq model ${model} failed: ${err.message}`);
    }
  }
  throw lastErr || new Error("All Groq models failed");
}

async function callGemini(systemPrompt, history, userContent) {
  if (!gemini) throw new Error("GEMINI_API_KEY not configured");
  const historyBlock = history
    .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`)
    .join("\n");
  const fullPrompt = [
    systemPrompt ? `System Instruction:\n${systemPrompt}` : "",
    historyBlock ? `Recent Conversation:\n${historyBlock}` : "",
    `User:\n${userContent}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const res = await gemini.models.generateContent({
    model: GEMINI_MODEL,
    contents: fullPrompt,
  });
  const text = res?.text?.trim();
  if (!text) throw new Error("Empty Gemini response");
  return text;
}

export async function generateAiReply({
  accountId = "primary",
  chatId,
  userMessage,
  ownerName,
  state,
  isSelfChat = false,
  isFavUser = false,
  userType = null,
  userLanguage = null,
  useWebSearch = false,
  extraNote = "",
  preferredEngine = "groq",
  stickerTags = [],
  saveToHistory = true,
}) {
  const systemPrompt = buildSystemPrompt({
    ownerName,
    state,
    isSelfChat,
    isFavUser,
    userType,
    userLanguage,
    extraNote,
    stickerTags,
  });
  const history = getHistory(accountId, chatId);

  let webContext = "";
  let sources = [];
  if (useWebSearch) {
    const searchRes = await searchWeb(userMessage);
    if (searchRes.summaryContext) {
      webContext = `\n\n[Live Web Search Results]:\n${searchRes.summaryContext}`;
      sources = searchRes.sources;
    }
  }

  let liveTimeContext = "";
  if (/\b(time|date|day|tarikh|samay|baje|baja|clock|waqt|kitna baja|kya time|aaj kya|aj kya)\b/i.test(userMessage)) {
    const nowLabel = new Intl.DateTimeFormat("en-IN", {
      timeZone: TIMEZONE || "Asia/Kolkata",
      weekday: "long",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(new Date());
    liveTimeContext = `\n\n[Live Current Date & Time (${TIMEZONE || "Asia/Kolkata"}): ${nowLabel}]`;
  }

  let activityContext = "";
  if (
    isSelfChat &&
    /\b(kisne|kisko|kiska|kisi\s*ne|kaun|kon|who|msg|msgs|message|messages|dm|dms|summary|inbox|recap|missed)\b/i.test(
      userMessage
    )
  ) {
    const dayFilter = /\byesterday|kal\b/i.test(userMessage) && !/\btoday|aaj|aj\b/i.test(userMessage)
      ? "yesterday"
      : /\btoday|aaj|aj\b/i.test(userMessage) && !/\byesterday|kal\b/i.test(userMessage)
      ? "today"
      : "both";
    const digest = formatActivityContextForAi(accountId, dayFilter);
    activityContext = `\n\n[Master's Real WhatsApp Inbox Activity (${dayFilter.toUpperCase()} — ONLY use this ground-truth data, NEVER say "nobody messaged" if senders are listed below)]:\n${digest}`;
  }

  const finalUserPrompt = `${userMessage}${liveTimeContext}${webContext}${activityContext}`;
  const messages = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: finalUserPrompt },
  ];

  const dmMaxTokens = !isSelfChat && (!userType || userType.toLowerCase() !== "full") ? 450 : 650;

  let reply = "";
  try {
    if (preferredEngine === "gemini" && gemini) {
      try {
        reply = await callGemini(systemPrompt, history, finalUserPrompt);
      } catch (gemErr) {
        console.warn(`[AI] Gemini failed (${gemErr.message}), falling back to Groq...`);
        reply = await callGroq(messages, 0.75, dmMaxTokens);
      }
    } else {
      try {
        reply = await callGroq(messages, 0.75, dmMaxTokens);
      } catch (groqErr) {
        if (gemini) {
          console.warn(`[AI] Groq failed (${groqErr.message}), falling back to Gemini...`);
          reply = await callGemini(systemPrompt, history, finalUserPrompt);
        } else {
          throw groqErr;
        }
      }
    }
  } catch (err) {
    console.error("[AI] Both AI engines failed:", err.message);
    return {
      text: "I'm sorry, my thoughts got a little scrambled just now—Master isn't active at the moment (maybe back in 10–20 minutes). Could you leave your message so I can pass it along? 🌸",
      sources: [],
    };
  }

  reply = reply.replace(/\s*【[^】]*\b(?:AM|PM|IST|20\d{2})\b[^】]*】/gi, "").trim();

  if (saveToHistory && reply) {
    addHistory(accountId, chatId, "user", userMessage);
    addHistory(accountId, chatId, "assistant", reply);
  }

  return { text: reply, sources };
}

export async function summarizeText(textToSummarize, preferredEngine = "gemini") {
  const systemPrompt =
    "You are Jaid Maiden, a gentle personal secretary. Summarize the text clearly with concise bullet points " +
    "highlighting key decisions, action items, dates, and important facts.";

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: textToSummarize },
  ];

  if (preferredEngine === "gemini" && gemini) {
    try {
      return await callGemini(systemPrompt, [], textToSummarize);
    } catch {
      return await callGroq(messages, 0.5, 650);
    }
  }
  try {
    return await callGroq(messages, 0.5, 650);
  } catch {
    if (gemini) return await callGemini(systemPrompt, [], textToSummarize);
    throw new Error("No AI provider configured");
  }
}

export function getAiStatus() {
  return {
    groqReady: Boolean(groq),
    geminiReady: Boolean(gemini),
  };
}
