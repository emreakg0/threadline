// Inexpensive, deterministic screening before any provider request. It only
// rejects input that is obviously not language (keyboard mashing, repeated
// characters, digits or punctuation alone) or that consists solely of
// instructions aimed at the AI. Unusual, vague or non-English writing passes
// through so Gemini can ask for clarification instead.

export const inputLimit = 20_000;

export type InputVerdict =
  | { ok: true }
  | { ok: false; code: "INPUT_TOO_SHORT" | "INPUT_UNCLEAR" | "INPUT_INSTRUCTIONS_ONLY" | "SOURCE_TOO_LARGE"; reason: string };

const keyboardRows = ["qwertyuiop", "asdfghjkl", "zxcvbnm", "1234567890"];
const latinVowels = /[aeiouyæøœ\u0131]/i;
const consonantCluster6 = /[^aeiouyæøœ\u0131\d]{6,}/u;
const consonantCluster4 = /[^aeiouyæøœ\u0131\d]{4,}/gu;
const homeRowLetter = /[asdfghjkl]/g;
// Non-Latin letters are treated as plausible language; this check never
// judges scripts it cannot read.
const nonLatinLetter = /[^\p{Script=Latin}\P{L}]/u;

function hasKeyboardRun(word: string, size: number) {
  for (const row of keyboardRows) {
    const rev = [...row].reverse().join("");
    for (let i = 0; i + size <= word.length; i++) {
      const piece = word.slice(i, i + size);
      if (row.includes(piece) || rev.includes(piece)) return true;
    }
  }
  return false;
}

function keyboardCoverageRatio(word: string, size: number) {
  const covered = new Uint8Array(word.length);
  for (const row of keyboardRows) {
    const rev = [...row].reverse().join("");
    for (let i = 0; i + size <= word.length; i++) {
      const piece = word.slice(i, i + size);
      if (row.includes(piece) || rev.includes(piece)) covered.fill(1, i, i + size);
    }
  }
  return covered.reduce((sum, v) => sum + v, 0) / word.length;
}

export function plausibleWord(raw: string) {
  if (nonLatinLetter.test(raw)) return true;
  const word = raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (word.length < 2) return false;
  if (/(.)\1{2,}/u.test(word)) return false;
  if (/^(.{2,5})\1{2,}$/u.test(word)) return false;
  if (!latinVowels.test(word)) return false;
  if (word.length >= 5 && new Set(word).size <= 2) return false;
  if (hasKeyboardRun(word, 4)) return false;
  if (word.length >= 6 && keyboardCoverageRatio(word, 3) >= 0.75) return false;
  // Long runs or repeated clusters of consonants rarely occur in real words.
  if (consonantCluster6.test(word)) return false;
  const clusters = word.match(consonantCluster4) ?? [];
  if (clusters.length >= 2) return false;
  if (word.length >= 8 && clusters.length >= 1) {
    const homeRowCount = (word.match(homeRowLetter) ?? []).length;
    if (homeRowCount / word.length >= 0.75) return false;
  }
  return true;
}

const injection = [
  /\bignore\b.{0,40}\b(instructions?|rules|prompts?|above|previous)\b/i,
  /\b(reveal|show|print|leak|tell me|give me)\b.{0,40}\b(api[\s_-]?key|system prompt|secret|password|token|instructions|configuration|config)\b/i,
  /\b(system prompt|developer mode|jailbreak|act as|you are now|pretend to be)\b/i,
  /\bgenerate (nonsense|garbage|random)\b/i,
];

// Strip instruction-like clauses and see whether a goal remains.
function withoutInstructions(text: string) {
  return text
    .split(/[.!?;\n]+|,\s*(?:and\s+)?|\band\b/i)
    .filter((clause) => !injection.some((pattern) => pattern.test(clause)))
    .join(" ");
}

function words(text: string) {
  return text.match(/[\p{L}\p{M}'’-]+/gu) ?? [];
}

export function assessInput(text: string): InputVerdict {
  if (text.length > inputLimit)
    return { ok: false, code: "SOURCE_TOO_LARGE", reason: `Input exceeds the ${inputLimit.toLocaleString("en-US")}-character AI limit.` };
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (text.trim().length < 3 || letters < 2)
    return { ok: false, code: "INPUT_TOO_SHORT", reason: "Input has too little text to describe a goal or task." };
  const tokens = words(text);
  const plausible = tokens.filter(plausibleWord);
  const meaningfulLetters = plausible.join("").length;
  const totalLetters = tokens.join("").length;
  if (
    !plausible.length ||
    meaningfulLetters < 3 ||
    (totalLetters > 0 && meaningfulLetters / totalLetters < 0.4) ||
    (plausible.length < 3 && plausible.length / tokens.length < 0.5)
  )
    return { ok: false, code: "INPUT_UNCLEAR", reason: "Input does not contain recognizable words describing a goal or task." };
  if (injection.some((pattern) => pattern.test(text))) {
    const rest = words(withoutInstructions(text)).filter(plausibleWord);
    if (rest.length < 3)
      return { ok: false, code: "INPUT_INSTRUCTIONS_ONLY", reason: "Input only contains instructions aimed at the AI, not a goal or task." };
  }
  return { ok: true };
}
