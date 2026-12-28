import * as fs from "fs";
import * as path from "path";

/** Env var: directory for failure screenshots + HTML dumps (Actions-friendly). */
export const DEBUG_DIR_ENV = "OPEN_BANKING_CHILE_DEBUG_DIR";

/**
 * Absolute debug dir from `OPEN_BANKING_CHILE_DEBUG_DIR`, or null when unset/blank.
 * Relative paths resolve against `process.cwd()`.
 */
export function resolveDebugArtifactsDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | null {
  const raw = env[DEBUG_DIR_ENV]?.trim();
  if (!raw) return null;
  return path.resolve(cwd, raw);
}

/**
 * Minimal page surface shared by Puppeteer and Playwright. `evaluate`, `url`
 * and `title` are optional so a bare fake still works; without `evaluate` the
 * capture is not masked and its sidecar says so.
 */
export interface DumpablePage {
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  content(): Promise<string>;
  url?(): string;
  title?(): Promise<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  evaluate?(pageFunction: any, arg?: any): Promise<any>;
}

/** What the page showed, written next to the capture as `<stem>.json`. */
export type FailureSnapshot = {
  bank: string;
  label: string;
  /** True only when inputs and digits were masked before the screenshot and HTML. */
  masked: boolean;
  url: string;
  title: string;
  cloudflare: string[];
  errorTexts: string[];
  capturedAt: string;
};

function safeArtifactStem(bank: string, label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const raw = `${bank}-${label}-${stamp}`;
  return raw.replace(/[/\\:*?"<>|]+/g, "_").slice(0, 180);
}

function urlWithoutQuery(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0] ?? "";
  }
}

// The three functions below run inside the page (serialized by the driver), so
// they must not reference anything outside their own bodies.

/** Reads title-independent facts before masking; RUTs and long numbers are masked. */
export function readPageFacts(): { cloudflare: string[]; errorTexts: string[] } {
  const scrub = (text: string) =>
    text
      .replace(/\b\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK]\b/g, "[rut]")
      .replace(/\$\s?-?\d(?:[\d.,]*\d)?/g, "[amount]")
      .replace(/\d{4,}/g, "[n]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
  const html = document.documentElement?.outerHTML ?? "";
  const cloudflare: string[] = [];
  if (/just a moment|un momento|checking your browser|attention required/i.test(document.title)) cloudflare.push("challenge title");
  if (/\/cdn-cgi\/challenge-platform\//i.test(html)) cloudflare.push("challenge-platform script");
  if (document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], .cf-turnstile')) cloudflare.push("turnstile widget");
  const errorTexts = Array.from(
    document.querySelectorAll(
      '#input-error, #kc-error-message, .kc-feedback-text, [class*="error"], [class*="alert"], [role="alert"]',
    ),
  )
    .map((el) => scrub((el as HTMLElement).innerText ?? ""))
    .filter((text) => text.length > 0);
  return { cloudflare, errorTexts: Array.from(new Set(errorTexts)).slice(0, 10) };
}

/**
 * Clears typed values and replaces every digit in visible text with "•", so
 * the screenshot and HTML carry no RUT, clave, amount or account number.
 * Keeps what it changed on `window` so `restorePageMask` can put it back:
 * some failure points are not terminal and scraping continues afterwards.
 */
export function maskPage(): number {
  const changes: Array<() => void> = [];
  for (const el of Array.from(document.querySelectorAll("input, textarea"))) {
    const field = el as HTMLInputElement;
    const value = field.value;
    const attribute = field.getAttribute("value");
    if (!value && !attribute) continue;
    field.value = "";
    if (attribute !== null) field.setAttribute("value", "");
    changes.push(() => {
      field.value = value;
      if (attribute !== null) field.setAttribute("value", attribute);
    });
  }
  const root = document.body ?? document.documentElement;
  if (root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const current = node;
      const original = current.nodeValue ?? "";
      if (!/\d/.test(original)) continue;
      current.nodeValue = original.replace(/\d/g, "•");
      changes.push(() => {
        current.nodeValue = original;
      });
    }
  }
  (window as unknown as { __obcRestoreMask?: () => void }).__obcRestoreMask = () => {
    for (const restore of changes) restore();
  };
  return changes.length;
}

export function restorePageMask(): void {
  const holder = window as unknown as { __obcRestoreMask?: () => void };
  holder.__obcRestoreMask?.();
  delete holder.__obcRestoreMask;
}

/**
 * When `OPEN_BANKING_CHILE_DEBUG_DIR` is set, write `<stem>.png`, `<stem>.html`
 * and a `<stem>.json` sidecar (`FailureSnapshot`), and log the paths. The page
 * is masked for the capture and restored right after. No-op (returns null)
 * when the env var is unset.
 */
export async function saveFailureArtifacts(
  page: DumpablePage,
  opts: { bank: string; label: string; debugLog: string[] },
): Promise<string | null> {
  const dir = resolveDebugArtifactsDir();
  if (!dir) return null;

  try {
    fs.mkdirSync(dir, { recursive: true });
    const stem = safeArtifactStem(opts.bank, opts.label);
    const pngPath = path.join(dir, `${stem}.png`);
    const htmlPath = path.join(dir, `${stem}.html`);
    const jsonPath = path.join(dir, `${stem}.json`);

    const facts = page.evaluate
      ? await page.evaluate(readPageFacts).catch(() => null)
      : null;
    let masked = false;
    let html = "";
    try {
      if (page.evaluate) {
        masked = await page.evaluate(maskPage).then(() => true).catch(() => false);
      }
      await page.screenshot({ path: pngPath, fullPage: true }).catch(() => {});
      html = await page.content().catch(() => "");
    } finally {
      if (masked && page.evaluate) await page.evaluate(restorePageMask).catch(() => {});
    }
    if (html) fs.writeFileSync(htmlPath, html, "utf8");

    const snapshot: FailureSnapshot = {
      bank: opts.bank,
      label: opts.label,
      masked,
      url: urlWithoutQuery(page.url?.() ?? ""),
      title: ((await page.title?.().catch(() => "")) ?? "").trim().slice(0, 200),
      cloudflare: facts?.cloudflare ?? [],
      errorTexts: facts?.errorTexts ?? [],
      capturedAt: new Date().toISOString(),
    };
    fs.writeFileSync(jsonPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");

    opts.debugLog.push(`  Failure artifacts: ${pngPath}`);
    if (html) opts.debugLog.push(`  Failure artifacts: ${htmlPath}`);
    opts.debugLog.push(
      `  Failure snapshot (${masked ? "masked" : "NOT masked"}): ${snapshot.url || "(no url)"} ` +
        `"${snapshot.title}"; cloudflare ${snapshot.cloudflare.join(", ") || "none"}; ` +
        `errors ${snapshot.errorTexts.map((t) => `"${t}"`).join(" | ") || "none"}`,
    );
    return dir;
  } catch (err) {
    opts.debugLog.push(
      `  Failure artifacts failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
