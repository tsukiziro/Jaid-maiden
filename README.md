<div align="center">

![Jaid Maiden Banner](assets/banner.jpg)

# 🌸 Jaid Maiden — Multi-Account AI WhatsApp DM Guard & Maid Secretary

**A gentle, caring, lightly-yandere personal maid WhatsApp userbot that guards your DMs while you're away.**  
Powered by **Baileys**, **Groq AI**, **Gemini**, and **MongoDB** — with **Admin multi-user promotion**, **per-user limits/chat types/languages**, **configurable reply delays**, and **Render Docker hosting**.

</div>

---

## ✨ Core Features

* **Gentle Maid Persona (Light Yandere Touch):**
  * Tells incoming DM contacts that Master is currently away and should be back in **10–20 minutes**, and politely asks why they messaged.
  * **Strictly Scoped in DMs:** On the 2nd+ reply, responds directly to what the sender actually wrote while reminding/warning them Master is away—and refuses off-topic requests like coding, homework, or trivia.
* **10-Message Guard & Auto-Block:**
  * **1st DM:** Sends the gentle away warning + start image (configurable via `START_IMAGE_URL`, `.setimg <url>`, or replying to any photo with `.setimg`).
  * **Up to 10 Messages Total (Default):** Replies in character while checking for `[URGENT]`, `[DIRTY]` (instant block), and `[RUDE]` (3-strike block).
  * **After Limit Reached:** Sends a polite closing notice and **auto-blocks** the sender on WhatsApp.
  * **Block Notifications with Phone Number:** Sends an alert to your **Message Yourself (Self-Chat)** mentioning the blocked user's name, `+number`, and clickable `@mention`.
  * **Manual Reply Reset:** Whenever you manually reply from your phone, that contact's counter resets automatically.
* **Per-User Controls (Limit, Chat Type, Language & Delay):**
  * **Per-User Message Limit:** Set how many messages a specific contact gets before auto-block (`.userlimit`), or set `.noblock` / `.friend` so trusted contacts are never blocked and chat normally.
  * **Per-User Chat Type:** Choose `maid`, `strict`, `friendly`, `professional`, `full`, or custom instructions per contact (`.usertype`).
  * **4 Supported Languages:** Strictly lock replies globally or per user to **`1. hindi`**, **`2. hindi+english` (Hinglish)**, **`3. english`**, or **`4. urdu`** (`.setlang` / `.userlang`).
  * **Configurable Reply Time Delay:** Add a natural wait (fixed or range like `5-12` seconds) before replying (`.setdelay`).
* **Stealth DM Commands:**
  * Commands typed in external DMs (`.stop`, `.whitelist`, `.userlimit`, etc.) are automatically deleted for everyone so the other user never sees them, while confirmations go privately to your Self-Chat.
* **Admin & Multi-User Promotion (`ADMIN_ID`):**
  * Set `ADMIN_ID` in `.env` (your WhatsApp number with country code).
  * Run `.promote <phone>` (or `.promote <phone> pair`) so another user can link their own WhatsApp account via QR or 8-digit pairing code with isolated settings, notes, tasks, and DM guard.
* **Voice Notes, Search, Video Downloader, Stickers & Secretary:**
  * **Voice Note Transcription:** Automatically transcribes incoming voice notes via Groq `whisper-large-v3-turbo`.
  * **Real-Time Web Search & Translate:** `.ask <query>` / `.search <query>` (DuckDuckGo + AI) and `.tr [lang]`.
  * **Video Downloader:** `.dl <url>` using `yt-dlp`.
  * **Secretary Tools:** `.note`, `.notes`, `.delnote`, `.task`, `.tasks`, `.done`, `.recap`.
  * **Stickers & Media Saver:** `.savesticker <tag>`, `.sticker <tag>`, `.save`.
* **Render-Ready (MongoDB Auth Persistence + Docker):**
  * Stores WhatsApp credentials & Signal keys inside **MongoDB (`wa_auth`)** so logins survive Render restarts, with automatic local fallback (`./auth_info` + `./data`) if offline.
  * Built-in Web QR & Health Portal (`/` and `/health`).

---

## ⚙️ Environment Variables

Create a `.env` file locally (from `.env.example`) or add these in **Render → Environment**:

| Variable | Required | Description |
| :--- | :---: | :--- |
| `GROQ_API_KEY` | Yes | Groq API key from [console.groq.com](https://console.groq.com) |
| `MONGO_URI` | Recommended | MongoDB Atlas URI (required for persistent Render sessions; whitelist `0.0.0.0/0` in Atlas) |
| `MONGO_DB_NAME` | No | MongoDB database name (default: `jaid_maiden_db`) |
| `ADMIN_ID` | Recommended | Admin WhatsApp phone number with country code (e.g. `918984173079`) |
| `GEMINI_API_KEY` | No | Optional Gemini API key fallback from [aistudio.google.com](https://aistudio.google.com) |
| `BOT_NAME` | No | Assistant display name (default: `Jaid Maiden`) |
| `OWNER_NAME` | No | Fallback Master name before WhatsApp profile name loads (default: `Master`) |
| `START_IMAGE_URL` | No | Comma-separated warning image URL(s) (falls back to `assets/banner.jpg`) |
| `PAIRING_PHONE` | No | Optional phone number with country code to use 8-digit Pairing Code instead of QR |
| `DEFAULT_AFK_REASON` | No | Default away message reason |
| `DEFAULT_MESSAGE_LIMIT` | No | Default messages before auto-block (default: `10`) |
| `DEFAULT_REPLY_DELAY_SEC` | No | Default reply delay in seconds (default: `5`) |
| `DEFAULT_LANGUAGE` | No | Default reply language: `hindi`, `hindi+english`, `english`, or `urdu` |
| `PORT` | No | Web QR & health server port (default: `8080`) |

---

## 🚀 Quick Start (Local)

```powershell
npm install
npm start
```
1. Scan the QR code shown in your terminal (or open `http://localhost:8080` in your browser) via **WhatsApp → Linked Devices → Link a Device**.
2. Open your **Message Yourself** chat on WhatsApp and send `.help`!

---

## ☁️ Step-by-Step Render Deployment (Docker)

1. **Whitelist MongoDB Atlas IP:**
   * Go to [MongoDB Atlas](https://cloud.mongodb.com) → **Network Access** → **Add IP Address** → **Allow Access from Anywhere (`0.0.0.0/0`)** → **Confirm**. *(Ensure your cluster is active and not paused.)*
2. **Create Render Web Service:**
   * Sign in at [Render](https://render.com) → **New +** → **Web Service**.
   * Connect your GitHub repository (`tsukiziro/Jaid-maiden`).
   * Set **Language / Runtime** to **`Docker`** (Render will auto-detect the included `Dockerfile`).
   * Choose the **Free** instance type.
3. **Configure Environment Variables:**
   * Open **Environment** on your Render service and add:
     * `GROQ_API_KEY`
     * `MONGO_URI`
     * `MONGO_DB_NAME` = `jaid_maiden_db`
     * `ADMIN_ID` = your phone number with country code (e.g. `918984173079`)
     * *(Optional)* `GEMINI_API_KEY`, `START_IMAGE_URL`, `DEFAULT_LANGUAGE`, `DEFAULT_MESSAGE_LIMIT`, `DEFAULT_REPLY_DELAY_SEC`
4. **Deploy & Link WhatsApp:**
   * Click **Create Web Service** and wait for the Docker build to finish.
   * Open `https://<your-app>.onrender.com` in your browser and scan the live QR code from **WhatsApp → Linked Devices → Link a Device**.
5. **Prevent Free-Tier Sleep:**
   * Go to [UptimeRobot](https://uptimerobot.com) (free) → **Add New Monitor** → **HTTP(s)** → URL: `https://<your-app>.onrender.com/health` → Interval: **5 minutes**.

---

## 🛠️ Commands

Send any command in **Message Yourself** (or inside a DM — DM commands auto-delete for everyone):

| Command | Who | Description |
| :--- | :---: | :--- |
| `.help` / `.menu` / `.setting` / `.status` | Owner | Command guide, mobile menu, settings dashboard, and health |
| `.fav [phone]` / `.unfav` / `.favusers` | Owner | Add, remove, or list Favourite VIP users (treated extra warmly) |
| `.promote <phone> [pair]` | Admin | Promote user & start their Jaid Maiden WhatsApp session |
| `.demote <phone>` | Admin | Revoke user access & disconnect their session |
| `.users` | Admin | List promoted users & connection status |
| `.stop` / `.start` | Owner | Pause or resume auto-reply in current DM |
| `.stopall` / `.startall` | Owner | Pause or resume auto-reply everywhere |
| `.whitelist` / `.unwhitelist` | Owner | Exempt a DM from warnings & auto-block |
| `.noblock [phone]` / `.friend` | Owner | Never block this user & chat normally (`friendly` mode) |
| `.resetuser [phone]` | Owner | Reset user back to default `maid` mode & block limit |
| `.unblock` | Owner | Unblock user in current DM & reset counter |
| `.recap` | Owner | Summarize recent messages in current DM to Self-Chat |
| `.setlimit <1-50>` | Owner | Change default block limit (default `10`) |
| `.setdelay <sec\|min-max>` | Owner | Set reply time delay in seconds (default `5s`) |
| `.setlang <1-4\|lang>` | Owner | Set default language (`1. hindi`, `2. hindi+english`, `3. english`, `4. urdu`) |
| `.userlimit [phone] <n\|unlimited\|reset>` | Owner | Set custom message limit before blocking a specific user |
| `.usertype [phone] <mode\|custom\|reset>` | Owner | Set chat type (`maid`, `strict`, `friendly`, `professional`, `full`, or custom text) |
| `.userlang [phone] <1-4\|lang\|reset>` | Owner | Set reply language for a specific user (only those 4 supported) |
| `.usercfg [phone]` | Owner | Inspect custom per-user limits, chat types, and languages |
| `.setwarn <text\|reset>` / `.warnon` / `.warnoff` | Owner | Customize or toggle away warning message |
| `.setimg [url\|reset]` | Owner | Set warning image URL or reply to any photo with `.setimg` |
| `.afk [reason]` / `.unafk` | Owner | Force AFK mode on or clear AFK status |
| `.autoaway <on\|off>` / `.setidle <mins>` | Owner | Auto-pause DM replies while you are active/online (default `2m`) |
| `.selfchat <on\|off>` | Owner | Enable/disable AI chat in Self-Chat (commands always work) |
| `.summary [today\|yesterday]` | Owner | Summary of Today & Yesterday DMs (with numbers) & Group highlights |
| `.persona <text\|reset>` | Owner | Customize maid personality |
| `.ask <query>` / `.search <query>` | Owner | Live DuckDuckGo web search + AI answer |
| `.tr [lang]` | Owner | Reply to a message to translate it |
| `.dl <url>` | Owner | Download and send a video via `yt-dlp` |
| `.note Title \| Content` / `.notes` / `.delnote` | Owner | Save, list, or delete notes |
| `.task Desc [\| Due]` / `.tasks` / `.done <id>` | Owner | Manage tasks and reminders |
| `.savesticker <tag>` / `.sticker <tag>` / `.stickers` | Owner | Save, send, and list WhatsApp stickers |
| `.save` / `.del` / `.info` / `.clear` | Owner | Save media to Self-Chat, delete message, inspect JID, or clear RAM history |

---

<div align="center">

### Contact Me For Use Here

[![Telegram](https://img.shields.io/badge/Telegram-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/tsukiziro)
[![Instagram](https://img.shields.io/badge/Instagram-E4405F?style=for-the-badge&logo=instagram&logoColor=white)](https://instagram.com/tsukiziro)

</div>
