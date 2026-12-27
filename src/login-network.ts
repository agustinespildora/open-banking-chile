/**
 * Describes a bank's login responses for the debug log, so a rejected login
 * can be told apart from a challenge, a timeout or a bank error. Only the
 * method, host + path, status and an excerpt of the error fields are kept:
 * never request bodies, headers, cookies, tokens or query strings.
 */

/** JSON fields that name an error; every other value is reduced to its type. */
const ERROR_FIELDS = new Set([
  "code",
  "error",
  "errorcode",
  "error_code",
  "errormessage",
  "error_message",
  "error_description",
  "message",
  "description",
  "detail",
  "title",
  "status",
  "statuscode",
  "reason",
]);

const MAX_EXCERPT_CHARS = 400;

/** Masks RUTs, amounts, emails and long digit runs that a bank may echo back. */
export function redactLoginText(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\b\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK]\b/g, "[rut]")
    .replace(/(?:US\$|USD|CLP|\$)\s?-?\d(?:[\d.,]*\d)?/gi, "[amount]")
    .replace(/\b\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?\b/g, "[n]")
    .replace(/\b\d{4,}\b/g, (digits) => (digits.length === 4 && /^(19|20)\d\d$/.test(digits) ? digits : "[n]"));
}

/** `host/path`, without query or fragment. */
export function urlHostPath(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.host}${url.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0] ?? "";
  }
}

function summarizeJson(value: unknown, depth: number): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return depth >= 2 || value.length === 0
      ? `[${value.length} items]`
      : `[${summarizeJson(value[0], depth + 1)}${value.length > 1 ? `, …${value.length - 1} more` : ""}]`;
  }
  if (typeof value === "object") {
    if (depth >= 3) return "{…}";
    const parts = Object.entries(value as Record<string, unknown>).map(([key, inner]) => {
      if (ERROR_FIELDS.has(key.toLowerCase()) && (typeof inner === "string" || typeof inner === "number" || typeof inner === "boolean")) {
        return `${key}: ${JSON.stringify(typeof inner === "string" ? redactLoginText(inner).slice(0, 160) : inner)}`;
      }
      if (inner !== null && typeof inner === "object") return `${key}: ${summarizeJson(inner, depth + 1)}`;
      return `${key}: <${inner === null ? "null" : typeof inner}>`;
    });
    return `{${parts.join(", ")}}`;
  }
  return `<${typeof value}>`;
}

const HTML_ERROR_RES = [
  /<[^>]+\bid\s*=\s*["'](?:input-error|kc-error-message)["'][^>]*>([\s\S]{0,400}?)<\//i,
  /<[^>]+\bclass\s*=\s*["'][^"']*(?:kc-feedback-text|alert-error|pf-m-error)[^"']*["'][^>]*>([\s\S]{0,400}?)<\//i,
  /<[^>]+\brole\s*=\s*["']alert["'][^>]*>([\s\S]{0,400}?)<\//i,
];

function htmlText(fragment: string): string {
  return fragment.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Short, redacted excerpt of a login response body: JSON keeps its shape and
 * the error fields only; HTML keeps its title and a Keycloak-style error.
 */
export function summarizeLoginBody(contentType: string, body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "(empty body)";
  let excerpt: string;
  if (/json/i.test(contentType) || /^[[{]/.test(trimmed)) {
    try {
      excerpt = summarizeJson(JSON.parse(trimmed), 0);
    } catch {
      excerpt = `<unparseable JSON, ${trimmed.length} chars>`;
    }
  } else if (/html/i.test(contentType) || /^</.test(trimmed)) {
    const title = htmlText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(trimmed)?.[1] ?? "");
    const error = HTML_ERROR_RES.map((re) => re.exec(trimmed)?.[1]).find((m) => m && htmlText(m));
    excerpt = [
      `<html, ${trimmed.length} chars>`,
      title ? `title "${redactLoginText(title).slice(0, 120)}"` : "",
      error ? `error "${redactLoginText(htmlText(error)).slice(0, 200)}"` : "no error element",
    ]
      .filter(Boolean)
      .join(" ");
  } else {
    excerpt = `<${contentType || "unknown type"}, ${trimmed.length} chars>`;
  }
  return excerpt.length > MAX_EXCERPT_CHARS ? `${excerpt.slice(0, MAX_EXCERPT_CHARS)}…` : excerpt;
}

export type LoginResponseInfo = {
  method: string;
  url: string;
  status: number;
  contentType: string;
  /** Redirect target, logged as host + path only. */
  location?: string | null;
  /** Null when the body could not be read (redirects, aborted requests). */
  body: string | null;
};

/** One debug-log line: `[NET] POST host/path → 401 · {code: "X", token: <string>}`. */
export function describeLoginResponse(info: LoginResponseInfo): string {
  const target = urlHostPath(info.url);
  const redirect = info.location ? ` → ${urlHostPath(info.location)}` : "";
  const body =
    info.body === null
      ? info.status >= 300 && info.status < 400
        ? ""
        : " · (body unavailable)"
      : ` · ${summarizeLoginBody(info.contentType, info.body)}`;
  return `  [NET] ${info.method} ${target} → ${info.status}${redirect}${body}`;
}

/** Responses worth logging during a login: not static assets, not preflight. */
export function isLoggableLoginResponse(input: { method: string; resourceType: string }): boolean {
  if (input.method === "OPTIONS") return false;
  return ["document", "xhr", "fetch", "other"].includes(input.resourceType);
}

/** Cap per login attempt, so a chatty BFF cannot flood the debug log. */
export const MAX_LOGIN_NETWORK_LINES = 20;
