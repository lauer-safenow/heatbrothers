import cron from "node-cron";

// Opens a GitHub issue ~30 days before GITHUB_TOKEN expires, so it can be
// rotated before feature-request issue creation silently stops working.
// The expiry comes from the `github-authentication-token-expiration` response
// header GitHub sends on every PAT-authenticated request — no date to maintain.

const REMIND_DAYS_BEFORE = 30;
const ISSUE_TITLE = "Rotate GITHUB_TOKEN (fine-grained PAT) — expires soon";
const DAY_MS = 24 * 60 * 60 * 1000;

function gh(path: string, token: string, init?: RequestInit) {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

export async function checkGithubPatExpiry(): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  if (!token || !repo) return;

  const repoRes = await gh(`/repos/${repo}`, token);
  if (!repoRes.ok) {
    console.error(`[pat-reminder] GitHub returned ${repoRes.status} — token invalid or expired?`);
    return;
  }

  const header = repoRes.headers.get("github-authentication-token-expiration");
  if (!header) return; // token has no expiry
  const expiresAt = new Date(header);
  if (isNaN(expiresAt.getTime())) {
    console.error(`[pat-reminder] could not parse expiry header: ${header}`);
    return;
  }

  const daysLeft = Math.floor((expiresAt.getTime() - Date.now()) / DAY_MS);
  if (daysLeft > REMIND_DAYS_BEFORE) return;

  // Dedupe: skip if an open reminder issue already exists.
  const listRes = await gh(`/repos/${repo}/issues?state=open&per_page=100`, token);
  if (!listRes.ok) {
    console.error(`[pat-reminder] listing issues failed: ${listRes.status}`);
    return;
  }
  const open = (await listRes.json()) as { title: string }[];
  if (open.some((i) => i.title === ISSUE_TITLE)) return;

  const body = [
    `The fine-grained PAT in \`GITHUB_TOKEN\` expires on **${expiresAt.toISOString().slice(0, 10)}** (${daysLeft} days).`,
    "",
    "When it expires, feature requests stop creating GitHub issues.",
    "",
    "**To rotate:**",
    "1. https://github.com/settings/personal-access-tokens → regenerate the token (repo `" + repo + "`, Issues: Read and write)",
    "2. Update `GITHUB_TOKEN` in `.env` on prod",
    "3. `systemctl --user restart heatbrothers`",
    "4. Close this issue",
  ].join("\n");

  const createRes = await gh(`/repos/${repo}/issues`, token, {
    method: "POST",
    body: JSON.stringify({ title: ISSUE_TITLE, body }),
  });
  if (!createRes.ok) {
    console.error(`[pat-reminder] creating issue failed: ${createRes.status} ${await createRes.text()}`);
    return;
  }
  console.log(`[pat-reminder] opened rotation issue (${daysLeft} days left)`);
}

function run() {
  checkGithubPatExpiry().catch((err) => console.error("[pat-reminder] failed:", err));
}

/** Daily check at 09:00 server time, plus once at startup. */
export function startGithubPatReminder() {
  run();
  cron.schedule("0 9 * * *", run);
}
