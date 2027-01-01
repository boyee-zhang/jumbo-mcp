/**
 * Jumbo publishes nutrition as a display table: columns like ["Voedingswaarden", "per 100g"]
 * and rows like [" Energie", "kJ 450/kcal 106"], [" Eiwitten", " 24.7 g"].
 * This turns it into numbers. Anything not recognised is kept in `raw`, never guessed.
 */

export interface Nutrition {
  basis: string | null; // e.g. "per 100g", "per 100ml"
  per100: boolean;
  energyKcal: number | null;
  fat: number | null;
  saturatedFat: number | null;
  carbohydrates: number | null;
  sugars: number | null;
  fiber: number | null;
  protein: number | null;
  salt: number | null;
  raw: string[][];
}

type Key = 'fat' | 'saturatedFat' | 'carbohydrates' | 'sugars' | 'fiber' | 'protein' | 'salt';

const NAMES: [RegExp, Key][] = [
  [/^-?\s*waarvan verzadigde/i, 'saturatedFat'],
  [/^-?\s*waarvan suikers/i, 'sugars'],
  [/^vet(ten)?\b/i, 'fat'],
  [/^koolhydraten/i, 'carbohydrates'],
  [/^(voedings)?vezels/i, 'fiber'],
  [/^eiwit(ten)?/i, 'protein'],
  [/^zout/i, 'salt'],
];

const grams = (s: string): number | null => {
  const m = /^<?\s*(\d+(?:[.,]\d+)?)\s*g$/i.exec(s.trim());
  return m ? Number(m[1]!.replace(',', '.')) : null;
};

export function parseNutritionTable(table: { columns: string[]; rows: string[][] } | null | undefined): Nutrition | null {
  if (!table || !Array.isArray(table.rows) || table.rows.length === 0) return null;
  const basis = table.columns?.[1]?.trim() ?? null;
  const out: Nutrition = {
    basis,
    per100: !!basis && /per\s*100\s*(g|ml)/i.test(basis),
    energyKcal: null,
    fat: null,
    saturatedFat: null,
    carbohydrates: null,
    sugars: null,
    fiber: null,
    protein: null,
    salt: null,
    raw: table.rows,
  };
  for (const row of table.rows) {
    const name = (row[0] ?? '').trim();
    const value = (row[1] ?? '').trim();
    if (!value) continue;
    if (/^energie/i.test(name)) {
      const kcal = /kcal\s*(\d+(?:[.,]\d+)?)/i.exec(value) ?? /(\d+(?:[.,]\d+)?)\s*kcal/i.exec(value);
      if (kcal) out.energyKcal = Number(kcal[1]!.replace(',', '.'));
      continue;
    }
    for (const [re, key] of NAMES) {
      if (re.test(name)) {
        if (out[key] === null) out[key] = grams(value);
        break;
      }
    }
  }
  return out;
}
