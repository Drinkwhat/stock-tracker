import { fetchQuote, type Quote } from "./prices.ts";

export interface YahooQuote {
  symbol?: string;
  quoteType?: string;
  exchange?: string;
  shortname?: string;
  longname?: string;
}

export interface Candidate {
  symbol: string;
  name: string;
  exchange: string;
  tradingViewUrl?: string | null;
}

export type Resolution =
  | { status: "resolved" | "ambiguous"; ticker: string; candidates: Candidate[] }
  | { status: "not_found" | "unsupported_country"; candidates: [] };

export type SearchFn = (query: string) => Promise<YahooQuote[]>;

const US_EXCHANGES = ["NMS", "NGM", "NCM", "NYQ", "ASE", "PCX", "BTS"];

// Yahoo exchange codes for the primary listing in each country, keyed by the Italian country name.
const EXCHANGES_BY_COUNTRY: Record<string, string[]> = {
  "stati uniti": US_EXCHANGES,
  usa: US_EXCHANGES,
  francia: ["PAR"],
  svizzera: ["EBS"],
  italia: ["MIL"],
  germania: ["GER"],
  "regno unito": ["LSE"],
  spagna: ["MCE"],
  olanda: ["AMS"],
  "paesi bassi": ["AMS"],
  belgio: ["BRU"],
  portogallo: ["LIS"],
};

const CORPORATE_SUFFIX = /\s+(n\.?v\.?|corp\.?|corporation|inc\.?|s\.?a\.?|ag|co\.?|plc|ltd\.?|s\.?p\.?a\.?|se)$/i;

function stripCorporateSuffix(name: string): string {
  let current = name.trim();
  for (let previous = ""; previous !== current; ) {
    previous = current;
    current = current.replace(CORPORATE_SUFFIX, "").trim();
  }
  return current;
}

const SUPPORTED_EXCHANGES = [...new Set(Object.values(EXCHANGES_BY_COUNTRY).flat())];

/** Equities matching the query, limited to the given exchanges (default: every supported country). */
export async function searchCandidates(
  query: string,
  exchanges = SUPPORTED_EXCHANGES,
  search: SearchFn = yahooSearch,
): Promise<Candidate[]> {
  return (await search(query))
    .filter((q) => q.symbol && q.quoteType === "EQUITY" && exchanges.includes(q.exchange ?? ""))
    .map((q) => ({
      symbol: q.symbol!,
      name: q.longname ?? q.shortname ?? q.symbol!,
      exchange: q.exchange!,
      tradingViewUrl: tradingViewUrl(q.symbol!, q.exchange),
    }));
}

export async function resolveTicker(name: string, country: string, search: SearchFn = yahooSearch): Promise<Resolution> {
  const exchanges = EXCHANGES_BY_COUNTRY[country.trim().toLowerCase()];
  if (!exchanges) return { status: "unsupported_country", candidates: [] };

  for (const query of new Set([name, stripCorporateSuffix(name)])) {
    const candidates = await searchCandidates(query, exchanges, search);
    if (candidates.length > 0) {
      return { status: candidates.length === 1 ? "resolved" : "ambiguous", ticker: candidates[0].symbol, candidates };
    }
  }
  return { status: "not_found", candidates: [] };
}

export async function yahooSearch(query: string): Promise<YahooQuote[]> {
  const url = new URL("https://query2.finance.yahoo.com/v1/finance/search");
  url.search = new URLSearchParams({ q: query, quotesCount: "10", newsCount: "0" }).toString();
  const res = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Yahoo search failed with status ${res.status}`);
  const data = (await res.json()) as { quotes?: unknown };
  return Array.isArray(data.quotes) ? (data.quotes as YahooQuote[]) : [];
}

// Yahoo suffix → TradingView exchange prefix.
const TRADINGVIEW_PREFIX: Record<string, string> = {
  MI: "MIL",
  PA: "EURONEXT",
  AS: "EURONEXT",
  BR: "EURONEXT",
  LS: "EURONEXT",
  L: "LSE",
  DE: "XETR",
  SW: "SIX",
  MC: "BME",
  CO: "OMXCOP",
  WA: "GPW",
  NS: "NSE",
};

// US tickers have no suffix, so the prefix comes from the Yahoo exchange code. Without one TradingView
// guesses the exchange and can pick a namesake abroad (HAL opens India's NSE-HAL, not Halliburton).
const TRADINGVIEW_US_PREFIX: Record<string, string> = {
  NYQ: "NYSE",
  NMS: "NASDAQ",
  NGM: "NASDAQ",
  NCM: "NASDAQ",
  ASE: "AMEX",
  PCX: "AMEX",
  BTS: "CBOE",
};

export function tradingViewUrl(ticker: string, yahooExchange?: string): string | null {
  const [, symbol, suffix] = ticker.match(/^([^.]+)(?:\.([A-Z]+))?$/) ?? [];
  if (!symbol) return null;
  const prefix = suffix ? TRADINGVIEW_PREFIX[suffix] : TRADINGVIEW_US_PREFIX[yahooExchange ?? ""];
  if (prefix === undefined) return null;
  // Yahoo writes share classes with a dash (BRK-B), TradingView with a dot (BRK.B), or an underscore in
  // Copenhagen and India (PAAL_B).
  const tvSymbol = symbol.replaceAll("-", suffix === "CO" || suffix === "NS" ? "_" : ".");
  // London pads two-letter symbols with a dot (BP.).
  const padded = suffix === "L" && tvSymbol.length === 2 ? `${tvSymbol}.` : tvSymbol;
  return `https://www.tradingview.com/symbols/${encodeURIComponent(`${prefix}-${padded}`)}/`;
}

// TradingView exchange prefix → possible Yahoo suffixes. Euronext is one prefix for four markets.
const YAHOO_SUFFIXES: Record<string, string[]> = {
  NYSE: [""],
  NASDAQ: [""],
  AMEX: [""],
  CBOE: [""],
  BATS: [""],
  MIL: [".MI"],
  EURONEXT: [".PA", ".AS", ".BR", ".LS"],
  LSE: [".L"],
  XETR: [".DE"],
  SIX: [".SW"],
  BME: [".MC"],
  OMXCOP: [".CO"],
  GPW: [".WA"],
  NSE: [".NS"],
};

/**
 * Resolves a TradingView symbol such as "EURONEXT:ATE" to the Yahoo listing whose TradingView page is the
 * same one. Yahoo's search misses short symbols (ATE, SAN), so each possible ticker is priced directly.
 */
export async function candidatesForTradingView(
  tvSymbol: string,
  fetchOne: (ticker: string) => Promise<Quote> = fetchQuote,
): Promise<Candidate[]> {
  const [, prefix, symbol] = tvSymbol.trim().toUpperCase().match(/^([A-Z]+):([A-Z0-9._]{1,12})$/) ?? [];
  const suffixes = prefix ? YAHOO_SUFFIXES[prefix] : undefined;
  if (!suffixes) return [];
  // Share classes: TradingView BRK.B / BT.A / PAAL_B, Yahoo BRK-B / BT-A.L / PAAL-B.CO.
  const base = symbol.replace(/\.$/, "").replace(/[._]/g, "-");
  // Charts label every US stock BATS, the feed they use, whatever its listing exchange.
  const wanted = prefix === "BATS" ? `-${symbol}/` : `/symbols/${prefix}-${symbol}/`;
  const quotes = await Promise.allSettled(suffixes.map((suffix) => fetchOne(base + suffix)));
  return quotes.flatMap((result, i) => {
    if (result.status !== "fulfilled") return [];
    const ticker = base + suffixes[i];
    const url = tradingViewUrl(ticker, result.value.exchange);
    if (!url?.endsWith(wanted)) return [];
    return [{ symbol: ticker, name: result.value.name ?? ticker, exchange: result.value.exchange ?? "", tradingViewUrl: url }];
  });
}
