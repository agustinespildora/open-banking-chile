#!/usr/bin/env node
/**
 * Helpers for the fork's Finzen sync-preview PR check:
 *   dispatch | wait | download | report
 *
 * Auth:
 *   FINZEN_DISPATCH_TOKEN — fine-grained PAT on Finzen (actions: write + read)
 *   GITHUB_TOKEN — fork token (checks:write, pull-requests:write, contents:read)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const STICKY_MARKER = "<!-- finzen-sync-preview-sticky -->";
const CHECK_NAME = "finzen-sync-preview";
const ALLOWED_BANKS = new Set([
  "falabella",
  "bice",
  "santander",
  "bchile",
  "edwards",
  "scotiabank",
  "bci",
  "itau",
  "bestado",
]);

function usage() {
  console.error(`Usage:
  node finzen-sync-preview.mjs parse-comment <body>
  node finzen-sync-preview.mjs pipeline --pr <n> --sha <sha> --banks <id|all|a,b> --year Y --month M --dry-run true|false --out <dir> [--check-id <id>]
  node finzen-sync-preview.mjs start-check --sha <sha> --title <title> --summary <text>
  node finzen-sync-preview.mjs resolve-pr --pr <n>
`);
  process.exit(2);
}

function env(name, required = true) {
  const v = process.env[name];
  if (required && (!v || !v.trim())) {
    throw new Error(`Missing required env ${name}`);
  }
  return v?.trim() ?? "";
}

function finzenParts() {
  const repo = env("FINZEN_REPO", false) || "agustinespildora/finzen";
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`Invalid FINZEN_REPO=${repo}`);
  return { repo, owner, name };
}

function forkParts() {
  const repo = env("GITHUB_REPOSITORY");
  const [owner, name] = repo.split("/");
  return { repo, owner, name };
}

async function ghJson(url, { token, method = "GET", body, accept } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Accept: accept || "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
      "User-Agent": "open-banking-chile-finzen-sync-preview",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const msg = typeof json?.message === "string" ? json.message : text.slice(0, 500);
    const err = new Error(`GitHub API ${method} ${url} → ${res.status}: ${msg}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

async function ghRaw(url, { token, accept } = {}) {
  const res = await fetch(url, {
    headers: {
      Accept: accept || "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "open-banking-chile-finzen-sync-preview",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub API GET ${url} → ${res.status}: ${text.slice(0, 500)}`);
  }
  return res;
}

function parseBanks(raw) {
  const text = (raw || "").trim().toLowerCase();
  if (!text || text === "all") return { mode: "all", banks: [] };
  const parts = text
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return { mode: "all", banks: [] };
  for (const b of parts) {
    if (!ALLOWED_BANKS.has(b)) {
      throw new Error(`Unknown bank '${b}'. Allowed: ${[...ALLOWED_BANKS].join(", ")} or all`);
    }
  }
  return { mode: "list", banks: [...new Set(parts)] };
}

function parseComment(body) {
  const lines = String(body || "")
    .split(/\r?\n/)
    .map((l) => l.trim());
  for (const line of lines) {
    const m = line.match(/^\/sync(?:\s+(.+))?$/i);
    if (!m) continue;
    const rest = (m[1] || "all").trim();
    // Optional trailing YYYY-MM for scope: /sync falabella 2026-12
    const scope = rest.match(/\s+(\d{4})-(\d{1,2})$/);
    let banksRaw = rest;
    let year = null;
    let month = null;
    if (scope) {
      year = scope[1];
      month = String(Number(scope[2]));
      banksRaw = rest.slice(0, scope.index).trim() || "all";
    }
    const parsed = parseBanks(banksRaw);
    return { ok: true, ...parsed, year, month };
  }
  return { ok: false };
}

function defaultYearMonth() {
  // America/Santiago calendar date
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Santiago",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { year: parts.year, month: parts.month };
}

function banksInput(parsed) {
  // Finzen preview accepts empty (= all configured) or a single bank ID.
  if (parsed.mode === "all" || parsed.banks.length === 0) return "";
  if (parsed.banks.length === 1) return parsed.banks[0];
  // Multi-bank: Finzen currently allows only one ID per dispatch. Caller may
  // either dispatch once per bank or wait for Finzen to accept a list.
  return parsed.banks.join(",");
}

async function dispatchOne({ bankField, sha, year, month, dryRun }) {
  const token = env("FINZEN_DISPATCH_TOKEN");
  const { owner, name } = finzenParts();
  const workflow = env("FINZEN_WORKFLOW", false) || "finzen-sync-preview.yml";
  const ref = env("FINZEN_WORKFLOW_REF", false) || "main";
  const inputs = {
    year: String(year),
    month: String(month),
    banks: bankField || "",
    dry_run: String(dryRun === true || dryRun === "true"),
    scraper_ref: sha,
  };
  const url = `https://api.github.com/repos/${owner}/${name}/actions/workflows/${workflow}/dispatches`;
  console.log(JSON.stringify({ dispatching: { owner, name, workflow, ref, inputs } }));
  await ghJson(url, { token, method: "POST", body: { ref, inputs } });
}

/** @deprecated single-shot helper — prefer pipeline for multi-bank */
async function dispatch({ banks, sha, year, month, dryRun }) {
  const parsed = parseBanks(banks);
  const bankField = parsed.mode === "all" ? "" : parsed.banks[0];
  await dispatchOne({ bankField, sha, year, month, dryRun });
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    writeFileSync(out, `dispatched=true\nbanks=${bankField || "all"}\n`, { flag: "a" });
  }
}

async function listRuns({ token, owner, name, workflow }) {
  const url =
    `https://api.github.com/repos/${owner}/${name}/actions/workflows/${workflow}/runs` +
    `?event=workflow_dispatch&per_page=20`;
  return ghJson(url, { token });
}

async function findRun({ sinceIso, sha, banks, excludeIds = [] }) {
  const token = env("FINZEN_DISPATCH_TOKEN");
  const { owner, name } = finzenParts();
  const workflow = env("FINZEN_WORKFLOW", false) || "finzen-sync-preview.yml";
  const since = Date.parse(sinceIso);
  const deadline = Date.now() + 3 * 60 * 1000;
  const exclude = new Set((excludeIds || []).map(String));
  const needleBanks = (banks || "").toLowerCase();

  while (Date.now() < deadline) {
    const data = await listRuns({ token, owner, name, workflow });
    const candidates = (data.workflow_runs || []).filter((r) => {
      if (exclude.has(String(r.id))) return false;
      const created = Date.parse(r.created_at);
      if (!(created >= since - 5000)) return false;
      return true;
    });
    candidates.sort((a, b) => {
      const aHit = sha && `${a.display_title}`.includes(sha.slice(0, 7)) ? 1 : 0;
      const bHit = sha && `${b.display_title}`.includes(sha.slice(0, 7)) ? 1 : 0;
      if (aHit !== bHit) return bHit - aHit;
      return Date.parse(b.created_at) - Date.parse(a.created_at);
    });
    if (candidates.length) {
      const run = candidates[0];
      console.log(`Found Finzen run ${run.id} (${run.html_url})`);
      const out = process.env.GITHUB_OUTPUT;
      if (out) {
        writeFileSync(
          out,
          `run_id=${run.id}\nrun_url=${run.html_url}\nrun_status=${run.status}\nrun_conclusion=${run.conclusion || ""}\n`,
          { flag: "a" },
        );
      }
      console.log(JSON.stringify({ run_id: run.id, html_url: run.html_url }));
      return run;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(
    `Timed out waiting for Finzen workflow run after ${sinceIso} (banks=${needleBanks})`,
  );
}

function bankUnits(banksRaw) {
  const parsed = parseBanks(banksRaw);
  if (parsed.mode === "all") return [{ label: "all", bankField: "" }];
  return parsed.banks.map((b) => ({ label: b, bankField: b }));
}

function mergeSummaries(summaries) {
  const usable = summaries.filter(Boolean);
  if (usable.length === 0) return null;
  if (usable.length === 1) return usable[0];
  const merged = {
    schemaVersion: 1,
    ok: usable.every((s) => s.ok),
    dryRun: usable[0].dryRun,
    scope: usable[0].scope,
    banks: {
      requested: [...new Set(usable.flatMap((s) => s.banks?.requested || []))],
      succeeded: [...new Set(usable.flatMap((s) => s.banks?.succeeded || []))],
      failed: usable.flatMap((s) => s.banks?.failed || []),
    },
    counts: {
      scraped: 0,
      classified: 0,
      expenses: 0,
      income: 0,
      inserted: 0,
      updated: 0,
      duplicatesRemoved: 0,
      outsideMonth: 0,
      skippedAlreadyExists: 0,
      skippedFuzzy: 0,
      skippedTombstoned: 0,
      skippedManualOrSplit: 0,
    },
  };
  for (const s of usable) {
    for (const k of Object.keys(merged.counts)) {
      merged.counts[k] += s.counts?.[k] ?? 0;
    }
  }
  return merged;
}

async function pipeline(opts) {
  const units = bankUnits(opts.banks);
  mkdirSync(opts.outDir, { recursive: true });
  const seen = [];
  const runs = [];
  const summaries = [];
  const diagParts = [];

  for (const unit of units) {
    console.log(`\n=== Pipeline unit: ${unit.label} ===`);
    const sinceIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    await dispatchOne({
      bankField: unit.bankField,
      sha: opts.sha,
      year: opts.year,
      month: opts.month,
      dryRun: opts.dryRun,
    });
    // Brief pause so the run appears in the API list
    await new Promise((r) => setTimeout(r, 3000));
    const found = await findRun({
      sinceIso,
      sha: opts.sha,
      banks: unit.label,
      excludeIds: seen,
    });
    seen.push(found.id);
    const completed = await waitRun({ runId: found.id });
    runs.push(completed);
    const unitDir = path.join(opts.outDir, `unit-${unit.label || "all"}`);
    mkdirSync(unitDir, { recursive: true });
    await downloadArtifacts({ runId: completed.id, outDir: unitDir });
    summaries.push(loadSummary(unitDir));
    const diag = loadDiagnostics(unitDir);
    if (diag.trim()) diagParts.push(diag.trim());
  }

  const mergedSummary = mergeSummaries(summaries);
  if (mergedSummary) {
    writeFileSync(
      path.join(opts.outDir, "finzen-sync-summary.json"),
      JSON.stringify(mergedSummary) + "\n",
    );
  }
  if (diagParts.length) {
    writeFileSync(path.join(opts.outDir, "finzen-diagnostics.log"), diagParts.join("\n\n") + "\n");
  }
  writeFileSync(
    path.join(opts.outDir, "finzen-runs.json"),
    JSON.stringify(
      runs.map((r) => ({ id: r.id, html_url: r.html_url, conclusion: r.conclusion })),
      null,
      2,
    ),
  );

  // Aggregate artifact index
  const allArts = [];
  for (const unit of units) {
    const p = path.join(opts.outDir, `unit-${unit.label || "all"}`, "artifacts.json");
    if (existsSync(p)) {
      try {
        allArts.push(...JSON.parse(readFileSync(p, "utf8")));
      } catch {
        /* ignore */
      }
    }
  }
  writeFileSync(path.join(opts.outDir, "artifacts.json"), JSON.stringify(allArts, null, 2));

  const primary = runs[runs.length - 1];
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    writeFileSync(
      out,
      `run_id=${primary.id}\nrun_url=${primary.html_url}\nrun_conclusion=${primary.conclusion || ""}\nout_dir=${opts.outDir}\n`,
      { flag: "a" },
    );
  }

  await report({
    pr: opts.pr,
    sha: opts.sha,
    runId: primary.id,
    outDir: opts.outDir,
    banks: opts.banks,
    year: opts.year,
    month: opts.month,
    dryRun: opts.dryRun,
    checkId: opts.checkId,
    extraRuns: runs,
  });
}

async function waitRun({ runId }) {
  const token = env("FINZEN_DISPATCH_TOKEN");
  const { owner, name } = finzenParts();
  const url = `https://api.github.com/repos/${owner}/${name}/actions/runs/${runId}`;
  const deadline = Date.now() + 35 * 60 * 1000;
  while (Date.now() < deadline) {
    const run = await ghJson(url, { token });
    console.log(`Finzen run ${runId}: status=${run.status} conclusion=${run.conclusion || "-"}`);
    if (run.status === "completed") {
      const out = process.env.GITHUB_OUTPUT;
      if (out) {
        writeFileSync(
          out,
          `run_id=${run.id}\nrun_url=${run.html_url}\nrun_status=${run.status}\nrun_conclusion=${run.conclusion || ""}\n`,
          { flag: "a" },
        );
      }
      return run;
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  throw new Error(`Timed out waiting for Finzen run ${runId} to complete`);
}

async function downloadArtifacts({ runId, outDir }) {
  const token = env("FINZEN_DISPATCH_TOKEN");
  const { owner, name } = finzenParts();
  mkdirSync(outDir, { recursive: true });
  const list = await ghJson(
    `https://api.github.com/repos/${owner}/${name}/actions/runs/${runId}/artifacts?per_page=50`,
    { token },
  );
  const artifacts = list.artifacts || [];
  writeFileSync(path.join(outDir, "artifacts.json"), JSON.stringify(artifacts, null, 2));
  let downloaded = 0;
  for (const art of artifacts) {
    if (art.expired) continue;
    const res = await ghRaw(
      `https://api.github.com/repos/${owner}/${name}/actions/artifacts/${art.id}/zip`,
      { token, accept: "application/vnd.github+json" },
    );
    const zipPath = path.join(outDir, `${art.name}.zip`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(zipPath, buf);
    try {
      execFileSync("unzip", ["-o", zipPath, "-d", outDir], { stdio: "inherit" });
      downloaded += 1;
    } catch (e) {
      console.error(`Failed to unzip ${zipPath}: ${e.message}`);
    }
  }

  // Fallback: pull run logs and extract printed summary / diagnostics groups.
  if (!existsSync(path.join(outDir, "finzen-sync-summary.json"))) {
    console.log("No summary artifact; downloading Finzen run logs as fallback…");
    try {
      const res = await ghRaw(
        `https://api.github.com/repos/${owner}/${name}/actions/runs/${runId}/logs`,
        { token, accept: "application/vnd.github+json" },
      );
      const zipPath = path.join(outDir, "run-logs.zip");
      writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
      const logsDir = path.join(outDir, "run-logs");
      mkdirSync(logsDir, { recursive: true });
      execFileSync("unzip", ["-o", zipPath, "-d", logsDir], { stdio: "inherit" });
      extractFromLogs(logsDir, outDir);
    } catch (e) {
      console.error(`Log fallback failed: ${e.message}`);
    }
  }

  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    writeFileSync(out, `downloaded=${downloaded}\nout_dir=${outDir}\n`, { flag: "a" });
  }
}

function extractFromLogs(logsDir, outDir) {
  // Walk log files; GitHub job logs are plain text.
  const files = [];
  const walk = (d) => {
    for (const ent of execFileSync("find", [d, "-type", "f"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)) {
      files.push(ent);
    }
  };
  walk(logsDir);
  let combined = "";
  for (const f of files) {
    try {
      combined += readFileSync(f, "utf8") + "\n";
    } catch {
      /* ignore */
    }
  }
  // Strip timestamp prefixes common in Actions logs
  const lines = combined.split(/\r?\n/).map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, ""));

  const summaryIdx = lines.findIndex((l) => /^Summary$/.test(l.trim()) || l.includes("::group::Summary"));
  if (summaryIdx >= 0) {
    const chunk = [];
    for (let i = summaryIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l.includes("::endgroup::") || l.includes("::group::")) break;
      chunk.push(l);
    }
    const jsonLine = chunk.map((l) => l.trim()).find((l) => l.startsWith("{") && l.includes("schemaVersion"));
    if (jsonLine) {
      writeFileSync(path.join(outDir, "finzen-sync-summary.json"), jsonLine + "\n");
    }
  }

  const diagStart = lines.findIndex(
    (l) => l.includes("::group::Per-bank diagnostics") || /^Per-bank diagnostics$/.test(l.trim()),
  );
  if (diagStart >= 0) {
    const chunk = [];
    for (let i = diagStart + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l.includes("::endgroup::") || l.includes("::group::")) break;
      chunk.push(l);
    }
    writeFileSync(path.join(outDir, "finzen-diagnostics.log"), chunk.join("\n") + "\n");
  }
}

function loadSummary(outDir) {
  const p = path.join(outDir, "finzen-sync-summary.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function loadDiagnostics(outDir) {
  const p = path.join(outDir, "finzen-diagnostics.log");
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf8");
}

function parseDiagnosticBanks(diagText) {
  /** @type {Record<string, { ok: boolean, duration: string, movements?: string, error?: string, debugExcerpt?: string }>} */
  const banks = {};
  const sections = diagText.split(/^=== /m).filter(Boolean);
  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const header = lines[0] || "";
    const hm = header.match(/^([a-z0-9_-]+):\s+(ok|FAILED)\s+in\s+([0-9.]+s)/i);
    if (!hm) continue;
    const bankId = hm[1];
    const entry = {
      ok: hm[2].toLowerCase() === "ok",
      duration: hm[3],
    };
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("movements:")) entry.movements = line.slice("movements:".length).trim();
      if (line === "--- error:") {
        const errLines = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].startsWith("--- ")) break;
          errLines.push(lines[j]);
        }
        entry.error = errLines.join("\n").trim().slice(0, 800);
      }
      if (line === "--- scraper debug log:") {
        const dbg = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].startsWith("--- ")) break;
          dbg.push(lines[j]);
        }
        entry.debugExcerpt = dbg.join("\n").trim().split(/\r?\n/).slice(-25).join("\n").slice(0, 1500);
      }
    }
    banks[bankId] = entry;
  }
  return banks;
}

function buildComment({
  sha,
  banks,
  year,
  month,
  dryRun,
  run,
  summary,
  diagBanks,
  artifactNote,
  forkRunUrl,
  extraRuns,
}) {
  const short = sha.slice(0, 7);
  const runList = extraRuns?.length ? extraRuns : [run];
  const runLinks = runList
    .map((r) => `[${r.id}](${r.html_url}) \`${r.conclusion || r.status || ""}\``)
    .join("<br>");
  const lines = [
    STICKY_MARKER,
    `## Finzen sync preview`,
    "",
    `| | |`,
    `|---|---|`,
    `| **PR head** | \`${short}\` (\`${sha}\`) |`,
    `| **Banks** | ${banks || "all"} |`,
    `| **Scope** | ${year}-${month} |`,
    `| **dry_run** | ${dryRun} |`,
    `| **Finzen run${runList.length > 1 ? "s" : ""}** | ${runLinks} |`,
    `| **Fork run** | ${forkRunUrl ? `[Actions](${forkRunUrl})` : "_n/a_"} |`,
    "",
  ];

  if (summary) {
    lines.push(
      "### Counts",
      "",
      `| scraped | inserted | skipped exists | skipped fuzzy | outside month |`,
      `|---:|---:|---:|---:|---:|`,
      `| ${summary.counts?.scraped ?? "—"} | ${summary.counts?.inserted ?? "—"} | ${summary.counts?.skippedAlreadyExists ?? "—"} | ${summary.counts?.skippedFuzzy ?? "—"} | ${summary.counts?.outsideMonth ?? "—"} |`,
      "",
    );
  } else {
    lines.push(
      "> Summary JSON was not available (Finzen only uploads failure artifacts today, or log parse failed). Open the Finzen run for full output.",
      "",
    );
  }

  lines.push("### Per bank", "");
  const requested =
    summary?.banks?.requested?.length > 0
      ? summary.banks.requested
      : banks && banks !== "all"
        ? banks.split(/[,\s]+/).filter(Boolean)
        : Object.keys(diagBanks);
  const failedMap = new Map((summary?.banks?.failed || []).map((f) => [f.bankId, f.reason]));
  const succeeded = new Set(summary?.banks?.succeeded || []);
  const bankIds = [...new Set([...requested, ...Object.keys(diagBanks), ...failedMap.keys(), ...succeeded])];

  if (bankIds.length === 0) {
    lines.push("_No per-bank detail available._", "");
  } else {
    lines.push(`| Bank | Status | Movements | Error |`, `|---|---|---|---|`);
    for (const id of bankIds) {
      const d = diagBanks[id] || {};
      let status = "—";
      if (failedMap.has(id)) status = `FAILED (${failedMap.get(id)})`;
      else if (succeeded.has(id) || d.ok === true) status = "ok";
      else if (d.ok === false) status = "FAILED";
      const mov = d.movements || "—";
      const err = (d.error || "").replace(/\n/g, " ").slice(0, 120) || "—";
      lines.push(`| \`${id}\` | ${status} | ${mov} | ${err} |`);
    }
    lines.push("");
  }

  for (const id of bankIds) {
    const d = diagBanks[id];
    if (!d?.debugExcerpt) continue;
    lines.push(`<details><summary>Debug log excerpt — ${id}</summary>`, "", "```", d.debugExcerpt, "```", "", "</details>", "");
  }

  if (artifactNote) {
    lines.push(artifactNote, "");
  }

  lines.push(
    "---",
    "_Sticky comment — re-run `/sync …` to update. Bank credentials stay in Finzen secrets only._",
  );
  return lines.join("\n");
}

async function upsertStickyComment({ owner, name, pr, body, token }) {
  const comments = await ghJson(
    `https://api.github.com/repos/${owner}/${name}/issues/${pr}/comments?per_page=100`,
    { token },
  );
  const existing = (comments || []).find((c) => typeof c.body === "string" && c.body.includes(STICKY_MARKER));
  if (existing) {
    await ghJson(
      `https://api.github.com/repos/${owner}/${name}/issues/comments/${existing.id}`,
      { token, method: "PATCH", body: { body } },
    );
    return { id: existing.id, updated: true };
  }
  const created = await ghJson(
    `https://api.github.com/repos/${owner}/${name}/issues/${pr}/comments`,
    { token, method: "POST", body: { body } },
  );
  return { id: created.id, updated: false };
}

async function startCheck({ sha, title, summary }) {
  const token = env("GITHUB_TOKEN");
  const { owner, name } = forkParts();
  const check = await ghJson(`https://api.github.com/repos/${owner}/${name}/check-runs`, {
    token,
    method: "POST",
    body: {
      name: CHECK_NAME,
      head_sha: sha,
      status: "in_progress",
      output: { title, summary },
    },
  });
  const out = process.env.GITHUB_OUTPUT;
  if (out) writeFileSync(out, `check_id=${check.id}\n`, { flag: "a" });
  console.log(JSON.stringify({ check_id: check.id }));
  return check;
}

async function completeCheck({ checkId, sha, conclusion, title, summary, details }) {
  const token = env("GITHUB_TOKEN");
  const { owner, name } = forkParts();
  const body = {
    name: CHECK_NAME,
    head_sha: sha,
    status: "completed",
    conclusion,
    output: {
      title,
      summary,
      text: details?.slice(0, 60000) || summary,
    },
  };
  if (checkId) {
    return ghJson(`https://api.github.com/repos/${owner}/${name}/check-runs/${checkId}`, {
      token,
      method: "PATCH",
      body,
    });
  }
  return ghJson(`https://api.github.com/repos/${owner}/${name}/check-runs`, {
    token,
    method: "POST",
    body,
  });
}

async function resolvePr({ pr }) {
  const token = env("GITHUB_TOKEN");
  const { owner, name } = forkParts();
  const pull = await ghJson(`https://api.github.com/repos/${owner}/${name}/pulls/${pr}`, { token });
  const headRepo = pull.head?.repo?.full_name;
  const baseRepo = pull.base?.repo?.full_name || `${owner}/${name}`;
  if (!headRepo || headRepo !== baseRepo) {
    throw new Error(
      `Refusing to sync outsider fork PR: head=${headRepo} base=${baseRepo}`,
    );
  }
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    writeFileSync(
      out,
      `head_sha=${pull.head.sha}\nhead_ref=${pull.head.ref}\npr_url=${pull.html_url}\npr_number=${pull.number}\n`,
      { flag: "a" },
    );
  }
  console.log(
    JSON.stringify({
      number: pull.number,
      head_sha: pull.head.sha,
      head_ref: pull.head.ref,
      html_url: pull.html_url,
    }),
  );
  return pull;
}

async function report(opts) {
  const token = env("GITHUB_TOKEN");
  const finzenToken = env("FINZEN_DISPATCH_TOKEN");
  const { owner, name } = forkParts();
  const { owner: fOwner, name: fName } = finzenParts();
  const run = await ghJson(
    `https://api.github.com/repos/${fOwner}/${fName}/actions/runs/${opts.runId}`,
    { token: finzenToken },
  );
  const extraRuns = opts.extraRuns?.length ? opts.extraRuns : [run];
  const summary = loadSummary(opts.outDir);
  const diagText = loadDiagnostics(opts.outDir);
  const diagBanks = parseDiagnosticBanks(diagText);

  const artifacts = existsSync(path.join(opts.outDir, "artifacts.json"))
    ? JSON.parse(readFileSync(path.join(opts.outDir, "artifacts.json"), "utf8"))
    : [];
  let artifactNote = "";
  if (artifacts.length) {
    artifactNote =
      "### Artifacts\n\n" +
      artifacts
        .map(
          (a) =>
            `- \`${a.name}\` (id ${a.id}${a.expired ? ", expired" : ""}) — download from the Finzen run page`,
        )
        .join("\n");
  }

  const forkRunUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "";

  const comment = buildComment({
    sha: opts.sha,
    banks: opts.banks,
    year: opts.year,
    month: opts.month,
    dryRun: opts.dryRun,
    run,
    summary,
    diagBanks,
    artifactNote,
    forkRunUrl,
    extraRuns,
  });

  const sticky = await upsertStickyComment({
    owner,
    name,
    pr: opts.pr,
    body: comment,
    token,
  });
  console.log(`Sticky comment ${sticky.updated ? "updated" : "created"}: ${sticky.id}`);

  const failedBanks = summary?.banks?.failed?.length ?? 0;
  const anyRunFailed = extraRuns.some((r) => r.conclusion && r.conclusion !== "success");
  const conclusion =
    !anyRunFailed && failedBanks === 0 && (summary ? summary.ok !== false : true)
      ? "success"
      : "failure";

  const title =
    conclusion === "success"
      ? `Sync preview OK (${opts.banks || "all"} @ ${opts.sha.slice(0, 7)})`
      : `Sync preview failed (${opts.banks || "all"} @ ${opts.sha.slice(0, 7)})`;

  await completeCheck({
    checkId: opts.checkId,
    sha: opts.sha,
    conclusion,
    title,
    summary: comment.slice(0, 65000),
    details: diagText.slice(0, 60000),
  });

  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    writeFileSync(
      out,
      `conclusion=${conclusion}\nsticky_comment_id=${sticky.id}\n`,
      { flag: "a" },
    );
  }

  if (conclusion !== "success") {
    process.exitCode = 1;
  }
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      out[key] = val;
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd) usage();

  switch (cmd) {
    case "parse-comment": {
      const body = args._[1] ?? readFileSync(0, "utf8");
      const parsed = parseComment(body);
      if (!parsed.ok) {
        console.log(JSON.stringify({ ok: false }));
        process.exit(0);
      }
      const dm = defaultYearMonth();
      const result = {
        ok: true,
        banks: parsed.mode === "all" ? "all" : parsed.banks.join(","),
        year: parsed.year || dm.year,
        month: parsed.month || dm.month,
      };
      console.log(JSON.stringify(result));
      const out = process.env.GITHUB_OUTPUT;
      if (out) {
        writeFileSync(
          out,
          `should_run=true\nbanks=${result.banks}\nyear=${result.year}\nmonth=${result.month}\n`,
          { flag: "a" },
        );
      }
      break;
    }
    case "default-scope": {
      const dm = defaultYearMonth();
      console.log(JSON.stringify(dm));
      const out = process.env.GITHUB_OUTPUT;
      if (out) writeFileSync(out, `year=${dm.year}\nmonth=${dm.month}\n`, { flag: "a" });
      break;
    }
    case "resolve-pr":
      await resolvePr({ pr: args.pr || args._[1] });
      break;
    case "start-check":
      await startCheck({
        sha: args.sha,
        title: args.title || "Finzen sync preview running…",
        summary: args.summary || "Dispatching Finzen cloud sync preview.",
      });
      break;
    case "dispatch":
      await dispatch({
        banks: args.banks,
        sha: args.sha,
        year: args.year,
        month: args.month,
        dryRun: args["dry-run"],
      });
      break;
    case "find-run":
      await findRun({
        sinceIso: args["since-iso"],
        sha: args.sha,
        banks: args.banks,
      });
      break;
    case "wait":
      await waitRun({ runId: args["run-id"] });
      break;
    case "download":
      await downloadArtifacts({ runId: args["run-id"], outDir: args.out });
      break;
    case "report":
      await report({
        pr: args.pr,
        sha: args.sha,
        runId: args["run-id"],
        outDir: args.out,
        banks: args.banks,
        year: args.year,
        month: args.month,
        dryRun: args["dry-run"],
        checkId: args["check-id"],
      });
      break;
    case "pipeline":
      await pipeline({
        pr: args.pr,
        sha: args.sha,
        banks: args.banks,
        year: args.year,
        month: args.month,
        dryRun: args["dry-run"],
        checkId: args["check-id"],
        outDir: args.out,
      });
      break;
    case "parse-banks": {
      const parsed = parseBanks(args.banks || args._[1]);
      console.log(JSON.stringify(parsed));
      break;
    }
    default:
      usage();
  }
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
