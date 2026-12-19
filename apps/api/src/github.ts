// Minimal GitHub REST client for the repo configured via GITHUB_TOKEN + GITHUB_REPO.

export function githubConfig(): { token: string; repo: string } | null {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  return token && repo ? { token, repo } : null;
}

/** `path` is relative to the API root, e.g. `/repos/o/r/issues`. */
export function gh(path: string, token: string, init?: RequestInit): Promise<Response> {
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
