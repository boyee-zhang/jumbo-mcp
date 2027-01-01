import { describe, expect, it } from 'vitest';
import { applyRule, parseDealText, parseTags } from '../src/deals.js';
import { parseNutritionTable } from '../src/nutrition.js';
import { splitIngredientLine } from '../src/jumbo.js';

describe('parseDealText', () => {
  it.each([
    ['1+1 gratis', { kind: 'buy_x_get_y', buy: 1, free: 1 }],
    ['2+3 gratis', { kind: 'buy_x_get_y', buy: 2, free: 3 }],
    ['10+2 gratis', { kind: 'buy_x_get_y', buy: 10, free: 2 }],
    ['2e gratis', { kind: 'buy_x_get_y', buy: 1, free: 1 }],
    ['2e halve prijs', { kind: 'nth_discount', n: 2, percent: 50 }],
    ['2 voor 5,00', { kind: 'bundle', quantity: 2, price: 5 }],
    ['3 voor 11,99', { kind: 'bundle', quantity: 3, price: 11.99 }],
    ['voor 0,99', { kind: 'fixed_price', price: 0.99 }],
    ['voor 18,99', { kind: 'fixed_price', price: 18.99 }],
    ['25% korting', { kind: 'percent_off', percent: 25 }],
    ['1,00 korting', { kind: 'amount_off', amount: 1 }],
    ['5,00 korting', { kind: 'amount_off', amount: 5 }],
  ])('%s', (text, rule) => expect(parseDealText(text)).toEqual(rule));

  it('never guesses: unfamiliar text is unknown, with the original text', () => {
    expect(parseDealText('7,99 per 900 gram')).toEqual({ kind: 'unknown', text: '7,99 per 900 gram' });
    expect(parseDealText('Vanaf 4,99')).toEqual({ kind: 'unknown', text: 'Vanaf 4,99' });
  });

  it('labels are not price rules', () => {
    expect(parseTags(['Alleen online', '1+1 gratis'])).toEqual({
      rule: { kind: 'buy_x_get_y', buy: 1, free: 1 },
      labels: ['online_only'],
      text: ['Alleen online', '1+1 gratis'],
    });
    expect(parseTags(['OP=OP']).rule).toBeNull();
  });
});

describe('applyRule', () => {
  it('1+1 gratis: one paid per pair, the cheaper one free', () => {
    expect(applyRule({ kind: 'buy_x_get_y', buy: 1, free: 1 }, [4.59, 5.69])).toEqual({ total: 5.69, applied: true });
    expect(applyRule({ kind: 'buy_x_get_y', buy: 1, free: 1 }, [4.59, 4.59, 4.59])).toEqual({ total: 9.18, applied: true });
    expect(applyRule({ kind: 'buy_x_get_y', buy: 1, free: 1 }, [4.59])).toEqual({ total: 4.59, applied: false });
  });
  it('2+1 gratis: 3 units pay 2', () => {
    expect(applyRule({ kind: 'buy_x_get_y', buy: 2, free: 1 }, [2, 2, 2]).total).toBe(4);
  });
  it('2e halve prijs', () => {
    expect(applyRule({ kind: 'nth_discount', n: 2, percent: 50 }, [3, 3]).total).toBe(4.5);
    expect(applyRule({ kind: 'nth_discount', n: 2, percent: 50 }, [3, 3, 3]).total).toBe(7.5);
  });
  it('2 voor 5,00 with a leftover unit', () => {
    expect(applyRule({ kind: 'bundle', quantity: 2, price: 5 }, [2.89, 2.89, 2.89]).total).toBe(7.89);
  });
  it('percent, fixed and amount off', () => {
    expect(applyRule({ kind: 'percent_off', percent: 25 }, [4, 4]).total).toBe(6);
    expect(applyRule({ kind: 'fixed_price', price: 0.99 }, [1.39, 1.39]).total).toBe(1.98);
    expect(applyRule({ kind: 'amount_off', amount: 1 }, [0.5, 3]).total).toBe(2);
  });
  it('unknown rule leaves the regular total', () => {
    expect(applyRule({ kind: 'unknown', text: 'x' }, [1, 2])).toEqual({ total: 3, applied: false });
  });
});

describe('parseNutritionTable', () => {
  it('parses the live Jumbo table shape', () => {
    const n = parseNutritionTable({
      columns: ['Voedingswaarden', 'per 100g'],
      rows: [
        [' Energie', 'kJ 450/kcal 106'],
        [' Vetten', ' 0.8 g'],
        [' -waarvan verzadigde vetzuren', ' 0.4 g'],
        [' Koolhydraten', ' 0.0 g'],
        [' -waarvan suikers', ' 0.0 g'],
        [' Vezels', ' 0.0 g'],
        [' Eiwitten', ' 24.7 g'],
        [' Zout*', ' 0.14 g'],
        ['*Het zoutgehalte bestaat uit van nature voorkomend natrium.'],
      ],
    });
    expect(n).toMatchObject({ per100: true, energyKcal: 106, fat: 0.8, saturatedFat: 0.4, carbohydrates: 0, sugars: 0, fiber: 0, protein: 24.7, salt: 0.14 });
  });
  it('flags a basis that is not per 100', () => {
    expect(parseNutritionTable({ columns: ['', 'per portie'], rows: [['Eiwitten', '5 g']] })?.per100).toBe(false);
  });
});

describe('splitIngredientLine', () => {
  it.each([
    ['500 g kipfilet', { quantity: 500, unit: 'g', name: 'kipfilet' }],
    ['2 el olijfolie', { quantity: 2, unit: 'el', name: 'olijfolie' }],
    ['1,5 kg aardappelen', { quantity: 1.5, unit: 'kg', name: 'aardappelen' }],
    ['3 uien', { quantity: 3, unit: null, name: 'uien' }],
    ['griekse yoghurt', { quantity: null, unit: null, name: 'griekse yoghurt' }],
  ])('%s', (line, out) => expect(splitIngredientLine(line)).toEqual(out));
});
