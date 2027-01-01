import { describe, expect, it } from 'vitest';
import { JumboClient } from '../src/client.js';
import { priceItems } from '../src/jumbo.js';

/**
 * Regression: a product only lists promotions that have already started. Pricing a date in
 * next week's period from product.promotions silently ignored every deal (verified live
 * 2027-01-01: "Rundergehakt 300 g" was in next week's 1+1 but returned promotions: []).
 */
const iso = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
const day = 86_400_000;
const now = Date.now();
const nextStart = new Date(now + 3 * day);
const nextEnd = new Date(now + 9 * day);
const curStart = new Date(now - 4 * day);
const curEnd = new Date(now + 2 * day);

const promo = {
  id: '9001',
  title: 'Gehakt',
  tags: [{ text: '1+1 gratis' }],
  start: { iso: nextStart.toISOString() },
  end: { iso: nextEnd.toISOString() },
};

function fakeFetch(): typeof fetch {
  return (async (_url: string, init: { body: string }) => {
    const { query } = JSON.parse(init.body) as { query: string };
    let data: unknown;
    if (query.includes('jumboMcpPromotionTab')) {
      data = {
        promotionTab: {
          runtimes: [
            { id: `actieprijs_${iso(curStart)}-${iso(curEnd)}`, title: 'Nu', shortTitle: 'Nu', start: null, sections: [] },
            {
              id: `actieprijs_${iso(nextStart)}-${iso(nextEnd)}`,
              title: 'Straks',
              shortTitle: 'Vanaf maandag',
              start: null,
              sections: [{ id: 's', title: 'Nu', promotions: [], categories: [{ id: 'c', title: 'Vlees', promotions: [promo] }] }],
            },
          ],
        },
      };
    } else if (query.includes('jumboMcpPromoSkus')) {
      data = { p0: { id: '9001', products: [{ sku: 'A1' }, { sku: 'B2' }] } };
    } else if (query.includes('jumboMcpProducts')) {
      // Exactly what Jumbo returns before the promotion starts: no promotions.
      data = {
        products: [
          { sku: 'A1', title: 'Rundergehakt', price: { price: 449, promoPrice: null }, promotions: [] },
          { sku: 'B2', title: 'Plantaardig gehakt', price: { price: 359, promoPrice: null }, promotions: [] },
        ],
      };
    } else throw new Error(`unexpected query ${query.slice(0, 60)}`);
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as unknown as typeof fetch;
}

describe('priceItems for a future date', () => {
  const items = [
    { sku: 'A1', quantity: 1 },
    { sku: 'B2', quantity: 1 },
  ];

  it('applies next period deals even though products do not list them yet', async () => {
    const res = await priceItems(new JumboClient(fakeFetch()), items, new Date(now + 5 * day));
    expect(res.totals).toEqual({ regular: 8.08, discount: 3.59, total: 4.49 });
  });

  it('today, the not-yet-started deal does not apply', async () => {
    const res = await priceItems(new JumboClient(fakeFetch()), items, new Date(now));
    expect(res.totals.total).toBe(8.08);
  });

  it('a date beyond every published period is an explicit error, not a full-price total', async () => {
    await expect(priceItems(new JumboClient(fakeFetch()), items, new Date(now + 30 * day))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
