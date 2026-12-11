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
  "checkFailureSections",
  "inspectPullNotification",
  "isMergeFromOtherBranchMessage",
  "referencedPullNumber",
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

// respond(method, url, body) returns the fake GitHub response payload, or { status, payload }.
function loadScript(respond = () => ({})) {
  const context = {
    console: { info() {}, warn() {}, debug() {}, error() {} },
    GM_info: { script: { version: "test" } },
    GM_addStyle() {},
    GM_getValue: () => "",
    GM_setValue() {},
    GM_deleteValue() {},
    GM_registerMenuCommand() {},
    GM_xmlhttpRequest(request) {
      setImmediate(() => {
        const body = request.data ? JSON.parse(request.data) : null;
        const result = respond(request.method, request.url, body) || {};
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
  };
  vm.createContext(context);
  vm.runInContext(scriptSourceWithExports(), context);
  return context.__exports;
}

const review = (state, submittedAt = REVIEWED_AT, login = VIEWER) => ({
  state,
  submittedAt,
  author: { login },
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

function activity({ author = "author", reviews = [review("APPROVED")], timeline = [] } = {}) {
  return {
    data: {
      viewer: { login: VIEWER },
      repository: {
        pullRequest: {
          author: { login: author },
          headRefName: "feature",
          reviews: { nodes: reviews },
          timelineItems: { nodes: timeline },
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

test("dismisses another reviewer's approval on a PR I reviewed but did not author", async () => {
  const timeline = [reviewNode("APPROVED", "teammate")];
  assert.equal(await verdict(graphqlResponder({ main: activity({ timeline }) })), true);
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

test("dismisses a force push that only rebased the PR", async () => {
  const push = {
    __typename: "HeadRefForcePushedEvent",
    createdAt: AFTER_REVIEW,
    beforeCommit: { oid: "b1", parents: { nodes: [{ oid: "base1" }] } },
    afterCommit: { oid: "a1", parents: { nodes: [{ oid: "base2" }] } },
  };
  const sameDiff = { ahead_by: 1, files: [{ filename: "app.ex", sha: "f1", additions: 3, deletions: 1 }] };
  const respond = (method, url, body) => {
    if (url.includes("/compare/")) return sameDiff;
    return graphqlResponder({ main: activity({ timeline: [push] }) })(method, url, body);
  };
  assert.equal(await verdict(respond), true);
});

test("keeps a force push that changed the PR's diff", async () => {
  const push = {
    __typename: "HeadRefForcePushedEvent",
    createdAt: AFTER_REVIEW,
    beforeCommit: { oid: "b1", parents: { nodes: [{ oid: "base1" }] } },
    afterCommit: { oid: "a1", parents: { nodes: [{ oid: "base2" }] } },
  };
  const respond = (method, url, body) => {
    if (url.includes("base1...b1")) {
      return { ahead_by: 1, files: [{ filename: "app.ex", sha: "f1", additions: 3, deletions: 1 }] };
    }
    if (url.includes("base2...a1")) {
      return { ahead_by: 1, files: [{ filename: "app.ex", sha: "f2", additions: 9, deletions: 1 }] };
    }
    return graphqlResponder({ main: activity({ timeline: [push] }) })(method, url, body);
  };
  assert.equal(await verdict(respond), false);
});

test("rejects when GitHub refuses the PR query, so the caller keeps the notification", async () => {
  const main = { data: null, errors: [{ message: "Resource not accessible by personal access token" }] };
  const script = loadScript(graphqlResponder({ main }));
  await assert.rejects(script.inspectPullNotification(PR, "token"), {
    kind: "permission",
    message: /Resource not accessible/,
  });
});

test("labels a rejected token so the alert can ask for a new one", async () => {
  const script = loadScript(() => ({ status: 401, payload: { message: "Bad credentials" } }));
  await assert.rejects(script.inspectPullNotification(PR, "token"), { kind: "token" });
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

function mergedPull({ author = "author", timeline = [] } = {}) {
  const main = activity({ author, timeline });
  Object.assign(main.data.repository.pullRequest, { state: "MERGED", closedAt: CLOSED_AT });
  return graphqlResponder({ main });
}

test("dismisses a merged PR with no comments after the merge", async () => {
  assert.equal(await verdict(mergedPull()), true);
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

test("dismisses comments I already replied to after the merge", async () => {
  const timeline = [
    comment("teammate", "@reviewer did this break staging?"),
    comment(VIEWER, "No, unrelated", { at: LATER }),
  ];
  assert.equal(await verdict(mergedPull({ timeline })), true);
});
