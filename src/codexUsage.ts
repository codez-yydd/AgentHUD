import type { CodexServiceTier, CodexUsageByMode } from "./types";

export const CODEX_MODES = ["standard", "fast", "flex", "ultrafast"] as const;

export interface CodexModeRow {
  mode: CodexServiceTier;
  requests: number;
  tokens: number;
}

export interface CodexModeView {
  modes: CodexModeRow[];
  unclassified: { requests: number; tokens: number } | null;
}

export function codexModeLabel(mode: CodexServiceTier): string {
  return {
    standard: "Standard",
    fast: "Fast",
    flex: "Flex",
    ultrafast: "Ultrafast",
  }[mode];
}

export function summarizeCodexModes(
  usage: CodexUsageByMode | undefined,
  requests: number,
  tokens: number,
): CodexModeView {
  const modes = CODEX_MODES.map((mode): CodexModeRow => ({
    mode,
    requests: usage?.[mode]?.requests ?? 0,
    tokens: usage?.[mode]?.total_tokens ?? 0,
  }));
  const knownRequests = modes.reduce((count, mode) => count + mode.requests, 0);
  const knownTokens = modes.reduce((count, mode) => count + mode.tokens, 0);
  const unclassified = {
    requests: Math.max(0, requests - knownRequests),
    tokens: Math.max(0, tokens - knownTokens),
  };
  return {
    modes: modes.filter(({ mode, requests, tokens }) =>
      mode === "standard" || mode === "fast" || requests > 0 || tokens > 0),
    unclassified: unclassified.requests > 0 || unclassified.tokens > 0 ? unclassified : null,
  };
}
