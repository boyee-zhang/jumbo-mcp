#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { JumboClient, toSafeError } from './client.js';
import {
  getProduct,
  getPromotionPeriods,
  getPromotionProducts,
  getPromotions,
  getRecipe,
  matchIngredients,
  priceItems,
  searchProducts,
  searchRecipes,
} from './jumbo.js';

const VERSION = '0.1.0';

const INSTRUCTIONS = `jumbo-mcp: read-only access to Jumbo (Dutch supermarket) — weekly promotions, products with nutrition per 100 g, Jumbo recipes with nutrition per serving, and promotion-aware basket pricing. No login; it cannot touch a basket or an account.
Search in Dutch ("kipfilet", not "chicken breast"). Prices are euros. A deal such as "2 voor 5,00" or "1+1 gratis" only applies when the stated number is bought, and a product's promoPrice is often empty for multi-buy deals, so use price_items for real totals.
Every deal comes as text plus a structured rule; a rule of kind "unknown" was not understood and is not applied to totals.
Recipes already name a Jumbo product per ingredient (get_recipe); use match_ingredients only for your own ingredient lines.`;

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

async function toResult(task: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const value = JSON.parse(JSON.stringify((await task()) ?? null)) as unknown;
    const structured = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : { result: value };
    return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
  } catch (error) {
    const failure = toSafeError(error);
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: failure }) }], structuredContent: { error: failure } };
  }
}

const sku = z.string().regex(/^[0-9A-Z]{3,20}$/, 'A Jumbo SKU such as "753633KGR"');

export function createServer(client = new JumboClient()): McpServer {
  const server = new McpServer({ name: 'jumbo-mcp', version: VERSION }, { instructions: INSTRUCTIONS });
  const tool = <S extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>,
  ) =>
    server.registerTool(name, { title, description, inputSchema, annotations: READ }, (async (args: z.output<z.ZodObject<S>>) =>
      toResult(() => run(args))) as never);

  tool(
    'get_promotion_periods',
    'Promotion periods',
    'The promotion periods Jumbo has published (this week and, once visible, next week): start and end dates, number of promotions, and the aisles with counts.',
    {},
    () => getPromotionPeriods(client),
  );

  tool(
    'get_promotions',
    'Promotions',
    'Jumbo promotions for the current or next period. Each has the deal text, a structured rule (buy_x_get_y, nth_discount, bundle, fixed_price, percent_off, amount_off, or unknown), availability labels (online_only, store_only ...), its own start/end, and an id for get_promotion_products. Filter by aisle (e.g. "Vlees", "Zuivel") and/or search words.',
    {
      period: z.enum(['current', 'next']).default('current'),
      aisle: z.string().max(80).optional().describe('Aisle name or part of it, e.g. "Vlees, vis en vega" or "Zuivel"'),
      search: z.string().max(80).optional().describe('Words that must all appear in the title, subtitle or deal'),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0),
    },
    (a) => getPromotions(client, a),
  );

  tool(
    'get_promotion_products',
    'Products in a promotion',
    'Every product covered by one promotion (from get_promotions), with regular prices.',
    { promotionId: z.string().regex(/^\d{1,12}$/) },
    (a) => getPromotionProducts(client, a.promotionId),
  );

  tool(
    'search_products',
    'Search products',
    'Search the Jumbo assortment. Returns SKU, title, pack size, price, price per kg/l, availability and deals (with activeNow). Dutch search words work best.',
    {
      query: z.string().min(1).max(200),
      limit: z.number().int().min(1).max(50).default(10),
      offset: z.number().int().min(0).max(1000).default(0),
      sort: z.enum(['PRICE_ASC', 'PRICE_DESC']).optional(),
      promotionsOnly: z.boolean().default(false).describe('Keep only products with a deal active today (filters the returned page)'),
    },
    (a) => searchProducts(client, a),
  );

  tool(
    'get_product',
    'Product details',
    'One product by SKU: price and deals, ingredients, allergens, Nutri-Score, and nutrition parsed to numbers (kcal, fat, saturated fat, carbohydrates, sugars, fiber, protein, salt) per 100 g/ml, plus the raw table.',
    { sku },
    (a) => getProduct(client, a.sku),
  );

  tool(
    'price_items',
    'Price a basket',
    'Total for a set of products with every active Jumbo deal applied ("1+1 gratis", "2 voor 5,00", "2e halve prijs", percentages, fixed prices). Products sharing one promotion are combined, and a promotion\'s maximum quantity per customer is respected. Reports deals it could not parse instead of guessing, and how many more units would unlock a deal.',
    {
      items: z.array(z.object({ sku, quantity: z.number().int().min(1).max(99) })).min(1).max(100),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Price as of this date (YYYY-MM-DD), e.g. next Monday to use next week\'s deals; default today'),
    },
    (a) => priceItems(client, a.items, a.date ? new Date(`${a.date}T12:00:00+01:00`) : new Date()),
  );

  tool(
    'search_recipes',
    'Search recipes',
    'Search Jumbo recipes (Dutch). Filter with keys and values from the filters list, e.g. {key:"menugang", values:["Hoofdgerecht"]} or {key:"klaar_in_20_minuten", values:["Klaar in 20 minuten"]}. Set includeFilters to see every valid key and value. kcalPerServing is null when Jumbo has no value.',
    {
      query: z.string().max(200).optional().describe('Dish or ingredient words, e.g. "gehakt", "pasta kip"'),
      filters: z
        .array(z.object({ key: z.string().max(60), values: z.array(z.string().max(80)).min(1).max(6) }))
        .max(6)
        .optional(),
      limit: z.number().int().min(1).max(50).default(10),
      offset: z.number().int().min(0).max(1000).default(0),
      includeFilters: z.boolean().default(false),
    },
    (a) => searchRecipes(client, { query: a.query, filters: a.filters, limit: a.limit, offset: a.offset, includeFacets: a.includeFilters }),
  );

  tool(
    'get_recipe',
    'Recipe details',
    'One Jumbo recipe scaled to the servings asked: ingredients with the Jumbo product suggested for each (price, pack size, deals, packs needed), steps, time, and nutrition per serving (kcal, protein, carbohydrates, fat).',
    { recipeId: z.string().regex(/^\d{1,12}$/), servings: z.number().int().min(1).max(50).optional() },
    (a) => getRecipe(client, a.recipeId, a.servings),
  );

  tool(
    'match_ingredients',
    'Match ingredients to products',
    'Match free-text ingredient lines ("500 g kipfilet", "2 el olijfolie", "griekse yoghurt") to Jumbo products: parses quantity and unit, returns the top candidates with pack size and price. Candidates are search results, not verified matches.',
    {
      lines: z.array(z.string().min(1).max(200)).min(1).max(30),
      candidates: z.number().int().min(1).max(5).default(3),
    },
    (a) => matchIngredients(client, a.lines, a.candidates),
  );

  return server;
}

async function main(): Promise<void> {
  if (process.argv.includes('--version')) {
    console.log(VERSION);
    return;
  }
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/jumbo-mcp')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
