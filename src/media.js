import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DOWNLOADS_DIR } from "./config.js";

const execFileAsync = promisify(execFile);

export async function downloadVideoWithYtDlp(url, uniqueId) {
  const prefix = `video_${uniqueId}_${Date.now()}`;
  const outTemplate = path.join(DOWNLOADS_DIR, `${prefix}.%(ext)s`);

  await execFileAsync(
    "yt-dlp",
    [
      "-f",
      "best[ext=mp4][filesize<64M]/best[filesize<64M]/best[ext=mp4]/best",
      "--max-filesize",
      "64M",
      "--no-playlist",
      "-o",
      outTemplate,
      url,
    ],
    { timeout: 120_000 }
  );

  const files = fs.readdirSync(DOWNLOADS_DIR).filter((f) => f.startsWith(prefix));
  if (files.length === 0) {
    throw new Error("Download produced no file or exceeded 64MB WhatsApp limit.");
  }
  return path.join(DOWNLOADS_DIR, files[0]);
}

export function cleanupFile(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

export async function fetchImageBuffer(urlOrPath) {
  const clean = String(urlOrPath || "").trim();
  if (!clean) throw new Error("Empty image source");

  if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
    if (fs.existsSync(clean)) {
      return fs.readFileSync(clean);
    }
    throw new Error(`Local image not found: ${clean}`);
  }

  const res = await fetch(clean, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}
