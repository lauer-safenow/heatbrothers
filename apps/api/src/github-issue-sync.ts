import { sqlite } from "@heatbrothers/db";
import { gh, githubConfig } from "./github.js";

// Two-way done/open sync between feature requests and their GitHub issues.
//
// - App → GitHub: resolve/reopen routes call syncFeatureRequest(id) right away.
// - GitHub → App: pollGithubIssues() runs every 2 minutes.
//
// When the two sides disagree, the most recent change wins: the local
// `state_changed_at` against the time of the issue's last closed/reopened event.
// That makes the sync self-healing — a failed push is retried on the next poll
// instead of being reverted by it.

const POLL_INTERVAL_MS = 2 * 60 * 1000;
const MAX_ISSUE_PAGES = 10;

interface MappedRow {
  id: number;
  github_issue_number: number;
  created_at: number;
  resolved_at: number | null;
  resolution_comment: string | null;
  state_changed_at: number | null;
}

interface GhIssue {
  number: number;
  state: "open" | "closed";
  created_at: string;
  closed_at: string | null;
}

const MAPPED_COLS = "id, github_issue_number, created_at, resolved_at, resolution_comment, state_changed_at";
const mappedStmt = sqlite.prepare<[], MappedRow>(
  `SELECT ${MAPPED_COLS} FROM feature_requests WHERE github_issue_number IS NOT NULL`,
);
const oneStmt = sqlite.prepare<[number], MappedRow>(
  `SELECT ${MAPPED_COLS} FROM feature_requests WHERE id = ? AND github_issue_number IS NOT NULL`,
);
const setIssueStmt = sqlite.prepare(
  `UPDATE feature_requests SET github_issue_number = @number WHERE id = @id`,
);
const resolveFromGhStmt = sqlite.prepare(
  `UPDATE feature_requests
   SET resolved_at = @at, resolved_by = 'github', resolution_comment = NULL, state_changed_at = @at
   WHERE id = @id AND resolved_at IS NULL`,
);
const reopenFromGhStmt = sqlite.prepare(
  `UPDATE feature_requests
   SET resolved_at = NULL, resolved_by = NULL, resolution_comment = NULL, state_changed_at = @at
   WHERE id = @id AND resolved_at IS NOT NULL`,
);

export function linkGithubIssue(id: number, issueNumber: number): void {
  setIssueStmt.run({ id, number: issueNumber });
}

const toUnix = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

/** Unix time of the issue's last closed/reopened event (creation time if none). */
async function lastGithubStateChange(issue: GhIssue, token: string, repo: string): Promise<number> {
  if (issue.state === "closed" && issue.closed_at) return toUnix(issue.closed_at);
  const res = await gh(`/repos/${repo}/issues/${issue.number}/events?per_page=100`, token);
  if (!res.ok) throw new Error(`events for #${issue.number}: ${res.status}`);
  const events = (await res.json()) as { event: string; created_at: string }[];
  const last = events.filter((e) => e.event === "closed" || e.event === "reopened").at(-1);
  return toUnix(last?.created_at ?? issue.created_at);
}

async function reconcile(row: MappedRow, issue: GhIssue, token: string, repo: string): Promise<void> {
  const ghDone = issue.state === "closed";
  const localDone = row.resolved_at !== null;
  if (ghDone === localDone) return;

  const ghTime = await lastGithubStateChange(issue, token, repo);
  const localTime = row.state_changed_at ?? row.resolved_at ?? row.created_at;

  if (ghTime > localTime) {
    // GitHub changed last → apply to the app.
    if (ghDone) resolveFromGhStmt.run({ id: row.id, at: ghTime });
    else reopenFromGhStmt.run({ id: row.id, at: ghTime });
    console.log(`[gh-sync] request #${row.id} ${ghDone ? "resolved" : "reopened"} from GitHub issue #${issue.number}`);
    return;
  }

  // App changed last → push to GitHub.
  const issuePath = `/repos/${repo}/issues/${issue.number}`;
  if (localDone && row.resolution_comment) {
    const c = await gh(`${issuePath}/comments`, token, {
      method: "POST",
      body: JSON.stringify({ body: row.resolution_comment.replace(/@/g, "@\u200b") }),
    });
    if (!c.ok) throw new Error(`comment on #${issue.number}: ${c.status}`);
  }
  const patch = await gh(issuePath, token, {
    method: "PATCH",
    body: JSON.stringify(localDone ? { state: "closed", state_reason: "completed" } : { state: "open" }),
  });
  if (!patch.ok) throw new Error(`update #${issue.number}: ${patch.status}`);
  console.log(`[gh-sync] GitHub issue #${issue.number} ${localDone ? "closed" : "reopened"} from request #${row.id}`);
}

// Serialize all sync work so a route-triggered push and a poll never race
// (e.g. posting the resolution comment twice).
let chain: Promise<void> = Promise.resolve();
function enqueue(job: () => Promise<void>): void {
  chain = chain.then(job).catch((err) => console.error("[gh-sync] failed:", err));
}

/** Push one request's done/open state to its issue (no-op if not linked). */
export function syncFeatureRequest(id: number): void {
  enqueue(async () => {
    const cfg = githubConfig();
    const row = oneStmt.get(id);
    if (!cfg || !row) return;
    const res = await gh(`/repos/${cfg.repo}/issues/${row.github_issue_number}`, cfg.token);
    if (!res.ok) throw new Error(`issue #${row.github_issue_number}: ${res.status}`);
    await reconcile(row, (await res.json()) as GhIssue, cfg.token, cfg.repo);
  });
}

export function pollGithubIssues(): void {
  enqueue(async () => {
    const cfg = githubConfig();
    const rows = mappedStmt.all();
    if (!cfg || rows.length === 0) return;

    const issues = new Map<number, GhIssue>();
    for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
      const res = await gh(`/repos/${cfg.repo}/issues?state=all&per_page=100&page=${page}`, cfg.token);
      if (!res.ok) throw new Error(`list issues: ${res.status}`);
      const batch = (await res.json()) as GhIssue[];
      for (const i of batch) issues.set(i.number, i);
      if (batch.length < 100) break;
    }

    for (const row of rows) {
      const issue = issues.get(row.github_issue_number);
      if (!issue) continue; // deleted/transferred, or beyond MAX_ISSUE_PAGES
      try {
        await reconcile(row, issue, cfg.token, cfg.repo);
      } catch (err) {
        console.error(`[gh-sync] request #${row.id}:`, err);
      }
    }
  });
}

export function startGithubIssueSync(): void {
  pollGithubIssues();
  setInterval(pollGithubIssues, POLL_INTERVAL_MS);
}
