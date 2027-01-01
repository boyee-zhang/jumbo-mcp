import { JumboClient, JumboError, euros } from './client.js';
import { applyRule, describeRule, parseTags, type DealRule } from './deals.js';
import { parseNutritionTable } from './nutrition.js';

const TEN_MIN = 10 * 60_000;

// ---------- GraphQL documents (taken from jumbo.com's own front end) ----------

const PROMO_FIELDS = `fragment PF on Promotion {
  id title subtitle group isKiesAndMix url offlineText
  start { iso } end { iso }
  tags { text }
  volumeDiscounts { discount volume }
  durationTexts { shortTitle }
  maxPromotionQuantity
}`;

const PROMO_TAB = `query jumboMcpPromotionTab {
  promotionTab(id: "actieprijs") {
    runtimes {
      id title shortTitle start { iso }
      sections { id title promotions { ...PF } categories { id title promotions { ...PF } } }
    }
  }
}
${PROMO_FIELDS}`;

const PROMOTION = `query jumboMcpPromotion($id: String!) {
  promotion(id: $id) {
    ...PF
    products { sku title link packSizeDisplay price { price promoPrice pricePerUnit { price unit } } }
  }
}
${PROMO_FIELDS}`;

const PRODUCT_PROMOS = `promotions { id group isKiesAndMix tags { text } start { iso } end { iso } volumeDiscounts { discount volume } maxPromotionQuantity }`;

const SEARCH_PRODUCTS = `query jumboMcpSearch($input: ProductSearchInput!) {
  searchProducts(input: $input) {
    count start
    products {
      sku title brand link packSizeDisplay rootCategory
      price { price promoPrice pricePerUnit { price unit } }
      availability { isAvailable }
      ${PRODUCT_PROMOS}
    }
  }
}`;

const PRODUCT_DETAIL = `query jumboMcpProduct($sku: String!) {
  product(sku: $sku) {
    sku ean title brand link packSizeDisplay rootCategory description ingredients
    productAllergens { contains mayContain }
    nutritionsTable { columns rows }
    nutriScore { value }
    price { price promoPrice pricePerUnit { price unit } }
    availability { isAvailable }
    ${PRODUCT_PROMOS}
  }
}`;

const PRODUCTS_BY_SKU = `query jumboMcpProducts($skus: [String!]!) {
  products(skus: $skus) {
    sku title packSizeDisplay
    price { price promoPrice pricePerUnit { price unit } }
    ${PRODUCT_PROMOS}
  }
}`;

const SEARCH_RECIPES = `query jumboMcpRecipes($input: RecipeSearchInput!) {
  searchRecipes(input: $input) {
    count start
    items { id title link time course calories numberOfPersons numberOfIngredients rating { count value } }
    facets { key displayName values { name count } }
  }
}`;

const RECIPE = `query jumboMcpRecipe($id: String!, $portions: Int) {
  recipe(id: $id, portions: $portions) {
    id title description link time course dishType calories numberOfPersons cookingTip instructions
    nutritions { name quantity unit }
    labels { label }
    kitchenUtensils { name }
    ingredients {
      amount: quantity name
      quantityOfProductRequired { amount }
      product { sku title link packSizeDisplay price { price promoPrice pricePerUnit { price unit } } ${PRODUCT_PROMOS} }
    }
  }
}`;

// ---------- raw shapes ----------

interface RawPromo {
  id: string;
  title?: string;
  subtitle?: string | null;
  group?: string | null;
  isKiesAndMix?: boolean;
  url?: string | null;
  offlineText?: string | null;
  start?: { iso: string } | null;
  end?: { iso: string } | null;
  tags?: { text: string }[];
  volumeDiscounts?: { discount: number; volume: number }[];
  durationTexts?: { shortTitle?: string } | null;
  maxPromotionQuantity?: number | null;
}
interface RawPrice {
  price: number;
  promoPrice: number | null;
  pricePerUnit?: { price: number; unit: string } | null;
}
interface RawProduct {
  sku: string;
  title: string;
  brand?: string | null;
  link?: string | null;
  packSizeDisplay?: string | null;
  rootCategory?: string | null;
  price?: RawPrice | null;
  availability?: { isAvailable: boolean } | null;
  promotions?: RawPromo[] | null;
}
interface RawRuntime {
  id: string;
  title: string;
  shortTitle: string;
  start: { iso: string } | null;
  sections: { id: string; title: string; promotions: RawPromo[]; categories: { id: string; title: string; promotions: RawPromo[] }[] | null }[];
}

// ---------- shaping ----------

const link = (path: string | null | undefined): string | null => (path ? `https://www.jumbo.com${path}` : null);
const day = (iso: string | null | undefined): string | null => (iso ? iso.slice(0, 10) : null);

export interface Deal {
  promotionId: string;
  text: string[];
  rule: DealRule | null;
  summary: string | null;
  labels: string[];
  start: string | null;
  end: string | null;
  mixAndMatch: boolean;
  /** Most units one customer gets at the deal price; further units are charged normally. */
  maxQuantity: number | null;
  volumeDiscounts?: { discount: number; volume: number }[];
}

function toDeal(p: RawPromo): Deal {
  const tags = (p.tags ?? []).map((t) => t.text);
  const parsed = parseTags(tags);
  const deal: Deal = {
    promotionId: p.id,
    text: tags,
    rule: parsed.rule,
    summary: describeRule(parsed.rule),
    labels: parsed.labels,
    start: day(p.start?.iso),
    end: day(p.end?.iso),
    mixAndMatch: !!p.isKiesAndMix,
    maxQuantity: p.maxPromotionQuantity ?? null,
  };
  if (p.volumeDiscounts?.length) deal.volumeDiscounts = p.volumeDiscounts;
  return deal;
}

function activeOn(p: RawPromo, date: Date): boolean {
  const s = p.start?.iso ? Date.parse(p.start.iso) : -Infinity;
  const e = p.end?.iso ? Date.parse(p.end.iso) : Infinity;
  return s <= date.getTime() && date.getTime() <= e;
}

function shapeProduct(p: RawProduct, date = new Date()) {
  const promos = (p.promotions ?? []).filter((x) => x.tags?.length);
  return {
    sku: p.sku,
    title: p.title,
    brand: p.brand ?? null,
    packSize: p.packSizeDisplay ?? null,
    category: p.rootCategory ?? null,
    price: euros(p.price?.price),
    promoPrice: euros(p.price?.promoPrice),
    unitPrice: p.price?.pricePerUnit ? { price: euros(p.price.pricePerUnit.price), per: p.price.pricePerUnit.unit } : null,
    available: p.availability?.isAvailable ?? null,
    deals: promos.map((x) => ({ ...toDeal(x), activeNow: activeOn(x, date) })),
    url: link(p.link),
  };
}

// ---------- promotions ----------

function runtimeDates(rt: RawRuntime): { start: string | null; end: string | null } {
  // The runtime id carries both dates ("actieprijs_20261228-20270103"); parse it strictly.
  const m = /_(\d{4})(\d{2})(\d{2})-(\d{4})(\d{2})(\d{2})$/.exec(rt.id);
  if (m) return { start: `${m[1]}-${m[2]}-${m[3]}`, end: `${m[4]}-${m[5]}-${m[6]}` };
  return { start: day(rt.start?.iso), end: null };
}

function flattenRuntime(rt: RawRuntime): { aisle: string; promo: RawPromo }[] {
  const seen = new Set<string>();
  const out: { aisle: string; promo: RawPromo }[] = [];
  for (const section of rt.sections) {
    for (const cat of section.categories ?? []) {
      for (const promo of cat.promotions) {
        if (!seen.has(promo.id)) {
          seen.add(promo.id);
          out.push({ aisle: cat.title, promo });
        }
      }
    }
  }
  // Promotions only listed in a section (not in any aisle) still count.
  for (const section of rt.sections) {
    for (const promo of section.promotions) {
      if (!seen.has(promo.id)) {
        seen.add(promo.id);
        out.push({ aisle: 'Overig', promo });
      }
    }
  }
  return out;
}

async function runtimes(client: JumboClient): Promise<RawRuntime[]> {
  const data = await client.query<{ promotionTab: { runtimes: RawRuntime[] } | null }>(PROMO_TAB, {}, TEN_MIN);
  if (!data.promotionTab) throw new JumboError('FORMAT_CHANGED', 'Jumbo returned no promotion tab "actieprijs".');
  return [...data.promotionTab.runtimes].sort((a, b) => (runtimeDates(a).start ?? '').localeCompare(runtimeDates(b).start ?? ''));
}

export type Period = 'current' | 'next';

function pickRuntime(rts: RawRuntime[], period: Period, today = new Date()): RawRuntime {
  const iso = today.toISOString().slice(0, 10);
  const started = rts.filter((r) => (runtimeDates(r).start ?? '') <= iso);
  const upcoming = rts.filter((r) => (runtimeDates(r).start ?? '') > iso);
  const rt = period === 'current' ? started.at(-1) : upcoming[0];
  if (!rt) {
    throw new JumboError(
      'NOT_FOUND',
      period === 'next' ? 'Next week\'s promotions are not published yet. Jumbo usually shows them a few days before they start.' : 'No current promotion period found.',
      { published: rts.map((r) => runtimeDates(r)) },
    );
  }
  return rt;
}

export async function getPromotionPeriods(client: JumboClient) {
  const rts = await runtimes(client);
  const today = new Date().toISOString().slice(0, 10);
  return {
    periods: rts.map((rt) => {
      const dates = runtimeDates(rt);
      const flat = flattenRuntime(rt);
      const aisles = new Map<string, number>();
      for (const f of flat) aisles.set(f.aisle, (aisles.get(f.aisle) ?? 0) + 1);
      return {
        period: (dates.start ?? '') <= today ? 'current' : 'next',
        title: rt.title,
        label: rt.shortTitle,
        start: dates.start,
        end: dates.end,
        promotionCount: flat.length,
        aisles: [...aisles].map(([name, count]) => ({ name, count })),
      };
    }),
    note: 'Individual promotions can run longer or shorter than their period (seasonal offers span weeks); each promotion has its own start and end.',
  };
}

export async function getPromotions(
  client: JumboClient,
  opts: { period: Period; aisle?: string; search?: string; limit: number; offset: number },
) {
  const rt = pickRuntime(await runtimes(client), opts.period);
  let rows = flattenRuntime(rt);
  const aisles = [...new Set(rows.map((r) => r.aisle))];
  let matchedAisles: string[] | undefined;
  if (opts.aisle) {
    const needle = opts.aisle.toLowerCase();
    const exact = aisles.filter((a) => a.toLowerCase() === needle);
    matchedAisles = exact.length ? exact : aisles.filter((a) => a.toLowerCase().includes(needle));
    rows = rows.filter((r) => matchedAisles!.includes(r.aisle));
  }
  if (opts.search) {
    const words = opts.search.toLowerCase().split(/\s+/).filter(Boolean);
    rows = rows.filter((r) => {
      const hay = [r.promo.title, r.promo.subtitle, ...(r.promo.tags ?? []).map((t) => t.text)].join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }
  const total = rows.length;
  const page = rows.slice(opts.offset, opts.offset + opts.limit);
  return {
    period: { ...runtimeDates(rt), title: rt.title },
    total,
    offset: opts.offset,
    hasMore: opts.offset + page.length < total,
    aisles,
    ...(matchedAisles ? { matchedAisles } : {}),
    promotions: page.map(({ aisle, promo }) => ({
      id: promo.id,
      title: promo.title ?? null,
      subtitle: promo.subtitle ? promo.subtitle.replace(/<br\s*\/?>/gi, '; ') : null,
      aisle,
      kind: promo.group ?? null, // "Week", "Seizoen", ...
      deal: toDeal(promo),
      url: link(promo.url),
    })),
    unparsedDeals: page.filter(({ promo }) => toDeal(promo).rule?.kind === 'unknown').map(({ promo }) => promo.id),
  };
}

export async function getPromotionProducts(client: JumboClient, id: string) {
  const data = await client.query<{ promotion: (RawPromo & { products: RawProduct[] }) | null }>(PROMOTION, { id }, TEN_MIN);
  const p = data.promotion;
  if (!p) throw new JumboError('NOT_FOUND', `Jumbo has no promotion ${id}.`);
  return {
    id: p.id,
    title: p.title ?? null,
    subtitle: p.subtitle ? p.subtitle.replace(/<br\s*\/?>/gi, '; ') : null,
    deal: toDeal(p),
    products: p.products.map((x) => ({
      sku: x.sku,
      title: x.title,
      packSize: x.packSizeDisplay ?? null,
      price: euros(x.price?.price),
      promoPrice: euros(x.price?.promoPrice),
      url: link(x.link),
    })),
    note: 'promoPrice is often empty for multi-buy deals ("1+1 gratis"); use price_items for the real total.',
  };
}

// ---------- products ----------

export async function searchProducts(
  client: JumboClient,
  opts: { query: string; limit: number; offset: number; sort?: 'PRICE_ASC' | 'PRICE_DESC'; promotionsOnly: boolean },
) {
  const input: Record<string, unknown> = { searchType: 'KEYWORD', searchTerms: opts.query, limit: opts.limit, offSet: opts.offset };
  if (opts.sort) input.sort = opts.sort;
  const data = await client.query<{ searchProducts: { count: number; start: number; products: RawProduct[] } }>(SEARCH_PRODUCTS, { input });
  const all = data.searchProducts.products.slice(0, opts.limit).map((p) => shapeProduct(p));
  const products = opts.promotionsOnly ? all.filter((p) => p.deals.some((d) => d.activeNow)) : all;
  const result: Record<string, unknown> = {
    query: opts.query,
    total: data.searchProducts.count,
    offset: opts.offset,
    hasMore: opts.offset + all.length < data.searchProducts.count,
    products,
  };
  if (opts.promotionsOnly) result.note = 'promotionsOnly filters this page only; ask for more pages to see further offers.';
  return result;
}

export async function getProduct(client: JumboClient, sku: string) {
  const data = await client.query<{
    product:
      | (RawProduct & {
          ean?: string | null;
          description?: string | null;
          ingredients?: string[] | null;
          productAllergens?: { contains: string[]; mayContain: string[] } | null;
          nutritionsTable?: { columns: string[]; rows: string[][] } | null;
          nutriScore?: { value: string } | null;
        })
      | null;
  }>(PRODUCT_DETAIL, { sku });
  const p = data.product;
  if (!p) throw new JumboError('NOT_FOUND', `Jumbo has no product ${sku}.`);
  const nutrition = parseNutritionTable(p.nutritionsTable);
  return {
    ...shapeProduct(p),
    ean: p.ean ?? null,
    description: p.description ?? null,
    ingredients: p.ingredients ?? [],
    allergens: p.productAllergens ?? null,
    nutriScore: p.nutriScore?.value ?? null,
    nutrition,
    nutritionNote: nutrition ? (nutrition.per100 ? null : `Nutrition is given ${nutrition.basis ?? 'on an unknown basis'}, not per 100 g/ml.`) : 'Jumbo publishes no nutrition table for this product.',
  };
}

const PROMO_SKU_BATCH = 25; // Jumbo allows at most 30 root aliases per request.

/** sku -> promotion for every promotion in one period. Needed for future dates: a product only lists promotions that have started. */
async function promotionsBySku(client: JumboClient, rt: RawRuntime): Promise<Map<string, RawPromo>> {
  const promos = flattenRuntime(rt).map((r) => r.promo);
  const chunks: RawPromo[][] = [];
  for (let i = 0; i < promos.length; i += PROMO_SKU_BATCH) chunks.push(promos.slice(i, i + PROMO_SKU_BATCH));
  const results = await Promise.all(
    chunks.map((chunk) =>
      client.query<Record<string, { id: string; products: { sku: string }[] } | null>>(
        `query jumboMcpPromoSkus { ${chunk.map((p, i) => `p${i}: promotion(id: ${JSON.stringify(p.id)}) { id products { sku } }`).join(' ')} }`,
        {},
        TEN_MIN,
      ),
    ),
  );
  const byId = new Map(promos.map((p) => [p.id, p]));
  const map = new Map<string, RawPromo>();
  for (const res of results) {
    for (const entry of Object.values(res)) {
      const promo = entry && byId.get(entry.id);
      if (!promo) continue;
      for (const { sku } of entry.products) if (!map.has(sku)) map.set(sku, promo);
    }
  }
  return map;
}

export async function priceItems(client: JumboClient, items: { sku: string; quantity: number }[], date = new Date()) {
  const dateIso = date.toISOString().slice(0, 10);
  const todayIso = new Date().toISOString().slice(0, 10);
  let futureMap: Map<string, RawPromo> | null = null;
  let period: { start: string | null; end: string | null } | null = null;
  if (dateIso > todayIso) {
    const rt = (await runtimes(client)).find((r) => {
      const d = runtimeDates(r);
      return !!d.start && !!d.end && d.start <= dateIso && dateIso <= d.end;
    });
    if (!rt) {
      throw new JumboError('NOT_FOUND', `Jumbo has not published promotions for ${dateIso} yet.`, {
        published: (await runtimes(client)).map((r) => runtimeDates(r)),
      });
    }
    period = runtimeDates(rt);
    futureMap = await promotionsBySku(client, rt);
  }

  const merged = new Map<string, number>();
  for (const it of items) merged.set(it.sku, (merged.get(it.sku) ?? 0) + it.quantity);
  const skus = [...merged.keys()];
  const data = await client.query<{ products: (RawProduct | null)[] }>(PRODUCTS_BY_SKU, { skus });
  const bySku = new Map(data.products.filter((p): p is RawProduct => !!p).map((p) => [p.sku, p]));
  const missing = skus.filter((s) => !bySku.has(s));

  // Units grouped by the promotion that prices them, so mix-and-match across products works.
  const groups = new Map<string, { promo: RawPromo; rule: DealRule | null; units: { sku: string; price: number }[] }>();
  const lines: Record<string, unknown>[] = [];
  const unparsed: { sku: string; deal: string[] }[] = [];
  let regularTotal = 0;
  let standaloneTotal = 0;

  for (const [sku, qty] of merged) {
    const p = bySku.get(sku);
    if (!p?.price) continue;
    const unit = p.price.price / 100;
    regularTotal += unit * qty;
    const promo = futureMap
      ? (() => {
          const f = futureMap.get(sku);
          return f && f.tags?.length && activeOn(f, date) ? f : undefined;
        })()
      : (p.promotions ?? []).find((x) => x.tags?.length && activeOn(x, date));
    const rule = promo ? parseTags((promo.tags ?? []).map((t) => t.text)).rule : null;
    if (promo && rule && rule.kind !== 'unknown') {
      const g = groups.get(promo.id) ?? { promo, rule, units: [] };
      for (let i = 0; i < qty; i++) g.units.push({ sku, price: unit });
      groups.set(promo.id, g);
      lines.push({ sku, title: p.title, quantity: qty, unitPrice: unit, promotionId: promo.id, deal: describeRule(rule) });
      continue;
    }
    // No parseable rule. Jumbo's own promoPrice, when present, is still authoritative.
    const promoUnit = !futureMap && p.price.promoPrice != null && promo ? p.price.promoPrice / 100 : null;
    const capped = promoUnit != null && promo?.maxPromotionQuantity != null ? Math.min(qty, promo.maxPromotionQuantity) : qty;
    const lineTotal = Math.round(((promoUnit ?? unit) * capped + unit * (qty - capped)) * 100) / 100;
    standaloneTotal += lineTotal;
    if (promo && rule?.kind === 'unknown' && promoUnit == null) unparsed.push({ sku, deal: rule.text ? [rule.text] : [] });
    lines.push({
      sku,
      title: p.title,
      quantity: qty,
      unitPrice: unit,
      total: lineTotal,
      deal: promo ? (promoUnit != null ? `promo price €${promoUnit.toFixed(2)}` : describeRule(rule)) : null,
    });
  }

  let promoTotal = 0;
  const promotionGroups = [...groups.values()].map((g) => {
    const cap = g.promo.maxPromotionQuantity ?? null;
    // Beyond the cap units are charged normally. Which units count toward the cap is not
    // published; the most expensive ones are taken, the reading most favourable to the customer.
    const desc = g.units.map((u) => u.price).sort((a, b) => b - a);
    const eligible = cap != null ? desc.slice(0, cap) : desc;
    const overCap = cap != null ? desc.slice(cap) : [];
    const res = applyRule(g.rule, eligible);
    const overCapTotal = Math.round(overCap.reduce((a, b) => a + b, 0) * 100) / 100;
    const groupTotal = Math.round((res.total + overCapTotal) * 100) / 100;
    promoTotal += groupTotal;
    const regular = Math.round(g.units.reduce((a, u) => a + u.price, 0) * 100) / 100;
    return {
      promotionId: g.promo.id,
      deal: describeRule(g.rule),
      skus: [...new Set(g.units.map((u) => u.sku))],
      units: g.units.length,
      regular,
      total: groupTotal,
      applied: res.applied,
      maxQuantity: cap,
      unitsOverMax: overCap.length,
      hint: res.applied ? null : dealHint(g.rule, eligible.length),
    };
  });

  const total = Math.round((promoTotal + standaloneTotal) * 100) / 100;
  const regular = Math.round(regularTotal * 100) / 100;
  return {
    date: dateIso,
    ...(period ? { period, source: 'Promotions of the published period for that date (products only list started promotions).' } : {}),
    lines,
    promotionGroups,
    totals: { regular, discount: Math.round((regular - total) * 100) / 100, total },
    missingSkus: missing,
    unparsedDeals: unparsed,
    notes: [
      'Calculated locally from Jumbo\'s promotion data. Jumbo computes exact totals only inside a basket (a write this read-only server does not do), so check totals at checkout.',
      'Products in the same promotion are combined; where a unit is free or discounted, the cheapest units are.',
      'A promotion\'s maxQuantity caps how many units get the deal; units beyond it are charged at the regular price.',
    ],
  };
}

function dealHint(rule: DealRule | null, units: number): string | null {
  if (!rule) return null;
  if (rule.kind === 'buy_x_get_y') return `Add ${rule.buy + rule.free - (units % (rule.buy + rule.free))} more to get the deal.`;
  if (rule.kind === 'bundle') return `Add ${rule.quantity - (units % rule.quantity)} more to get ${rule.quantity} for €${rule.price.toFixed(2)}.`;
  if (rule.kind === 'nth_discount') return `Add ${rule.n - (units % rule.n)} more to get the discount.`;
  return null;
}

// ---------- recipes ----------

export async function searchRecipes(
  client: JumboClient,
  opts: { query?: string; filters?: { key: string; values: string[] }[]; limit: number; offset: number; includeFacets: boolean },
) {
  const input: Record<string, unknown> = { limit: opts.limit, offSet: opts.offset };
  if (opts.query) input.searchTerms = opts.query;
  if (opts.filters?.length) input.filters = opts.filters;
  const data = await client.query<{
    searchRecipes: {
      count: number;
      start: number;
      items: { id: string; title: string; link: string; time: number; course: string; calories: number; numberOfPersons: number; numberOfIngredients: number; rating: { count: number; value: number } | null }[];
      facets: { key: string; displayName: string; values: { name: string; count: number }[] }[];
    };
  }>(SEARCH_RECIPES, { input });
  const r = data.searchRecipes;
  const result: Record<string, unknown> = {
    total: r.count,
    offset: opts.offset,
    hasMore: opts.offset + r.items.length < r.count,
    recipes: r.items.map((i) => ({
      id: i.id,
      title: i.title.trim(),
      minutes: i.time,
      course: i.course,
      // Jumbo reports 0 when it has no value; that is "unknown", not zero calories.
      kcalPerServing: i.calories > 0 ? i.calories : null,
      servings: i.numberOfPersons,
      ingredientCount: i.numberOfIngredients,
      rating: i.rating?.count ? i.rating.value : null,
      url: link(i.link),
    })),
  };
  if (opts.includeFacets) {
    result.filters = r.facets.map((f) => ({ key: f.key, name: f.displayName, values: f.values.map((v) => ({ value: v.name, count: v.count })) }));
  } else {
    result.filterKeys = r.facets.map((f) => f.key);
  }
  return result;
}

const NUTRIENT_KEYS: Record<string, string> = {
  energie: 'energyKcal',
  koolhydraten: 'carbohydrates',
  eiwitten: 'protein',
  eiwit: 'protein',
  vet: 'fat',
  vetten: 'fat',
  vezels: 'fiber',
  zout: 'salt',
  suikers: 'sugars',
};

export async function getRecipe(client: JumboClient, id: string, servings?: number) {
  const vars: Record<string, unknown> = { id };
  if (servings) vars.portions = servings;
  const data = await client.query<{
    recipe: {
      id: string;
      title: string;
      description: string | null;
      link: string;
      time: number;
      course: string | null;
      dishType: string | null;
      calories: number;
      numberOfPersons: number;
      cookingTip: string | null;
      instructions: string[];
      nutritions: { name: string; quantity: number; unit: string }[] | null;
      labels: { label: string }[] | null;
      kitchenUtensils: { name: string }[] | null;
      ingredients: { amount: string | null; name: string; quantityOfProductRequired: { amount: number } | null; product: RawProduct | null }[];
    } | null;
  }>(RECIPE, vars);
  const r = data.recipe;
  if (!r) throw new JumboError('NOT_FOUND', `Jumbo has no recipe ${id}.`);
  const perServing: Record<string, number | null> = {};
  const other: { name: string; quantity: number; unit: string }[] = [];
  for (const n of r.nutritions ?? []) {
    const key = NUTRIENT_KEYS[n.name.trim().toLowerCase()];
    // Jumbo reports 0 for a value it does not have; 0 kcal or 0 g protein for a meal is not real.
    if (key && (key !== 'energyKcal' || n.unit.toLowerCase() === 'kcal')) perServing[key] = n.quantity > 0 ? n.quantity : null;
    else if (n.quantity > 0) other.push(n);
  }
  const known = Object.values(perServing).some((v) => v !== null);
  return {
    id: r.id,
    title: r.title.trim(),
    description: r.description,
    servings: r.numberOfPersons,
    minutes: r.time,
    course: r.course,
    dishType: r.dishType,
    nutritionPerServing: known ? perServing : null,
    otherNutrition: other.length ? other : undefined,
    nutritionNote: known
      ? 'Per serving; does not change with the number of servings. A null value is one Jumbo does not publish.'
      : 'Jumbo publishes no nutrition for this recipe (it reports zeros); estimate from get_product nutrition of the ingredients.',
    labels: (r.labels ?? []).map((l) => l.label),
    utensils: (r.kitchenUtensils ?? []).map((u) => u.name),
    ingredients: r.ingredients.map((i) => ({
      amount: i.amount,
      name: i.name.trim(),
      product: i.product
        ? {
            ...shapeProduct(i.product),
            packs: i.quantityOfProductRequired?.amount ?? 1,
          }
        : null,
    })),
    instructions: r.instructions,
    cookingTip: r.cookingTip,
    url: link(r.link),
    note: 'Each ingredient comes with the product Jumbo itself suggests for it. Pantry items (oil, spices) are included; drop them before pricing if the user has them.',
  };
}

// ---------- ingredient matching ----------

const UNIT = '(?:kg|g|gram|mg|l|liter|ml|cl|dl|el|eetlepels?|tl|theelepels?|st|stuks?|stuk|blik(?:ken)?|pak(?:ken)?|zakjes?|takjes?|teentjes?|bos(?:je)?|snufje)';

export function splitIngredientLine(line: string): { quantity: number | null; unit: string | null; name: string } {
  const t = line.trim();
  const m = new RegExp(`^(\\d+(?:[.,]\\d+)?|½|¼|¾)\\s*(${UNIT})?\\.?\\s+(.+)$`, 'i').exec(t);
  if (!m) return { quantity: null, unit: null, name: t };
  const q = m[1] === '½' ? 0.5 : m[1] === '¼' ? 0.25 : m[1] === '¾' ? 0.75 : Number(m[1]!.replace(',', '.'));
  return { quantity: q, unit: m[2]?.toLowerCase() ?? null, name: m[3]!.trim() };
}

export async function matchIngredients(client: JumboClient, lines: string[], candidates: number) {
  const results = await Promise.all(
    lines.map(async (line) => {
      const parsed = splitIngredientLine(line);
      const found = (await searchProducts(client, { query: parsed.name, limit: candidates, offset: 0, promotionsOnly: false })) as {
        products: ReturnType<typeof shapeProduct>[];
      };
      return { line, ...parsed, candidates: found.products };
    }),
  );
  return {
    matches: results,
    note: 'Candidates are Jumbo\'s own search ranking for the ingredient name, not a verified match. Check pack size and product type before using one.',
  };
}
