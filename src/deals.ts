/**
 * Turns Jumbo promotion tags ("1+1 gratis", "2 voor 5,00", "25% korting", ...) into
 * structured pricing rules, and applies them to a basket.
 *
 * A tag that does not match a known pattern comes back as `{ kind: 'unknown' }` with
 * the original text. It is never priced by guessing: an unparsed rule is reported so
 * the caller can see which line's total is not discounted.
 */

export type DealRule =
  | { kind: 'buy_x_get_y'; buy: number; free: number } // "2+1 gratis": pay 2 of every 3
  | { kind: 'nth_discount'; n: number; percent: number } // "2e halve prijs": every 2nd at 50% off
  | { kind: 'bundle'; quantity: number; price: number } // "2 voor 5,00"
  | { kind: 'fixed_price'; price: number } // "voor 0,99"
  | { kind: 'percent_off'; percent: number } // "25% korting"
  | { kind: 'amount_off'; amount: number } // "1,00 korting" per unit
  | { kind: 'unknown'; text: string };

/** Tags that carry no price rule but say where or how long the offer applies. */
const LABELS: Record<string, string> = {
  'alleen online': 'online_only',
  'alleen in de winkel': 'store_only',
  'alleen in de slijterij': 'liquor_store_only',
  'op=op': 'while_stocks_last',
};

const num = (s: string): number => Number(s.replace(/\./g, '').replace(',', '.'));
const AMOUNT = '(\\d+(?:[.,]\\d{1,2})?)';

export interface ParsedTags {
  rule: DealRule | null;
  labels: string[];
  text: string[];
}

export function parseDealText(raw: string): DealRule | null {
  const t = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (t in LABELS) return null;
  let m: RegExpExecArray | null;
  if ((m = /^(\d+)\s*\+\s*(\d+) gratis$/.exec(t))) return { kind: 'buy_x_get_y', buy: +m[1]!, free: +m[2]! };
  if ((m = /^(\d+)e gratis$/.exec(t))) return { kind: 'buy_x_get_y', buy: +m[1]! - 1, free: 1 };
  if ((m = /^(\d+)e halve prijs$/.exec(t))) return { kind: 'nth_discount', n: +m[1]!, percent: 50 };
  if ((m = new RegExp(`^(\\d+)e (\\d+)% korting$`).exec(t))) return { kind: 'nth_discount', n: +m[1]!, percent: +m[2]! };
  if ((m = new RegExp(`^(\\d+) voor ${AMOUNT}$`).exec(t))) return { kind: 'bundle', quantity: +m[1]!, price: num(m[2]!) };
  if ((m = new RegExp(`^voor ${AMOUNT}$`).exec(t))) return { kind: 'fixed_price', price: num(m[1]!) };
  if ((m = /^(\d+)% korting$/.exec(t))) return { kind: 'percent_off', percent: +m[1]! };
  if ((m = new RegExp(`^${AMOUNT} korting$`).exec(t))) return { kind: 'amount_off', amount: num(m[1]!) };
  return { kind: 'unknown', text: raw.trim() };
}

/** All tags of one promotion: at most one price rule plus availability labels. */
export function parseTags(tags: string[]): ParsedTags {
  const labels: string[] = [];
  let rule: DealRule | null = null;
  for (const tag of tags) {
    const label = LABELS[tag.trim().toLowerCase()];
    if (label) {
      labels.push(label);
      continue;
    }
    const parsed = parseDealText(tag);
    // A known rule wins over an unknown one; two known rules keep the first.
    if (parsed && (!rule || (rule.kind === 'unknown' && parsed.kind !== 'unknown'))) rule = parsed;
  }
  return { rule, labels, text: tags };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Price `units` (one regular unit price per item, possibly different products that share
 * one promotion) under `rule`. Jumbo lets products within one promotion be combined; where
 * a free or discounted unit has to be chosen, the cheapest units are discounted, which is
 * how Dutch supermarkets apply mix-and-match offers.
 */
export function applyRule(rule: DealRule | null, units: number[]): { total: number; applied: boolean } {
  const regular = round2(units.reduce((a, b) => a + b, 0));
  if (!rule || rule.kind === 'unknown' || units.length === 0) return { total: regular, applied: false };
  const desc = [...units].sort((a, b) => b - a);
  switch (rule.kind) {
    case 'buy_x_get_y': {
      const group = rule.buy + rule.free;
      const groups = Math.floor(desc.length / group);
      if (groups === 0) return { total: regular, applied: false };
      // The cheapest `free` units of the qualifying set are free.
      const qualifying = desc.slice(0, groups * group);
      const rest = desc.slice(groups * group);
      const freeUnits = qualifying.slice(-groups * rule.free);
      const total = qualifying.reduce((a, b) => a + b, 0) - freeUnits.reduce((a, b) => a + b, 0) + rest.reduce((a, b) => a + b, 0);
      return { total: round2(total), applied: true };
    }
    case 'nth_discount': {
      const groups = Math.floor(desc.length / rule.n);
      if (groups === 0) return { total: regular, applied: false };
      const qualifying = desc.slice(0, groups * rule.n);
      const discounted = qualifying.slice(-groups);
      const off = discounted.reduce((a, b) => a + b, 0) * (rule.percent / 100);
      return { total: round2(regular - off), applied: true };
    }
    case 'bundle': {
      const bundles = Math.floor(desc.length / rule.quantity);
      if (bundles === 0) return { total: regular, applied: false };
      // The most expensive units go into bundles: that is the customer-favourable reading.
      const rest = desc.slice(bundles * rule.quantity);
      return { total: round2(bundles * rule.price + rest.reduce((a, b) => a + b, 0)), applied: true };
    }
    case 'fixed_price':
      return { total: round2(units.length * rule.price), applied: true };
    case 'percent_off':
      return { total: round2(regular * (1 - rule.percent / 100)), applied: true };
    case 'amount_off':
      return { total: round2(units.reduce((a, u) => a + Math.max(0, u - rule.amount), 0)), applied: true };
  }
}

/** A one-line human description in English, for the model to quote. */
export function describeRule(rule: DealRule | null): string | null {
  if (!rule) return null;
  switch (rule.kind) {
    case 'buy_x_get_y':
      return `buy ${rule.buy + rule.free}, pay for ${rule.buy}`;
    case 'nth_discount':
      return `every ${rule.n}${rule.n === 2 ? 'nd' : 'th'} item ${rule.percent}% off`;
    case 'bundle':
      return `${rule.quantity} for €${rule.price.toFixed(2)}`;
    case 'fixed_price':
      return `€${rule.price.toFixed(2)} each`;
    case 'percent_off':
      return `${rule.percent}% off`;
    case 'amount_off':
      return `€${rule.amount.toFixed(2)} off each`;
    case 'unknown':
      return `unparsed deal "${rule.text}"`;
  }
}
