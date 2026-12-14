// ==UserScript==
// @name         GitHub Noise-Free Inbox
// @namespace    https://github.com/SelectDesign/github-extension-scripts
// @version      1.3.0
// @description  Dismisses GitHub PR notifications that need no attention: merged/closed PRs, base-branch merges, rebase-only force pushes, and sub-PRs you already approved landing on a feature branch.
// @author       SelectDesign
// @homepageURL  https://github.com/SelectDesign/github-extension-scripts#readme
// @supportURL   https://github.com/SelectDesign/github-extension-scripts/issues
// @updateURL    https://raw.githubusercontent.com/SelectDesign/github-extension-scripts/main/github-noise-free-inbox.user.js
// @downloadURL  https://raw.githubusercontent.com/SelectDesign/github-extension-scripts/main/github-noise-free-inbox.user.js
// @match        https://github.com/*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      api.github.com
// ==/UserScript==

// Cleans up /notifications by marking PR threads done when nothing in them changes what you'd do.
// Rules, applied to the PR activity since your last review (or to the newest burst of activity
// when you have not reviewed the PR):
// - Merged and closed PRs are marked done, unless after closing someone @-mentioned you, or a person
//   (not a bot) commented on a PR you wrote. Replying after closing counts as having seen them.
// - Code is compared with the commit you last reviewed. When you have not reviewed the PR, it is
//   compared with the head before the first force push in the newest burst, if there was one.
// - Rebases are ignored: the PR's own diff is identical before and after.
// - Merges of another branch into the PR branch ("Merge branch 'main' into …") are ignored.
// - Commits from sub-PRs merged into this PR's head branch are ignored when you approved the sub-PR
//   and nothing but branch merges landed on it after your approval.
// - Approvals by others with no comment are ignored on PRs you reviewed but did not author. On your
//   own PRs they stay, because you want to know when you can merge.
// - Labels, mentions, review requests, and similar bookkeeping events are ignored.
// Anything else keeps the notification. So does a PR with more activity in the window than one
// query returns (the last 40 timeline items). A status line above the list reports what was dismissed.
// Problems that stop the script from working (no token, a rejected token, PR checks that failed,
// Done requests GitHub refused) show in an alert box over the inbox. The user can dismiss each
// problem for a day.
// The token only reads PR history and diffs, so a read-only fine-grained token is enough. Rows are
// marked done through GitHub's own inbox form with the browser session, not the token, because
// GitHub's notifications API rejects fine-grained tokens. Only rows on the current page are checked.
// The script loads on every github.com page because GitHub moves between pages without a full
// reload, and Tampermonkey only injects on a real page load. mount checks for /notifications.
(function () {
  "use strict";

  const TOKEN_KEY = "githubToken";
  const FILTERED_ATTR = "data-tm-base-update";
  const FILTER_STATUS_ID = "tm-inbox-filter-status";
  const ROW_SPINNER_CLASS = "tm-inbox-filter-spinner";
  const ALERT_ID = "tm-inbox-alert";
  // Alert signatures the user dismissed, mapped to the time (epoch ms) each may show again.
  const ALERT_SNOOZE_KEY = "alertSnoozes";
  const ALERT_SNOOZE_MS = 24 * 60 * 60 * 1000;
  const TOKEN_SETTINGS_LINK = {
    label: "Open token settings",
    href: "https://github.com/settings/personal-access-tokens",
  };
  const REPORT_LINK = {
    label: "Report it",
    href: "https://github.com/SelectDesign/github-extension-scripts/issues",
  };
  // Fatal failures stop the rest of the page's checks, since every request would fail the same way.
  const FATAL_ERROR_KINDS = new Set(["token", "sso", "permission"]);
  // The only PR activity types the filter weighs. Labels, mentions, review requests, project moves,
  // cross-references, and other bookkeeping are never fetched. Some of those types also need
  // permissions beyond Pull requests read (cross-references from issues need Issues, for example),
  // and one refused entry fails the whole query.
  const TIMELINE_ITEM_TYPES = [
    "PULL_REQUEST_COMMIT",
    "HEAD_REF_FORCE_PUSHED_EVENT",
    "ISSUE_COMMENT",
    "PULL_REQUEST_REVIEW",
    "READY_FOR_REVIEW_EVENT",
    "MERGED_EVENT",
    "CLOSED_EVENT",
    "REOPENED_EVENT",
    "ASSIGNED_EVENT",
    "UNASSIGNED_EVENT",
    "RENAMED_TITLE_EVENT",
  ];
  const ACTIVITY_QUERY = `
    query($owner: String!, $name: String!, $number: Int!) {
      viewer { login }
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          author { login }
          state
          closedAt
          baseRefName
          headRefName
          headRefOid
          reviews(last: 50) {
            nodes {
              state
              submittedAt
              author { login }
              commit { oid }
            }
          }
          timelineItems(last: 40, itemTypes: [${TIMELINE_ITEM_TYPES.join(", ")}]) {
            pageInfo { hasPreviousPage }
            nodes {
              __typename
              ... on PullRequestCommit {
                commit {
                  oid
                  message
                  messageHeadline
                  committedDate
                  parents(first: 1) { totalCount }
                }
              }
              ... on HeadRefForcePushedEvent {
                createdAt
                beforeCommit { oid }
                afterCommit { oid }
              }
              ... on IssueComment { createdAt body author { __typename login } }
              ... on PullRequestReview {
                createdAt
                submittedAt
                state
                body
                author { __typename login }
                comments(first: 30) {
                  totalCount
                  nodes { createdAt publishedAt body author { __typename login } }
                }
              }
              ... on ReadyForReviewEvent { createdAt }
              ... on MergedEvent { createdAt }
              ... on ClosedEvent { createdAt }
              ... on ReopenedEvent { createdAt }
              ... on AssignedEvent { createdAt }
              ... on UnassignedEvent { createdAt }
              ... on RenamedTitleEvent { createdAt }
            }
          }
        }
      }
    }
  `;
  // Fields read from a sub-PR (one merged into this PR's head branch) to decide whether the viewer
  // already approved exactly the work that landed.
  const CHILD_PULL_FIELDS = `
    merged
    baseRefName
    mergeCommit { oid }
    reviews(last: 50) {
      nodes {
        state
        author { login }
        commit { oid }
      }
    }
    commits(last: 100) {
      nodes {
        commit {
          oid
          message
          parents(first: 1) { totalCount }
        }
      }
    }
  `;
  const MAX_CHILD_PULLS = 10;
  // GitHub's compare API lists at most this many changed files and silently drops the rest.
  const COMPARE_FILE_LIMIT = 300;
  // On a PR you have not reviewed, activity within this long of the newest item counts as one burst.
  const LATEST_CLUSTER_MS = 20 * 60 * 1000;
  const LOG = "[noise-free-inbox]";
  GM_addStyle(`
    .${ROW_SPINNER_CLASS} {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      margin: 0 8px 0 4px;
      flex-shrink: 0;
      align-self: center;
    }
    .${ROW_SPINNER_CLASS}::after {
      content: "";
      width: 12px;
      height: 12px;
      border: 2px solid var(--borderColor-muted, #d0d7de);
      border-top-color: var(--fgColor-muted, #656d76);
      border-radius: 50%;
      animation: tm-inbox-spin 0.6s linear infinite;
    }
    @keyframes tm-inbox-spin {
      to { transform: rotate(360deg); }
    }
    #${ALERT_ID} {
      position: fixed;
      top: 72px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 100;
      width: min(560px, calc(100vw - 32px));
      padding: 16px;
      font-size: 14px;
      color: var(--fgColor-default, #1f2328);
      background: var(--bgColor-default, #ffffff);
      border: 1px solid var(--borderColor-danger-emphasis, #cf222e);
      border-left-width: 6px;
      border-radius: 8px;
      box-shadow: var(--shadow-floating-large, 0 8px 24px rgba(140, 149, 159, 0.4));
    }
    #${ALERT_ID} .tm-inbox-alert-heading {
      margin-bottom: 8px;
      font-size: 16px;
      font-weight: 600;
    }
    #${ALERT_ID} .tm-inbox-alert-section {
      padding: 8px 0;
      border-top: 1px solid var(--borderColor-muted, #d8dee4);
    }
    #${ALERT_ID} .tm-inbox-alert-section p {
      margin: 4px 0 8px;
    }
    #${ALERT_ID} .tm-inbox-alert-section .btn {
      margin-right: 8px;
    }
    #${ALERT_ID} .tm-inbox-alert-footer {
      display: flex;
      justify-content: flex-end;
      padding-top: 8px;
      border-top: 1px solid var(--borderColor-muted, #d8dee4);
    }
  `);

  let mountQueued = false;
  let filterQueued = false;
  let filterInFlight = false;
  // Bumped by resetInboxFilterState. A pass that started under an older generation was superseded
  // (by a new token or by leaving the inbox) and stops without touching shared state.
  let filterGeneration = 0;
  let filterRan = false;
  // PRs checked and kept while their row stays on the page. Dismissed PRs are not remembered, so a
  // notification that comes back with new activity is checked again instead of dismissed unseen.
  const keptKeys = new Set();
  let previousVisibleKeys = new Set();
  // Alert sections by source: "token" (none saved), "checks" (PR checks that failed), and "archive"
  // (Done requests GitHub refused). Each source replaces its own sections after every run.
  const alertSections = new Map();
  let renderedAlertKey = "";
  let tokenRejected = false;

  function onNotificationsPage() {
    return location.pathname === "/notifications" || location.pathname.startsWith("/notifications/");
  }

  function parsePrFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.origin);
      const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
      if (!match) return null;
      return { owner: match[1], repo: match[2], number: Number(match[3]) };
    } catch {
      return null;
    }
  }

  function prKey(pr) {
    return `${pr.owner}/${pr.repo}#${pr.number}`;
  }

  function shortError(error) {
    const raw = String(error?.message || error || "Request failed");
    return raw.replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 90);
  }

  function storedToken() {
    return String(GM_getValue(TOKEN_KEY, "") || "").trim();
  }

  function promptForToken(existing) {
    const entered = window.prompt(
      [
        "GitHub token for Noise-Free Inbox.",
        "",
        "Create a fine-grained token (read-only):",
        "  Resource owner: your org",
        "  Repository access: the repos whose PRs you review",
        "  Permissions: Pull requests Read, Contents Read",
        "  Expiration: 90 days or less",
        "",
        "https://github.com/settings/personal-access-tokens/new",
        "Use the Tampermonkey menu (Set GitHub token) to replace it later.",
      ].join("\n"),
      existing || ""
    );
    if (entered === null) return null;
    const token = entered.trim();
    if (!token) {
      GM_deleteValue(TOKEN_KEY);
      return "";
    }
    GM_setValue(TOKEN_KEY, token);
    return token;
  }

  function apiRequest(method, path, token, body) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url: `https://api.github.com${path}`,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        data: body ? JSON.stringify(body) : undefined,
        onload(response) {
          let payload = null;
          try {
            payload = response.responseText ? JSON.parse(response.responseText) : null;
          } catch {
            payload = { message: response.responseText };
          }
          resolve({ status: response.status, payload });
        },
        onerror() {
          reject(new Error("Could not reach api.github.com"));
        },
        ontimeout() {
          reject(new Error("GitHub API timed out"));
        },
      });
    });
  }

  // Deletes the saved token only when it is the one GitHub rejected. A slow request made with an old
  // token must not delete a replacement the user saved while it was in flight.
  function forgetRejectedToken(token) {
    if (storedToken() === token) GM_deleteValue(TOKEN_KEY);
  }

  async function apiOk(method, path, token, body) {
    const { status, payload } = await apiRequest(method, path, token, body);
    if (status === 401) forgetRejectedToken(token);
    if (status < 200 || status >= 300) {
      throw githubError(status, payload?.message || `GitHub API ${status}`);
    }
    return payload;
  }

  // isExpected(error) marks errors that only blank out a field the caller can do without. The rest
  // of the data is returned when every error is expected.
  async function graphql(token, query, variables, isExpected = () => false) {
    const { status, payload } = await apiRequest("POST", "/graphql", token, { query, variables });
    if (status === 401) forgetRejectedToken(token);
    if (status < 200 || status >= 300) {
      throw githubError(status, payload?.message || `GitHub API ${status}`);
    }
    if (payload?.errors?.length && payload.data && payload.errors.every(isExpected)) {
      return payload.data;
    }
    if (payload?.errors?.length) {
      const paths = [
        ...new Set(
          payload.errors.map((error) =>
            (error.path || []).map((part) => (typeof part === "number" ? "*" : part)).join(".")
          )
        ),
      ];
      console.warn(LOG, "GraphQL errors", paths, payload.errors);
      throw githubError(status, payload.errors[0].message || "GraphQL error");
    }
    return payload.data;
  }

  // Sorts a GitHub failure by what the user has to fix. token: rejected, expired, or revoked.
  // sso: not authorized for the org's single sign-on. permission: missing Pull requests or Contents
  // read. repo: the token's repository list doesn't include the PR's repo. other: anything else.
  function errorKind(status, message) {
    if (status === 401) return "token";
    if (/\bsso\b|saml/i.test(message)) return "sso";
    if (/resource not accessible/i.test(message)) return "permission";
    if (/could not resolve to a repository/i.test(message)) return "repo";
    return "other";
  }

  function githubError(status, message) {
    return Object.assign(new Error(message), { kind: errorKind(status, message) });
  }

  // Resolves true only when GitHub accepted the Done request. A missing form means GitHub changed
  // its inbox page, which would otherwise hide rows without ever marking them done.
  async function markNotificationDone(row) {
    const form = row?.querySelector(
      ".notification-list-item-actions form[action='/notifications/beta/archive']"
    );
    if (!form) {
      console.warn(LOG, "archive failed: no Done form on the row");
      return false;
    }

    const action = form.getAttribute("action") || "/notifications/beta/archive";
    const method = (form.getAttribute("method") || "post").toUpperCase();
    try {
      const response = await fetch(action, {
        method,
        body: method === "GET" ? undefined : new FormData(form),
        credentials: "same-origin",
        headers: {
          Accept: "text/html",
          "X-Requested-With": "XMLHttpRequest",
        },
      });
      if (!response.ok) console.warn(LOG, "archive failed", response.status);
      return response.ok;
    } catch (error) {
      console.warn(LOG, "archive failed", error);
      return false;
    }
  }

  // Reviews and review comments are dated by when they were posted. Their createdAt is when the
  // draft was started, which can be long before anyone else saw them.
  function nodeTime(node) {
    const at = node?.commit?.committedDate || node?.submittedAt || node?.publishedAt || node?.createdAt;
    return Date.parse(at || "") || 0;
  }

  function isMergeFromOtherBranchMessage(message) {
    const first = String(message || "").split("\n")[0].replace(/\s+/g, " ").trim();
    if (!first || /^merge pull request #\d+/i.test(first)) return false;
    return /^merge(?: remote-tracking)?(?: branch)? /i.test(first);
  }

  function isMergeFromOtherBranchCommit(commit) {
    const message = commit?.message || commit?.messageHeadline;
    if (!isMergeFromOtherBranchMessage(message)) return false;
    const parents = commit?.parents?.totalCount;
    return parents == null || parents >= 2;
  }

  function isNoiseCommitNode(node) {
    return node?.__typename === "PullRequestCommit" && isMergeFromOtherBranchCommit(node.commit);
  }

  function isForcePushNode(node) {
    return node?.__typename === "HeadRefForcePushedEvent";
  }

  // A bare approval from someone else. An approval with a summary or inline comments can ask the
  // viewer something, so it is not treated as bookkeeping.
  function isOtherApprovalNode(node, login) {
    return (
      node?.__typename === "PullRequestReview" &&
      node.state === "APPROVED" &&
      Boolean(node.author?.login) &&
      node.author.login !== login &&
      !String(node.body || "").trim() &&
      !node.comments?.nodes?.length
    );
  }

  // GitHub writes "Title (#123)" for squash merges and "Merge pull request #123 from …" for merge
  // commits. Rebase merges carry no PR number, so they are never matched.
  function referencedPullNumber(commit) {
    const headline = String(commit?.messageHeadline || commit?.message || "").split("\n")[0].trim();
    const merge = headline.match(/^merge pull request #(\d+) from /i);
    if (merge) return Number(merge[1]);
    const squash = headline.match(/\(#(\d+)\)$/);
    return squash ? Number(squash[1]) : null;
  }

  // True when the viewer's latest approve, request-changes, or dismissed review on the sub-PR is an
  // approval. It must cover the final head, or be followed only by merges from another branch.
  function viewerApprovedFinalHead(pull, login) {
    const decisive = (pull.reviews?.nodes || []).filter(
      (review) =>
        review.author?.login === login &&
        ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)
    );
    const latest = decisive[decisive.length - 1];
    if (latest?.state !== "APPROVED" || !latest.commit?.oid) return false;
    const commits = (pull.commits?.nodes || []).map((node) => node.commit).filter(Boolean);
    const approvedAt = commits.findIndex((commit) => commit.oid === latest.commit.oid);
    if (approvedAt < 0) return false;
    return commits.slice(approvedAt + 1).every(isMergeFromOtherBranchCommit);
  }

  // A "(#N)" title can point at an issue rather than a PR. GitHub reports that number as NOT_FOUND,
  // and it is left out, so its commit counts as not covered.
  async function loadChildPulls(pr, token, numbers) {
    const fields = numbers
      .map((number, index) => `p${index}: pullRequest(number: ${number}) { ${CHILD_PULL_FIELDS} }`)
      .join("\n");
    const data = await graphql(
      token,
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
      { owner: pr.owner, name: pr.repo },
      (error) =>
        error.type === "NOT_FOUND" &&
        error.path?.length === 2 &&
        error.path[0] === "repository" &&
        /^p\d+$/.test(error.path[1])
    );
    return numbers.map((_, index) => data.repository?.[`p${index}`]).filter(Boolean);
  }

  // Returns the oids of commits that came from sub-PRs merged into this PR's head branch after the
  // viewer approved them. Those commits do not change the viewer's assessment of this PR.
  async function commitsFromApprovedChildPulls(pr, token, commits, { login, headRefName }) {
    const covered = new Set();
    if (!login || !headRefName) return covered;
    const numbers = [
      ...new Set(
        commits.map(referencedPullNumber).filter((number) => number && number !== pr.number)
      ),
    ];
    if (!numbers.length || numbers.length > MAX_CHILD_PULLS) return covered;

    const pulls = await loadChildPulls(pr, token, numbers);
    const approved = [];
    for (const pull of pulls) {
      if (!pull.merged || pull.baseRefName !== headRefName) continue;
      if (!viewerApprovedFinalHead(pull, login)) continue;
      approved.push(pull);
      if (pull.mergeCommit?.oid) covered.add(pull.mergeCommit.oid);
      for (const node of pull.commits?.nodes || []) {
        if (node.commit?.oid) covered.add(node.commit.oid);
      }
    }
    console.info(LOG, "child PR check", prKey(pr), { referenced: numbers, approved: approved.length });
    return covered;
  }

  // The PR's own changes as of `head`: the diff from where `head` branched off the base branch, and
  // the commits on `head` that the base branch doesn't have. Changes the base branch brought in
  // through a merge or rebase are left out. filesComplete and commitsComplete are false when GitHub
  // truncated that list, so two different diffs could look the same.
  async function pullDiffAt(pr, token, baseRefName, head) {
    const payload = await apiOk(
      "GET",
      `/repos/${pr.owner}/${pr.repo}/compare/${baseRefName}...${head}`,
      token
    );
    const files = (payload.files || [])
      .map((file) =>
        [file.status, file.previous_filename || "", file.filename, file.sha, file.additions, file.deletions].join(":")
      )
      .sort();
    const commits = (payload.commits || []).map((entry) => ({
      oid: entry.sha,
      message: entry.commit?.message,
      parents: { totalCount: entry.parents?.length ?? 0 },
    }));
    return {
      fingerprint: `${payload.ahead_by ?? files.length}:${files.join("|")}`,
      filesComplete: files.length < COMPARE_FILE_LIMIT,
      commits,
      commitsComplete: commits.length >= (payload.total_commits ?? commits.length),
    };
  }

  // True when the PR's code at its current head needs nothing new from someone who saw it at
  // `referenceOid`. Either the PR's diff is unchanged (a rebase), or the head descends from the
  // reference and every commit added since is a merge from another branch or comes from a sub-PR the
  // viewer approved. Commits are judged by ancestry, not dates, because a commit's date is when it
  // was written, which can be before the reference even when it was pushed after.
  async function codeUnchangedSince(pr, token, referenceOid, { baseRefName, headRefOid, login, headRefName }) {
    if (!referenceOid || !headRefOid || !baseRefName) return false;
    if (referenceOid === headRefOid) return true;
    const [before, after] = await Promise.all([
      pullDiffAt(pr, token, baseRefName, referenceOid),
      pullDiffAt(pr, token, baseRefName, headRefOid),
    ]);
    const sameDiff =
      before.filesComplete && after.filesComplete && before.fingerprint === after.fingerprint;
    console.info(LOG, "code compare", prKey(pr), { sameDiff, reference: referenceOid, head: headRefOid });
    if (sameDiff) return true;
    if (!before.commitsComplete || !after.commitsComplete) return false;
    if (!after.commits.some((commit) => commit.oid === referenceOid)) return false;

    const seen = new Set(before.commits.map((commit) => commit.oid));
    const changes = after.commits.filter(
      (commit) => !seen.has(commit.oid) && !isMergeFromOtherBranchCommit(commit)
    );
    if (!changes.length) return true;
    const covered = await commitsFromApprovedChildPulls(pr, token, changes, { login, headRefName });
    return changes.every((commit) => covered.has(commit.oid));
  }

  function meaningfulNodesSince(nodes, sinceMs) {
    return nodes.filter((node) => nodeTime(node) > sinceMs);
  }

  // Code activity is judged against a reference commit when there is one: the commit the viewer
  // reviewed, or else the head before the first force push in the window. Without either, each
  // commit in the window must be a merge from another branch or come from an approved sub-PR.
  async function isBranchUpdateOnly(pr, token, nodes, context = {}) {
    const { login, ownReview, ownPr, reviewedOid } = context;
    if (!nodes.length) return false;
    const commits = [];
    let firstPush = null;
    for (const node of nodes) {
      if (node.__typename === "ClosedEvent") continue;
      if (ownReview && !ownPr && isOtherApprovalNode(node, login)) continue;
      if (isForcePushNode(node)) {
        if (!firstPush) firstPush = node;
        continue;
      }
      if (node.__typename === "PullRequestCommit") {
        if (!isNoiseCommitNode(node)) commits.push(node.commit);
        continue;
      }
      return false;
    }
    const referenceOid = reviewedOid || firstPush?.beforeCommit?.oid;
    if (referenceOid) return codeUnchangedSince(pr, token, referenceOid, context);
    if (firstPush) return false;
    if (!commits.length) return true;
    const covered = await commitsFromApprovedChildPulls(pr, token, commits, context);
    return commits.every((commit) => covered.has(commit?.oid));
  }

  // Conversation comments, review summaries, and inline review comments, in one list.
  function discussionComments(nodes) {
    const comments = [];
    const add = (comment) => {
      const at = nodeTime(comment);
      if (at) comments.push({ at, body: String(comment.body || ""), author: comment.author });
    };
    for (const node of nodes) {
      if (node.__typename === "IssueComment") add(node);
      if (node.__typename !== "PullRequestReview") continue;
      if (node.body) add(node);
      for (const comment of node.comments?.nodes || []) add(comment);
    }
    return comments;
  }

  function mentionsLogin(body, login) {
    return new RegExp(`(^|[^\\w@/-])@${login}(?![\\w-])`, "i").test(body);
  }

  // A merged or closed PR needs nothing from you, and neither does discussion after it closed, with
  // two exceptions: a comment that @-mentions you, and a comment from a person on a PR you wrote.
  // Bot comments, like deploy notices, never count. Comments posted before your own latest comment
  // after closing count as seen. Team mentions are not detected, because reading the viewer's teams
  // needs an org permission the token does not have. A review posted after closing with more inline
  // comments than the query returns always needs attention, since the unread ones could mention you.
  function finishedPullNeedsAttention(pull, nodes, login) {
    if (!login) return true;
    const ownPr = pull.author?.login === login;
    const closedAt = Date.parse(pull.closedAt || "") || 0;
    const reviewCutOff = nodes.some(
      (node) =>
        node.__typename === "PullRequestReview" &&
        node.author?.login !== login &&
        nodeTime(node) > closedAt &&
        (node.comments?.totalCount ?? 0) > (node.comments?.nodes?.length ?? 0)
    );
    if (reviewCutOff) return true;
    const comments = discussionComments(nodes).filter((comment) => comment.at > closedAt);
    const repliedAt = Math.max(
      0,
      ...comments.filter((comment) => comment.author?.login === login).map((comment) => comment.at)
    );
    return comments.some(
      (comment) =>
        comment.at > repliedAt &&
        comment.author?.login &&
        comment.author.login !== login &&
        comment.author.__typename !== "Bot" &&
        (ownPr || mentionsLogin(comment.body, login))
    );
  }

  function latestClusterStart(nodes) {
    const times = nodes.map(nodeTime).filter(Boolean);
    return times.length ? Math.max(...times) - LATEST_CLUSTER_MS : 0;
  }

  // The latest burst of activity, plus every commit written since the activity before the burst.
  // A commit is dated when it was written, so an older commit may have been pushed in the burst.
  // sinceMs is the earliest time the burst's push could reach back to. A commit written before that
  // activity but pushed in the burst is still missed. GitHub doesn't record when an ordinary push
  // happened, and judging every commit on the page would keep nearly every base-merge notification.
  function latestCluster(nodes) {
    const start = latestClusterStart(nodes);
    if (!start) return { sinceMs: 0, nodes: [] };
    const sinceMs = Math.max(
      0,
      ...nodes
        .filter((node) => node.__typename !== "PullRequestCommit")
        .map(nodeTime)
        .filter((at) => at && at < start)
    );
    return {
      sinceMs,
      nodes: nodes.filter(
        (node) =>
          nodeTime(node) >= start ||
          (node.__typename === "PullRequestCommit" && nodeTime(node) > sinceMs)
      ),
    };
  }

  // True when the query's page of timeline items may have left out activity after sinceMs. Commit
  // dates are ignored when the page has anything else, because a commit can be dated long before it
  // was pushed.
  function timelineMayBeIncomplete(pull, nodes, sinceMs) {
    if (!pull.timelineItems?.pageInfo?.hasPreviousPage) return false;
    const events = nodes.filter((node) => node.__typename !== "PullRequestCommit");
    const times = (events.length ? events : nodes).map(nodeTime).filter(Boolean);
    return !times.length || Math.min(...times) > sinceMs;
  }

  function filterStatusElement() {
    let el = document.getElementById(FILTER_STATUS_ID);
    if (el) return el;
    el = document.createElement("div");
    el.id = FILTER_STATUS_ID;
    el.style.cssText = "padding:8px 16px;font-size:12px;color:var(--fgColor-muted,#656d76)";
    const host =
      document.querySelector(".js-check-all-container") ||
      document.querySelector(".notifications-list") ||
      document.querySelector('main[role="main"]');
    host?.prepend(el);
    return el;
  }

  function setFilterStatus(text) {
    const el = filterStatusElement();
    if (el.textContent === text) return;
    el.textContent = text;
  }

  function saveTokenAndRefilter() {
    if (!promptForToken(storedToken())) return;
    tokenRejected = false;
    resetInboxFilterState();
    scheduleInboxFilter();
  }

  function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
  }

  // Turns failed PR checks into alert sections, one per kind of failure (see errorKind). A section's
  // signature names its kind and repos, so a dismissed alert returns early when a new repo breaks.
  function checkFailureSections(failures) {
    const byKind = new Map();
    for (const failure of failures) {
      byKind.set(failure.kind, [...(byKind.get(failure.kind) || []), failure]);
    }
    return [...byKind].map(([kind, list]) => {
      const repos = [...new Set(list.map((failure) => `${failure.pr.owner}/${failure.pr.repo}`))].sort();
      return { signature: `checks:${kind}:${repos.join(",")}`, ...checkFailureText(kind, list, repos) };
    });
  }

  function checkFailureText(kind, list, repos) {
    switch (kind) {
      case "token":
        return {
          title: "GitHub rejected your token",
          body: "It may have expired or been revoked. Nothing is filtered until you save a new one.",
          action: "save-token",
        };
      case "sso":
        return {
          title: "Your token isn't authorized for the org",
          body: "On your token settings page, choose Configure SSO and authorize the token for the org.",
          link: TOKEN_SETTINGS_LINK,
        };
      case "permission":
        return {
          title: "Your token is missing a permission",
          body: "It needs Pull requests Read and Contents Read. Nothing is filtered until you add them.",
          link: TOKEN_SETTINGS_LINK,
        };
      case "repo":
        return {
          title: "Your token doesn't cover some repos",
          body: `Notifications from ${repos.join(", ")} stayed in your inbox. Add those repos to your token to filter them.`,
          link: TOKEN_SETTINGS_LINK,
        };
      default: {
        const examples = list.slice(0, 3).map((failure) => `${prKey(failure.pr)}: ${failure.message}`);
        const more = list.length > examples.length ? ` (and ${list.length - examples.length} more)` : "";
        return {
          title: `${plural(list.length, "notification")} couldn't be checked`,
          body: `${examples.join("; ")}${more}. They stayed in your inbox. The browser console has details.`,
        };
      }
    }
  }

  function setAlertSections(source, sections) {
    if (sections.length) alertSections.set(source, sections);
    else alertSections.delete(source);
    renderAlert();
  }

  function activeAlertSections() {
    const sections = [...alertSections.values()].flat();
    if (!sections.length) return [];
    const snoozes = GM_getValue(ALERT_SNOOZE_KEY, {}) || {};
    const now = Date.now();
    return sections.filter((section) => !(snoozes[section.signature] > now));
  }

  function snoozeAlertSections(sections) {
    const now = Date.now();
    const snoozes = Object.fromEntries(
      Object.entries(GM_getValue(ALERT_SNOOZE_KEY, {}) || {}).filter(([, until]) => until > now)
    );
    for (const section of sections) snoozes[section.signature] = now + ALERT_SNOOZE_MS;
    GM_setValue(ALERT_SNOOZE_KEY, snoozes);
    renderAlert();
  }

  function alertButton(label, className, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function alertSectionElement({ title, body, action, link }) {
    const section = document.createElement("div");
    section.className = "tm-inbox-alert-section";
    const heading = document.createElement("strong");
    heading.textContent = title;
    const text = document.createElement("p");
    text.textContent = body;
    section.append(heading, text);
    if (action === "save-token") {
      section.append(alertButton("Save a token", "btn btn-sm btn-primary", saveTokenAndRefilter));
    }
    if (link) {
      const anchor = document.createElement("a");
      anchor.className = "btn btn-sm";
      anchor.href = link.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = link.label;
      section.append(anchor);
    }
    return section;
  }

  // Shows every active problem in one box at the top of the inbox. Rebuilds only when the set of
  // problems changes, because the page's MutationObserver calls this on every DOM change.
  function renderAlert() {
    const sections = activeAlertSections();
    const key = sections.map((section) => section.signature).join("|");
    const existing = document.getElementById(ALERT_ID);
    if (key === renderedAlertKey && Boolean(existing) === Boolean(key)) return;
    renderedAlertKey = key;
    existing?.remove();
    if (!sections.length) return;

    const alert = document.createElement("div");
    alert.id = ALERT_ID;
    alert.setAttribute("role", "alert");
    const heading = document.createElement("div");
    heading.className = "tm-inbox-alert-heading";
    heading.textContent = "Noise-Free Inbox isn't fully working";
    alert.append(heading, ...sections.map(alertSectionElement));
    const footer = document.createElement("div");
    footer.className = "tm-inbox-alert-footer";
    footer.append(alertButton("Dismiss for a day", "btn btn-sm", () => snoozeAlertSections(sections)));
    alert.append(footer);
    document.body.append(alert);
  }

  function showMissingTokenStatus() {
    setAlertSections("checks", []);
    setAlertSections("token", [
      tokenRejected
        ? { signature: "token:rejected", ...checkFailureText("token") }
        : {
            signature: "token:missing",
            title: "Save a GitHub token to start filtering",
            body: "The script is installed but needs a token to read PR history. Until you save one, it doesn't dismiss anything.",
            action: "save-token",
          },
    ]);
    const el = filterStatusElement();
    if (el.querySelector("button")) return;
    el.textContent = "Inbox filter idle: no GitHub token. ";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-link";
    button.textContent = "Save a token";
    button.addEventListener("click", saveTokenAndRefilter);
    el.append(button);
  }

  async function inspectPullNotification(pr, token) {
    const data = await graphql(token, ACTIVITY_QUERY, {
      owner: pr.owner,
      name: pr.repo,
      number: pr.number,
    });
    const pull = data.repository?.pullRequest;
    if (!pull) return { noise: false, detail: "missing-pr" };

    const login = data.viewer?.login;
    const nodes = (pull.timelineItems?.nodes || []).filter(Boolean);
    if (pull.state && pull.state !== "OPEN") {
      const closedAt = Date.parse(pull.closedAt || "") || 0;
      if (timelineMayBeIncomplete(pull, nodes, closedAt)) return { noise: false, detail: "timeline-truncated" };
      return {
        noise: !finishedPullNeedsAttention(pull, nodes, login),
        detail: pull.state.toLowerCase(),
      };
    }
    const latestReview = (pull.reviews?.nodes || [])
      .filter((review) => review.author?.login === login && review.state && review.state !== "PENDING")
      .reduce(
        (latest, review) =>
          (Date.parse(review.submittedAt) || 0) > (Date.parse(latest?.submittedAt) || 0) ? review : latest,
        null
      );
    const latestReviewAt = Date.parse(latestReview?.submittedAt) || 0;
    const cluster = latestReviewAt ? null : latestCluster(nodes);
    if (timelineMayBeIncomplete(pull, nodes, latestReviewAt || cluster.sinceMs)) {
      return { noise: false, detail: "timeline-truncated" };
    }

    const window = latestReviewAt ? meaningfulNodesSince(nodes, latestReviewAt) : cluster.nodes;
    const noise = await isBranchUpdateOnly(pr, token, window, {
      login,
      ownReview: Boolean(latestReviewAt),
      ownPr: Boolean(login) && pull.author?.login === login,
      reviewedOid: latestReviewAt ? latestReview.commit?.oid : null,
      baseRefName: pull.baseRefName,
      headRefName: pull.headRefName,
      headRefOid: pull.headRefOid,
    });
    return {
      noise,
      detail: latestReviewAt ? "after-own-review" : "latest-cluster",
      types: window.map((node) => node.__typename),
      commits: window
        .filter((node) => node.__typename === "PullRequestCommit")
        .map((node) => node.commit?.messageHeadline),
    };
  }

  function notificationRowHost(row) {
    return (
      row.querySelector(":scope > .d-flex > .d-flex.flex-md-row-reverse") ||
      row.querySelector(".AvatarStack")?.closest(".d-flex.flex-row")
    );
  }

  function showRowSpinner(row) {
    if (!row || row.querySelector(`.${ROW_SPINNER_CLASS}`)) return;
    const host = notificationRowHost(row);
    if (!host) return;
    const spinner = document.createElement("span");
    spinner.className = ROW_SPINNER_CLASS;
    spinner.setAttribute("aria-label", "Checking whether this notification needs you");
    spinner.title = "Checking…";
    host.append(spinner);
  }

  function clearRowSpinner(row) {
    row?.querySelector(`.${ROW_SPINNER_CLASS}`)?.remove();
  }

  function notificationPrRows() {
    return [...document.querySelectorAll("li.notifications-list-item")]
      .map((row) => {
        if (row.hidden || row.getAttribute(FILTERED_ATTR)) return null;
        const link = row.querySelector("a.notification-list-item-link");
        const pr = parsePrFromHref(link?.getAttribute("href"));
        if (!pr) return null;
        return { row, pr, key: prKey(pr) };
      })
      .filter(Boolean);
  }

  // Resolves false when GitHub didn't mark the row done. The row is shown again so a notification
  // never disappears from view while still being in the inbox. Its PR counts as kept, so the filter
  // doesn't retry the Done request on every pass. Saving a token or reloading the page tries again.
  async function dismissInboxRow({ row, key }) {
    if (!row || row.getAttribute(FILTERED_ATTR)) return true;
    row.setAttribute(FILTERED_ATTR, "1");
    row.hidden = true;
    if (await markNotificationDone(row)) return true;
    row.removeAttribute(FILTERED_ATTR);
    row.hidden = false;
    clearRowSpinner(row);
    keptKeys.add(key);
    return false;
  }

  async function filterInboxBaseBranchUpdates() {
    if (filterInFlight || !onNotificationsPage()) return;
    const token = storedToken();
    if (!token) {
      console.warn(LOG, "inbox filter idle: no GitHub token. Use the Tampermonkey menu to save one.");
      showMissingTokenStatus();
      return;
    }
    filterInFlight = true;
    const generation = filterGeneration;
    const superseded = () => generation !== filterGeneration;
    if (!filterRan) setFilterStatus("Inbox filter: checking…");

    try {
      const rows = notificationPrRows();
      const visibleKeys = new Set(rows.map((item) => item.key));
      for (const key of visibleKeys) {
        if (!previousVisibleKeys.has(key)) keptKeys.delete(key);
      }
      previousVisibleKeys = visibleKeys;
      const candidates = [];
      const seen = new Set();

      for (const item of rows) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        candidates.push(item);
      }

      let kept = 0;
      let checked = 0;
      let fatal = false;
      const failures = [];
      const archives = [];
      for (const item of candidates) {
        if (!keptKeys.has(item.key)) showRowSpinner(item.row);
      }
      for (const item of candidates) {
        if (keptKeys.has(item.key)) {
          clearRowSpinner(item.row);
          kept += 1;
          continue;
        }
        if (fatal) {
          keptKeys.add(item.key);
          clearRowSpinner(item.row);
          kept += 1;
          continue;
        }

        checked += 1;
        try {
          const result = await inspectPullNotification(item.pr, token);
          if (superseded()) return;
          console.info(LOG, item.key, result);
          if (!result.noise) {
            keptKeys.add(item.key);
            clearRowSpinner(item.row);
            kept += 1;
            continue;
          }
          archives.push(dismissInboxRow(item));
        } catch (error) {
          if (superseded()) return;
          console.warn(LOG, "inbox filter failed", item.key, error);
          const kind = error?.kind || "other";
          failures.push({ pr: item.pr, kind, message: shortError(error) });
          if (kind === "token") tokenRejected = true;
          fatal = FATAL_ERROR_KINDS.has(kind);
          keptKeys.add(item.key);
          clearRowSpinner(item.row);
          kept += 1;
        }
      }

      const archiveFailures = (await Promise.all(archives)).filter((ok) => !ok).length;
      if (superseded()) return;
      const dismissed = archives.length - archiveFailures;
      kept += archiveFailures;
      const summary = `Inbox filter: dismissed ${dismissed}, kept ${kept}`;
      console.info(LOG, summary, { failures: failures.length, archiveFailures });
      setFilterStatus(summary);
      setAlertSections("token", []);
      if (checked) setAlertSections("checks", checkFailureSections(failures));
      if (archives.length) {
        setAlertSections(
          "archive",
          archiveFailures
            ? [
                {
                  signature: "archive",
                  title: `${plural(archiveFailures, "notification")} couldn't be marked done`,
                  body: "They're back in your list. If this keeps happening, GitHub may have changed its inbox page.",
                  link: REPORT_LINK,
                },
              ]
            : []
        );
      }
      filterRan = true;
    } catch (error) {
      if (superseded()) return;
      console.warn(LOG, "inbox filter skipped", error);
      setFilterStatus(`Inbox filter error: ${shortError(error)}`);
      setAlertSections("checks", [
        {
          signature: "checks:stopped",
          title: "The inbox filter stopped",
          body: `${shortError(error)}. Nothing else on this page was dismissed. The browser console has details.`,
          link: REPORT_LINK,
        },
      ]);
    } finally {
      if (!superseded()) filterInFlight = false;
    }
  }

  function hasUncheckedInboxRows() {
    return notificationPrRows().some(
      (item) => !previousVisibleKeys.has(item.key) || !keptKeys.has(item.key)
    );
  }

  function resetInboxFilterState() {
    filterGeneration += 1;
    filterRan = false;
    filterQueued = false;
    filterInFlight = false;
    keptKeys.clear();
    previousVisibleKeys = new Set();
    if (!alertSections.size) return;
    alertSections.clear();
    renderAlert();
  }

  function scheduleInboxFilter() {
    if (!onNotificationsPage()) return;
    if (filterQueued || filterInFlight) return;
    if (filterRan && !hasUncheckedInboxRows()) return;
    filterQueued = true;
    setTimeout(() => {
      filterQueued = false;
      filterInboxBaseBranchUpdates();
    }, 300);
  }

  function mount() {
    if (!onNotificationsPage()) {
      resetInboxFilterState();
      return;
    }
    if (alertSections.size) renderAlert();
    scheduleInboxFilter();
  }

  function scheduleMount() {
    if (mountQueued) return;
    mountQueued = true;
    requestAnimationFrame(() => {
      mountQueued = false;
      mount();
    });
  }

  GM_registerMenuCommand("Set GitHub token", saveTokenAndRefilter);

  const observer = new MutationObserver(scheduleMount);
  observer.observe(document.documentElement, { childList: true, subtree: true });

  document.addEventListener("turbo:load", scheduleMount);
  document.addEventListener("turbo:render", scheduleMount);
  document.addEventListener("pjax:end", scheduleMount);
  document.addEventListener("soft-nav:end", scheduleMount);
  console.info(LOG, `${GM_info.script.version} loaded`, {
    inbox: onNotificationsPage(),
    token: Boolean(storedToken()),
  });
  scheduleMount();
})();
