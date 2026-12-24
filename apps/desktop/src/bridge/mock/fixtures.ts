/** Synthetic PRs for the mock core. No real code, sessions or accounts. */
import type {
  AgentKind,
  BlameRange,
  BriefStep,
  FileSessionLink,
  FoundPR,
  HostThread,
  IntentMatch,
  SessionRef,
  WrittenContext,
} from "@meatfirewall/shared"
import { fillerHunk, hunkRows, renameDiff, rowsBetween, unifiedDiff, type Hunk } from "./diff.ts"

export const T0 = Date.UTC(2026, 11, 21, 12, 0, 0)
const HOUR = 3_600_000

export interface MockFile {
  path: string
  previousPath?: string
  status: "modified" | "added" | "renamed" | "removed"
  diff: string | null
  lowTouchReason?: string
  severity: number
  title: string
  what: string
  why: string
  intent: IntentMatch
  concerns: string[]
  steps: BriefStep[]
  /** Short names for the chunks of a large file, cycled if there are more chunks. */
  chunkNames?: string[]
  links: FileSessionLink[]
}

export interface MockPR {
  id: string
  /** Only for one that is not on GitHub. */
  url?: string
  owner: string
  repo: string
  number: number
  title: string
  body: string
  author: string
  agent: AgentKind
  headRef: string
  baseRef: string
  directory?: string
  sessions: (SessionRef & { firstAsk: string | null })[]
  files: MockFile[]
}

interface AgentSession {
  agent: AgentKind
  sessionId: string
  ask: string
}

const CLAUDE: AgentSession = { agent: "claude-code", sessionId: "ses_d66f2b91", ask: "add a model picker to the review window" }
const OPENCODE: AgentSession = { agent: "opencode", sessionId: "ses_a91c44e0", ask: "review large files diff by diff" }
const DANA: AgentSession = { agent: "claude-code", sessionId: "ses_9f31c0aa", ask: "handle delivery retries gracefully" }

function link(s: AgentSession, path: string, edits: number): FileSessionLink {
  return {
    agent: s.agent,
    sessionId: s.sessionId,
    edits,
    shellMentions: 1,
    firstAt: T0 - 5 * HOUR,
    lastAt: T0 - 4 * HOUR,
    touches: Array.from({ length: edits }, (_, i) => ({
      path,
      op: "edit" as const,
      tool: "Edit",
      timestamp: T0 - 5 * HOUR + i * 60_000,
      prompt: s.ask,
      rationale: i === 0 ? "Start with the smallest change that does what was asked." : "Follow-up after running the tests.",
    })),
  }
}

/** One step per hunk, for files without hand-written steps. */
function hunkSteps(diff: string, titles: string[]): BriefStep[] {
  return hunkRows(diff).map((rows, i) => ({
    title: titles[i] ?? "Supporting changes",
    note: `${titles[i] ?? "Supporting changes"}. Check it matches the rest of the file.`,
    rows: [rows],
  }))
}

interface Spec extends Partial<Omit<MockFile, "path" | "diff" | "links" | "steps">> {
  path: string
  severity: number
  title: string
  hunks: Hunk[]
  stepTitles: string[]
  sessions?: [AgentSession, number][]
}

function file(spec: Spec, steps?: (diff: string) => BriefStep[]): MockFile {
  const { hunks, stepTitles, sessions = [], status = "modified", ...rest } = spec
  const diff = unifiedDiff(spec.path, hunks, { added: status === "added", previousPath: spec.previousPath })
  return {
    what: spec.title,
    why: `The agent was asked to "${sessions[0]?.[0].ask ?? "finish the task"}", and this file needed to change for that.`,
    intent: "matches",
    concerns: [],
    ...rest,
    status,
    diff,
    steps: steps ? steps(diff) : hunkSteps(diff, stepTitles),
    links: sessions.map(([s, n]) => link(s, spec.path, n)),
  }
}

// ------------------------------------------------------------------ main PR

const reviewerHunks: Hunk[] = [
  {
    oldStart: 212,
    section: "export async function ensureReviewSessionInner(pr, model)",
    lines: [
      "   const fresh = await getPR(pr.id).catch(() => undefined)",
      "   if (fresh?.reviewSessionId) {",
      "-    pr.reviewSessionId = fresh.reviewSessionId",
      "-    pr.reviewModel = fresh.reviewModel",
      "+    const next = { ...fresh, reviewModel: fresh.reviewModel }",
      "+    if (!sameModel(model, next.reviewModel)) await switchModel(pr, model)",
      "+    pr.reviewSessionId = next.reviewSessionId",
      "   }",
      "   if (pr.reviewSessionId) {",
      "     const gone = await isSessionGone(pr.reviewSessionId)",
      "     if (!gone) return pr.reviewSessionId",
      "     pr.reviewSessionId = undefined",
      "   }",
    ],
  },
  {
    oldStart: 248,
    section: "async function buildReviewDigest(pr, files)",
    lines: [
      "   const remote = await readRemoteContext(pr.id)",
      "   if (remote) {",
      "+    // Third-party reviewer: the author's published context IS the history.",
      "+    const digest = renderRemoteDigest(remote)",
      "+    if (digest.trim()) return digest",
      "   }",
      "   return buildDigest(await loadAllTranscripts(pr), hits)",
    ],
  },
  fillerHunk(301, "resumeThread", 78, 20),
]

const reviewer = file(
  {
    path: "src/reviewer.ts",
    severity: 3,
    title: "Resuming a review now respects a changed reviewer model",
    what: "Compares the stored reviewer model with the requested one before resuming, and uses published context for third-party reviews.",
    why: 'Resuming a review session now checks whether the stored reviewer model still matches the requested one (ses_d66f…, "add a model picker"). Before, a model change after reopening a PR was silently ignored.',
    concerns: [
      "The switch happens before checking the session still exists; with a stale id the error surfaces instead of creating a fresh session.",
    ],
    hunks: reviewerHunks,
    stepTitles: [],
    sessions: [
      [CLAUDE, 4],
      [OPENCODE, 1],
    ],
  },
  (diff) => [
    {
      title: "Refresh the PR record and compare requested vs stored model",
      note: "Reads the stored record before deciding.",
      rows: [rowsBetween(diff, "const fresh = await getPR", "pr.reviewModel = fresh.reviewModel")],
    },
    {
      title: "Switch the reviewer model and persist it before resuming",
      note: "Guard the model switch before resuming the session.",
      rows: [rowsBetween(diff, "const next = ", "pr.reviewSessionId = next")],
    },
    {
      title: "Use published context for third-party reviewers",
      note: "The imported history replaces local transcripts.",
      rows: [hunkRows(diff)[1]!],
    },
    { title: "Resume the thread for the current input", note: "Mostly mechanical row picking.", rows: [hunkRows(diff)[2]!] },
  ],
)

const LARGE_PARTS: [string, number, number][] = [
  ["parseHeader", 96, 34],
  ["packHunks", 104, 38],
  ["slicePairs", 118, 52],
  ["pairReplacement", 108, 46],
  ["lineRangeMap", 92, 30],
  ["contextOverlap", 96, 24],
  ["groupHeaders", 108, 34],
  ["chunkText", 90, 26],
]

const chunks = file({
  path: "src/chunks.ts",
  severity: 4,
  title: "Large files are now split into paired review chunks",
  what: "Rewrites how a large change is split so removed lines sit next to the lines that replace them.",
  why: 'The original slice took only the removed lines, so reviewers saw deletions in one chunk and their replacement two chunks later (ses_d66f…, "review diff by diff").',
  intent: "partial",
  concerns: ["When removed and added counts differ, pairing by equal offsets may drift; check the tail case."],
  hunks: LARGE_PARTS.map(([name, add, del], i) => fillerHunk(20 + i * 190, name, add, del)),
  stepTitles: LARGE_PARTS.map(([name]) => `Rewrite ${name}`),
  chunkNames: [
    "header parsing",
    "hunk packing",
    "replace pair slicing",
    "paired replacement",
    "line-range map",
    "context overlap",
    "group headers",
    "chunk text",
  ].map((n) => `splitDiff · ${n}`),
  sessions: [
    [CLAUDE, 6],
    [OPENCODE, 2],
  ],
})

const mainFiles: MockFile[] = [
  file({
    path: "scripts/simulate-hook.mjs",
    severity: 1,
    title: "Simulated hook now sends the branch name",
    hunks: [fillerHunk(18, "buildEvent", 14, 3)],
    stepTitles: ["Add the branch to the fake event"],
    sessions: [[CLAUDE, 1]],
  }),
  file({
    path: "src/detect.ts",
    severity: 2,
    title: "Detects `gh pr create` behind env assignments",
    hunks: [
      {
        oldStart: 9,
        section: "export function isPrCreate(command: string)",
        lines: [
          "   const words = tokenize(command)",
          '-  return words[0] === "gh" && words[1] === "pr" && words[2] === "create"',
          '+  const start = words.findIndex((w) => !w.includes("="))',
          '+  return words.slice(start, start + 3).join(" ") === "gh pr create"',
          " }",
        ],
      },
      fillerHunk(40, "extractUrl", 16, 3),
    ],
    stepTitles: ["Skip leading env assignments", "Tidy URL extraction"],
    sessions: [
      [CLAUDE, 2],
      [OPENCODE, 1],
    ],
  }),
  file({
    path: "src/context.ts",
    severity: 2,
    title: "Publishes review context as a resolved comment",
    concerns: ["Imports context from any commenter; it should only trust the PR author."],
    hunks: [fillerHunk(120, "renderContext", 90, 20), fillerHunk(268, "importContext", 52, 11)],
    stepTitles: ["Render the comment body", "Import an existing context"],
    sessions: [
      [CLAUDE, 3],
      [OPENCODE, 1],
    ],
  }),
  reviewer,
  file({
    path: "src/prereview.ts",
    severity: 3,
    title: "Briefs are cached by diff hash",
    hunks: [fillerHunk(340, "reuseBriefs", 96, 18)],
    stepTitles: ["Reuse briefs whose diff did not change"],
    sessions: [[CLAUDE, 2]],
  }),
  // No session: the ◆0 row.
  file({
    path: "gui/state.ts",
    severity: 3,
    title: "Window state gains a paused flag",
    intent: "unexplained",
    concerns: ["No captured session edited this file."],
    hunks: [fillerHunk(52, "nextState", 120, 40), fillerHunk(310, "pauseAutopilot", 83, 24)],
    stepTitles: ["Track the paused flag", "Pause autopilot on chat"],
  }),
  chunks,
  {
    path: "src/shared/paths.ts",
    previousPath: "src/paths.ts",
    status: "renamed",
    diff: renameDiff("src/paths.ts", "src/shared/paths.ts"),
    lowTouchReason: "Moved without changes",
    severity: 0,
    title: "Moved without changes",
    what: "Moved from src/paths.ts.",
    why: "Grouping shared code.",
    intent: "matches",
    concerns: [],
    steps: [],
    links: [],
  },
  file({
    path: "bun.lock",
    severity: 0,
    lowTouchReason: "Lockfile",
    title: "Lockfile update",
    hunks: [fillerHunk(3, "lockedPackages", 212, 96)],
    stepTitles: ["Regenerated lockfile"],
  }),
  {
    path: "docs/media/review.png",
    status: "added",
    diff: null,
    lowTouchReason: "Binary file",
    severity: 0,
    title: "Screenshot",
    what: "Adds a screenshot.",
    why: "Documentation.",
    intent: "matches",
    concerns: [],
    steps: [],
    links: [],
  },
]

/** Conversations that are on the pull request on GitHub before anyone opens it here. */
export const HOST_THREADS: HostThread[] = [
  {
    id: "t1",
    path: "src/prereview.ts",
    side: "new",
    line: 344,
    resolved: false,
    outdated: false,
    comments: [
      {
        author: "dana",
        body: "Is the hash **stable** across renames?",
        url: "https://github.com/acme/meatfirewall/pull/1#discussion_r1",
        at: "2026-12-20T10:00:00Z",
      },
      {
        author: "sam",
        body: "Yes, the old path is part of it.",
        url: "https://github.com/acme/meatfirewall/pull/1#discussion_r2",
        at: "2026-12-20T11:00:00Z",
      },
    ],
  },
  {
    id: "t2",
    path: "src/prereview.ts",
    side: "new",
    line: 12,
    resolved: false,
    outdated: true,
    comments: [
      {
        author: "dana",
        body: "This read the whole file twice.",
        url: "https://github.com/acme/meatfirewall/pull/1#discussion_r3",
        at: "2026-12-19T10:00:00Z",
      },
    ],
  },
  {
    id: "t3",
    path: "src/prereview.ts",
    side: "new",
    line: 350,
    resolved: true,
    outdated: false,
    comments: [
      {
        author: "dana",
        body: "Typo in the name.",
        url: "https://github.com/acme/meatfirewall/pull/1#discussion_r4",
        at: "2026-12-19T09:00:00Z",
      },
    ],
  },
  {
    id: "t4",
    path: null,
    side: "new",
    line: null,
    resolved: false,
    outdated: false,
    comments: [
      {
        author: "dana",
        body: "Looks good overall, two questions on the cache.",
        url: "https://github.com/acme/meatfirewall/pull/1#issuecomment-1",
        at: "2026-12-20T12:00:00Z",
      },
    ],
  },
  {
    id: "t5",
    path: null,
    side: "new",
    line: null,
    resolved: false,
    outdated: false,
    comments: [
      {
        author: "github-actions[bot]",
        body: "**Preview**\nhttps://preview-1.example.com/",
        url: "https://github.com/acme/meatfirewall/pull/1#issuecomment-2",
        at: "2026-12-20T12:01:00Z",
      },
    ],
  },
  {
    id: "t6",
    path: null,
    side: "new",
    line: null,
    resolved: false,
    outdated: false,
    comments: [
      {
        author: "review-helper[bot]",
        body: `## Changes recommended\n\nThe cache is read before the session is checked.\n\n| File | Description |\n| --- | --- |\n${Array.from({ length: 40 }, (_, i) => `| \`src/components/Reports/section-${i + 1}/ReportHistory.tsx\` | Stricter history types. |`).join("\n")}`,
        url: "https://github.com/acme/meatfirewall/pull/1#issuecomment-3",
        at: "2026-12-20T12:02:00Z",
      },
    ],
  },
  {
    id: "t7",
    path: "src/prereview.ts",
    side: "new",
    line: 346,
    resolved: false,
    outdated: false,
    comments: [
      {
        author: "coverage[bot]",
        body: "Coverage of this line is unchanged.",
        url: "https://github.com/acme/meatfirewall/pull/1#discussion_r5",
        at: "2026-12-20T12:03:00Z",
      },
    ],
  },
]
/** What the mock's reviewer model says of them. */
export const JUDGED: Record<string, string> = { t5: "Link to a preview", t7: "Coverage without a problem" }

export const MAIN_PR: MockPR = {
  id: "acme-meatfirewall-1",
  owner: "acme",
  repo: "meatfirewall",
  number: 1,
  title: "Session-aware PR review",
  body: "Reviews each file with the authoring session as context.\n\n## How to test\n\n- [x] Open a pull request with a session\n- [ ] Change the model halfway\n\n| Part | What changes |\n| --- | --- |\n| `src/reviewer.ts` | Resuming checks the model |\n| `src/context.ts` | Reads what the author uploaded |",
  author: "sam",
  agent: "claude-code",
  headRef: "feat/session-review",
  baseRef: "main",
  directory: "/Users/sam/code/meatfirewall",
  sessions: [CLAUDE, OPENCODE].map((s) => ({
    agent: s.agent,
    sessionId: s.sessionId,
    recordedAt: T0 - 5 * HOUR,
    firstAsk: s.ask,
    evidence: ["edited PR files", "on branch feat/session-review"],
  })),
  files: mainFiles,
}

// ------------------------------------------------------------------ someone else's PR

export const WORKER_PR: MockPR = {
  id: "acme-worker-412",
  owner: "acme",
  repo: "worker",
  number: 412,
  title: "Handle retries",
  body: "Retry webhook delivery with backoff.",
  author: "dana",
  agent: "claude-code",
  headRef: "retries",
  baseRef: "main",
  sessions: [
    {
      agent: DANA.agent,
      sessionId: DANA.sessionId,
      recordedAt: T0 - 3 * HOUR,
      firstAsk: DANA.ask,
      evidence: ["imported from the PR comment"],
    },
  ],
  files: [
    file({
      path: "src/retry.ts",
      severity: 3,
      title: "Capped exponential backoff with jitter",
      why: 'Dana\'s session added backoff with a ceiling and jitter to the webhook retry loop (ses_9f31…, "handle delivery retries gracefully").',
      concerns: ["Retries happen inline, so a slow downstream stretches the request lifetime."],
      hunks: [
        {
          oldStart: 8,
          section: "export async function deliver(hook: Hook)",
          lines: [
            "   for (let attempt = 1; attempt <= MAX; attempt++) {",
            "     const res = await post(hook)",
            "     if (res.ok) return res",
            "-    await sleep(1000)",
            "+    const wait = Math.min(CEILING, BASE * 2 ** attempt)",
            "+    await sleep(wait + Math.random() * JITTER)",
            "   }",
            "-  return { ok: false }",
            "+  throw lastError",
            " }",
          ],
        },
      ],
      stepTitles: ["Replace the fixed delay with capped backoff and rethrow"],
      sessions: [[DANA, 3]],
    }),
    file({
      path: "src/queue.ts",
      severity: 2,
      title: "Queue acknowledges after delivery",
      hunks: [fillerHunk(30, "consume", 61, 22)],
      stepTitles: ["Acknowledge after delivery"],
      sessions: [[DANA, 1]],
    }),
    file({
      path: "src/retry.test.ts",
      status: "added",
      severity: 1,
      title: "Tests for the backoff",
      hunks: [{ oldStart: 0, lines: ['+import { test } from "vitest"', "+", '+test("waits longer each attempt", () => {})'] }],
      stepTitles: ["Add a test"],
      sessions: [[DANA, 1]],
    }),
    file({
      path: "README.md",
      severity: 1,
      title: "Documents the retry policy",
      hunks: [fillerHunk(12, "retryPolicy", 12, 1)],
      stepTitles: ["Describe the policy"],
      sessions: [[DANA, 1]],
    }),
    {
      path: "src/delivery/sleep.ts",
      previousPath: "src/sleep.ts",
      status: "renamed",
      diff: renameDiff("src/sleep.ts", "src/delivery/sleep.ts"),
      lowTouchReason: "Moved without changes",
      severity: 0,
      title: "Moved without changes",
      what: "Moved from src/sleep.ts.",
      why: "Grouping delivery code.",
      intent: "matches",
      concerns: [],
      steps: [],
      links: [],
    },
  ],
}

/** On GitHub and GitLab, but not in the app. */
export const FOUND_PRS: FoundPR[] = (
  [
    ["acme/site", 88, "Shorten the sign-up form", "lee", "open"],
    ["acme/api", 231, "Return 429 with a Retry-After header", "dana", "open"],
    ["acme/api", 229, "Pagination for the audit log", "lee", "draft"],
    ["acme/tools/billing", 17, "Round invoices once, not per line", "mira", "open", "gitlab.com"],
  ] as const
).map(([name, number, title, author, state, gitlab], i) => {
  const cut = name.lastIndexOf("/")
  const [owner, repo] = [name.slice(0, cut), name.slice(cut + 1)]
  return {
    url: gitlab ? `https://${gitlab}/${name}/-/merge_requests/${number}` : `https://github.com/${name}/pull/${number}`,
    owner,
    repo,
    number,
    title,
    author,
    state,
    updatedAt: new Date(Date.UTC(2026, 11, 20 - i)).toISOString(),
  }
})

/** Merged on GitHub: opens by its link, and is in no list. */
export const MERGED_PR = "https://github.com/acme/site/pull/80"

/** A small PR for `prs.add`. */
export function addedPR(owner: string, repo: string, number: number): MockPR {
  return {
    id: `${owner}-${repo}-${number}`,
    owner,
    repo,
    number,
    title: `Sample change #${number}`,
    body: "",
    author: "sam",
    agent: "manual",
    headRef: "change",
    baseRef: "main",
    sessions: [],
    files: [
      file({
        path: "src/index.ts",
        severity: 2,
        title: "Sample change",
        hunks: [fillerHunk(5, "start", 4, 2)],
        stepTitles: ["Update startup"],
      }),
    ],
  }
}

/** What the model works out for WORKER_PR in the `no-context` scenario. */
export const WRITTEN_CONTEXT: WrittenContext = {
  summary:
    "Webhook deliveries that fail are now retried with growing pauses instead of a fixed one-second wait. The queue acknowledges a job only once its delivery succeeded, so a crash no longer loses it.",
  goals: [
    { text: "Stop hammering hosts that are already struggling", stated: true, from: "commit 4be1f02" },
    { text: "Keep jobs that were being delivered when the worker stopped", stated: false, from: "src/queue.ts" },
  ],
  unsupported: ['Commit 9c07d3a says "covered by tests", but the only new test has an empty body.'],
  unannounced: ["src/queue.ts also raises the number of jobs handled at once from 4 to 16."],
  questions: ["Can a delivery that timed out still have arrived? If so, it is now sent twice."],
  files: { "src/retry.ts": "Replaces the fixed delay with backoff." },
  order: ["src/queue.ts", "src/retry.ts", "src/retry.test.ts", "README.md"],
  skip: { "README.md": "Only rewraps the text" },
  commits: 3,
  model: "glm-5.4",
  createdAt: T0,
}

const commit = (sha: string, title: string, author: string, daysAgo: number): Omit<BlameRange, "start" | "end"> => ({
  sha: sha.repeat(40).slice(0, 40),
  title,
  author,
  at: Date.now() - daysAgo * 86_400_000,
  url: `https://github.com/acme/meatfirewall/commit/${sha.repeat(40).slice(0, 40)}`,
})
/** The first one is the pull request's own. */
export const BLAME = [
  commit("4be19c2", "Let people switch the reviewer model without losing the draft", "dana", 1),
  commit("a07d3f1", "Keep one reviewer per pull request", "sam-ortiz", 96),
  commit("91c5e80", "Read the pull request before the first brief", "dana", 210),
  commit("e2f6b47", "First version of the reviewer", "kim", 640),
]
