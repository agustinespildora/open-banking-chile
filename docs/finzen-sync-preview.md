# Finzen sync preview (manual PR check)

Manually triggered check for scraper PRs on this fork. By default it does **not**
run and the companion placeholder check stays **neutral**, so it never blocks
merge. When you trigger it, Finzen builds this PR’s head SHA, runs a cloud sync
with Finzen’s bank secrets (insert-only; never `--force-update`), and the fork
posts a sticky PR comment plus a real `finzen-sync-preview` check on that commit.

Bank credentials stay in **Finzen only**. This repo never stores RUT/password
secrets for the preview.

## Loop

1. Open a PR on `agustinespildora/open-banking-chile` with the scraper fix.
2. Trigger a preview (same-repo PRs only; outsider forks are refused):
   - Comment on the PR: `/sync falabella`, `/sync bice`, `/sync falabella bice`,
     or `/sync all`  
     Optional scope: `/sync falabella 2026-12`
   - Or: **Actions → Finzen sync preview (PR) → Run workflow** with the PR
     number, banks, and optional year/month (`dry_run` defaults to true).
3. Wait for the Finzen run. Results appear as:
   - One sticky PR comment (updated in place on re-runs)
   - Check run `finzen-sync-preview` on the PR head (success/failure)
   - Links to the Finzen Actions run and any failure artifacts
4. Fix the scraper on the same PR, push, re-trigger `/sync …`.
5. When green: bump/publish as usual (`publish.yml` on merge to `main`).

Comment triggers only accept **OWNER / MEMBER / COLLABORATOR**.  
`issue_comment` workflows load from the **default branch** — merge this workflow
to `main` (or run via `workflow_dispatch` from a branch that has it) before
`/sync` comments work.

## One-time setup

### 1. Merge Finzen PR for `scraper_ref`

Finzen’s preview must accept `scraper_ref` (and `banks` / `dry_run`). That lands
in [finzen#106](https://github.com/agustinespildora/finzen/pull/106). Until it is
merged, either merge that PR or set repository variable `FINZEN_WORKFLOW_REF` on
this fork to the Finzen branch that contains `scraper_ref` (for example
`cursor/scraper-ref-preview-f9b0`).

### 2. Create a fine-grained PAT

Create a fine-grained personal access token (GitHub → Settings → Developer
settings) with access to **`agustinespildora/finzen`** only:

| Permission | Access | Why |
|---|---|---|
| **Actions** | Read and write | `workflow_dispatch` + list/wait runs + download artifacts/logs |

No bank secrets, no Supabase, no Contents write. Do **not** add this token to
Finzen as a substitute for Finzen’s own secrets.

### 3. Add the secret on this fork

Repository **Settings → Secrets and variables → Actions**:

| Name | Type | Value |
|---|---|---|
| `FINZEN_DISPATCH_TOKEN` | Secret | the PAT from step 2 |

Optional repository **variables**:

| Name | Default | Purpose |
|---|---|---|
| `FINZEN_REPO` | `agustinespildora/finzen` | Finzen repo `owner/name` |
| `FINZEN_WORKFLOW` | `finzen-sync-preview.yml` | Workflow file to dispatch |
| `FINZEN_WORKFLOW_REF` | `main` | Git ref that has the preview workflow + `scraper_ref` |

### 4. Branch protection

Do **not** require `finzen-sync-preview` or `finzen-sync-preview (manual)` for
merge. The placeholder is intentionally neutral; the real check is only for
humans/agents iterating on the scraper.

## What Finzen still needs (if missing)

If preview results are thin on success, or runs are hard to correlate, apply
these on the Finzen side (do not put bank secrets here):

1. **Always upload** `finzen-sync-summary.json` and `finzen-diagnostics.log` as an
   artifact (today failure-only upload forces log scraping on green runs).
2. Set a distinctive **`run-name`** including `scraper_ref` (and optional
   `caller_id` input) so the fork can match the dispatched run reliably.
3. Optionally accept **space/comma-separated** `banks` in one Finzen run (the
   fork already supports `/sync falabella bice` by dispatching one Finzen job
   per bank and merging the sticky comment — a single multi-bank job would be
   faster).

Suggested snippet for Finzen docs (`docs/open-banking-chile.md`):

```markdown
### From an open-banking-chile PR

On the fork, collaborators comment `/sync <banks>` (or run **Finzen sync
preview (PR)**). That dispatches this workflow with `scraper_ref=<PR head sha>`.
Requires fork secret `FINZEN_DISPATCH_TOKEN` (Actions read/write on Finzen).
See the fork’s `docs/finzen-sync-preview.md`.
```

## Security notes

- Outsider fork PRs: refused (`head.repo` must equal this repository).
- Comment ACL: OWNER / MEMBER / COLLABORATOR only.
- Preview defaults to `dry_run=true` from `/sync` comments.
- Never pass `--force-update`; Finzen’s preview workflow already omits it.
