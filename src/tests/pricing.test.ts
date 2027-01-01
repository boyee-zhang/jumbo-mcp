import { describe, expect, it } from 'vitest';
import { JumboClient } from '../client.js';
import { priceItems } from '../jumbo.js';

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

/**
 * Regression: maxPromotionQuantity was ignored, so 5 x "Spitskool voor 1,29 (max 3)" priced as
 * 5 x 1.29 = 6.45 instead of 3 x 1.29 + 2 x 1.99 = 7.85 (field seen in a live basket, 2027-01-01).
 */
function capFetch(products: unknown[]): typeof fetch {
  return (async () => new Response(JSON.stringify({ data: { products } }), { status: 200 })) as unknown as typeof fetch;
}
const live = { start: { iso: new Date(now - day).toISOString() }, end: { iso: new Date(now + day).toISOString() } };

describe('priceItems respects maxPromotionQuantity', () => {
  it('fixed promo price: units over the cap pay the regular price', async () => {
    const client = new JumboClient(
      capFetch([
        {
          sku: 'SPITS',
          title: 'Spitskool',
          price: { price: 199, promoPrice: 129 },
          promotions: [{ id: '1', tags: [{ text: 'voor 1,29' }], maxPromotionQuantity: 3, ...live }],
        },
      ]),
    );
    const res = await priceItems(client, [{ sku: 'SPITS', quantity: 5 }]);
    expect(res.totals.total).toBe(7.85);
    expect(res.promotionGroups[0]).toMatchObject({ maxQuantity: 3, unitsOverMax: 2 });
  });

  it('multi-buy: only the capped units enter the deal', async () => {
    const client = new JumboClient(
      capFetch([
        {
          sku: 'ZALM',
          title: 'Zalm',
          price: { price: 459, promoPrice: null },
          promotions: [{ id: '2', tags: [{ text: '1+1 gratis' }], maxPromotionQuantity: 2, ...live }],
        },
      ]),
    );
    // 2 units in the deal (pay 1) + 2 units over the cap at 4.59 each.
    const res = await priceItems(client, [{ sku: 'ZALM', quantity: 4 }]);
    expect(res.totals.total).toBe(13.77);
  });

  it('no cap: unchanged', async () => {
    const client = new JumboClient(
      capFetch([
        { sku: 'ZALM', title: 'Zalm', price: { price: 459, promoPrice: null }, promotions: [{ id: '2', tags: [{ text: '1+1 gratis' }], maxPromotionQuantity: null, ...live }] },
      ]),
    );
    expect((await priceItems(client, [{ sku: 'ZALM', quantity: 4 }])).totals.total).toBe(9.18);
  });
});
