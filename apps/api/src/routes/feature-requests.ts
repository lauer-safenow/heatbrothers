import { Router, type Request } from "express";
import { sqlite } from "@heatbrothers/db";
import { notifyNewFeatureRequest } from "../feature-request-notify.js";
import { syncFeatureRequest } from "../github-issue-sync.js";

export const featureRequestsRouter = Router();

// Only these users may mark requests as done. Identity comes from the
// `remote-email` header set by the auth proxy in front of the app.
const RESOLVER_EMAILS = new Set(["lauer@safenow.de"]);

function canResolve(req: Request): boolean {
  const email = req.headers["remote-email"];
  return typeof email === "string" && RESOLVER_EMAILS.has(email.trim().toLowerCase());
}

interface FeatureRequestRow {
  id: number;
  requestor: string;
  description: string;
  upvotes: number;
  created_at: number;
  resolved_at: number | null;
  resolution_comment: string | null;
}

// Open requests first (most upvoted on top), then done ones (most recently resolved on top).
const listStmt = sqlite.prepare<[], FeatureRequestRow>(
  `SELECT id, requestor, description, upvotes, created_at, resolved_at, resolution_comment
   FROM feature_requests
   ORDER BY resolved_at IS NOT NULL, resolved_at DESC, upvotes DESC, created_at DESC`,
);

const insertStmt = sqlite.prepare(
  `INSERT INTO feature_requests (requestor, description) VALUES (@requestor, @description)`,
);

const upvoteStmt = sqlite.prepare(
  `UPDATE feature_requests SET upvotes = upvotes + 1 WHERE id = @id`,
);

const unvoteStmt = sqlite.prepare(
  `UPDATE feature_requests SET upvotes = MAX(0, upvotes - 1) WHERE id = @id`,
);

const resolveStmt = sqlite.prepare(
  `UPDATE feature_requests
   SET resolved_at = unixepoch(), resolved_by = @resolvedBy, resolution_comment = @comment,
       state_changed_at = unixepoch()
   WHERE id = @id AND resolved_at IS NULL`,
);

const reopenStmt = sqlite.prepare(
  `UPDATE feature_requests
   SET resolved_at = NULL, resolved_by = NULL, resolution_comment = NULL, state_changed_at = unixepoch()
   WHERE id = @id AND resolved_at IS NOT NULL`,
);

featureRequestsRouter.get("/feature-requests", (req, res) => {
  res.json({ requests: listStmt.all(), canResolve: canResolve(req) });
});

featureRequestsRouter.post("/feature-requests", (req, res) => {
  const { requestor, description } = req.body as { requestor?: string; description?: string };
  if (!requestor?.trim() || !description?.trim()) {
    res.status(400).json({ error: "requestor and description are required" });
    return;
  }
  const fr = { requestor: requestor.trim(), description: description.trim() };
  const result = insertStmt.run(fr);
  res.status(201).json({ id: result.lastInsertRowid });
  notifyNewFeatureRequest({ id: Number(result.lastInsertRowid), ...fr });
});

featureRequestsRouter.post("/feature-requests/:id/upvote", (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ error: "invalid id" }); return; }
  const result = upvoteStmt.run({ id });
  if (result.changes === 0) { res.status(404).json({ error: "not found" }); return; }
  res.json({ ok: true });
});

featureRequestsRouter.post("/feature-requests/:id/unvote", (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ error: "invalid id" }); return; }
  const result = unvoteStmt.run({ id });
  if (result.changes === 0) { res.status(404).json({ error: "not found" }); return; }
  res.json({ ok: true });
});

featureRequestsRouter.post("/feature-requests/:id/resolve", (req, res) => {
  if (!canResolve(req)) { res.status(403).json({ error: "forbidden" }); return; }
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ error: "invalid id" }); return; }
  const { comment } = (req.body ?? {}) as { comment?: unknown };
  if (comment !== undefined && typeof comment !== "string") {
    res.status(400).json({ error: "comment must be a string" });
    return;
  }
  const trimmed = comment?.trim() ?? "";
  if (trimmed.length > 500) { res.status(400).json({ error: "comment too long" }); return; }
  const result = resolveStmt.run({
    id,
    resolvedBy: (req.headers["remote-email"] as string).trim().toLowerCase(),
    comment: trimmed || null,
  });
  if (result.changes === 0) { res.status(404).json({ error: "not found or already done" }); return; }
  res.json({ ok: true });
  syncFeatureRequest(id);
});

featureRequestsRouter.post("/feature-requests/:id/reopen", (req, res) => {
  if (!canResolve(req)) { res.status(403).json({ error: "forbidden" }); return; }
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ error: "invalid id" }); return; }
  const result = reopenStmt.run({ id });
  if (result.changes === 0) { res.status(404).json({ error: "not found or not done" }); return; }
  res.json({ ok: true });
  syncFeatureRequest(id);
});
