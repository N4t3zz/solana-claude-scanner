
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

const SOURCES = [
  "https://api.dexscreener.com/token-profiles/latest/v1",
  "https://api.dexscreener.com/token-boosts/latest/v1",
  "https://api.dexscreener.com/community-takeovers/latest/v1"
];

const LIMITS = {
  liquidity: 5000,
  volume5m: 2800,
  marketCap: 5900,
  transactions5m: 60,
  top10Pct: 30,
  insidersPct: 10,
  bundlersPct: 20,
  minChange5m: -30,
  maxChange5m: 40,
  maxAgeMinutes: 60
};

const MAX_CANDIDATES = 15;
const REQUEST_DELAY_MS = 900;
const MAX_RETRIES = 3;

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

let requestQueue = Promise.resolve();
let lastRequestAt = 0;

async function queuedFetch(url) {
  const task = requestQueue.then(async () => {
    const elapsed = Date.now() - lastRequestAt;

    if (elapsed < REQUEST_DELAY_MS) {
      await sleep(REQUEST_DELAY_MS - elapsed);
    }

    lastRequestAt = Date.now();
    return fetch(url, {
      headers: { Accept: "application/json" }
    });
  });

  requestQueue = task.then(
    () => undefined,
    () => undefined
  );

  return task;
}

async function getJson(url) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let response;

    try {
      response = await queuedFetch(url);
    } catch (error) {
      if (attempt === MAX_RETRIES) throw error;
      await sleep(1000 * (attempt + 1));
      continue;
    }

    if (response.status === 429) {
      if (attempt === MAX_RETRIES) {
        throw new Error("HTTP 429: rate limit after retries");
      }

      const retryAfter = Number(
        response.headers.get("Retry-After")
      );

      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : 2000 * Math.pow(2, attempt);

      await sleep(Math.min(delay, 30000));
      continue;
    }

    if (response.status >= 500 && attempt < MAX_RETRIES) {
      await sleep(1500 * Math.pow(2, attempt));
      continue;
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return await response.json();
  }

  throw new Error("Request failed after retries");
}

async function getPairs(address) {
  const url =
    `https://api.dexscreener.com/token-pairs/v1/solana/${encodeURIComponent(address)}`;

  const data = await getJson(url);

  if (!Array.isArray(data)) {
    throw new Error("Unexpected DexScreener response");
  }

  return data;
}

async function getRugCheckReport(address) {
  const url =
    `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(address)}/report`;

  return await getJson(url);
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function analyzeSecurity(report) {
  const reasons = [];

  if (!report || !Array.isArray(report.topHolders)) {
    return {
      verified: false,
      top10Pct: null,
      insidersPct: null,
      bundlersPct: null,
      insiderNetworksVerified: false,
      reasons: [
        "Brak danych TOP 10 holderów",
        "Brak weryfikacji insiderów",
        "Brak weryfikacji bundlerów"
      ]
    };
  }

  const holders = [...report.topHolders]
    .sort((a, b) =>
      (numberOrNull(b.pct) ?? -1) -
      (numberOrNull(a.pct) ?? -1)
    );

  const top10 = holders.slice(0, 10);

  const top10Pct = top10.reduce(
    (sum, holder) =>
      sum + (numberOrNull(holder.pct) ?? 0),
    0
  );

  const insiderHolders = holders.filter(
    holder => holder.insider === true
  );

  const insidersPct = insiderHolders.reduce(
    (sum, holder) =>
      sum + (numberOrNull(holder.pct) ?? 0),
    0
  );

  const insiderNetworksVerified =
    Array.isArray(report.insiderNetworks);

  if (top10Pct >= LIMITS.top10Pct) {
    reasons.push(
      `TOP 10 posiada ${top10Pct.toFixed(2)}% podaży`
    );
  }

  if (insidersPct >= LIMITS.insidersPct) {
    reasons.push(
      `Oznaczeni insiderzy posiadają ${insidersPct.toFixed(2)}%`
    );
  }

  if (!insiderNetworksVerified) {
    reasons.push("Sieci insiderów nie zostały zweryfikowane");
  }

  // RugCheck report nie potwierdza udziału bundlerów.
  // Nie przypisujemy im wartości 0%.
  const bundlersPct = null;

  reasons.push("Brak potwierdzonych danych o bundlerach");

  return {
    verified: false,
    top10Pct: Number(top10Pct.toFixed(2)),
    insidersPct: Number(insidersPct.toFixed(2)),
    bundlersPct,
    insiderNetworksVerified,
    reasons
  };
}

async function analyzeToken(address) {
  const pairs = await getPairs(address);

  if (!pairs.length) {
    throw new Error("No trading pairs found");
  }

  const pair = pairs
    .filter(p => p.liquidity?.usd != null)
    .sort(
      (a, b) =>
        Number(b.liquidity?.usd || 0) -
        Number(a.liquidity?.usd || 0)
    )[0];

  if (!pair) {
    throw new Error("No pair with liquidity data");
  }

  const liquidity = Number(pair.liquidity?.usd || 0);
  const volume5m = Number(pair.volume?.m5 || 0);
  const volume24h = numberOrNull(pair.volume?.h24);
  const marketCap = Number(pair.marketCap || pair.fdv || 0);

  const buys = Number(pair.txns?.m5?.buys || 0);
  const sells = Number(pair.txns?.m5?.sells || 0);
  const transactions = buys + sells;

  const change = Number(pair.priceChange?.m5 || 0);

  const ageMinutes = pair.pairCreatedAt
    ? (Date.now() - pair.pairCreatedAt) / 60000
    : null;

  let report = null;
  let rugCheckError = null;

  try {
    report = await getRugCheckReport(address);
  } catch (error) {
    rugCheckError = error.message;
  }

  const security = analyzeSecurity(report);
  const failures = [];
  const warnings = [...security.reasons];

  if (liquidity < LIMITS.liquidity) {
    failures.push("Płynność poniżej 5000 USD");
  }

  if (volume5m < LIMITS.volume5m) {
    failures.push("Wolumen 5m poniżej 2800 USD");
  }

  if (marketCap < LIMITS.marketCap) {
    failures.push("Market Cap poniżej 5900 USD");
  }

  if (transactions < LIMITS.transactions5m) {
    failures.push("Mniej niż 60 transakcji w 5 minut");
  }

  if (change <= LIMITS.minChange5m) {
    failures.push("Zmiana ceny 5m wynosi -30% lub mniej");
  }

  if (change > LIMITS.maxChange5m) {
    failures.push("Zmiana ceny 5m przekracza 40%");
  }

  if (
    ageMinutes === null ||
    ageMinutes < 0 ||
    ageMinutes > LIMITS.maxAgeMinutes
  ) {
    failures.push("Token poza oknem ostatnich 60 minut");
  }

  if (volume24h === null) {
    failures.push("Brak danych o wolumenie 24h");
  } else if (volume24h < marketCap) {
    failures.push("Wolumen 24h niższy niż Market Cap");
  }

  if (security.top10Pct === null) {
    warnings.push("Nie można zweryfikować TOP 10");
  } else if (security.top10Pct >= LIMITS.top10Pct) {
    failures.push("TOP 10 holderów osiąga co najmniej 30%");
  }

  if (security.insidersPct >= LIMITS.insidersPct) {
    failures.push("Insiderzy osiągają co najmniej 10%");
  }

  if (!security.insiderNetworksVerified) {
    warnings.push("Niezweryfikowane sieci insiderów");
  }

  if (security.bundlersPct === null) {
    warnings.push("Niezweryfikowany udział bundlerów");
  } else if (security.bundlersPct >= LIMITS.bundlersPct) {
    failures.push("Bundlerzy osiągają co najmniej 20%");
  }

  if (rugCheckError) {
    warnings.push(`RugCheck error: ${rugCheckError}`);
  }

  let score = 0;

  if (liquidity >= LIMITS.liquidity) score += 20;
  if (volume5m >= LIMITS.volume5m) score += 20;
  if (marketCap >= LIMITS.marketCap) score += 15;
  if (transactions >= LIMITS.transactions5m) score += 15;
  if (buys > sells) score += 15;
  if (change > 0 && change <= LIMITS.maxChange5m) score += 15;

  const securityComplete =
    security.top10Pct !== null &&
    security.insiderNetworksVerified &&
    security.bundlersPct !== null &&
    security.verified;

  let signal = "WATCH";

  if (
    failures.length > 0 &&
    (
      failures.some(reason =>
        reason.includes("osiąga co najmniej") ||
        reason.includes("przekracza") ||
        reason.includes("niższy niż Market Cap") ||
        reason.includes("wynosi -30%") ||
        reason.includes("przekracza 40%")
      )
    )
  ) {
    signal = "AVOID";
  } else if (
    failures.length > 0 ||
    warnings.length > 0 ||
    !securityComplete
  ) {
    signal = "WATCH";
  } else if (score >= 60) {
    signal = "BUY";
  }

  return {
    token: pair.baseToken?.name || "Unknown",
    symbol: pair.baseToken?.symbol || "Unknown",
    address,
    price: pair.priceUsd || null,
    liquidity,
    volume5m,
    volume24h,
    marketCap,
    volumeToMarketCap:
      volume24h !== null && marketCap > 0
        ? Number((volume24h / marketCap).toFixed(3))
        : null,
    buys5m: buys,
    sells5m: sells,
    transactions5m: transactions,
    change5m: change,
    ageMinutes:
      ageMinutes === null
        ? null
        : Number(ageMinutes.toFixed(1)),
    security,
    securityComplete,
    score,
    signal,
    failures,
    warnings
  };
}

function extractTokens(data) {
  if (Array.isArray(data)) return data;

  if (!data || typeof data !== "object") return [];

  if (data.tokenAddress || data.address) return [data];

  for (const key of ["data", "tokens", "boosts", "profiles"]) {
    if (Array.isArray(data[key])) return data[key];
  }

  return [];
}

function getAddress(token) {
  return token.tokenAddress ||
    token.address ||
    token.token?.address ||
    null;
}

function createServer() {
  const server = new McpServer({
    name: "solana-claude-scanner",
    version: "2.1.0"
  });

  server.registerTool(
    "analyze_token",
    {
      description:
        "Analyze a Solana token using DexScreener and RugCheck",
      inputSchema: {
        address: z.string().min(32)
      }
    },
    async ({ address }) => {
      try {
        const result = await analyzeToken(address);

        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: `Analysis error: ${error.message}`
          }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "get_latest_solana_tokens",
    {
      description:
        "Scan recent Solana tokens with rate limiting and security checks",
      inputSchema: {}
    },
    async () => {
      const diagnostics = [];
      const unique = new Map();

      for (const url of SOURCES) {
        try {
          const data = await getJson(url);
          const tokens = extractTokens(data);

          let added = 0;

          for (const token of tokens) {
            const chain = String(
              token.chainId || token.chain || ""
            ).toLowerCase();

            const address = getAddress(token);

            if (chain === "solana" && address) {
              const key = address.toLowerCase();

              if (!unique.has(key)) {
                unique.set(key, address);
                added++;
              }
            }
          }

          diagnostics.push({
            source: url,
            status: "OK",
            records: tokens.length,
            newSolanaTokens: added
          });
        } catch (error) {
          diagnostics.push({
            source: url,
            status: "ERROR",
            error: error.message
          });
        }
      }

      const candidates = [
        ...unique.values()
      ].slice(0, MAX_CANDIDATES);

      const results = [];

      // Analizy kolejno, bez równoczesnego wysyłania wielu żądań.
      for (const address of candidates) {
        try {
          const result = await analyzeToken(address);

          if (
            result.ageMinutes !== null &&
            result.ageMinutes >= 0 &&
            result.ageMinutes <= LIMITS.maxAgeMinutes
          ) {
            results.push(result);
          }
        } catch (error) {
          results.push({
            address,
            signal: "WATCH",
            score: 0,
            error: error.message,
            failures: [],
            warnings: [
              "Nie udało się w pełni zweryfikować tokena"
            ]
          });
        }
      }

      const order = {
        BUY: 0,
        WATCH: 1,
        AVOID: 2
      };

      results.sort((a, b) =>
        (order[a.signal] ?? 3) -
        (order[b.signal] ?? 3) ||
        (b.score || 0) - (a.score || 0)
      );

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            version: "2.1.0",
            sources: SOURCES.length,
            diagnostics,
            scanned: candidates.length,
            found: results.length,
            timeframe: "last 60 minutes",
            limits: LIMITS,
            rateLimitProtection: {
              enabled: true,
              requestDelayMs: REQUEST_DELAY_MS,
              retries: MAX_RETRIES,
              maxCandidates: MAX_CANDIDATES
            },
            buySignals: results.filter(
              r => r.signal === "BUY"
            ).length,
            watchSignals: results.filter(
              r => r.signal === "WATCH"
            ).length,
            avoidSignals: results.filter(
              r => r.signal === "AVOID"
            ).length,
            top10: results.slice(0, 10)
          }, null, 2)
        }]
      };
    }
  );

  return server;
}

export default createMcpHandler(createServer);
