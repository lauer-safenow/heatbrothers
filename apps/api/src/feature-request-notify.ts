// On a new feature request: open a GitHub issue, then post to Slack with the
// issue link. Each step is skipped when its env vars are empty, and failures
// are only logged — they never affect the request submission.

interface NewFeatureRequest {
  id: number;
  requestor: string;
  description: string;
}

// User text must not ping people on GitHub: break up @mentions.
const defuseMentions = (s: string) => s.replace(/@/g, "@\u200b");
// Slack mrkdwn control characters.
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function issueTitle(description: string): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

async function createGithubIssue(fr: NewFeatureRequest): Promise<string | null> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  if (!token || !repo) return null;

  const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: `Feature request: ${defuseMentions(issueTitle(fr.description))}`,
      body: [
        `**Requested by:** ${defuseMentions(fr.requestor)}`,
        `**Feature request #${fr.id}**`,
        "",
        defuseMentions(fr.description),
      ].join("\n"),
    }),
  });
  if (!res.ok) {
    console.error(`[feature-notify] GitHub issue failed: ${res.status} ${await res.text()}`);
    return null;
  }
  const issue = (await res.json()) as { html_url: string };
  return issue.html_url;
}

async function postSlack(fr: NewFeatureRequest, issueUrl: string | null): Promise<void> {
  const token = process.env.SLACK_BOT_TOKEN;
  const channel = process.env.SLACK_CHANNEL_ID;
  if (!token || !channel) return;

  const lines = [
    `:bulb: *New feature request* from ${slackEscape(fr.requestor)}`,
    `>${slackEscape(fr.description).replace(/\n/g, "\n>")}`,
  ];
  if (issueUrl) lines.push(`<${issueUrl}|GitHub issue>`);

  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel, text: lines.join("\n"), unfurl_links: false }),
  });
  // Slack returns HTTP 200 with { ok: false, error } on failure.
  const data = (await res.json()) as { ok: boolean; error?: string };
  if (!data.ok) console.error(`[feature-notify] Slack post failed: ${data.error}`);
}

export function notifyNewFeatureRequest(fr: NewFeatureRequest): void {
  void (async () => {
    const issueUrl = await createGithubIssue(fr);
    await postSlack(fr, issueUrl);
  })().catch((err) => console.error("[feature-notify] failed:", err));
}
