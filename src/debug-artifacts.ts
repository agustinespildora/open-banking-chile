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

/** Minimal page surface shared by Puppeteer and Playwright. */
export interface DumpablePage {
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  content(): Promise<string>;
}

function safeArtifactStem(bank: string, label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const raw = `${bank}-${label}-${stamp}`;
  return raw.replace(/[/\\:*?"<>|]+/g, "_").slice(0, 180);
}

/**
 * When `OPEN_BANKING_CHILE_DEBUG_DIR` is set, write `<stem>.png` + `<stem>.html`
 * and log the paths. No-op (returns null) when the env var is unset.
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

    await page.screenshot({ path: pngPath, fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => "");
    if (html) fs.writeFileSync(htmlPath, html, "utf8");

    opts.debugLog.push(`  Failure artifacts: ${pngPath}`);
    if (html) opts.debugLog.push(`  Failure artifacts: ${htmlPath}`);
    return dir;
  } catch (err) {
    opts.debugLog.push(
      `  Failure artifacts failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
