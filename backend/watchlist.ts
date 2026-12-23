import { queryUserItems, versionOf } from "./db.ts";
import { json, userIdOf, type AuthedEvent } from "./http.ts";
import { tradingViewUrl } from "./ticker-search.ts";

export async function handler(event: AuthedEvent) {
  const items = await queryUserItems(userIdOf(event));
  const watchlist = items.map((item) => ({
    ticker: item.ticker,
    name: item.name,
    targetPrice: item.targetPrice,
    targetUpdatedAt: item.targetUpdatedAt ?? null,
    firstFlaggedAt: item.firstFlaggedAt ?? null,
    tradingViewUrl: tradingViewUrl(item.ticker, item.exchange as string | undefined),
  }));
  return json(200, { watchlist, version: versionOf(items) });
}
