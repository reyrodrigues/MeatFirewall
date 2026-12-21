import { Rpc } from "@opencode/plugin/rpc"

const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false }) as const

const str = { type: "string" } as const
const strNull = { type: ["string", "null"] } as const
const num = { type: "number" } as const
const bool = { type: "boolean" } as const

const modelRefSchema = obj({ providerID: str, id: str, variant: str }, ["providerID", "id"])

const prSummarySchema = {
  type: "object",
  properties: {
    id: str,
    url: str,
    owner: str,
    repo: str,
    number: num,
    title: strNull,
    agent: str,
    sessionCount: num,
    createdAt: num,
  },
  required: ["id", "url", "owner", "repo", "number", "agent", "sessionCount", "createdAt"],
}

const prFileSchema = {
  type: "object",
  properties: {
    path: str,
    previousPath: strNull,
    status: str,
    additions: num,
    deletions: num,
    hasPatch: bool,
    /** Number of captured sessions that edited this file (0 = unexplained change). */
    sessionCount: num,
    /** More than 1000 changed lines: reviewed chunk by chunk. */
    large: bool,
    /** Chunks reviewed so far / total, once a chunked review has started. */
    reviewedChunks: num,
    totalChunks: num,
  },
  required: ["path", "status", "additions", "deletions"],
}

const numNull = { type: ["number", "null"] } as const

const fileTouchSchema = {
  type: "object",
  properties: {
    path: str,
    op: str,
    tool: str,
    timestamp: numNull,
    subagent: strNull,
    prompt: strNull,
    rationale: strNull,
    change: strNull,
    command: strNull,
  },
  required: ["op", "tool"],
}

const fileSessionSchema = {
  type: "object",
  properties: {
    agent: str,
    sessionId: str,
    transcriptPath: strNull,
    edits: num,
    shellMentions: num,
    firstAt: numNull,
    lastAt: numNull,
    touches: { type: "array", items: fileTouchSchema },
  },
  required: ["agent", "sessionId", "edits", "shellMentions", "touches"],
}

const chunkSchema = {
  type: "object",
  properties: {
    index: num,
    /** [start, end) line ranges in the file diff text, in presentation order. */
    ranges: { type: "array", items: { type: "array", items: num } },
    startLine: num,
    endLine: num,
    header: str,
    oldStart: num,
    newStart: num,
    additions: num,
    deletions: num,
  },
  required: ["index", "ranges", "startLine", "endLine", "header", "additions", "deletions"],
}

const progressSchema = {
  type: ["object", "null"],
  properties: { current: num, reviewed: { type: "array", items: num }, total: num },
}

const chatMessageSchema = {
  type: "object",
  properties: { id: str, role: str, text: str, pending: bool, path: strNull },
  required: ["id", "role", "text"],
}

/**
 * MeatFirewall RPC: the GUI half calls these through Server.RpcAsync("meatfirewall", ...).
 */
export const MeatFirewall = Rpc.define({
  id: "meatfirewall",
  methods: {
    listPRs: {
      input: obj({}),
      output: obj({ prs: { type: "array", items: prSummarySchema } }, ["prs"]),
    },
    getPR: {
      input: obj({ prId: str }, ["prId"]),
      output: obj(
        {
          pr: {
            type: "object",
            properties: {
              id: str,
              url: str,
              owner: str,
              repo: str,
              number: num,
              agent: str,
              directory: strNull,
              branch: strNull,
              reviewSessionId: strNull,
              verdicts: { type: "object" },
              submittedReview: { type: ["object", "null"] },
              /** The signed-in GitHub user, and whether they wrote this PR (a self-review). */
              viewer: { type: ["object", "null"] },
              /** Context imported from the author's MeatFirewall comment. */
              remoteContext: { type: ["object", "null"] },
              contextComment: { type: ["object", "null"] },
              createdAt: num,
              sessions: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    agent: str,
                    sessionId: str,
                    cwd: strNull,
                    recordedAt: num,
                    transcriptPath: strNull,
                    touchedFiles: num,
                    discovered: bool,
                    evidence: { type: "array", items: str },
                  },
                  required: ["agent", "sessionId"],
                },
              },
            },
            required: ["id", "url", "owner", "repo", "number", "agent", "sessions", "createdAt"],
          },
          details: {
            type: ["object", "null"],
            properties: {
              title: str,
              body: str,
              state: str,
              headRef: str,
              baseRef: str,
              author: str,
              additions: num,
              deletions: num,
              changedFiles: num,
            },
          },
          files: { type: "array", items: prFileSchema },
          error: strNull,
        },
        ["pr"],
      ),
      errors: {
        not_found: obj({ prId: str }, ["prId"]),
      },
    },
    getFileDiff: {
      input: obj({ prId: str, path: str }, ["prId", "path"]),
      output: obj(
        {
          diff: strNull,
          available: bool,
          /** More than 1000 changed lines: reviewed chunk by chunk. */
          large: bool,
          chunks: { type: "array", items: chunkSchema },
          progress: progressSchema,
        },
        ["available"],
      ),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Sessions (and their transcripts) that edited one PR file, with per-edit intent. */
    getFileSessions: {
      input: obj({ prId: str, path: str }, ["prId", "path"]),
      output: obj({ path: str, sessions: { type: "array", items: fileSessionSchema } }, ["path", "sessions"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    focusFile: {
      input: obj({ prId: str, path: str }, ["prId", "path"]),
      output: obj({ ok: bool }, ["ok"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Large files: move the review to chunk `index`, optionally marking another chunk reviewed. */
    focusChunk: {
      input: obj({ prId: str, path: str, index: num, markReviewed: num }, ["prId", "path", "index"]),
      output: obj({ progress: progressSchema }, ["progress"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    getChat: {
      input: obj({ prId: str }, ["prId"]),
      output: obj(
        { messages: { type: "array", items: chatMessageSchema }, pending: bool, model: { anyOf: [modelRefSchema, { type: "null" }] } },
        ["messages", "pending"],
      ),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    sendChat: {
      input: obj({ prId: str, text: str, model: modelRefSchema, path: str }, ["prId", "text"]),
      output: obj({ ok: bool }, ["ok"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Precomputed per-file briefs and the autopilot order (least severe first, low-touch last). */
    getPreReview: {
      input: obj({ prId: str }, ["prId"]),
      output: obj(
        {
          status: str,
          running: bool,
          done: num,
          total: num,
          model: strNull,
          error: strNull,
          order: { type: "array", items: str },
          briefs: { type: "array", items: { type: "object" } },
        },
        ["status", "running", "done", "total", "order", "briefs"],
      ),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Start (or resume) the pre-review. `force` redoes every file. */
    startPreReview: {
      input: obj({ prId: str, force: bool, model: modelRefSchema }, ["prId"]),
      output: obj({ started: bool, remoteContext: { type: ["object", "null"] } }, ["started"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Record (or clear, with verdict "none") the human's verdict on one file. */
    setVerdict: {
      input: obj({ prId: str, path: str, verdict: { type: "string", enum: ["approved", "changes", "none"] }, note: str }, ["prId", "path", "verdict"]),
      output: obj({ verdicts: { type: "object" } }, ["verdicts"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Publish the gathered verdicts as one GitHub review. */
    submitReview: {
      input: obj({ prId: str, event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] }, body: str }, ["prId", "event", "body"]),
      output: obj({ ok: bool }, ["ok"]),
      errors: { not_found: obj({ prId: str }, ["prId"]), github: obj({ message: str }, ["message"]) },
    },
    /** Self-review approval: publish the distilled context as a PR comment and resolve it. */
    publishContext: {
      input: obj({ prId: str, note: str }, ["prId"]),
      output: obj({ url: str, resolved: bool, updated: bool, chars: num }, ["url", "resolved", "updated", "chars"]),
      errors: { not_found: obj({ prId: str }, ["prId"]), github: obj({ message: str }, ["message"]) },
    },
    /** Interrupt the reviewer's running turn. */
    stopChat: {
      input: obj({ prId: str }, ["prId"]),
      output: obj({ ok: bool }, ["ok"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    addPR: {
      input: obj({ url: str }, ["url"]),
      output: obj({ prId: str }, ["prId"]),
      errors: { invalid_url: obj({ url: str }, ["url"]) },
    },
    removePR: {
      input: obj({ prId: str }, ["prId"]),
      output: obj({ ok: bool }, ["ok"]),
    },
    refreshPR: {
      input: obj({ prId: str }, ["prId"]),
      output: obj({ ok: bool }, ["ok"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    getHistory: {
      input: obj({ prId: str }, ["prId"]),
      output: obj({ digest: str }, ["digest"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Scan Claude / OpenCode / Antigravity history for this PR's sessions (no hook needed). */
    discoverSessions: {
      input: obj({ prId: str }, ["prId"]),
      output: obj({ added: num, candidates: num, directory: strNull }, ["added", "candidates"]),
      errors: { not_found: obj({ prId: str }, ["prId"]) },
    },
    /** Chat models the reviewer can run on, with their variants (reasoning effort). */
    listModels: {
      input: obj({}),
      output: obj(
        {
          models: {
            type: "array",
            items: obj(
              { providerID: str, id: str, name: str, variants: { type: "array", items: str }, defaultVariant: strNull, released: num },
              ["providerID", "id", "name", "variants", "released"],
            ),
          },
          default: { anyOf: [modelRefSchema, { type: "null" }] },
        },
        ["models"],
      ),
    },
    status: {
      input: obj({}),
      output: obj({ home: str, intakePort: num, listening: bool, prCount: num }, ["home", "intakePort", "listening", "prCount"]),
    },
  },
  events: {
    prsChanged: { schema: { type: "object", additionalProperties: false } },
    chatUpdated: { schema: obj({ prId: str }, ["prId"]) },
    prereviewUpdated: { schema: obj({ prId: str, done: num, total: num, status: str }, ["prId", "done", "total", "status"]) },
  },
})