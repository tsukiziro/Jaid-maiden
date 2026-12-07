import http from "node:http";
import QRCode from "qrcode";
import { BOT_NAME, PORT } from "./config.js";

// Per-account web state: accountId -> { status, user, qrDataUrl, pairingCode, lastEventAt, lastError }
const accountsWeb = new Map();
const recentLogs = [];
let activePort = PORT;
const startedAt = Date.now();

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

export function startWebServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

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
