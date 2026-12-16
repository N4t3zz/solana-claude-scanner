
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

const SOURCES = [
  "https://api.dexscreener.com/token-profiles/latest/v1",
  "https://api.dexscreener.com/token-boosts/latest/v1",
  "https://api.dexscreener.com/community-takeovers/latest/v1"
];

async function getJson(url) {
  const response = await fetch(url);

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

async function analyzeToken(address) {
  const pairs = await getPairs(address);

  if (!pairs.length) {
    throw new Error("No trading pairs found");
  }

  const pair = pairs
    .filter(p => p.liquidity?.usd != null)
    .sort((a, b) => (b.liquidity.usd || 0) - (a.liquidity.usd || 0))[0];

  if (!pair) {
    throw new Error("No pair with liquidity data");
  }

  const liquidity = Number(pair.liquidity?.usd || 0);
  const volume5m = Number(pair.volume?.m5 || 0);
  const marketCap = Number(pair.marketCap || pair.fdv || 0);
  const buys = Number(pair.txns?.m5?.buys || 0);
  const sells = Number(pair.txns?.m5?.sells || 0);
  const change = Number(pair.priceChange?.m5 || 0);

  const ageMinutes = pair.pairCreatedAt
    ? (Date.now() - pair.pairCreatedAt) / 60000
    : null;

  let score = 0;

  if (liquidity >= 5000) score += 20;
  if (volume5m >= 2800) score += 20;
  if (marketCap >= 5900) score += 15;
  if (buys + sells >= 60) score += 15;
  if (buys > sells) score += 15;
  if (change > 0 && change <= 40) score += 15;

  let signal = "AVOID";

  if (
    change <= -30 ||
    change > 40 ||
    liquidity < 5000
  ) {
    signal = "AVOID";
  } else if (score >= 60 && ageMinutes !== null) {
    signal = "BUY";
  } else if (score >= 35) {
    signal = "WATCH";
  }

  return {
    token: pair.baseToken?.name || "Unknown",
    symbol: pair.baseToken?.symbol || "Unknown",
    address,
    price: pair.priceUsd || null,
    liquidity,
    volume5m,
    marketCap,
    buys5m: buys,
    sells5m: sells,
    change5m: change,
    ageMinutes: ageMinutes === null
      ? null
      : Number(ageMinutes.toFixed(1)),
    score,
    signal
  };
}

function extractTokens(data) {
  if (Array.isArray(data)) {
    return data;
  }

  if (!data || typeof data !== "object") {
    return [];
  }

  if (data.tokenAddress || data.address) {
    return [data];
  }

  for (const key of ["data", "tokens", "boosts", "profiles"]) {
    if (Array.isArray(data[key])) {
      return data[key];
    }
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
    version: "1.0.0"
  });

  server.registerTool(
    "analyze_token",
    {
      description: "Analyze a Solana token using DexScreener data",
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
        "Scan three DexScreener sources and rank recent Solana tokens",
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
            const chain = String(token.chainId || token.chain || "")
              .toLowerCase();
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
            } catch {
              return null;
            }
          })
        );

        for (const result of analyzed) {
          if (
            result &&
            result.ageMinutes !== null &&
            result.ageMinutes >= 0 &&
            result.ageMinutes <= 60
          ) {
            results.push(result);
          }
        }
      }

      results.sort((a, b) => b.score - a.score);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            sources: SOURCES.length,
            diagnostics,
            scanned: candidates.length,
            found: results.length,
            timeframe: "last 60 minutes",
            top10: results.slice(0, 10)
          }, null, 2)
        }]
      };
    }
  );

  return server;
}

export default createMcpHandler(createServer);
