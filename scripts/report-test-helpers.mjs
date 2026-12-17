// Shared synthetic-only fixture factories and SSR helpers for report tests.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

export const REPORT_TEST_ALL_VISIBLE = {
  zai: true,
  codex: true,
  claude: true,
  kimi: true,
  dsh: true,
  opencodego: true,
  minimax: true,
  cursor: true,
};

export const REPORT_TEST_META = {
  zai: { label: "Z.ai", brand: "zai", color: "#0ea5e9" },
  codex: { label: "Codex", brand: "codex", color: "#10a37f" },
  claude: { label: "Claude", brand: "claude", color: "#d97757" },
  cursor: { label: "Cursor", brand: "cursor", color: "#8b5cf6" },
  kimi: { label: "Kimi Code", brand: "kimi", color: "#4338ca" },
  dsh: { label: "DeepSeek Harness", brand: "dsh", color: "#4c63f5" },
  opencodego: { label: "OpenCode", brand: "opencodego", color: "#f97316" },
  minimax: { label: "MiniMax Code", brand: "minimax", color: "#6d3ee4" },
};

export function createTranslator(dicts) {
  return (locale) => (key, vars) => {
    const template = dicts[locale][key];
    assert.ok(typeof template === "string", `missing ${locale} key ${key}`);
    return vars
      ? template.replace(/\{(\w+)\}/g, (raw, name) =>
          name in vars ? String(vars[name]) : raw
        )
      : template;
  };
}

export function withTz(zone, fn) {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

export function makeHit(rate, opts = {}) {
  return {
    requests: opts.requests ?? 20,
    known_samples: opts.known_samples ?? opts.known ?? opts.requests ?? 20,
    cache_read_tokens:
      opts.read !== undefined
        ? opts.read
        : rate === null
          ? null
          : Math.round((rate ?? 0) * 100),
    denominator_tokens:
      opts.denom !== undefined ? opts.denom : rate === null ? null : 100,
    cache_hit_rate: rate,
    status: opts.status ?? "ok",
    missing_fields: opts.missing ?? [],
    invalid_rows: opts.invalid ?? 0,
  };
}

export function makeSource(name, basis, status, current, previous, delta = null, extra = {}) {
  return {
    source: name,
    basis,
    current,
    previous,
    delta_percentage_points: delta,
    status,
    earliest_ms: new Date(2026, 1, 20).getTime(),
    history_insufficient: false,
    ...extra,
  };
}

export function makeOutcome(overrides = {}) {
  return {
    status: "ok",
    requests: 0,
    failed_requests: 0,
    cancelled_requests: 0,
    retry_requests: 0,
    retry_attempts: 0,
    related_requests: 0,
    related_cost_usd: 0,
    related_cost_cny: 0,
    related_priced_requests: 0,
    related_unpriced_requests: 0,
    related_invalid_token_rows: 0,
    cost_error: false,
    related_partial: false,
    status_missing: false,
    retry_missing: false,
    status_unknown_rows: 0,
    retry_unknown_rows: 0,
    ...overrides,
  };
}

export function createRenderer(I18nProvider) {
  return (locale, component, props) => {
    const previous = globalThis.localStorage;
    const values = new Map([["zbar-locale", locale]]);
    globalThis.localStorage = {
      getItem: (key) => values.get(String(key)) ?? null,
      setItem: (key, value) => values.set(String(key), String(value)),
      removeItem: (key) => values.delete(String(key)),
    };
    try {
      return renderToStaticMarkup(
        createElement(I18nProvider, null, createElement(component, props))
      );
    } finally {
      if (previous === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previous;
    }
  };
}

export function htmlText(html) {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function decodeHtml(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

export function rowFor(html, agent) {
  const after = html.split(`data-source="${agent}"`)[1];
  return after ? after.split('data-source="')[0] : "";
}

export function markdownSection(markdown, heading) {
  const marker = `## ${heading}`;
  const index = markdown.indexOf(marker);
  if (index < 0) return "";
  const rest = markdown.slice(index + marker.length);
  const next = rest.indexOf("\n## ");
  return next < 0 ? rest : rest.slice(0, next);
}

export function markdownItem(section, label) {
  const token = `- **${label}**`;
  const index = section.indexOf(token);
  if (index < 0) return "";
  const rest = section.slice(index + token.length);
  const cuts = [rest.indexOf("\n- **"), rest.indexOf("\n\n")].filter((n) => n >= 0);
  return rest.slice(0, cuts.length ? Math.min(...cuts) : rest.length);
}
