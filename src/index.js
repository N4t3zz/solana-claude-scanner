
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const server = new McpServer({
  name: "solana-claude-scanner",
  version: "1.0.0"
});

async function analyzeToken(address) {
  const response = await fetch(
    `https://api.dexscreener.com/token-pairs/v1/solana/${address}`
  );

  if (!response.ok) {
    throw new Error(`DexScreener HTTP ${response.status}`);
  }

  const pairs = await response.json();

  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error("No trading pairs found");
  }

  const pair = pairs.sort(
    (a, b) =>
      (b.liquidity?.usd || 0) -
      (a.liquidity?.usd || 0)
  )[0];

  const liquidity = pair.liquidity?.usd || 0;
  const volume = pair.volume?.m5 || 0;
  const txns = pair.txns?.m5 || {};
  const buys = txns.buys || 0;
  const sells = txns.sells || 0;
  const change = pair.priceChange?.m5 || 0;
  const marketCap = pair.marketCap || pair.fdv || 0;

  const pairCreatedAt = pair.pairCreatedAt || 0;
  const ageMinutes = pairCreatedAt
    ? (Date.now() - pairCreatedAt) / 60000
    : null;

  let score = 0;

  if (liquidity >= 5000) score += 20;
  if (volume >= 2800) score += 20;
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
    price: pair.priceUsd || "Unknown",
    liquidity,
    volume5m: volume,
    marketCap,
    buys5m: buys,
    sells5m: sells,
    change5m: change,
    ageMinutes,
    score,
    signal
  };
}

server.registerTool(
  "analyze_token",
  {
    description: "Analyze a Solana token using DexScreener data",
    inputSchema: {
      address: z.string()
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
          text: `Error: ${error.message}`
        }],
        isError: true
      };
    }
  }
);


server.registerTool(
  "get_latest_solana_tokens",
  {
    description: "Scan Solana tokens from three DexScreener sources and rank the best candidates",
    inputSchema: {}
  },
  async () => {
    try {
      const endpoints = [
        "https://api.dexscreener.com/token-profiles/latest/v1",
        "https://api.dexscreener.com/token-boosts/latest/v1",
        "https://api.dexscreener.com/community-takeovers/latest/v1"
      ];

      const allProfiles = [];

      const responses = await Promise.all(
        endpoints.map(url => fetch(url))
      );

      for (let i = 0; i < responses.length; i++) {
        const response = responses[i];

        if (!response.ok) {
          continue;
        }

        const data = await response.json();

        if (Array.isArray(data)) {
  allProfiles.push(...data);
} else if (data && typeof data === "object") {
  allProfiles.push(data);
}

      const unique = new Map();

      for (const token of allProfiles) {
        if (
          token.chainId === "solana" &&
          token.tokenAddress
        ) {
          unique.set(
            token.tokenAddress.toLowerCase(),
            token
          );
        }
      }

      const candidates = [...unique.values()].slice(0, 40);
      const results = [];

      for (const token of candidates) {
        try {
          const result = await analyzeToken(token.tokenAddress);

          if (
            result.ageMinutes !== null &&
            result.ageMinutes >= 0 &&
            result.ageMinutes <= 60
          ) {
            results.push(result);
          }
        } catch (error) {
          continue;
        }
      }

      results.sort((a, b) => b.score - a.score);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            sources: 3,
            scanned: candidates.length,
            found: results.length,
            timeframe: "last 60 minutes",
            top10: results.slice(0, 10)
          }, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Scanner error: ${error.message}`
        }],
        isError: true
      };
    }
  }
);

  

const handler = createMcpHandler(() => server);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  }
};
