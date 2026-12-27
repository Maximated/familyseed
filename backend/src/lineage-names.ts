// How lineage names are compared — never how they're displayed: a lineage
// keeps exactly the name it was given, these keys only decide which names
// stand for the same family.

// Slavic surnames change their ending with gender — Jasiurkowski/
// Jasiurkowska, Kałużny/Kałużna, Novák/Nováková, Ivanov/Ivanova are each
// still one family — so an exact match alone would split every such family
// into a lineage per gender. Each rule turns the feminine form into the
// masculine one; the first that matches wins, so the specific endings sit
// before the generic adjective ending. Only lineage *keys* change, never a
// displayed name, so a key like "moliny" for "Molina" is harmless: two
// lineages are folded together only when both forms actually exist.
const GENDERED_SURNAME_RULES: Array<[feminine: RegExp, masculine: string]> = [
  // Polish -ski/-cki/-dzki (the -ska rule covers -cka/-dzka too).
  [/(?<=[sc]k|dzk)a$/u, "i"],
  // Czech/Slovak: Novák → Nováková.
  [/ová$/u, ""],
  // Russian/Bulgarian: Ivanov → Ivanova, Andreev → Andreeva.
  [/(?<=[oe]v)a$/u, ""],
  // Czech/Slovak adjectives: Černý → Černá.
  [/á$/u, "ý"],
  // Polish adjectives after k/g: Długi → Długa, Wielki → Wielka.
  [/(?<=[kg])a$/u, "i"],
  // Polish adjectives: Kałużny → Kałużna, Biały → Biała.
  [/(?<=[^aeiouyąęóáéíú])a$/u, "y"],
];

// Shortest stem a rule may leave behind, so short words ("Ana", "Pía") are
// never rewritten.
const MIN_STEM = 3;

// Every dash-like character a keyboard, a word processor or a GEDCOM export
// may have put in a compound surname ("Gil‐Sánchez" with a U+2010 looks
// identical to "Gil-Sánchez" but isn't the same string).
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

// "García (Toledo)" — a trailing parenthetical is how two unrelated families
// with the same surname are told apart. Only the last one counts, and only
// when something precedes it.
const QUALIFIER = /^(.*\S)\s*\(([^()]*)\)\s*$/;

// Spellings that are the same text to a reader: Unicode composition (an "á"
// typed vs. an "a" + combining accent from an import), dashes, spacing and
// case. Accents themselves are kept — "Peña" and "Pena" are different
// surnames, so treating them as one is only ever a suggestion (see
// accentFreeKey), never automatic.
export function normalizeLineageText(text: string): string {
  return text
    .normalize("NFC")
    .replace(DASHES, "-")
    .replace(/\s*-\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("es");
}

export function splitLineageName(name: string): { surname: string; qualifier: string } {
  const match = QUALIFIER.exec(name.trim());
  return match ? { surname: match[1], qualifier: match[2].trim() } : { surname: name, qualifier: "" };
}

function degenderWord(word: string): string {
  for (const [feminine, masculine] of GENDERED_SURNAME_RULES) {
    const match = feminine.exec(word);
    if (!match) continue;
    return match.index >= MIN_STEM ? word.slice(0, match.index) + masculine : word;
  }
  return word;
}

// Per part, so "Kałużna-Nowak" and "Kałużny-Nowak" also meet.
function degender(surname: string): string {
  return surname.split(/([- ])/).map(degenderWord).join("");
}

// The surname a lineage stands for, ignoring its qualifier — what a person's
// surname is matched against when deciding which lineage(s) they could
// join. "García" and "García (Toledo)" share it; the choice between them is
// made by kinship (see deriveLineagesFromSurnames).
export function lineageMatchKey(name: string): string {
  return degender(normalizeLineageText(splitLineageName(name).surname));
}

// The lineage itself, qualifier included: two lineages with the same
// identity key are the same lineage spelled twice, and get merged by
// /lineages/derive. "García (Toledo)" and "García" are deliberately not.
export function lineageIdentityKey(name: string): string {
  return `${lineageMatchKey(name)}|${normalizeLineageText(splitLineageName(name).qualifier)}`;
}

// Letters NFD doesn't split into base + accent.
const UNDECOMPOSABLE: Record<string, string> = { ł: "l", đ: "d", ø: "o", ß: "ss", æ: "ae", œ: "oe", ı: "i", ħ: "h", þ: "th" };

// For *suggesting* merges only: "Gil-Sanchez" vs "Gil-Sánchez".
export function accentFreeKey(name: string): string {
  return lineageIdentityKey(name)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[łđøßæœıħþ]/g, (ch) => UNDECOMPOSABLE[ch]);
}

// One insertion, deletion or substitution apart ("Gonzalez"/"Gonzales",
// "Fernandez"/"Fernadez") — the typo a hand-typed tree is full of. Cheaper
// than a full edit distance since only "≤ 1" is ever asked.
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (short.length === long.length) i++;
    j++;
  }
  return edits + (long.length - j) <= 1;
}
