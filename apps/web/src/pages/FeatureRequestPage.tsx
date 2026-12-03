import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import "./FeatureRequestPage.css";

const VOTES_KEY = "fr_votes";

function loadVotes(): Set<number> {
  try { return new Set(JSON.parse(localStorage.getItem(VOTES_KEY) ?? "[]")); } catch { return new Set(); }
}

function saveVote(id: number) {
  const votes = loadVotes();
  votes.add(id);
  localStorage.setItem(VOTES_KEY, JSON.stringify([...votes]));
}

function removeVote(id: number) {
  const votes = loadVotes();
  votes.delete(id);
  localStorage.setItem(VOTES_KEY, JSON.stringify([...votes]));
}

interface FeatureRequest {
  id: number;
  requestor: string;
  description: string;
  upvotes: number;
  created_at: number;
  resolved_at: number | null;
  resolution_comment: string | null;
}

function formatDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export function FeatureRequestPage() {
  const navigate = useNavigate();
  const [requests, setRequests] = useState<FeatureRequest[]>([]);
  const [voted, setVoted] = useState<Set<number>>(loadVotes);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [canResolve, setCanResolve] = useState(false);
  const [resolvingId, setResolvingId] = useState<number | null>(null);
  const [resolveComment, setResolveComment] = useState("");
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);

  async function load() {
    const res = await fetch("/api/feature-requests");
    const data = await res.json();
    setRequests(data.requests);
    setCanResolve(data.canResolve === true);
  }

  const openRequests = requests.filter((r) => r.resolved_at == null);
  const doneRequests = requests.filter((r) => r.resolved_at != null);

  function startResolve(id: number) {
    setResolvingId(id);
    setResolveComment("");
    setResolveError(null);
  }

  async function confirmResolve(e: React.FormEvent) {
    e.preventDefault();
    if (resolvingId == null) return;
    setResolveBusy(true);
    setResolveError(null);
    try {
      const res = await fetch(`/api/feature-requests/${resolvingId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comment: resolveComment.trim() }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setResolveError(data?.error ?? `Failed (${res.status})`);
        return;
      }
      setResolvingId(null);
      load();
    } catch {
      setResolveError("Network error");
    } finally {
      setResolveBusy(false);
    }
  }

  async function reopen(id: number) {
    const res = await fetch(`/api/feature-requests/${id}/reopen`, { method: "POST" });
    if (res.ok) load();
  }

  useEffect(() => { load(); }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !description.trim()) return;
    setSubmitting(true);
    await fetch("/api/feature-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestor: name.trim(), description: description.trim() }),
    });
    setName("");
    setDescription("");
    setSubmitting(false);
    load();
  }

  async function toggleVote(id: number) {
    if (voted.has(id)) {
      await fetch(`/api/feature-requests/${id}/unvote`, { method: "POST" });
      removeVote(id);
    } else {
      await fetch(`/api/feature-requests/${id}/upvote`, { method: "POST" });
      saveVote(id);
    }
    setVoted(loadVotes());
    load();
  }

  return (
    <div className="fr-page">
      <div className="fr-header">
        <button className="fr-back" onClick={() => navigate("/")}>&#8592; Home</button>
        <h1 className="fr-title">Feature Requests</h1>
      </div>

      <form className="fr-form" onSubmit={handleSubmit}>
        <input
          className="fr-input"
          placeholder="Your name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={80}
        />
        <textarea
          className="fr-textarea"
          placeholder="What do you want?"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          maxLength={500}
        />
        <button
          className="fr-submit"
          type="submit"
          disabled={submitting || !name.trim() || !description.trim()}
        >
          {submitting ? "Submitting…" : "Submit"}
        </button>
      </form>

      <div className="fr-list">
        {openRequests.length === 0 && (
          <div className="fr-empty">
            {doneRequests.length === 0 ? "No requests yet. Be the first!" : "No open requests. All done!"}
          </div>
        )}
        {openRequests.map((r) => {
          const hasVoted = voted.has(r.id);
          const isResolving = resolvingId === r.id;
          return (
            <div key={r.id} className="fr-card">
              <div className="fr-card-row">
                <button
                  className={`fr-upvote${hasVoted ? " fr-upvoted" : ""}`}
                  onClick={() => toggleVote(r.id)}
                  title={hasVoted ? "Withdraw vote" : "Upvote"}
                >
                  &#9650; <span className="fr-upvote-count">{r.upvotes}</span>
                </button>
                <div className="fr-card-body">
                  <div className="fr-card-desc">{r.description}</div>
                  <div className="fr-card-meta">by {r.requestor}</div>
                </div>
                {canResolve && !isResolving && (
                  <button className="fr-resolve-btn" onClick={() => startResolve(r.id)} title="Mark as done">
                    &#10003;
                  </button>
                )}
              </div>
              {isResolving && (
                <form className="fr-resolve-form" onSubmit={confirmResolve}>
                  <textarea
                    className="fr-textarea"
                    placeholder="Comment (optional), e.g. what changed or where to find it"
                    value={resolveComment}
                    onChange={(e) => setResolveComment(e.target.value)}
                    rows={2}
                    maxLength={500}
                    autoFocus
                  />
                  {resolveError && <div className="fr-resolve-error">{resolveError}</div>}
                  <div className="fr-resolve-actions">
                    <button type="button" className="fr-resolve-cancel" onClick={() => setResolvingId(null)}>
                      Cancel
                    </button>
                    <button type="submit" className="fr-resolve-confirm" disabled={resolveBusy}>
                      {resolveBusy ? "Saving…" : "Mark done"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          );
        })}
      </div>

      {doneRequests.length > 0 && (
        <>
          <h2 className="fr-section-title">Done · {doneRequests.length}</h2>
          <div className="fr-list">
            {doneRequests.map((r) => (
              <div key={r.id} className="fr-card fr-card-done">
                <div className="fr-card-row">
                  <div className="fr-done-badge" title={`${r.upvotes} upvotes`}>
                    &#10003; <span className="fr-upvote-count">{r.upvotes}</span>
                  </div>
                  <div className="fr-card-body">
                    <div className="fr-card-desc">{r.description}</div>
                    <div className="fr-card-meta">
                      by {r.requestor} · done {formatDate(r.resolved_at!)}
                    </div>
                    {r.resolution_comment && <div className="fr-resolution">{r.resolution_comment}</div>}
                  </div>
                  {canResolve && (
                    <button className="fr-reopen-btn" onClick={() => reopen(r.id)} title="Reopen">
                      Reopen
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
