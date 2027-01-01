# jumbo-mcp

Read-only MCP server for Jumbo (Dutch supermarket). No login, no basket, no account: it reads
the same public GraphQL endpoint jumbo.com uses (`https://www.jumbo.com/api/graphql`).

| Tool | What it returns |
|---|---|
| `get_promotion_periods` | This week's and (once published) next week's period: dates, counts per aisle |
| `get_promotions` | Promotions with deal text **and a structured rule**, per-promotion start/end, labels |
| `get_promotion_products` | SKUs covered by one promotion |
| `search_products` | SKU, pack size, price, price per kg/l, deals |
| `get_product` | Ingredients, allergens, Nutri-Score, **nutrition per 100 g parsed to numbers** |
| `price_items` | Basket total with deals applied, per-customer deal limits respected; works for next week's date too |
| `search_recipes` | Jumbo recipes, filterable (`{key, values}`), paged |
| `get_recipe` | Ingredients with Jumbo's own product per ingredient, steps, **nutrition per serving** |
| `match_ingredients` | Free-text ingredient lines → candidate products (unverified) |

## Build and run

```bash
npm install && npm run build
claude mcp add --scope user --transport stdio jumbo -- node "$PWD/dist/server.js"
npm test   # unit tests in src/tests, no network
```

## Disclaimer

Unofficial. Not affiliated with or endorsed by Jumbo. It uses the undocumented API behind
jumbo.com, which Jumbo can change or block at any time; keep request volumes personal-scale.

## Things that are true about Jumbo's data (verified 2027-01-01)

- `promoPrice` is empty for multi-buy deals ("1+1 gratis"), so totals come from the deal text.
  `price_items` computes them locally; a deal it cannot parse is reported as `unknown` and not applied.
- Jumbo does calculate exact totals, but only inside a basket (`addBasketLines` returns a full
  `calculation`). That is a write, which this read-only server does not do; hence the local calculation.
- Many promotions cap the units per customer (`maxPromotionQuantity`, e.g. "voor 1,29", max 3);
  units over the cap are charged at the regular price.
- A product lists only promotions that **have started**. Pricing a date in next week's period
  therefore uses that period's promotion→SKU map instead (`tests/pricing.test.ts`).
- Jumbo reports **0** for recipe calories/nutrition it does not have; those become `null`.
- At most **30 root aliases** per GraphQL request; introspection is disabled.
- The old `mobileapi.jumbo.com` REST API is gone (404).
