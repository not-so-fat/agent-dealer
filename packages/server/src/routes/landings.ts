// NOT-1739: POST /api/landings — hand an open PR to Dealer's per-repository
// merge lane. Body `{repo, prNumber, expectedHeadSha, requestedBy}`; the
// caller vouches for `expectedHeadSha` with the standing of an operator
// approval. Success answers `{issueId, created}` (201 for a newly created
// landing issue, 200 when the PR already belongs to a live Dealer issue).
// Refusals create no issue and push nothing: closed/merged PR 409, live
// head ≠ expectedHeadSha 409 naming both SHAs, unresolvable repository 422.
import type { FastifyInstance } from "fastify";
import { LandingRefusal, requestLanding } from "../coordinator/landing.js";

function stringField(body: Record<string, unknown>, name: string): string | null {
  const value = body[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export async function registerLandingRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/landings", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const repo = stringField(body, "repo");
    const expectedHeadSha = stringField(body, "expectedHeadSha");
    const prRaw = body.prNumber;
    const prNumber = typeof prRaw === "number" && Number.isInteger(prRaw) && prRaw > 0 ? prRaw : null;
    if (!repo || !expectedHeadSha || prNumber === null) {
      return reply.status(400).send({
        error: "POST /api/landings requires {repo, prNumber (positive integer), expectedHeadSha, requestedBy?}",
      });
    }
    if (body.requestedBy !== undefined && body.requestedBy !== null && typeof body.requestedBy !== "string") {
      return reply.status(400).send({ error: "requestedBy must be a string when present" });
    }
    const requestedBy = stringField(body, "requestedBy") ?? "operator";
    try {
      const result = await requestLanding({ repo, prNumber, expectedHeadSha, requestedBy });
      return reply.status(result.created ? 201 : 200).send(result);
    } catch (err) {
      if (err instanceof LandingRefusal) {
        return reply.status(err.status).send({ error: err.message });
      }
      throw err;
    }
  });
}
