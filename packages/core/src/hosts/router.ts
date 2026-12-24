/** One client for every host: each request goes to the one that has the pull request. */
import { codeHostOf } from "@meatfirewall/shared"
import type { GitHub, PRKey } from "../ports.ts"

export function createHosts({ github, gitlab }: { github: GitHub; gitlab: GitHub }): GitHub {
  const at = (pr: PRKey) => (codeHostOf(pr.url).kind === "gitlab" ? gitlab : github)
  return {
    viewer: (opts) => (opts?.pr ? at(opts.pr) : github).viewer(opts),
    details: (pr, opts) => at(pr).details(pr, opts),
    files: (pr, opts) => at(pr).files(pr, opts),
    diffs: (pr, opts) => at(pr).diffs(pr, opts),
    headSha: (pr) => at(pr).headSha(pr),
    commits: (pr) => at(pr).commits(pr),
    readFileAt: (pr, sha, path) => at(pr).readFileAt(pr, sha, path),
    blame: (pr, commit, path) => at(pr).blame(pr, commit, path),
    mergeBase: (pr, base, head) => at(pr).mergeBase(pr, base, head),
    comments: (pr) => at(pr).comments(pr),
    threads: (pr, opts) => at(pr).threads(pr, opts),
    createComment: (pr, body) => at(pr).createComment(pr, body),
    updateComment: (pr, id, body) => at(pr).updateComment(pr, id, body),
    minimizeComment: (pr, nodeId) => at(pr).minimizeComment(pr, nodeId),
    submitReview: (pr, review) => at(pr).submitReview(pr, review),
  }
}
