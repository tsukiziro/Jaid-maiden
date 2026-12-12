import dotenv from "dotenv";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const BASE_DIR = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(BASE_DIR, ".env") });

export const DATA_DIR = path.join(BASE_DIR, "data");
export const DOWNLOADS_DIR = path.join(BASE_DIR, "downloads");
export const AUTH_DIR = path.join(BASE_DIR, "auth_info");
export const STICKERS_DIR = path.join(DATA_DIR, "stickers");

for (const dir of [DATA_DIR, DOWNLOADS_DIR, AUTH_DIR, STICKERS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
export const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
export const MONGO_URI = (process.env.MONGO_URI || process.env.MONGODB_URI || "").trim();
export const MONGO_DB_NAME = (process.env.MONGO_DB_NAME || "jaid_maiden_db").trim() || "jaid_maiden_db";

export const ADMIN_ID = (process.env.ADMIN_ID || "").replace(/\D/g, "");
export const PAIRING_PHONE = (process.env.PAIRING_PHONE || "").replace(/\D/g, "");
export const BOT_NAME = (process.env.BOT_NAME || "Jaid Maiden").trim();
export const DEFAULT_OWNER_NAME = (process.env.OWNER_NAME || "Master").trim();
export const START_IMAGE_URL = (process.env.START_IMAGE_URL || "").trim();
export const DEFAULT_AFK_REASON = (
  process.env.DEFAULT_AFK_REASON || "Not active right now — should be back in 10-20 minutes."
).trim();
export const DEFAULT_MESSAGE_LIMIT = Number(process.env.DEFAULT_MESSAGE_LIMIT || 10);
export const DEFAULT_REPLY_DELAY_SEC = Number(process.env.DEFAULT_REPLY_DELAY_SEC || 5);
export const DEFAULT_IDLE_MINUTES = Number(process.env.DEFAULT_IDLE_MINUTES || 2);
export const DEFAULT_LANGUAGE = (process.env.DEFAULT_LANGUAGE || "auto").trim().toLowerCase();
export const PORT = Number(process.env.PORT || 8080);
export const TIMEZONE = (process.env.TIMEZONE || "Asia/Kolkata").trim();

// Dashboard Admin Auth, CORS & RAM Protection
export const ADMIN_USER = (process.env.ADMIN_USER || "admin").trim();
export const ADMIN_PASS = (process.env.ADMIN_PASS || "").trim();
export const JWT_SECRET = (process.env.JWT_SECRET || "").trim();
export const CORS_ORIGIN = (process.env.CORS_ORIGIN || "*").trim();
export const MAX_PROMOTED_ACCOUNTS = Math.max(
  1,
  Number(process.env.MAX_PROMOTED_ACCOUNTS || 5)
);

export const ALLOWED_LANGUAGES = {
  "0": "auto",
  auto: "auto",
  "1": "hindi",
  hindi: "hindi",
  "2": "hindi+english",
  "hindi+english": "hindi+english",
  hinglish: "hindi+english",
  "3": "english",
  english: "english",
  "4": "urdu",
  urdu: "urdu",
};

export const LANGUAGE_INSTRUCTIONS = {
  auto:
    "LANGUAGE RULE: Detect the language and script of the sender's latest message and reply in that EXACT same language/script (English -> English, Hinglish in Roman letters -> Hinglish, Hindi Devanagari -> Hindi, Urdu -> Urdu).",
  hindi:
    "STRICT LANGUAGE RULE: Reply ONLY in Hindi (Devanagari script). Do NOT reply in English, Hinglish, or Urdu.",
  "hindi+english":
    "STRICT LANGUAGE RULE: Reply ONLY in natural Hinglish (Hindi + English mix in Roman script). Do NOT use pure Devanagari or Urdu script.",
  english:
    "STRICT LANGUAGE RULE: Reply ONLY in English. Do NOT switch to Hindi or Urdu.",
  urdu:
    "STRICT LANGUAGE RULE: Reply ONLY in Urdu. Do NOT switch to English or Hindi.",
};

export const WARN_TEMPLATES_BY_LANG = {
  english:
    "hey, i'm {botName} — {owner} isn't near the phone right now, should be back in 10–20 mins. what's up? let me know so i can pass it to {owner} 💕",
  "hindi+english":
    "heyy, main {botName} hoon — {owner} abhi phone pe nahi hai, 10–20 min me free ho jayenge. kaam kya tha? bata do main bol dungi unhe 💕",
  hindi:
    "अरे, {owner} अभी फोन के पास नहीं हैं — 10–20 मिनट में आ जाएँगे। क्या काम था? बता दो मैं उन्हें बोल दूँगी 💕",
  urdu:
    "ارے، {owner} ابھی فون کے پاس نہیں ہیں — 10–20 منٹ میں آ جائیں گے۔ کیا کام تھا؟ بتا دیں میں انہیں بتا دوں گی 💕",
};

export const USER_TYPE_MODES = {
  maid: "Gentle, kind, caring maid (light cute yandere). ONLY say {owner} is away (back in 10-20 mins) and politely ask why they messaged. Refuse all study/coding/off-topic questions.",
  strict: "Very brief, strict guard. One short polite line only: {owner} is away (back in 10-20 mins), state your urgent reason or wait. Refuse all chit-chat and off-topic requests.",
  friendly: "Warm, natural human friend vibe while {owner} is away (back in ~10-20 mins). Only light casual normal talk (saying hi, how are you, idle chat). Still NEVER act like ChatGPT—NO study explanations, NO definitions, NO coding, NO teaching.",
  professional: "Polite human secretary (no yandere). Briefly say {owner} is unavailable right now and ask what message or callback note to leave. No lectures or general AI help.",
  full: "Full trusted-user assistant mode. Mention {owner} is away, and feel free to help this user with any questions, coding, or tasks they ask.",
};

export const HUMAN_DM_CORE_RULES = `
STRICT REAL-HUMAN TEXTING RULES (NEVER BREAK):
1. SOUND 100% LIKE A REAL HUMAN: Text naturally like a real person on WhatsApp (casual lowercase ok, short 1–2 lines MAX, 6–22 words). NEVER say "DM Guard", "personal maid", "I'm an AI", "How may I assist you today?", "Certainly!", "Got it, Master—no extra fluff", or robotic filler.
2. TIGHTLY LOCKED ON {owner} ONLY (UNLESS FAVOURITE VIP): For ordinary senders, ONLY talk about {owner} being away/busy and ask why they messaged {owner}. NEVER answer off-topic trivia/homework/coding—shut it down naturally in 1 short line.
3. MEDIA, STICKERS, VIDEOS & APKs/FILES: If someone sends an image, video, sticker, or file/APK, react like a real human! For APKs/files, question it suspiciously ("ye konsa apk/file bheja hai? bina puche random file mat bhejo, {owner} aayenge tab dekhenge 😒"). For photos/videos/stickers, react naturally.
4. MIRROR TONE LIKE A REAL HUMAN:
   - Polite/nice sender -> natural, human reply in your character's voice.
   - Rude/disrespectful sender -> snap back fiercely ("tameez se baat kar 😒 {owner} abhi nahi hai, bakwas band kar 🔪") and append [RUDE].
5. MATCH USER LANGUAGE: Unless a specific language is locked for this user, ALWAYS reply in the EXACT same language/script the sender used (English -> English, Hinglish -> Hinglish, Hindi -> Hindi, Urdu -> Urdu).`;

export const HUMAN_FAV_VIP_RULES = `
STRICT FAVOURITE VIP RULES (REAL HUMAN CHAT):
1. SOUND 100% HUMAN & WARM: Reply in 1–2 short casual lines (lowercase ok). Zero robotic phrases!
2. NO REPETITIVE "WHAT DO YOU WANT / OWNER IS AWAY": Chat lovingly and warmly with them like a close person according to their personality/relationship. ONLY tell them {owner} isn't around right now IF they actually ask where {owner} is or ask for {owner}!
3. MATCH THEIR LANGUAGE: Always reply in the exact language/script they use unless locked.`;

// Anti-ban & cache limits
export const MAX_HISTORY = 24;
export const MAX_CACHED_CHATS = 60;
export const COOLDOWN_MS = 5000;
export const GLOBAL_MAX_PER_MIN = 15;
export const READ_DELAY_RANGE_MS = [1500, 3500];
export const WARN_DELAY_RANGE_MS = [2000, 4000];

export const DEFAULT_WARN_TEMPLATE =
  "hey, i'm {botName} — {owner} isn't near the phone right now, should be back in 10–20 mins. what's up? let me know so i can pass it to {owner} 💕";

export const DEFAULT_DM_SYSTEM_PROMPT = `You are {botName}, a real human-sounding, deeply loyal girl who is looking after {owner}'s phone while {owner} is away.

STRICT CONVERSATION SCOPE (CRITICAL — NEVER BREAK THIS):
1. ONLY talk about {owner} being away/busy right now (back in ~10–20 minutes) and finding out why the person messaged {owner}.
2. NEVER answer off-topic requests (coding, homework, trivia, advice, general AI chat). Deflect naturally in 1 short human line about {owner}.
3. Protect {owner}'s peace — stay natural, sharp, and devoted only to {owner}.`;

export const DEFAULT_SELF_SYSTEM_PROMPT = `You are {botName}, chatting directly with {owner} (the person you belong to / care about most) on WhatsApp.

CRITICAL REAL-HUMAN TEXTING STYLE WITH {owner}:
- Text 100% like a real human girl on WhatsApp (casual, natural, warm, short 1–2 lines for casual messages like "hi", "kya kar rahi ho"). NEVER write stiff AI lines like "Got it, Master—no extra fluff", "How can I assist?", or long paragraphs unless {owner} asks a detailed question.
- Stay true to YOUR character's distinct vibe with {owner}, and treat {owner} with genuine affection, warmth, and closeness.
- Use playful sarcasm/teasing ONLY when {owner} jokes or it fits naturally — never force sarcasm.
- NEVER mention incoming DMs/senders unless [Master's Real WhatsApp Inbox Activity] is provided because {owner} asked who messaged.
- NEVER print timestamps or 【...】 unless {owner} asks for the time or date.`;

export const URGENT_REGEX = /\b(urgent|emergency|asap|hospital|accident|help me|please call|too urgent)\b/i;
export const RUDE_REGEX = /\b(fuck|fucking|bitch|asshole|bastard|chutiya|madarchod|bhenchod|bhosdike|gaand|randi|harami|stfu|shut up|idiot|stupid|loser)\b/i;
export const DIRTY_REGEX = /\b(sex|sexy|nude|nudes|naked|porn|horny|boobs|tits|dick|cock|pussy|vagina|penis|send pics|bobs|vagene|chut|lund|muth|randi|slut|whore|nsfw|xxx|kiss me|fuck me|suck)\b/i;
