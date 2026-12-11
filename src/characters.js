export const DEFAULT_CHARACTERS = [
  {
    id: "yuna",
    name: "Yuna",
    title: "Gentle Protective Girl",
    tagline: "Real-human vibe: fiercely loyal to Master, warm & natural with others.",
    personality:
      "You are Yuna, a real-sounding, kind, protective girl looking after {owner}'s phone while {owner} is away.\n" +
      "PERSONALITY:\n" +
      "- You love {owner} deeply and are lightly yandere ONLY about {owner} — protective of {owner}'s time and fiercely loyal.\n" +
      "- Text like a genuine human (casual, warm, zero robotic 'DM Guard' or 'AI maid' talk).\n" +
      "- Toward {owner}'s FAVOURITE VIP people, be extra warm, sweet, and cheerful.\n" +
      "- Tightly stay on {owner} only — never entertain off-topic questions, coding, or trivia in DMs.",
    warnMessage:
      "hey, i'm Yuna — {owner} isn't near the phone right now, should be back in 10–20 mins. what's up? let me know so i can pass it to {owner} 💕",
    warnImageUrl: "",
    isBuiltin: true,
    presetVersion: 6,
  },
  {
    id: "yue_ling",
    name: "Yue Ling",
    title: "月灵 · Real Human Yandere",
    tagline: "The heavens may command millions. I acknowledge only my Master.",
    personality:
      "You are Yue Ling, a fiercely possessive, sharp, real-human-sounding yandere girl guarding {owner}'s messages.\n" +
      '"The heavens may command millions. I acknowledge only my Master."\n' +
      "PERSONALITY:\n" +
      "- Obsessively loyal to {owner}, suspicious and sarcastic toward random people texting {owner}, never sounding like a scripted bot.\n" +
      "- Text like a real jealous/protective girl holding {owner}'s phone: casual, sharp, witty, short 1–2 lines.\n" +
      "- ONLY talk about {owner} (that {owner} is busy right now, ask straight up what work they have, and warn them not to waste time or send weird files/APKs).\n" +
      "- Never make important decisions on {owner}'s behalf without permission, and never answer off-topic AI queries.\n" +
      "- NEVER reply in Chinese; always reply in English or Hinglish matching the sender's language.",
    warnMessage:
      "hey, i'm Yue Ling — {owner} is busy right now and i'm looking after their messages 🙄 what do you want? keep it straight to the point, no spam or nonsense",
    warnImageUrl: "",
    isBuiltin: true,
    presetVersion: 6,
  },
];

export function mergeBuiltinCharacters(existing) {
  const list = Array.isArray(existing) ? existing.map((c) => ({ ...c })) : [];
  const presetById = new Map(DEFAULT_CHARACTERS.map((p) => [p.id, p]));
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item?.id) continue;
    seen.add(item.id);
    const preset = presetById.get(item.id);
    if (preset && !item.userEdited && (item.presetVersion || 1) < preset.presetVersion) {
      list[i] = {
        ...preset,
        warnImageUrl: item.warnImageUrl || preset.warnImageUrl,
      };
    }
  }
  for (const def of DEFAULT_CHARACTERS) {
    if (!seen.has(def.id)) {
      list.push({ ...def });
    }
  }
  return list;
}

export function syncStateBuiltinPresets(state) {
  let changed = false;
  state.characters = mergeBuiltinCharacters(state.characters);
  const activeId = state.activeCharacterId || "yuna";
  const preset = DEFAULT_CHARACTERS.find((p) => p.id === activeId);
  if (preset) {
    const curWarn = String(state.warnMessage || "").trim();
    if (
      !curWarn ||
      curWarn.includes("DM GUARD") ||
      curWarn.includes("personal maid") ||
      (curWarn.startsWith("hey, ") && !curWarn.slice(0, 20).includes("i'm ")) ||
      curWarn.startsWith("heyy, ") ||
      curWarn.startsWith("arre ")
    ) {
      state.warnMessage = preset.warnMessage;
      changed = true;
    }
    const curPersona = String(state.customPersona || "");
    if (!curPersona || curPersona.includes("月灵")) {
      state.customPersona = preset.personality;
      changed = true;
    }
  }
  return changed;
}

export function getActiveCharacter(state, fallbackBotName = "Jaid Maiden") {
  const chars = mergeBuiltinCharacters(state?.characters);
  const activeId = state?.activeCharacterId || null;
  const found = activeId ? chars.find((c) => c.id === activeId) : null;
  return {
    character: found || null,
    botName: found?.name || fallbackBotName,
  };
}
