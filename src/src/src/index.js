

import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const API = "https://api.dexscreener.com";

async function getPairs(address) {
  const response = await fetch(
    `${API}/token-pairs/v1/solana/${encodeURIComponent(address)}`
  );

  if (!response.ok) throw new Error("DexScreener error");

  return response.json();
}

function scoreToken(pair) {
  const liquidity = pair.liquidity?.usd || 0;
  const volume = pair.volume?.m5 || 0;
  const change = pair.priceChange?.m5 || 0;
  const buys = pair.txns?.m5?.buys || 0;
  const sells = pair.txns?.m5?.sells || 0;

  let score = 0;

  if (liquidity >= 5000) score += 25;
  if (volume >= 2800) score += 20;
  if (buys + sells >= 60) score += 15;
  if (buys > sells) score += 15;
  if (change > 0 && change <= 20) score += 15;
  if (change > 40 || change < -30) score -= 30;

  let signal = "AVOID";

  if (score >= 60) signal = "BUY";
  else if (score >= 35) signal = "WATCH";

  return {
    score: Math.max(0, Math.min(100, score)),
    signal,
    liquidityUsd: liquidity,
    volume5mUsd: volume,
    change5m: change,
    buys5m: buys,
    sells5m: sells
  };
}

function createServer() {
  const server = new McpServer({
    name: "solana-claude-scanner",
    version: "1.0.0"
  });

  server.registerTool(
    "analyze_token",
    {
      description: "Analyze a Solana token and generate a paper trading signal.",
      inputSchema: {
        address: z.string().min(32).max(60)
      }
    },
    async ({ address }) => {
      const pairs = await getPairs(address);

      if (!Array.isArray(pairs) || pairs.length === 0) {
        return {
          content: [{ type: "text", text: "No token pairs found." }]
        };
      }

      const pair = pairs.sort(
        (a, b) =>
          (b.liquidity?.usd || 0) -
          (a.liquidity?.usd || 0)
      )[0];

      const result = {
        token: pair.baseToken?.name,
        symbol: pair.baseToken?.symbol,
        address,
        priceUsd: pair.priceUsd,
        marketCap: pair.marketCap,
        ...scoreToken(pair),
        pairUrl: pair.url,
        warning: "Signal is experimental and not financial advice."
      };

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    }
  );

  server.registerTool(
    "get_latest_solana_tokens",
    {
      description: "Find recently updated Solana token profiles and evaluate their pairs.",
      inputSchema: {
        limit: z.number().int().min(1).max(10).optional()
      }
    },
    async ({ limit = 5 }) => {
      const response = await fetch(
        `${API}/token-profiles/latest/v1`
      );

      if (!response.ok) throw new Error("Profiles API error");

      const profiles = await response.json();

      const tokens = profiles
        .filter(p => p.chainId === "solana" && p.tokenAddress)
        .slice(0, limit);

      const results = await Promise.all(
        tokens.map(async p => {
          try {
            const pairs = await getPairs(p.tokenAddress);

            if (!pairs.length) {
              return { address: p.tokenAddress, signal: "NO DATA" };
            }

            const pair = pairs.sort(
              (a, b) =>
                (b.liquidity?.usd || 0) -
                (a.liquidity?.usd || 0)
            )[0];

            return {
              name: pair.baseToken?.name,
              symbol: pair.baseToken?.symbol,
              address: p.tokenAddress,
              priceUsd: pair.priceUsd,
              ...scoreToken(pair),
              pairUrl: pair.url
            };
          } catch {
            return {
              address: p.tokenAddress,
              signal: "NO DATA"
            };
          }
        })
      );

      return {
        content: [{
          type: "text",
          text: JSON.stringify(results, null, 2)
        }]
      };
    }
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  }
};
