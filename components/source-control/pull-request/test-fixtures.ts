import type {
  BranchPullRequest,
  PullRequestCheck,
  PullRequestComment,
  PullRequestThread,
} from "@/lib/github/branch-pull-request"

export const HEAD = "aaaaaaa0000000000000000000000000000000aa"
export const OLD_HEAD = "bbbbbbb0000000000000000000000000000000bb"

export const aComment = (over: Partial<PullRequestComment> = {}): PullRequestComment => ({
  id: "C1",
  author: "bob",
  body: "Why this?",
  createdAt: "2027-01-01T10:00:00Z",
  url: "https://github.com/acme/app/pull/12#C1",
  ...over,
})

export const aThread = (over: Partial<PullRequestThread> = {}): PullRequestThread => ({
  id: "T1",
  resolved: false,
  outdated: false,
  path: "src/app.ts",
  line: 7,
  diffHunk: "@@ -1,2 +1,2 @@\n one\n-two\n+three",
  canReply: true,
  canResolve: true,
  canUnresolve: true,
  comments: [aComment()],
  omittedComments: 0,
  ...over,
})

export const aCheck = (over: Partial<PullRequestCheck> = {}): PullRequestCheck => ({
  name: "test",
  group: "CI",
  state: "passed",
  required: false,
  url: "https://ci/test",
  ...over,
})

/** An open pull request with nothing left to do. */
export const aPullRequest = (over: Partial<BranchPullRequest> = {}): BranchPullRequest => ({
  id: "PR_12",
  number: 12,
  title: "Add the thing",
  url: "https://github.com/acme/app/pull/12",
  body: "",
  repository: "acme/app",
  state: "open",
  draft: false,
  author: "ann",
  viewerIsAuthor: false,
  viewerCanUpdate: true,
  headSha: HEAD,
  headBranch: "feature",
  baseBranch: "main",
  additions: 3,
  deletions: 1,
  changedFiles: 2,
  mergeable: "mergeable",
  behind: false,
  blocked: false,
  decision: null,
  checks: [],
  reviewers: [],
  suggestedReviewers: [],
  threads: [],
  remarks: [],
  truncated: false,
  queue: null,
  ...over,
})
