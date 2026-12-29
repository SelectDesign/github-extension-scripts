// Unit tests for the Noise-Free Inbox decision logic. The userscript is loaded unchanged into a
// Node vm context with Tampermonkey, the DOM, and GitHub's API replaced by fakes. Each test hands
// the script a fake PR history and checks whether the notification would be dismissed (noise) or
// kept. Run with: node --test test/noise-free-inbox.test.js

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SCRIPT_PATH = path.join(__dirname, "..", "github-noise-free-inbox.user.js");
const EXPORTED = [
  "appendDecisionLog",
  "cachedKeep",
  "checkFailureSections",
  "dismissInboxRow",
  "inspectPullNotification",
  "isKept",
  "isMergeFromOtherBranchMessage",
  "keep",
  "matchesDecisionFilter",
  "readDecisionLog",
  "readKeptCache",
  "referencedPullNumber",
  "rememberKeep",
  "viewerApprovedFinalHead",
];
const VIEWER = "reviewer";
const PR = { owner: "SelectDesign", repo: "rta-api", number: 100 };
const REVIEWED_AT = "2026-01-01T00:00:00Z";
const AFTER_REVIEW = "2026-01-02T00:00:00Z";

// Exposes the script's private functions by returning them from its IIFE. Throws when the markers
// move, so a refactor that breaks the harness fails loudly instead of skipping tests.
function scriptSourceWithExports() {
  const source = fs.readFileSync(SCRIPT_PATH, "utf8");
  const opening = "(function () {\n";
  const closing = "  scheduleMount();\n})();";
  if (!source.includes(opening) || !source.trimEnd().endsWith(closing)) {
    throw new Error("Could not find the IIFE markers in github-noise-free-inbox.user.js");
  }
  return source
    .replace(opening, `globalThis.__exports = ${opening}`)
    .replace(closing, `  scheduleMount();\n  return { ${EXPORTED.join(", ")} };\n})();`);
}

// respond(method, url, body) returns the fake GitHub response payload, or { status, payload }, or
// { timedOut: true } to fire the request's timeout. A request without a timeout fails the test,
// since GM_xmlhttpRequest would wait forever. store holds Tampermonkey's saved values, so a test can check what the script saved or deleted.
// globals adds or replaces browser globals, such as fetch.
function loadScript(respond = () => ({}), store = new Map(), globals = {}) {
  const context = {
    console: { info() {}, warn() {}, debug() {}, error() {} },
    GM_info: { script: { version: "test" } },
    GM_addStyle() {},
    GM_getValue: (key, fallback = "") => (store.has(key) ? store.get(key) : fallback),
    GM_setValue: (key, value) => store.set(key, value),
    GM_deleteValue: (key) => store.delete(key),
    GM_registerMenuCommand() {},
    GM_xmlhttpRequest(request) {
      if (!(request.timeout > 0)) throw new Error(`Request without a timeout: ${request.url}`);
      setImmediate(() => {
        const body = request.data ? JSON.parse(request.data) : null;
        const result = respond(request.method, request.url, body) || {};
        if (result.timedOut) {
          request.ontimeout();
          return;
        }
        const status = result.status || 200;
        const payload = "payload" in result ? result.payload : result;
        request.onload({ status, responseText: JSON.stringify(payload) });
      });
    },
    MutationObserver: class {
      observe() {}
    },
    requestAnimationFrame() {},
    setTimeout,
    URL,
    location: { pathname: "/", origin: "https://github.com" },
    document: {
      documentElement: {},
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    ...globals,
  };
  vm.createContext(context);
  vm.runInContext(scriptSourceWithExports(), context);
  return context.__exports;
}

const review = (state, submittedAt = REVIEWED_AT, login = VIEWER, oid = null) => ({
  state,
  submittedAt,
  author: { login },
  commit: oid ? { oid } : null,
});

const commitNode = (oid, message, { at = AFTER_REVIEW, parents = 1 } = {}) => ({
  __typename: "PullRequestCommit",
  commit: {
    oid,
    message,
    messageHeadline: message.split("\n")[0],
    committedDate: at,
    parents: { totalCount: parents },
  },
});

const reviewNode = (state, login, at = AFTER_REVIEW, { draftedAt = at } = {}) => ({
  __typename: "PullRequestReview",
  createdAt: draftedAt,
  submittedAt: at,
  state,
  author: { login },
});

// truncated: GitHub has older timeline items than the ones returned.
// requested: logins still asked to review the PR by name.
function activity({
  author = "author",
  reviews = [review("APPROVED")],
  timeline = [],
  headRefOid = "head",
  truncated = false,
  requested = [],
} = {}) {
  return {
    data: {
      viewer: { login: VIEWER },
      repository: {
        pullRequest: {
          author: { login: author },
          baseRefName: "main",
          headRefName: "feature",
          headRefOid,
          reviews: { nodes: reviews },
          reviewRequests: {
            nodes: requested.map((login) => ({ requestedReviewer: { __typename: "User", login } })),
          },
          timelineItems: { nodes: timeline, pageInfo: { hasPreviousPage: truncated } },
        },
      },
    },
  };
}

// A sub-PR merged into "feature". By default the viewer approved its final head h1.
function childPull({
  baseRefName = "feature",
  mergeCommit = "s1",
  reviews = [{ state: "APPROVED", author: { login: VIEWER }, commit: { oid: "h1" } }],
  extraCommits = [],
} = {}) {
  return {
    merged: true,
    baseRefName,
    mergeCommit: { oid: mergeCommit },
    reviews: { nodes: reviews },
    commits: {
      nodes: [
        { commit: { oid: "h0", message: "Start widget", parents: { totalCount: 1 } } },
        { commit: { oid: "h1", message: "Finish widget", parents: { totalCount: 1 } } },
        ...extraCommits.map((commit) => ({ commit })),
      ],
    },
  };
}

function graphqlResponder({ main, child }) {
  return (method, url, body) => {
    if (!url.endsWith("/graphql")) throw new Error(`Unexpected request ${method} ${url}`);
    if (body.query.includes("timelineItems")) return main;
    if (body.query.includes("p0: pullRequest")) return child;
    throw new Error("Unexpected GraphQL query");
  };
}

// A compare API response: the PR's diff (fileCount files sharing one blob sha) and its commits,
// each given as [oid, message, parentCount].
const pullDiff = (fileSha, commits, { fileCount = 1 } = {}) => ({
  ahead_by: commits.length,
  total_commits: commits.length,
  files: Array.from({ length: fileCount }, (_, index) => ({
    filename: index ? `lib/file_${index}.ex` : "app.ex",
    sha: fileSha,
    additions: 3,
    deletions: 1,
  })),
  commits: commits.map(([sha, message, parents = 1]) => ({
    sha,
    commit: { message },
    parents: Array.from({ length: parents }, () => ({})),
  })),
});

// diffs maps "base...head" to the compare response for that range. Any other compare fails the test.
function compareResponder(diffs, main) {
  const graphql = graphqlResponder({ main });
  return (method, url, body) => {
    const range = url.match(/\/compare\/(.+)$/)?.[1];
    if (!range) return graphql(method, url, body);
    if (!diffs[range]) throw new Error(`Unexpected compare ${range}`);
    return diffs[range];
  };
}

const BASE_MERGE = "Merge branch 'main' into feature";

async function verdict(responder) {
  const script = loadScript(responder);
  const result = await script.inspectPullNotification(PR, "token");
  return result.noise;
}

test("recognizes merges from another branch but not PR merges", () => {
  const { isMergeFromOtherBranchMessage } = loadScript();
  assert.equal(isMergeFromOtherBranchMessage("Merge branch 'main' into feature"), true);
  assert.equal(isMergeFromOtherBranchMessage("Merge remote-tracking branch 'origin/main'"), true);
  assert.equal(isMergeFromOtherBranchMessage("Merge pull request #42 from SelectDesign/widget"), false);
  assert.equal(isMergeFromOtherBranchMessage("Fix merge conflict handling"), false);
});

test("reads the PR number from squash and merge-commit titles only", () => {
  const { referencedPullNumber } = loadScript();
  assert.equal(referencedPullNumber({ messageHeadline: "Add widget (#42)" }), 42);
  assert.equal(referencedPullNumber({ messageHeadline: "Revert (#12) fix (#43)" }), 43);
  assert.equal(
    referencedPullNumber({ messageHeadline: "Merge pull request #44 from SelectDesign/widget" }),
    44
  );
  assert.equal(referencedPullNumber({ messageHeadline: "Mention #45 in the middle" }), null);
});

test("dismisses a merge from the base branch after my review", async () => {
  const timeline = [commitNode("m1", "Merge branch 'main' into feature", { parents: 2 })];
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline }) })), true);
});

test("keeps a regular commit pushed after my review", async () => {
  const timeline = [commitNode("c1", "Fix the bug")];
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline }) })), false);
});

test("keeps a new comment after my review", async () => {
  const timeline = [{ __typename: "IssueComment", createdAt: AFTER_REVIEW }];
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline }) })), false);
});

test("dismisses a squash-merged sub-PR I approved", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const child = { data: { repository: { p0: childPull() } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), true);
});

test("dismisses a sub-PR merged with a merge commit I approved", async () => {
  const main = activity({
    timeline: [commitNode("s1", "Merge pull request #42 from SelectDesign/widget", { parents: 2 })],
  });
  const child = { data: { repository: { p0: childPull() } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), true);
});

test("dismisses a sub-PR that only merged its base after my approval", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const baseMerge = { oid: "h2", message: "Merge branch 'feature' into widget", parents: { totalCount: 2 } };
  const child = { data: { repository: { p0: childPull({ extraCommits: [baseMerge] }) } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), true);
});

test("keeps a sub-PR that changed after my approval", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const change = { oid: "h2", message: "Rework widget", parents: { totalCount: 1 } };
  const child = { data: { repository: { p0: childPull({ extraCommits: [change] }) } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), false);
});

test("keeps a sub-PR whose latest decisive review requested changes", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const reviews = [
    { state: "APPROVED", author: { login: VIEWER }, commit: { oid: "h0" } },
    { state: "CHANGES_REQUESTED", author: { login: VIEWER }, commit: { oid: "h1" } },
  ];
  const child = { data: { repository: { p0: childPull({ reviews }) } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), false);
});

test("keeps a sub-PR merged into a different branch", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const child = { data: { repository: { p0: childPull({ baseRefName: "other" }) } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), false);
});

test("fails the check when the sub-PR lookup fails, so the caller keeps and reports it", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const child = { data: null, errors: [{ message: "Resource not accessible", path: ["repository", "p0"] }] };
  const script = loadScript(graphqlResponder({ main, child }));
  await assert.rejects(script.inspectPullNotification(PR, "token"), { kind: "permission" });
});

test("keeps a commit whose title points at an issue, without failing the check", async () => {
  const main = activity({ timeline: [commitNode("i1", "Fix login (#7)")] });
  const child = {
    data: { repository: { p0: null } },
    errors: [
      {
        type: "NOT_FOUND",
        path: ["repository", "p0"],
        message: "Could not resolve to a PullRequest with the number of 7.",
      },
    ],
  };
  assert.equal(await verdict(graphqlResponder({ main, child })), false);
});

test("dismisses another reviewer's approval on a PR I reviewed but did not author", async () => {
  const timeline = [reviewNode("APPROVED", "teammate")];
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline }) })), true);
});

test("keeps another reviewer's approval that leaves a comment", async () => {
  const approval = { ...reviewNode("APPROVED", "teammate"), body: "LGTM, but @reviewer can you check the migration?" };
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline: [approval] }) })), false);
});

test("keeps another reviewer's approval with inline comments", async () => {
  const approval = {
    ...reviewNode("APPROVED", "teammate"),
    body: "",
    comments: { nodes: [{ createdAt: AFTER_REVIEW, body: "Is this index needed?", author: { login: "teammate" } }] },
  };
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline: [approval] }) })), false);
});

test("keeps a review drafted before mine but submitted after it", async () => {
  const timeline = [
    reviewNode("CHANGES_REQUESTED", "teammate", AFTER_REVIEW, { draftedAt: "2025-12-31T00:00:00Z" }),
    commitNode("m1", "Merge branch 'main' into feature", { parents: 2 }),
  ];
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline }) })), false);
});

test("keeps another reviewer's approval on my own PR", async () => {
  const main = activity({
    author: VIEWER,
    reviews: [review("COMMENTED")],
    timeline: [reviewNode("APPROVED", "teammate")],
  });
  assert.equal(await verdict(graphqlResponder({ main })), false);
});

const forcePush = (before, after, at = AFTER_REVIEW) => ({
  __typename: "HeadRefForcePushedEvent",
  createdAt: at,
  beforeCommit: { oid: before },
  afterCommit: { oid: after },
});

test("dismisses a force push that only rebased the PR", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const diffs = {
    "main...b1": pullDiff("f1", [["b0", "Start widget"], ["b1", "Finish widget"]]),
    "main...a1": pullDiff("f1", [["a0", "Start widget"], ["a1", "Finish widget"]]),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), true);
});

// Gives every file in a compare response its whole-file sha and the PR's patch. widgetPatch's start
// line moves when upstream adds lines above the PR's change.
const withPatch = (diff, sha, patch) => ({
  ...diff,
  files: diff.files.map((file) => ({ ...file, sha, patch })),
});
const widgetPatch = (start, added = "+  def widget, do: :ok", { section = "defmodule App do" } = {}) =>
  `@@ -${start},3 +${start},4 @@ ${section}\n   use App.Web\n${added}\n \n   def other, do: :ok`;

test("dismisses a rebase onto upstream edits elsewhere in the same file", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const diffs = {
    "main...b1": withPatch(pullDiff("f1", [["b1", "Add widget"]]), "f1", widgetPatch(10)),
    "main...a1": withPatch(pullDiff("f1", [["a1", "Add widget"]]), "f2", widgetPatch(14)),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), true);
});

test("keeps a force push that moved the same edit to an identical section in another module", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const moved = widgetPatch(40, undefined, { section: "defmodule App.Admin do" });
  const diffs = {
    "main...b1": withPatch(pullDiff("f1", [["b1", "Add widget"]]), "f1", widgetPatch(10)),
    "main...a1": withPatch(pullDiff("f1", [["a1", "Add widget"]]), "f2", moved),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("keeps a force push that changed the PR's lines in a file", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const diffs = {
    "main...b1": withPatch(pullDiff("f1", [["b1", "Add widget"]]), "f1", widgetPatch(10)),
    "main...a1": withPatch(
      pullDiff("f1", [["a1", "Add widget"]]),
      "f2",
      widgetPatch(10, "+  def widget, do: :error")
    ),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

const baseForcePush = (before, after, at) => ({
  __typename: "BaseRefForcePushedEvent",
  createdAt: at,
  beforeCommit: { oid: before },
  afterCommit: { oid: after },
});

// A PR stacked on another PR's branch. I reviewed b1, pushed seconds after its base was rewritten to
// base1. The whole stack was then rebased: the base moved to base2 and the head to a1. Against the
// current base, b1's diff also carries the lower PR's files.
function restackedOnRewrittenBase(headDiff) {
  const main = activity({
    reviews: [review("COMMENTED", REVIEWED_AT, VIEWER, "b1")],
    timeline: [forcePush("b0", "b1", "2025-12-31T15:23:53Z"), forcePush("b1", "a1")],
    headRefOid: "a1",
  });
  main.data.repository.pullRequest.baseRefOid = "base2";
  main.data.repository.pullRequest.baseForcePushes = {
    nodes: [
      baseForcePush("base0", "base1", "2025-12-31T15:23:51Z"),
      baseForcePush("base1", "base2", "2026-01-01T23:59:00Z"),
    ],
  };
  const diffs = {
    "main...b1": pullDiff("f0", [["lower", "Add rebate rows"], ["b1", "Add widget"]], { fileCount: 5 }),
    "base1...b1": withPatch(pullDiff("f1", [["b1", "Add widget"]]), "f1", widgetPatch(10)),
    "main...a1": headDiff,
  };
  return compareResponder(diffs, main);
}

test("dismisses a stack rebase that also rewrote the PR's base branch", async () => {
  const headDiff = withPatch(pullDiff("f1", [["a1", "Add widget"]]), "f2", widgetPatch(14));
  assert.equal(await verdict(restackedOnRewrittenBase(headDiff)), true);
});

test("keeps a stack rebase that changed the PR's lines, naming the file", async () => {
  const headDiff = withPatch(pullDiff("f1", [["a1", "Add widget"]]), "f2", widgetPatch(10, "+  def widget, do: :error"));
  const result = await inspect(restackedOnRewrittenBase(headDiff));
  assert.equal(result.noise, false);
  assert.match(result.steps.at(-1), /the PR's diff changed in app\.ex\.$/);
});

test("stops at the base tip my reviewed commit was built on, so an older tip can't match lower-PR changes", async () => {
  // b1 reached the head through an ordinary push, so GitHub recorded no force push for it. Against
  // base0, from before the base's earlier rewrite, b1's diff also carries the lower PR's files, and
  // so does the new head, which pulled those files into this PR. base0 is never compared.
  const main = activity({
    reviews: [review("COMMENTED", REVIEWED_AT, VIEWER, "b1")],
    timeline: [forcePush("b1", "a1")],
    headRefOid: "a1",
  });
  main.data.repository.pullRequest.baseRefOid = "base2";
  main.data.repository.pullRequest.baseForcePushes = {
    nodes: [
      baseForcePush("base0", "base1", "2025-12-31T15:23:51Z"),
      baseForcePush("base1", "base2", "2026-01-01T23:59:00Z"),
    ],
  };
  const diffs = {
    "main...b1": pullDiff("f0", [["lower", "Add rebate rows"], ["b1", "Add widget"]], { fileCount: 5 }),
    "base1...b1": { ...pullDiff("f1", [["b1", "Add widget"]]), behind_by: 0 },
    "main...a1": pullDiff("f1", [["a1", "Add widget and rebate rows"]], { fileCount: 2 }),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("dismisses a merge of the rewritten base into the head I reviewed", async () => {
  // After the base was rewritten, the author merged it into the head instead of rebasing. Against
  // the current base, the head still lists old1, a commit the rewrite replaced, and so does b1's
  // diff against the current base. The diff against the earlier tip base1 is closer but leaves old1
  // out, so it must not be the commit list the new commits are checked against.
  const main = activity({
    reviews: [review("COMMENTED", REVIEWED_AT, VIEWER, "b1")],
    timeline: [forcePush("b0", "b1", "2025-12-31T15:23:53Z"), commitNode("m1", BASE_MERGE, { parents: 2 })],
    headRefOid: "m1",
  });
  main.data.repository.pullRequest.baseRefOid = "base2";
  main.data.repository.pullRequest.baseForcePushes = {
    nodes: [
      baseForcePush("base0", "base1", "2025-12-31T15:23:51Z"),
      baseForcePush("base1", "base2", "2026-01-01T23:59:00Z"),
    ],
  };
  const diffs = {
    "main...b1": pullDiff("f0", [["old1", "Add rebate rows"], ["b1", "Add widget"]], { fileCount: 3 }),
    "base1...b1": { ...pullDiff("f2", [["b1", "Add widget"]]), behind_by: 0 },
    "main...m1": pullDiff("f2", [["old1", "Add rebate rows"], ["b1", "Add widget"], ["m1", BASE_MERGE, 2]], { fileCount: 2 }),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), true);
});

// A restacked PR I was asked to review and haven't: two force pushes that only rebased it, with the
// rebased commit re-dated between them.
function restackedPull({ requested }) {
  const main = activity({
    reviews: [],
    requested,
    timeline: [
      forcePush("b1", "a1", "2026-01-02T15:09:15Z"),
      commitNode("a2", "Add widget", { at: "2026-01-02T15:22:13Z" }),
      forcePush("a1", "a2", "2026-01-02T15:23:54Z"),
    ],
    headRefOid: "a2",
  });
  const diffs = {
    "main...b1": pullDiff("f1", [["b1", "Add widget"]]),
    "main...a2": pullDiff("f1", [["a2", "Add widget"]]),
  };
  return compareResponder(diffs, main);
}

test("keeps a rebase on a PR whose author is waiting on my review", async () => {
  const result = await inspect(restackedPull({ requested: ["teammate", VIEWER] }));
  assert.equal(result.noise, false);
  assert.equal(result.facts.yourReviewRequested, true);
  assert.equal(result.steps.at(-1), "Kept: the diff is unchanged, so the new head is a rebase, but your review is still requested.");
});

test("dismisses a rebase on an unreviewed PR when only someone else's review is requested", async () => {
  assert.equal(await verdict(restackedPull({ requested: ["teammate"] })), true);
});

test("keeps a base merge on a PR whose author is waiting on my review", async () => {
  const main = activity({
    reviews: [],
    requested: [VIEWER],
    timeline: [commitNode("m1", BASE_MERGE, { parents: 2 })],
  });
  assert.equal(await verdict(graphqlResponder({ main })), false);
});

test("dismisses a sub-PR I approved even while my review of the parent PR is requested", async () => {
  const main = activity({ reviews: [], requested: [VIEWER], timeline: [commitNode("s1", "Add widget (#42)")] });
  const child = { data: { repository: { p0: childPull() } } };
  assert.equal(await verdict(graphqlResponder({ main, child })), true);
});

test("falls back to the other rules when GitHub won't show a team reviewer", async () => {
  const main = activity({ timeline: [commitNode("m1", BASE_MERGE, { parents: 2 })] });
  main.data.repository.pullRequest.reviewRequests.nodes = [{ requestedReviewer: null }];
  main.errors = [
    { type: "FORBIDDEN", path: ["repository", "pullRequest", "reviewRequests", "nodes", 0, "requestedReviewer"] },
  ];
  assert.equal(await verdict(graphqlResponder({ main })), true);
});

test("keeps a force push that rewrote an earlier commit but kept the last one", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const diffs = {
    "main...b1": pullDiff("f1", [["b0", "Start widget"], ["b1", "Update README"]]),
    "main...a1": pullDiff("f2", [["a0", "Start widget"], ["a1", "Update README"]]),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("keeps a force push that renamed a different file to the same name", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const renamed = (from, sha) => ({
    ...pullDiff("f1", [[sha, "Move config"]]),
    files: [{ filename: "config.ex", previous_filename: from, status: "renamed", sha: "f1", additions: 0, deletions: 0 }],
  });
  const diffs = { "main...b1": renamed("old_config.ex", "b1"), "main...a1": renamed("legacy_config.ex", "a1") };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("keeps a force push when GitHub capped the list of changed files", async () => {
  const main = activity({ timeline: [forcePush("b1", "a1")], headRefOid: "a1" });
  const diffs = {
    "main...b1": pullDiff("f1", [["b1", "Rename modules"]], { fileCount: 300 }),
    "main...a1": pullDiff("f1", [["a1", "Rename modules"]], { fileCount: 300 }),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("keeps a rebase followed by a new commit", async () => {
  const main = activity({
    reviews: [],
    timeline: [forcePush("b1", "a1"), commitNode("c2", "Add widget settings")],
    headRefOid: "c2",
  });
  const diffs = {
    "main...b1": pullDiff("f1", [["b1", "Add widget"]]),
    "main...c2": pullDiff("f2", [["a1", "Add widget"], ["c2", "Add widget settings"]]),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("keeps an unreviewed PR when an older commit was pushed along with a base merge", async () => {
  const timeline = [
    { __typename: "IssueComment", createdAt: "2026-01-01T08:00:00Z" },
    commitNode("c1", "Add widget", { at: "2026-01-01T09:00:00Z" }),
    commitNode("m1", BASE_MERGE, { at: "2026-01-01T15:00:00Z", parents: 2 }),
  ];
  const main = activity({ reviews: [], timeline });
  assert.equal(await verdict(graphqlResponder({ main })), false);
});

test("dismisses a base merge on an unreviewed PR when its commits came before other activity", async () => {
  const timeline = [
    commitNode("c1", "Add widget", { at: "2026-01-01T07:00:00Z" }),
    { __typename: "IssueComment", createdAt: "2026-01-01T08:00:00Z" },
    commitNode("m1", BASE_MERGE, { at: "2026-01-01T15:00:00Z", parents: 2 }),
  ];
  const main = activity({ reviews: [], timeline });
  assert.equal(await verdict(graphqlResponder({ main })), true);
});

test("dismisses activity when the head is still the commit I reviewed", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    timeline: [reviewNode("APPROVED", "teammate")],
    headRefOid: "r1",
  });
  assert.equal(await verdict(compareResponder({}, main)), true);
});

test("dismisses a review request left over after I approved the current head", async () => {
  const main = activity({ reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")], headRefOid: "r1" });
  const result = await inspect(compareResponder({}, main));
  assert.equal(result.noise, true);
  assert.equal(
    result.steps.at(-1),
    "Dismissible: the head is still r1, the reference commit, so the code hasn't changed."
  );
});

const BEFORE_REVIEW = "2025-12-31T00:00:00Z";
const editedComment = (body, { login = "teammate" } = {}) => ({
  ...comment(login, body, { at: BEFORE_REVIEW }),
  lastEditedAt: AFTER_REVIEW,
});

test("keeps an older comment edited after my review to mention me", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    headRefOid: "r1",
    timeline: [editedComment("@reviewer can you look again?")],
  });
  const result = await inspect(compareResponder({}, main));
  assert.equal(result.noise, false);
  assert.match(result.steps.at(-1), /^Kept: comment by teammate .* needs your attention\.$/);
});

test("ignores an older comment edited after my review without mentioning me", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    headRefOid: "r1",
    timeline: [editedComment("Fixed a typo")],
  });
  assert.equal(await verdict(compareResponder({}, main)), true);
});

test("keeps an older inline comment edited to mention me on a PR I haven't reviewed", async () => {
  const oldReview = {
    __typename: "PullRequestReview",
    createdAt: BEFORE_REVIEW,
    submittedAt: BEFORE_REVIEW,
    state: "COMMENTED",
    body: "",
    author: { __typename: "User", login: "teammate" },
    comments: {
      totalCount: 1,
      nodes: [
        {
          createdAt: BEFORE_REVIEW,
          lastEditedAt: AFTER_REVIEW,
          body: "@reviewer thoughts?",
          author: { __typename: "User", login: "teammate" },
        },
      ],
    },
  };
  const timeline = [oldReview, commitNode("m1", BASE_MERGE, { at: REVIEWED_AT, parents: 2 })];
  assert.equal(await verdict(graphqlResponder({ main: activity({ reviews: [], timeline }) })), false);
});

test("keeps a PR with no activity since my review when the author re-requested it", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    requested: [VIEWER],
    headRefOid: "r1",
  });
  assert.equal(await verdict(compareResponder({}, main)), false);
});

test("keeps an unreviewed PR with no activity to judge", async () => {
  assert.equal(await verdict(graphqlResponder({ main: activity({ reviews: [] }) })), false);
});

test("dismisses a base-branch merge after my review that changed the PR's diff", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    timeline: [commitNode("m1", BASE_MERGE, { parents: 2 })],
    headRefOid: "m1",
  });
  const diffs = {
    "main...r1": pullDiff("f1", [["r1", "Add widget"]]),
    "main...m1": pullDiff("f2", [["r1", "Add widget"], ["m1", BASE_MERGE, 2]]),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), true);
});

test("keeps a commit written before my review but pushed after it", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    timeline: [
      commitNode("c1", "Fix the bug", { at: "2025-12-31T00:00:00Z" }),
      commitNode("m1", BASE_MERGE, { parents: 2 }),
    ],
    headRefOid: "m1",
  });
  const diffs = {
    "main...r1": pullDiff("f1", [["r1", "Add widget"]]),
    "main...m1": pullDiff("f2", [["r1", "Add widget"], ["c1", "Fix the bug"], ["m1", BASE_MERGE, 2]]),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("keeps a force push that dropped commits I reviewed", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r2")],
    timeline: [forcePush("r2", "r1")],
    headRefOid: "r1",
  });
  const diffs = {
    "main...r2": pullDiff("f2", [["r1", "Add widget"], ["r2", "Handle empty input"]]),
    "main...r1": pullDiff("f1", [["r1", "Add widget"]]),
  };
  assert.equal(await verdict(compareResponder(diffs, main)), false);
});

test("dismisses a sub-PR I approved, judged from the commit I reviewed", async () => {
  const main = activity({
    reviews: [review("APPROVED", REVIEWED_AT, VIEWER, "r1")],
    timeline: [commitNode("s1", "Add widget (#42)")],
    headRefOid: "s1",
  });
  const diffs = {
    "main...r1": pullDiff("f1", [["r1", "Start feature"]]),
    "main...s1": pullDiff("f2", [["r1", "Start feature"], ["s1", "Add widget (#42)"]]),
  };
  const child = { data: { repository: { p0: childPull() } } };
  const compare = compareResponder(diffs, main);
  const respond = (method, url, body) =>
    body?.query?.includes("p0: pullRequest") ? child : compare(method, url, body);
  assert.equal(await verdict(respond), true);
});

test("keeps a notification when the timeline page may have cut off activity after my review", async () => {
  const timeline = [reviewNode("APPROVED", "teammate"), commitNode("m1", BASE_MERGE, { parents: 2 })];
  const main = activity({ timeline, truncated: true });
  assert.equal(await verdict(graphqlResponder({ main })), false);
});

test("dismisses when a truncated timeline page still reaches back past my review", async () => {
  const timeline = [
    { __typename: "IssueComment", createdAt: "2025-12-31T00:00:00Z" },
    commitNode("m1", BASE_MERGE, { parents: 2 }),
  ];
  const main = activity({ timeline, truncated: true });
  assert.equal(await verdict(graphqlResponder({ main })), true);
});

test("rejects when GitHub refuses the PR query, so the caller keeps the notification", async () => {
  const main = { data: null, errors: [{ message: "Resource not accessible by personal access token" }] };
  const script = loadScript(graphqlResponder({ main }));
  await assert.rejects(script.inspectPullNotification(PR, "token"), {
    kind: "permission",
    message: /Resource not accessible/,
  });
});

test("fails the check when GitHub stops responding, so the pass moves on", async () => {
  const script = loadScript(() => ({ timedOut: true }));
  await assert.rejects(script.inspectPullNotification(PR, "token"), { message: "GitHub API timed out" });
});

test("labels a rejected token so the alert can ask for a new one", async () => {
  const script = loadScript(() => ({ status: 401, payload: { message: "Bad credentials" } }));
  await assert.rejects(script.inspectPullNotification(PR, "token"), { kind: "token" });
});

test("deletes the saved token when GitHub rejects it", async () => {
  const store = new Map([["githubToken", "old-token"]]);
  const script = loadScript(() => ({ status: 401, payload: { message: "Bad credentials" } }), store);
  await assert.rejects(script.inspectPullNotification(PR, "old-token"), { kind: "token" });
  assert.equal(store.has("githubToken"), false);
});

test("keeps a replacement token saved while a request with the old token was in flight", async () => {
  const store = new Map([["githubToken", "new-token"]]);
  const script = loadScript(() => ({ status: 401, payload: { message: "Bad credentials" } }), store);
  await assert.rejects(script.inspectPullNotification(PR, "old-token"), { kind: "token" });
  assert.equal(store.get("githubToken"), "new-token");
});

test("restores a row GitHub didn't mark done, without its spinner, so a later pass can retry it", async () => {
  const { dismissInboxRow } = loadScript();
  const attributes = new Map();
  let spinnerRemoved = false;
  const row = {
    hidden: false,
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    // No Done form on the row, as when GitHub changes its inbox page.
    querySelector: (selector) =>
      selector.includes("spinner") ? { remove: () => (spinnerRemoved = true) } : null,
  };
  assert.equal(await dismissInboxRow({ row, key: "SelectDesign/rta-api#100" }), false);
  assert.equal(row.hidden, false);
  assert.equal(attributes.size, 0);
  assert.equal(spinnerRemoved, true);
});

test("gives up on a Done request that never finishes and shows the row again", async () => {
  // A fetch that only settles when its signal aborts, as a stalled connection would.
  const fetch = (url, { signal }) =>
    new Promise((resolve, reject) => {
      if (!signal) throw new Error("Done request without a timeout");
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  // Node's own AbortSignal.timeout doesn't keep the process alive, so the test runner would cancel
  // the test before it fired. An ordinary timer does.
  const timeout = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("timed out")), 1);
    return controller.signal;
  };
  const { dismissInboxRow } = loadScript(undefined, undefined, {
    fetch,
    FormData: class {},
    AbortSignal: { timeout },
  });
  const attributes = new Map();
  const form = { getAttribute: (name) => (name === "action" ? "/notifications/beta/archive" : null) };
  const row = {
    hidden: false,
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    querySelector: (selector) => (selector.includes("archive") ? form : null),
  };
  assert.equal(await dismissInboxRow({ row, key: "SelectDesign/rta-api#100" }), false);
  assert.equal(row.hidden, false);
});

test("checks a kept row again when GitHub re-renders it with a newer time", () => {
  const { isKept, keep } = loadScript();
  const row = { key: "SelectDesign/rta-api#100", updatedAt: "2026-01-02T00:00:00Z" };
  keep(row);
  assert.equal(isKept(row), true);
  assert.equal(isKept({ ...row, updatedAt: "2026-01-03T00:00:00Z" }), false);
  assert.equal(isKept({ ...row, key: "SelectDesign/rta-api#101" }), false);
});

test("groups failed checks into one alert section per kind, naming the repos", () => {
  const { checkFailureSections } = loadScript();
  const failure = (repo, number, kind, message = "boom") => ({
    pr: { owner: "SelectDesign", repo, number },
    kind,
    message,
  });
  const sections = checkFailureSections([
    failure("rta-ui", 1, "repo"),
    failure("dev-tools", 2, "repo"),
    failure("rta-ui", 3, "repo"),
    failure("rta-api", 4, "other", "timed out"),
  ]);
  // Array.from copies the script's array into this realm, which deepEqual requires.
  assert.deepEqual(
    Array.from(sections, (section) => section.signature),
    ["checks:repo:SelectDesign/dev-tools,SelectDesign/rta-ui", "checks:other:SelectDesign/rta-api"]
  );
  assert.match(sections[0].body, /SelectDesign\/dev-tools, SelectDesign\/rta-ui stayed in your inbox/);
  assert.equal(sections[1].title, "1 notification couldn't be checked");
  assert.match(sections[1].body, /SelectDesign\/rta-api#4: timed out/);
});

test("summarizes many unexpected failures without listing them all", () => {
  const { checkFailureSections } = loadScript();
  const failures = [1, 2, 3, 4, 5].map((number) => ({
    pr: { owner: "SelectDesign", repo: "rta-api", number },
    kind: "other",
    message: "timed out",
  }));
  const [section] = checkFailureSections(failures);
  assert.equal(section.title, "5 notifications couldn't be checked");
  assert.match(section.body, /\(and 2 more\)/);
});

const CLOSED_AT = "2026-01-03T00:00:00Z";
const AFTER_CLOSE = "2026-01-04T00:00:00Z";
const LATER = "2026-01-05T00:00:00Z";

const comment = (login, body, { at = AFTER_CLOSE, type = "User" } = {}) => ({
  __typename: "IssueComment",
  createdAt: at,
  body,
  author: { __typename: type, login },
});

function mergedPull({ author = "author", timeline = [], truncated = false, requested = [], state = "MERGED" } = {}) {
  const main = activity({ author, timeline, truncated, requested });
  Object.assign(main.data.repository.pullRequest, { state, closedAt: CLOSED_AT });
  return graphqlResponder({ main });
}

test("dismisses a merged PR with no comments after the merge", async () => {
  assert.equal(await verdict(mergedPull()), true);
});

test("keeps a PR merged before I got to my requested review", async () => {
  const result = await inspect(mergedPull({ requested: ["teammate", VIEWER] }));
  assert.equal(result.noise, false);
  assert.equal(result.facts.yourReviewRequested, true);
  assert.equal(
    result.steps.at(-1),
    "Kept: the PR was merged while your review was still requested, so you haven't seen it yet."
  );
});

test("dismisses a merged PR when only someone else's review is still requested", async () => {
  assert.equal(await verdict(mergedPull({ requested: ["teammate"] })), true);
});

test("dismisses a PR closed without merging even while my review is requested", async () => {
  assert.equal(await verdict(mergedPull({ requested: [VIEWER], state: "CLOSED" })), true);
});

test("dismisses a comment after the merge that doesn't mention me on a PR I reviewed", async () => {
  assert.equal(await verdict(mergedPull({ timeline: [comment("teammate", "Thanks all")] })), true);
});

test("keeps a comment after the merge that mentions me", async () => {
  const timeline = [comment("teammate", "@reviewer did this break staging?")];
  assert.equal(await verdict(mergedPull({ timeline })), false);
});

test("ignores mentions that only start with my login", async () => {
  const timeline = [comment("teammate", "cc @reviewer-two and reviewer@example.com")];
  assert.equal(await verdict(mergedPull({ timeline })), true);
});

test("keeps an inline review comment after the merge that mentions me", async () => {
  const reply = {
    __typename: "PullRequestReview",
    createdAt: AFTER_CLOSE,
    state: "COMMENTED",
    body: "",
    author: { __typename: "User", login: "teammate" },
    comments: {
      nodes: [{ createdAt: AFTER_CLOSE, body: "@Reviewer is this right?", author: { __typename: "User", login: "teammate" } }],
    },
  };
  assert.equal(await verdict(mergedPull({ timeline: [reply] })), false);
});

test("keeps a review drafted before the merge that mentions me and was submitted after it", async () => {
  const reply = {
    __typename: "PullRequestReview",
    createdAt: AFTER_REVIEW,
    submittedAt: AFTER_CLOSE,
    state: "COMMENTED",
    body: "@reviewer can you double-check this?",
    author: { __typename: "User", login: "teammate" },
    comments: { nodes: [] },
  };
  assert.equal(await verdict(mergedPull({ timeline: [reply] })), false);
});

test("keeps a merged PR when the timeline page may have cut off comments after the merge", async () => {
  const timeline = [comment("teammate", "Thanks all")];
  assert.equal(await verdict(mergedPull({ timeline, truncated: true })), false);
});

test("keeps a review after the merge with more inline comments than were read", async () => {
  const longReview = {
    __typename: "PullRequestReview",
    createdAt: AFTER_CLOSE,
    state: "COMMENTED",
    body: "",
    author: { __typename: "User", login: "teammate" },
    comments: {
      totalCount: 31,
      nodes: Array.from({ length: 30 }, () => ({
        createdAt: AFTER_CLOSE,
        body: "Nit",
        author: { __typename: "User", login: "teammate" },
      })),
    },
  };
  assert.equal(await verdict(mergedPull({ timeline: [longReview] })), false);
});

test("ignores comments from before the merge", async () => {
  const timeline = [comment("teammate", "@reviewer please look", { at: AFTER_REVIEW })];
  assert.equal(await verdict(mergedPull({ timeline })), true);
});

test("keeps any comment from a person after my own PR merged", async () => {
  const timeline = [comment("teammate", "This caused a regression")];
  assert.equal(await verdict(mergedPull({ author: VIEWER, timeline })), false);
});

test("dismisses a bot comment after my own PR merged", async () => {
  const timeline = [comment("deploy-bot", "Deployed to production", { type: "Bot" })];
  assert.equal(await verdict(mergedPull({ author: VIEWER, timeline })), true);
});

test("keeps a comment from before the merge that was edited afterwards to mention me", async () => {
  const edited = { ...comment("teammate", "@reviewer did this break staging?", { at: AFTER_REVIEW }), lastEditedAt: AFTER_CLOSE };
  assert.equal(await verdict(mergedPull({ timeline: [edited] })), false);
});

test("dismisses a mention edited in before my reply after the merge", async () => {
  const edited = { ...comment("teammate", "@reviewer did this break staging?", { at: AFTER_REVIEW }), lastEditedAt: AFTER_CLOSE };
  const timeline = [edited, comment(VIEWER, "No, unrelated", { at: LATER })];
  assert.equal(await verdict(mergedPull({ timeline })), true);
});

test("dismisses comments I already replied to after the merge", async () => {
  const timeline = [
    comment("teammate", "@reviewer did this break staging?"),
    comment(VIEWER, "No, unrelated", { at: LATER }),
  ];
  assert.equal(await verdict(mergedPull({ timeline })), true);
});

// The decision log shows the steps to the user, and the last step is the one-line summary, so every
// verdict must end with a step that says Kept or Dismissible.
async function inspect(responder) {
  return loadScript(responder).inspectPullNotification(PR, "token");
}

test("explains a kept commit with the commit that needs review", async () => {
  const result = await inspect(graphqlResponder({ main: activity({ timeline: [commitNode("c1", "Fix the bug")] }) }));
  assert.equal(result.noise, false);
  assert.match(result.steps.at(-1), /^Kept: these commits aren't from a sub-PR you approved: c1 "Fix the bug"/);
  assert.equal(result.facts.yourLatestReview.state, "APPROVED");
  assert.equal(result.facts.yourLatestReview.submittedAt, REVIEWED_AT);
  assert.match(result.facts.window[0], /^commit c1 "Fix the bug"/);
});

test("explains a dismissal by naming the approved sub-PR", async () => {
  const main = activity({ timeline: [commitNode("s1", "Add widget (#42)")] });
  const child = { data: { repository: { p0: childPull() } } };
  const result = await inspect(graphqlResponder({ main, child }));
  assert.equal(result.noise, true);
  assert.ok(result.steps.includes("#42: you approved its final head, so its commits count as reviewed."));
  assert.equal(result.steps.at(-1), "Dismissible: every new commit came from a sub-PR you approved.");
});

test("explains a kept comment by describing it", async () => {
  const timeline = [{ __typename: "IssueComment", createdAt: AFTER_REVIEW, author: { login: "teammate" } }];
  const result = await inspect(graphqlResponder({ main: activity({ timeline }) }));
  assert.equal(result.steps.at(-1), "Kept: comment by teammate (2026-01-02T00:00:00.000Z) needs your attention.");
});

test("explains a merged PR dismissal", async () => {
  const result = await inspect(mergedPull({ timeline: [comment("teammate", "Thanks all")] }));
  assert.equal(result.noise, true);
  assert.equal(
    result.steps.at(-1),
    "Dismissible: the PR was merged at 2026-01-03T00:00:00.000Z. No comment since then needs you " +
      "(on a PR you didn't write, only an @-mention of you counts)."
  );
});

test("keeps the decision log within its age and size limits", () => {
  const store = new Map();
  const { appendDecisionLog, readDecisionLog } = loadScript(undefined, store);
  const now = Date.parse("2026-02-01T00:00:00Z");
  appendDecisionLog({ key: "old", at: "2026-01-01T00:00:00Z" }, now);
  appendDecisionLog({ key: "recent", at: "2026-01-31T00:00:00Z" }, now);
  assert.deepEqual(Array.from(readDecisionLog(), (entry) => entry.key), ["recent"]);

  for (let index = 0; index < 305; index += 1) {
    appendDecisionLog({ key: `pr-${index}`, at: "2026-01-31T00:00:00Z" }, now);
  }
  const log = readDecisionLog();
  assert.equal(log.length, 300);
  assert.equal(log[0].key, "pr-5");
  assert.equal(log.at(-1).key, "pr-304");
});

test("skips a kept row only while its notification is unchanged, recent, and from this version", () => {
  const store = new Map();
  const { cachedKeep, readKeptCache, rememberKeep } = loadScript(undefined, store);
  const checkedAt = Date.parse("2026-01-02T00:00:00Z");
  const updatedAt = "2026-01-01T12:00:00Z";
  rememberKeep("SelectDesign/rta-api#1", updatedAt, true, checkedAt);
  const cache = readKeptCache();

  assert.ok(cachedKeep(cache, "SelectDesign/rta-api#1", updatedAt, checkedAt + 1000));
  assert.equal(cachedKeep(cache, "SelectDesign/rta-api#1", "2026-01-01T13:00:00Z", checkedAt + 1000), null);
  assert.equal(cachedKeep(cache, "SelectDesign/rta-api#1", null, checkedAt + 1000), null);
  assert.equal(cachedKeep(cache, "SelectDesign/rta-api#2", updatedAt, checkedAt + 1000), null);
  assert.equal(cachedKeep(cache, "SelectDesign/rta-api#1", updatedAt, checkedAt + 25 * 60 * 60 * 1000), null);

  const otherVersion = { "SelectDesign/rta-api#1": { ...cache["SelectDesign/rta-api#1"], version: "0.9.0" } };
  assert.equal(cachedKeep(otherVersion, "SelectDesign/rta-api#1", updatedAt, checkedAt + 1000), null);
});

test("doesn't remember a row without a timestamp, and forgets a row that wasn't kept", () => {
  const store = new Map();
  const { readKeptCache, rememberKeep } = loadScript(undefined, store);
  const now = Date.parse("2026-01-02T00:00:00Z");
  rememberKeep("SelectDesign/rta-api#1", null, true, now);
  assert.equal(Object.keys(readKeptCache()).length, 0);
  rememberKeep("SelectDesign/rta-api#2", "2026-01-01T12:00:00Z", true, now);
  rememberKeep("SelectDesign/rta-api#2", "2026-01-01T12:00:00Z", false, now);
  assert.equal(Object.keys(readKeptCache()).length, 0);
});

test("filters logged decisions by PR, title words, and outcome", () => {
  const { matchesDecisionFilter } = loadScript();
  const entry = {
    key: "SelectDesign/rta-api#4913",
    url: "https://github.com/SelectDesign/rta-api/pull/4913",
    title: "Adds budget exports",
    outcome: "dismissed",
  };
  assert.equal(matchesDecisionFilter(entry, "#4913", ""), true);
  assert.equal(matchesDecisionFilter(entry, "rta-api budget", "dismissed"), true);
  assert.equal(matchesDecisionFilter(entry, "4914", ""), false);
  assert.equal(matchesDecisionFilter(entry, "", "kept"), false);
  assert.equal(matchesDecisionFilter(entry, "", "problems"), false);
  assert.equal(matchesDecisionFilter({ ...entry, outcome: "done-failed" }, "", "problems"), true);
});
