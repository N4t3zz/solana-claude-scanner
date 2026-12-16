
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
  volume24hToMarketCap: 1,
  top10Pct: 30,
  insidersPct: 10,
  bundlersPct: 20,
  maxChange5m: 40,
  minChange5m: -30,
  maxAgeMinutes: 60
};

async function getJson(url) {
  const response = await fetch(url, {
    headers: { "Accept": "application/json" }
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return await response.json();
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

function getNumber(value) {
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
      reasons: ["Brak danych TOP 10 holderów"]
    };
  }

  const holders = report.topHolders;

  const top10Pct = holders
    .slice(0, 10)
    .reduce((sum, holder) => {
      return sum + (getNumber(holder.pct) ?? 0);
    }, 0);

  const insiderHolders = holders.filter(
    holder => holder.insider === true
  );

  const insidersPct = insiderHolders.reduce(
    (sum, holder) => sum + (getNumber(holder.pct) ?? 0),
    0
  );

  if (top10Pct >= LIMITS.top10Pct) {
    reasons.push(
      `TOP 10 holderów posiada ${top10Pct.toFixed(2)}% podaży`
    );
  }

  if (insidersPct >= LIMITS.insidersPct) {
    reasons.push(
      `Insiderzy posiadają ${insidersPct.toFixed(2)}% podaży`
    );
  }

  const insiderNetworksVerified =
    Array.isArray(report.insiderNetworks);

  if (!insiderNetworksVerified) {
    reasons.push("Niezweryfikowane sieci insiderów");
  }

  // Nie zakładamy, że brak danych oznacza 0% bundlerów.
  // Nie mamy potwierdzonego pola bundler share w tym API.
  const bundlersPct = null;

  reasons.push("Brak potwierdzonych danych o bundlerach");

  return {
    verified:
      insiderNetworksVerified &&
      false, // Bundler verification is not currently available.

    top10Pct: Number(top10Pct.toFixed(2)),
    insidersPct: Number(insidersPct.toFixed(2)),
    bundlersPct,
    insiderNetworksVerified,
    reasons
  };
}

async function analyzeToken(address) {
  const [pairs, report] = await Promise.all([
    getPairs(address),
    getRugCheckReport(address)
  ]);

  if (!pairs.length) {
    throw new Error("No trading pairs found");
  }

  const pair = pairs
    .filter(p => p.liquidity?.usd != null)
    .sort(
      (a, b) =>
        (Number(b.liquidity?.usd) || 0) -
        (Number(a.liquidity?.usd) || 0)
    )[0];

  if (!pair) {
    throw new Error("No pair with liquidity data");
  }

  const liquidity = Number(pair.liquidity?.usd || 0);
  const volume5m = Number(pair.volume?.m5 || 0);
  const volume24h = getNumber(pair.volume?.h24);
  const marketCap = Number(pair.marketCap || pair.fdv || 0);
  const buys = Number(pair.txns?.m5?.buys || 0);
  const sells = Number(pair.txns?.m5?.sells || 0);
  const transactions = buys + sells;
  const change = Number(pair.priceChange?.m5 || 0);

  const ageMinutes = pair.pairCreatedAt
    ? (Date.now() - pair.pairCreatedAt) / 60000
    : null;

  const security = analyzeSecurity(report);

  const reasons = [...security.reasons];

  let score = 0;

  if (liquidity >= LIMITS.liquidity) score += 20;
  if (volume5m >= LIMITS.volume5m) score += 20;
  if (marketCap >= LIMITS.marketCap) score += 15;
  if (transactions >= LIMITS.transactions5m) score += 15;
  if (buys > sells) score += 15;
  if (change > 0 && change <= LIMITS.maxChange5m) score += 15;

  const hardFailures = [];

  if (liquidity < LIMITS.liquidity) {
    hardFailures.push("Płynność poniżej 5000 USD");
  }

  if (volume5m < LIMITS.volume5m) {
    hardFailures.push("Wolumen 5m poniżej 2800 USD");
  }

  if (marketCap < LIMITS.marketCap) {
    hardFailures.push("Market Cap poniżej 5900 USD");
  }

  if (transactions < LIMITS.transactions5m) {
    hardFailures.push("Mniej niż 60 transakcji w 5 minut");
  }

  if (change <= LIMITS.minChange5m) {
    hardFailures.push("Zmiana ceny 5m zbyt mocno ujemna");
  }

  if (change > LIMITS.maxChange5m) {
    hardFailures.push("Token wzrósł ponad 40% w 5 minut");
  }

  if (ageMinutes === null || ageMinutes < 0 ||
      ageMinutes > LIMITS.maxAgeMinutes) {
    hardFailures.push("Token poza oknem ostatnich 60 minut");
  }

  if (volume24h === null) {
    hardFailures.push("Brak danych o wolumenie 24h");
  } else if (volume24h < marketCap) {
    hardFailures.push("Wolumen 24h niższy niż Market Cap");
  }

  if (security.top10Pct === null) {
    hardFailures.push("Niezweryfikowane TOP 10 holderów");
  } else if (security.top10Pct >= LIMITS.top10Pct) {
    hardFailures.push("TOP 10 holderów przekracza 30%");
  }

  if (security.insidersPct >= LIMITS.insidersPct) {
    hardFailures.push("Insiderzy przekraczają 10%");
  }

  if (!security.insiderNetworksVerified) {
    hardFailures.push("Niezweryfikowane sieci insiderów");
  }

  // Brak danych o bundlerach blokuje BUY.
  if (security.bundlersPct === null) {
    hardFailures.push("Niezweryfikowany udział bundlerów");
  } else if (security.bundlersPct >= LIMITS.bundlersPct) {
    hardFailures.push("Bundlerzy posiadają co najmniej 20%");
  }

  const securityVerified =
    security.verified &&
    security.top10Pct !== null &&
    security.insiderNetworksVerified &&
    security.bundlersPct !== null;

  let signal = "AVOID";

  if (
    security.top10Pct !== null &&
    security.top10Pct < LIMITS.top10Pct &&
    security.insidersPct < LIMITS.insidersPct &&
    hardFailures.length === 0 &&
    securityVerified &&
    score >= 60
  ) {
    signal = "BUY";
  } else if (
    hardFailures.length > 0 &&
    !hardFailures.some(reason =>
      reason.includes("przekracza") ||
      reason.includes("posiada co najmniej") ||
      reason.includes("niższy niż Market Cap") ||
      reason.includes("poniżej") ||
      reason.includes("ponad 40%") ||
      reason.includes("zbyt mocno ujemna")
    )
  ) {
    signal = "WATCH";
  }

  if (hardFailures.length > 0) {
    reasons.push(...hardFailures);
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
    securityVerified,
    score,
    signal,
    reasons: [...new Set(reasons)]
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
    version: "2.0.0"
  });

  server.registerTool(
    "analyze_token",
    {
      description:
        "Analyze a Solana token using DexScreener and RugCheck security data",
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
        "Scan recent Solana tokens, analyze security and rank candidates",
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
              unique.set(address.toLowerCase(), address);
              added++;
            }
          }

          diagnostics.push({
            source: url,
            status: "OK",
            records: tokens.length,
            solanaTokens: added
          });
        } catch (error) {
          diagnostics.push({
            source: url,
            status: "ERROR",
            error: error.message
          });
        }
      }

      const candidates = [...unique.values()].slice(0, 40);
      const results = [];

      for (let i = 0; i < candidates.length; i += 5) {
        const batch = candidates.slice(i, i + 5);

        const analyzed = await Promise.all(
          batch.map(async address => {
            try {
              return await analyzeToken(address);
            } catch (error) {
              return {
                address,
                signal: "WATCH",
                error: error.message,
                reasons: ["Nie udało się zweryfikować tokena"]
              };
            }
          })
        );

        results.push(...analyzed);
      }

      results.sort((a, b) => {
        const order = { BUY: 0, WATCH: 1, AVOID: 2 };
        return (
          (order[a.signal] ?? 3) - (order[b.signal] ?? 3) ||
          (b.score || 0) - (a.score || 0)
        );
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            sources: SOURCES.length,
            diagnostics,
            scanned: candidates.length,
            found: results.length,
            timeframe: "last 60 minutes",
            securityRules: LIMITS,
            buySignals: results.filter(r => r.signal === "BUY").length,
            watchSignals: results.filter(r => r.signal === "WATCH").length,
            avoidSignals: results.filter(r => r.signal === "AVOID").length,
            top10: results.slice(0, 10)
          }, null, 2)
        }]
      };
    }
  );

  return server;
}

export default createMcpHandler(createServer);
