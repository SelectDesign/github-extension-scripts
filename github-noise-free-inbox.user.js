// ==UserScript==
// @name         GitHub Noise-Free Inbox
// @namespace    https://github.com/SelectDesign/github-extension-scripts
// @version      1.3.1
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
//   A PR merged while your review was still requested also stays, since you never saw it.
// - Code is compared with the commit you last reviewed. When you have not reviewed the PR, it is
//   compared with the head before the first force push in the newest burst, if there was one.
// - Rebases are ignored: the PR's own diff is identical before and after. In a stack, where the base
//   branch is another PR's branch and was rebased too, the diff before is taken against the base
//   branch as it was back then, since the old commit doesn't sit on the rewritten base.
// - Merges of another branch into the PR branch ("Merge branch 'main' into …") are ignored.
// - Neither of those two dismisses an open PR whose author is still waiting on your review (you're a
//   requested reviewer by name). The notification is the review request, and a rebase doesn't answer it.
// - Commits from sub-PRs merged into this PR's head branch are ignored when you approved the sub-PR
//   and nothing but branch merges landed on it after your approval.
// - Approvals by others with no comment are ignored on PRs you reviewed but did not author. On your
//   own PRs they stay, because you want to know when you can merge.
// - Labels, mentions, review requests, and similar bookkeeping events are ignored.
// Anything else keeps the notification. So does a PR with more activity in the window than one
// query returns (the last 40 timeline items). A status line above the list reports what was dismissed.
// Clicking it opens a log of each decision from the last two weeks, with the reasoning behind it.
// Problems that stop the script from working (no token, a rejected token, PR checks that failed,
// Done requests GitHub refused) show in an alert box over the inbox. The user can dismiss each
// problem for a day.
// The token only reads PR history and diffs, so a read-only fine-grained token is enough. Rows are
// marked done through GitHub's own inbox form with the browser session, not the token, because
// GitHub's notifications API rejects fine-grained tokens. Only rows on the current page are checked.
// The script loads on every github.com page because GitHub moves between pages without a full
// reload, and Tampermonkey only injects on a real page load. mount checks for /notifications, and
// stays off in the Done view, whose rows are already done.
(function () {
  "use strict";

  const TOKEN_KEY = "githubToken";
  // Neither GM_xmlhttpRequest nor fetch times out on its own. Checks run one at a time, and a pass
  // waits for its Done requests, so a request that never returns would stall every check after it
  // with no alert.
  const REQUEST_TIMEOUT_MS = 30 * 1000;
  const FILTERED_ATTR = "data-tm-base-update";
  const FILTER_STATUS_ID = "tm-inbox-filter-status";
  const ROW_SPINNER_CLASS = "tm-inbox-filter-spinner";
  const ALERT_ID = "tm-inbox-alert";
  // Alert signatures the user dismissed, mapped to the time (epoch ms) each may show again.
  const ALERT_SNOOZE_KEY = "alertSnoozes";
  const ALERT_SNOOZE_MS = 24 * 60 * 60 * 1000;
  // Every PR check the filter made, kept so the user can see later why a notification left the
  // inbox. A dismissed row is gone by the time anyone wonders about it, so the log outlives the page.
  const DECISION_LOG_KEY = "decisionLog";
  const DECISION_LOG_LIMIT = 300;
  const DECISION_LOG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
  const DECISION_DIALOG_ID = "tm-inbox-decisions";
  // Timing for recent filter passes, keyed by the pass's start time (the decision log's run), so the
  // log can show where a slow pass spent its time: GitHub requests or writing the log itself.
  const PASS_STATS_KEY = "passStats";
  const PASS_STATS_LIMIT = 50;
  // PRs the filter kept, mapped to the notification's updated time when it checked them. GitHub
  // bumps that time on any activity the viewer is notified about, including the viewer's own review,
  // so a row showing the same time has nothing new and is kept without asking GitHub again. Only
  // kept rows are remembered, so a stale entry can keep a row too long but never dismiss one.
  // Entries expire, and a new script version ignores them, so a rule change re-judges every row.
  const KEPT_CACHE_KEY = "keptChecks";
  const KEPT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  // Labels for each decision outcome. "done-failed": the filter would dismiss it, but GitHub refused
  // the Done request, so it stayed. "not-checked": skipped after an error that fails every check.
  const OUTCOMES = {
    dismissed: { label: "Dismissed", className: "Label--done" },
    kept: { label: "Kept", className: "Label--success" },
    "done-failed": { label: "Done failed", className: "Label--danger" },
    error: { label: "Check failed", className: "Label--danger" },
    "not-checked": { label: "Not checked", className: "Label--attention" },
  };
  // Why GitHub notified the user, as printed on the inbox row. Recorded in the decision log, since a
  // pending review request is the main thing a wrong dismissal hides.
  const INBOX_REASONS = [
    "review requested",
    "team mention",
    "mention",
    "author",
    "assign",
    "comment",
    "state change",
    "ci activity",
    "subscribed",
  ];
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
          baseRefOid
          headRefName
          headRefOid
          baseForcePushes: timelineItems(last: 20, itemTypes: [BASE_REF_FORCE_PUSHED_EVENT]) {
            nodes {
              __typename
              ... on BaseRefForcePushedEvent {
                createdAt
                beforeCommit { oid }
                afterCommit { oid }
              }
            }
          }
          reviews(last: 50) {
            nodes {
              state
              submittedAt
              author { login }
              commit { oid }
            }
          }
          reviewRequests(first: 30) {
            nodes { requestedReviewer { __typename ... on User { login } } }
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
              ... on IssueComment { createdAt lastEditedAt body author { __typename login } }
              ... on PullRequestReview {
                createdAt
                submittedAt
                lastEditedAt
                state
                body
                author { __typename login }
                comments(first: 30) {
                  totalCount
                  nodes { createdAt publishedAt lastEditedAt body author { __typename login } }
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
    #${DECISION_DIALOG_ID} {
      width: min(900px, calc(100vw - 32px));
      max-height: 85vh;
      padding: 16px;
      font-size: 14px;
      color: var(--fgColor-default, #1f2328);
      background: var(--bgColor-default, #ffffff);
      border: 1px solid var(--borderColor-default, #d0d7de);
      border-radius: 8px;
      box-shadow: var(--shadow-floating-large, 0 8px 24px rgba(140, 149, 159, 0.4));
    }
    #${DECISION_DIALOG_ID}[open] {
      display: flex;
      flex-direction: column;
    }
    #${DECISION_DIALOG_ID}::backdrop {
      background: rgba(31, 35, 40, 0.5);
    }
    #${DECISION_DIALOG_ID} h2 {
      margin: 0 0 4px;
      font-size: 18px;
    }
    #${DECISION_DIALOG_ID} .tm-log-intro {
      margin: 0 0 12px;
      color: var(--fgColor-muted, #656d76);
    }
    #${DECISION_DIALOG_ID} .tm-log-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--borderColor-muted, #d8dee4);
    }
    #${DECISION_DIALOG_ID} .tm-log-controls input {
      flex: 1 1 220px;
    }
    #${DECISION_DIALOG_ID} .tm-log-list {
      overflow-y: auto;
      min-height: 0;
    }
    #${DECISION_DIALOG_ID} .tm-log-run {
      margin: 16px 0 4px;
      font-size: 13px;
      color: var(--fgColor-muted, #656d76);
    }
    #${DECISION_DIALOG_ID} .tm-log-entry {
      padding: 8px 0;
      border-bottom: 1px solid var(--borderColor-muted, #d8dee4);
    }
    #${DECISION_DIALOG_ID} .tm-log-entry-head {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    #${DECISION_DIALOG_ID} .tm-log-entry-title {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #${DECISION_DIALOG_ID} .tm-log-entry-summary {
      margin-top: 4px;
    }
    #${DECISION_DIALOG_ID} .tm-log-entry-meta {
      font-size: 12px;
      color: var(--fgColor-muted, #656d76);
    }
    #${DECISION_DIALOG_ID} details ol {
      margin: 4px 0 8px 20px;
    }
    #${DECISION_DIALOG_ID} details pre,
    #${DECISION_DIALOG_ID} .tm-log-copy-fallback {
      width: 100%;
      max-height: 240px;
      overflow: auto;
      padding: 8px;
      font-size: 12px;
      background: var(--bgColor-muted, #f6f8fa);
      border-radius: 6px;
    }
  `);

  let mountQueued = false;
  let filterQueued = false;
  let filterInFlight = false;
  // Bumped by resetInboxFilterState. A pass that started under an older generation was superseded
  // (by a new token or by leaving the inbox) and stops without touching shared state.
  let filterGeneration = 0;
  let filterRan = false;
  // PRs checked and kept while their row stays on the page, mapped to the row's updated time when it
  // was kept. GitHub can re-render the list without leaving the inbox, so a row whose time changed
  // has new activity and is checked again. Dismissed PRs are not remembered, so a notification that
  // comes back with new activity is checked again instead of dismissed unseen.
  const keptRows = new Map();
  let previousVisibleKeys = new Set();
  // PRs whose check failed, mapped to { pr, kind, message }, and PRs whose Done request GitHub
  // refused. Those rows are kept and not checked again, so their alerts last until the row leaves
  // the page or a later check of it succeeds, not just until the next pass.
  const checkFailures = new Map();
  const archiveFailureKeys = new Set();
  // Alert sections by source: "token" (none saved), "checks" (PR checks that failed), and "archive"
  // (Done requests GitHub refused). Each source replaces its own sections after every run.
  const alertSections = new Map();
  let renderedAlertKey = "";
  let tokenRejected = false;
  // GitHub API requests made since the script loaded. Checks run one at a time, so the difference
  // across one check is that check's request count.
  let apiRequestCount = 0;

  function onNotificationsPage() {
    return location.pathname === "/notifications" || location.pathname.startsWith("/notifications/");
  }

  // The Done view (an is:done search) lists notifications already marked done. There is nothing to
  // dismiss there, and logging those rows as dismissed would make the decision log misleading.
  function onDoneView() {
    const query = new URLSearchParams(location.search).get("query") || "";
    return /(^|\s)is:done(\s|$)/i.test(query);
  }

  function filterAppliesHere() {
    return onNotificationsPage() && !onDoneView();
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
    apiRequestCount += 1;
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
        timeout: REQUEST_TIMEOUT_MS,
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

  function isoTime(ms) {
    return ms ? new Date(ms).toISOString() : "undated";
  }

  function shortOid(oid) {
    return oid ? String(oid).slice(0, 7) : "unknown";
  }

  function commitHeadline(commit) {
    return String(commit?.messageHeadline || commit?.message || "").split("\n")[0].trim();
  }

  function commitList(commits) {
    return commits.map((commit) => `${shortOid(commit?.oid)} "${commitHeadline(commit)}"`).join(", ");
  }

  // One line per timeline item for the decision log, with enough detail to rebuild the decision.
  function describeNode(node) {
    const at = isoTime(nodeTime(node));
    const by = node?.author?.login ? ` by ${node.author.login}` : "";
    switch (node?.__typename) {
      case "PullRequestCommit": {
        const parents = node.commit?.parents?.totalCount;
        const merge = parents >= 2 ? ", merge commit" : "";
        return `commit ${shortOid(node.commit?.oid)} "${commitHeadline(node.commit)}" (${at}${merge})`;
      }
      case "HeadRefForcePushedEvent":
        return `force push ${shortOid(node.beforeCommit?.oid)} -> ${shortOid(node.afterCommit?.oid)} (${at})`;
      case "BaseRefForcePushedEvent":
        return `base branch force push ${shortOid(node.beforeCommit?.oid)} -> ${shortOid(node.afterCommit?.oid)} (${at})`;
      case "PullRequestReview": {
        const summary = String(node.body || "").trim() ? ", with a summary" : "";
        const inline = node.comments?.totalCount ? `, ${plural(node.comments.totalCount, "inline comment")}` : "";
        return `${String(node.state || "").toLowerCase()} review${by}${summary}${inline} (${at})`;
      }
      case "IssueComment":
        return `comment${by} (${at})`;
      default:
        return `${node?.__typename || "unknown item"}${by} (${at})`;
    }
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

  // True when the viewer is still asked to review, by name. GitHub drops the request once the viewer
  // submits a review, so a pending one means the author is waiting on them. A request sent to one of
  // the viewer's teams isn't seen, because reading team membership needs an org permission.
  function viewerReviewRequested(pull, login) {
    if (!login) return false;
    return (pull.reviewRequests?.nodes || []).some((node) => node?.requestedReviewer?.login === login);
  }

  // Verdict for activity that left the PR's own code as it was: a rebase, or merges from another
  // branch. That's noise, unless the viewer still owes a review. Then the notification is the review
  // request itself, and a rebase doesn't answer it.
  function unchangedCodeVerdict(context, reason) {
    if (context.reviewPending) {
      context.steps?.push(`Kept: ${reason}, but your review is still requested.`);
      return false;
    }
    context.steps?.push(`Dismissible: ${reason}.`);
    return true;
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
  // and it is left out, so its commit counts as not covered. Returns { number, pull } pairs.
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
    return numbers
      .map((number, index) => ({ number, pull: data.repository?.[`p${index}`] }))
      .filter((entry) => entry.pull);
  }

  // Returns the oids of commits that came from sub-PRs merged into this PR's head branch after the
  // viewer approved them. Those commits do not change the viewer's assessment of this PR.
  async function commitsFromApprovedChildPulls(pr, token, commits, context) {
    const { login, headRefName } = context;
    const note = (text) => context.steps?.push(text);
    const covered = new Set();
    if (!login || !headRefName) {
      note("Sub-PR check skipped: the viewer or the PR's head branch is unknown.");
      return covered;
    }
    const numbers = [
      ...new Set(
        commits.map(referencedPullNumber).filter((number) => number && number !== pr.number)
      ),
    ];
    if (!numbers.length) {
      note("None of those commits name a sub-PR in their title, like \"(#123)\" or \"Merge pull request #123\".");
      return covered;
    }
    if (numbers.length > MAX_CHILD_PULLS) {
      note(`Those commits name ${numbers.length} PRs, more than the ${MAX_CHILD_PULLS} the sub-PR check reads.`);
      return covered;
    }

    const pulls = await loadChildPulls(pr, token, numbers);
    const found = new Set(pulls.map((entry) => entry.number));
    for (const number of numbers.filter((number) => !found.has(number))) {
      note(`#${number}: not a pull request, so its commits count as new.`);
    }
    for (const { number, pull } of pulls) {
      if (!pull.merged) {
        note(`#${number}: not merged, so its commits count as new.`);
        continue;
      }
      if (pull.baseRefName !== headRefName) {
        note(`#${number}: merged into ${pull.baseRefName}, not this PR's branch ${headRefName}.`);
        continue;
      }
      if (!viewerApprovedFinalHead(pull, login)) {
        note(`#${number}: your latest review isn't an approval of its final head, so its commits count as new.`);
        continue;
      }
      note(`#${number}: you approved its final head, so its commits count as reviewed.`);
      if (pull.mergeCommit?.oid) covered.add(pull.mergeCommit.oid);
      for (const node of pull.commits?.nodes || []) {
        if (node.commit?.oid) covered.add(node.commit.oid);
      }
    }
    return covered;
  }

  // What the PR changed in one file, so a rebase onto upstream edits elsewhere in the same file still
  // compares equal. The file's sha would not: it hashes the whole file. Line numbers are dropped from
  // the patch's "@@ -10,3 +10,4 @@ def foo" hunk headers, because they shift when upstream adds or
  // removes lines above. The enclosing function name after them stays, so an edit moved between two
  // identical sections under different functions still counts as different. Context lines stay too,
  // so an upstream edit right next to the PR's change counts as different. GitHub leaves out the
  // patch for binary and very large files, and those fall back to the file's sha.
  function fileChange(file) {
    if (typeof file.patch !== "string") return `sha:${file.sha}`;
    const hunks = file.patch
      .split("\n")
      .map((line) => line.replace(/^@@ -[\d,]+ \+[\d,]+ @@/, "@@"))
      .join("\n");
    return `patch:${JSON.stringify(hunks)}`;
  }

  // The PR's own changes as of `head`: the diff from where `head` branched off the base branch, and
  // the commits on `head` that the base branch doesn't have. Changes the base branch brought in
  // through a merge or rebase are left out. filesComplete and commitsComplete are false when GitHub
  // truncated that list, so two different diffs could look the same.
  // changes maps each file name to what the PR did to it, so two diffs can name the files that differ.
  async function pullDiffAt(pr, token, base, head) {
    const payload = await apiOk(
      "GET",
      `/repos/${pr.owner}/${pr.repo}/compare/${base}...${head}`,
      token
    );
    const changes = new Map(
      (payload.files || []).map((file) => [
        file.filename,
        [file.status, file.previous_filename || "", file.filename, fileChange(file), file.additions, file.deletions].join(":"),
      ])
    );
    const files = [...changes.values()].sort();
    const commits = (payload.commits || []).map((entry) => ({
      oid: entry.sha,
      message: entry.commit?.message,
      parents: { totalCount: entry.parents?.length ?? 0 },
    }));
    return {
      fingerprint: `${payload.ahead_by ?? files.length}:${files.join("|")}`,
      changes,
      fileCount: files.length,
      filesComplete: files.length < COMPARE_FILE_LIMIT,
      commits,
      commitsComplete: commits.length >= (payload.total_commits ?? commits.length),
      // True when `base` is an ancestor of `head`, so `head` was built on top of it.
      baseIsAncestor: payload.behind_by === 0,
    };
  }

  function isSameDiff(before, after) {
    return before.filesComplete && after.filesComplete && before.fingerprint === after.fingerprint;
  }

  function filesThatDiffer(before, after) {
    const names = new Set([...before.changes.keys(), ...after.changes.keys()]);
    return [...names].filter((name) => before.changes.get(name) !== after.changes.get(name)).sort();
  }

  function fileList(names, limit = 5) {
    if (!names.length) return "no file (only the commit count differs)";
    const shown = names.slice(0, limit).join(", ");
    return names.length > limit ? `${shown}, and ${names.length - limit} more` : shown;
  }

  function diffVerdict(before, after) {
    if (isSameDiff(before, after)) return "identical";
    const truncated = before.filesComplete && after.filesComplete ? "" : ", but GitHub truncated a file list";
    return `different in ${plural(filesThatDiffer(before, after).length, "file")}${truncated}`;
  }

  // Where the base branch stood when the reference commit was the PR's head, for a PR stacked on
  // another PR's branch. Rebasing the stack rewrites the base branch, so the reference no longer
  // branches off its current tip. Compared with the current tip, the reference's diff would also
  // carry the lower PR's whole diff. GitHub records each base force push with the tips before and
  // after it. The anchor is when a force push made the reference the head. When GitHub didn't
  // record that push, the anchor is context.referenceAt: your review, or the force push that
  // replaced the reference. The candidates, most likely first:
  // - the tip right after the last base force push at or before the anchor,
  // - the tip right before the first base force push after the anchor,
  // - when the reference's own push wasn't recorded, the tip right before that last earlier push. A
  //   stack is often pushed bottom branch first, so the base can be rewritten seconds before the
  //   push that replaced the reference.
  // Returns none when the reference's push is known and the base wasn't force pushed after it.
  function earlierBaseTips(context, referenceOid) {
    const { baseForcePushes = [], headForcePushes = [], referenceAt = 0, baseRefOid } = context;
    const becameHeadAt = Math.max(
      0,
      ...headForcePushes.filter((node) => node.afterCommit?.oid === referenceOid).map(nodeTime)
    );
    const anchor = becameHeadAt || referenceAt;
    if (!anchor) return [];
    const earlier = baseForcePushes.filter((node) => nodeTime(node) <= anchor);
    const later = baseForcePushes.filter((node) => nodeTime(node) > anchor);
    if (becameHeadAt && !later.length) return [];
    const lastEarlier = earlier[earlier.length - 1];
    const tips = [
      lastEarlier?.afterCommit?.oid,
      later[0]?.beforeCommit?.oid,
      becameHeadAt ? null : lastEarlier?.beforeCommit?.oid,
    ];
    return [...new Set(tips.filter((oid) => oid && oid !== baseRefOid))];
  }

  // True when the PR's code at its current head needs nothing new from someone who saw it at
  // `referenceOid`. Either the PR's diff is unchanged (a rebase), or the head descends from the
  // reference and every commit added since is a merge from another branch or comes from a sub-PR the
  // viewer approved. Commits are judged by ancestry, not dates, because a commit's date is when it
  // was written, which can be before the reference even when it was pushed after.
  async function codeUnchangedSince(pr, token, referenceOid, context) {
    const { baseRefName, headRefOid } = context;
    const note = (text) => context.steps?.push(text);
    if (!referenceOid || !headRefOid || !baseRefName) {
      note("Kept: the reference commit, head commit, or base branch is unknown, so the code can't be compared.");
      return false;
    }
    if (referenceOid === headRefOid) {
      return unchangedCodeVerdict(
        context,
        `the head is still ${shortOid(headRefOid)}, the reference commit, so the code hasn't changed`
      );
    }
    const [before, after] = await Promise.all([
      pullDiffAt(pr, token, baseRefName, referenceOid),
      pullDiffAt(pr, token, baseRefName, headRefOid),
    ]);
    note(
      `Compared the PR's own diff against ${baseRefName} at ${shortOid(referenceOid)} (${plural(before.fileCount, "file")}) ` +
        `and at head ${shortOid(headRefOid)} (${plural(after.fileCount, "file")}): ${diffVerdict(before, after)}.`
    );
    // The reference's diff that comes closest to the head's, possibly against an earlier base tip.
    // It decides only whether the diff changed and which files changed. The commit checks below use
    // `before`, because `after.commits` is also relative to the current base.
    let closest = before;
    if (!isSameDiff(closest, after)) {
      for (const tip of earlierBaseTips(context, referenceOid)) {
        const candidate = await pullDiffAt(pr, token, tip, referenceOid);
        note(
          `${baseRefName} was force pushed after ${shortOid(referenceOid)}, so its diff was compared again against ` +
            `${baseRefName}'s earlier tip ${shortOid(tip)} (${plural(candidate.fileCount, "file")}): ${diffVerdict(candidate, after)}.`
        );
        const closer = filesThatDiffer(candidate, after).length < filesThatDiffer(closest, after).length;
        if (closer || isSameDiff(candidate, after)) closest = candidate;
        if (isSameDiff(closest, after)) break;
        // The reference was built on this tip. An older tip forks below it, so its diff would also
        // carry lower-PR changes and could match a head that newly brings those changes in.
        if (candidate.baseIsAncestor) break;
      }
    }
    if (isSameDiff(closest, after)) {
      return unchangedCodeVerdict(context, "the diff is unchanged, so the new head is a rebase");
    }
    if (!before.commitsComplete || !after.commitsComplete) {
      note("Kept: GitHub truncated a commit list, so the new commits can't be checked one by one.");
      return false;
    }
    if (!after.commits.some((commit) => commit.oid === referenceOid)) {
      note(
        `Kept: the head doesn't descend from ${shortOid(referenceOid)}, so history was rewritten, ` +
          `and the PR's diff changed in ${fileList(filesThatDiffer(closest, after))}.`
      );
      return false;
    }

    const seen = new Set(before.commits.map((commit) => commit.oid));
    const changes = after.commits.filter(
      (commit) => !seen.has(commit.oid) && !isMergeFromOtherBranchCommit(commit)
    );
    if (!changes.length) {
      return unchangedCodeVerdict(
        context,
        `every commit added since ${shortOid(referenceOid)} is a merge from another branch`
      );
    }
    note(`Commits added since ${shortOid(referenceOid)}, not counting merges from another branch: ${commitList(changes)}.`);
    const covered = await commitsFromApprovedChildPulls(pr, token, changes, context);
    return allCovered(changes, covered, note);
  }

  // Notes the verdict on commits checked against approved sub-PRs.
  function allCovered(commits, covered, note) {
    const uncovered = commits.filter((commit) => !covered.has(commit?.oid));
    if (uncovered.length) {
      note(`Kept: these commits aren't from a sub-PR you approved: ${commitList(uncovered)}.`);
      return false;
    }
    note("Dismissible: every new commit came from a sub-PR you approved.");
    return true;
  }

  // When someone else last edited this comment or review to text that @-mentions the viewer, or 0.
  // GitHub notifies the viewer about an edit that newly mentions them, and about no other edit.
  function editedMentionAt(node, login) {
    if (!login) return 0;
    const parts = [node, ...(node?.__typename === "PullRequestReview" ? node.comments?.nodes || [] : [])];
    const times = parts
      .filter(
        (part) =>
          part?.lastEditedAt &&
          part.author?.login &&
          part.author.login !== login &&
          mentionsLogin(String(part.body || ""), login)
      )
      .map((part) => Date.parse(part.lastEditedAt) || 0);
    return Math.max(0, ...times);
  }

  // When this item last did something the viewer is notified about: when it was posted, or a later
  // edit that @-mentions them. An older comment edited to mention the viewer counts as new activity.
  function activityTime(node, login) {
    return Math.max(nodeTime(node), editedMentionAt(node, login));
  }

  function meaningfulNodesSince(nodes, sinceMs, login) {
    return nodes.filter((node) => activityTime(node, login) > sinceMs);
  }

  // Code activity is judged against a reference commit when there is one: the commit the viewer
  // reviewed, or else the head before the first force push in the window. Without either, each
  // commit in the window must be a merge from another branch or come from an approved sub-PR.
  async function isBranchUpdateOnly(pr, token, nodes, context = {}) {
    const { login, ownReview, ownPr, reviewedOid } = context;
    const note = (text) => context.steps?.push(text);
    if (!nodes.length && reviewedOid) {
      note(`Nothing happened after your review, so the code is compared with ${shortOid(reviewedOid)}, the commit you reviewed.`);
      return codeUnchangedSince(pr, token, reviewedOid, { ...context, referenceAt: context.reviewedAt });
    }
    if (!nodes.length) {
      note("Kept: there is no activity in the window to judge.");
      return false;
    }
    const commits = [];
    let firstPush = null;
    for (const node of nodes) {
      if (node.__typename === "ClosedEvent") continue;
      if (ownReview && !ownPr && isOtherApprovalNode(node, login)) {
        note(`Ignored a bare approval by ${node.author.login}, since you reviewed this PR and didn't write it.`);
        continue;
      }
      if (isForcePushNode(node)) {
        if (!firstPush) firstPush = node;
        continue;
      }
      if (node.__typename === "PullRequestCommit") {
        if (!isNoiseCommitNode(node)) commits.push(node.commit);
        continue;
      }
      note(`Kept: ${describeNode(node)} needs your attention.`);
      return false;
    }
    const referenceOid = reviewedOid || firstPush?.beforeCommit?.oid;
    if (referenceOid) {
      note(
        reviewedOid
          ? `The window has only commits, force pushes, and ignored events, so the code is compared with ${shortOid(reviewedOid)}, the commit you reviewed.`
          : `The window has only commits, force pushes, and ignored events, so the code is compared with ${shortOid(referenceOid)}, the head before the first force push in the window.`
      );
      const referenceAt = reviewedOid ? context.reviewedAt : nodeTime(firstPush);
      return codeUnchangedSince(pr, token, referenceOid, { ...context, referenceAt });
    }
    if (firstPush) {
      note("Kept: GitHub didn't record the head before the force push, so the code can't be compared.");
      return false;
    }
    if (!commits.length) {
      return unchangedCodeVerdict(context, "the window has only merges from another branch and ignored events");
    }
    note(`Commits in the window, not counting merges from another branch: ${commitList(commits)}.`);
    const covered = await commitsFromApprovedChildPulls(pr, token, commits, context);
    return allCovered(commits, covered, note);
  }

  // Conversation comments, review summaries, and inline review comments, in one list. at is when the
  // comment was posted. latestAt is when it was last posted or edited: GitHub notifies someone an
  // edit newly @-mentions, so an edit can be the activity the notification is about.
  function discussionComments(nodes) {
    const comments = [];
    const add = (comment) => {
      const at = nodeTime(comment);
      const latestAt = Math.max(at, Date.parse(comment.lastEditedAt || "") || 0);
      if (at) comments.push({ at, latestAt, body: String(comment.body || ""), author: comment.author });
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
  // Bot comments, like deploy notices, never count. A comment edited after closing counts from its
  // edit, since the edit may be what added the mention. Comments posted or edited before your own
  // latest comment after closing count as seen. Team mentions are not detected, because reading the viewer's teams
  // needs an org permission the token does not have. A review posted after closing with more inline
  // comments than the query returns always needs attention, since the unread ones could mention you.
  // A merged PR that still requests your review is kept too. The author merged after someone else
  // approved, before you got to it, and you may still want to read what landed. A closed, unmerged
  // PR is dismissed even then, since nothing landed to read.
  function finishedPullNeedsAttention(pull, nodes, login, steps = []) {
    const state = String(pull.state || "").toLowerCase();
    if (!login) {
      steps.push("Kept: GitHub didn't say who you are, so mentions can't be checked.");
      return true;
    }
    if (pull.state === "MERGED" && viewerReviewRequested(pull, login)) {
      steps.push("Kept: the PR was merged while your review was still requested, so you haven't seen it yet.");
      return true;
    }
    const ownPr = pull.author?.login === login;
    const closedAt = Date.parse(pull.closedAt || "") || 0;
    const reviewCutOff = nodes.find(
      (node) =>
        node.__typename === "PullRequestReview" &&
        node.author?.login !== login &&
        nodeTime(node) > closedAt &&
        (node.comments?.totalCount ?? 0) > (node.comments?.nodes?.length ?? 0)
    );
    if (reviewCutOff) {
      steps.push(`Kept: ${describeNode(reviewCutOff)} came after the PR was ${state}, with more inline comments than were read.`);
      return true;
    }
    const comments = discussionComments(nodes).filter((comment) => comment.latestAt > closedAt);
    const repliedAt = Math.max(
      0,
      ...comments.filter((comment) => comment.author?.login === login).map((comment) => comment.at)
    );
    const needsYou = comments.find(
      (comment) =>
        comment.latestAt > repliedAt &&
        comment.author?.login &&
        comment.author.login !== login &&
        comment.author.__typename !== "Bot" &&
        (ownPr || mentionsLogin(comment.body, login))
    );
    if (needsYou) {
      const what = ownPr ? "commented on your PR" : "mentioned you";
      steps.push(`Kept: ${needsYou.author.login} ${what} at ${isoTime(needsYou.latestAt)}, after it was ${state}.`);
      return true;
    }
    steps.push(
      `Dismissible: the PR was ${state} at ${isoTime(closedAt)}. No comment since then needs you ` +
        `(${ownPr ? "on your own PR, any comment from a person counts" : "on a PR you didn't write, only an @-mention of you counts"}).`
    );
    return false;
  }

  function latestClusterStart(nodes, login) {
    const times = nodes.map((node) => activityTime(node, login)).filter(Boolean);
    return times.length ? Math.max(...times) - LATEST_CLUSTER_MS : 0;
  }

  // The latest burst of activity, plus every commit written since the activity before the burst.
  // A commit is dated when it was written, so an older commit may have been pushed in the burst.
  // sinceMs is the earliest time the burst's push could reach back to. A commit written before that
  // activity but pushed in the burst is still missed. GitHub doesn't record when an ordinary push
  // happened, and judging every commit on the page would keep nearly every base-merge notification.
  function latestCluster(nodes, login) {
    const start = latestClusterStart(nodes, login);
    if (!start) return { sinceMs: 0, nodes: [] };
    const sinceMs = Math.max(
      0,
      ...nodes
        .filter((node) => node.__typename !== "PullRequestCommit")
        .map((node) => activityTime(node, login))
        .filter((at) => at && at < start)
    );
    return {
      sinceMs,
      nodes: nodes.filter(
        (node) =>
          activityTime(node, login) >= start ||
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

  // With log: true the text is a link that opens the decision log. The page's MutationObserver runs
  // often, so the element is rebuilt only when its content changes.
  function setFilterStatus(text, { log = false } = {}) {
    const el = filterStatusElement();
    const key = `${log ? "log" : "text"}:${text}`;
    if (el.dataset.statusKey === key) return;
    el.dataset.statusKey = key;
    if (!log) {
      el.textContent = text;
      return;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-link";
    button.textContent = text;
    button.title = "See why each notification was dismissed or kept";
    button.addEventListener("click", openDecisionLog);
    el.replaceChildren(button);
  }

  function decisionLogText(entries) {
    const lines = entries.map((entry) => {
      const label = OUTCOMES[entry.outcome]?.label || entry.outcome;
      return `- ${label}: ${entry.key} "${entry.title}" (${entry.at}). ${entry.summary || ""}`;
    });
    return [
      `Noise-Free Inbox decision report: ${plural(entries.length, "decision")}, script ${GM_info.script.version}.`,
      "",
      ...lines,
      "",
      "```json",
      JSON.stringify(entries, null, 2),
      "```",
    ].join("\n");
  }

  async function copyText(text, button, fallbackHost) {
    const label = button.textContent;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      const area = document.createElement("textarea");
      area.className = "tm-log-copy-fallback";
      area.value = text;
      area.readOnly = true;
      fallbackHost.prepend(area);
      area.select();
      button.textContent = "Select and copy below";
    }
    setTimeout(() => {
      button.textContent = label;
    }, 2000);
  }

  function decisionEntryElement(entry, listHost) {
    const outcome = OUTCOMES[entry.outcome] || { label: entry.outcome, className: "Label--secondary" };
    const el = document.createElement("div");
    el.className = "tm-log-entry";

    const head = document.createElement("div");
    head.className = "tm-log-entry-head";
    const badge = document.createElement("span");
    badge.className = `Label ${outcome.className}`;
    badge.textContent = outcome.label;
    const link = document.createElement("a");
    link.href = entry.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = entry.key;
    const title = document.createElement("span");
    title.className = "tm-log-entry-title";
    title.textContent = entry.title;
    const copy = alertButton("Copy", "btn btn-sm", (event) =>
      copyText(decisionLogText([entry]), event.currentTarget, listHost)
    );
    head.append(badge, link, title, copy);

    const summary = document.createElement("div");
    summary.className = "tm-log-entry-summary";
    summary.textContent = entry.summary || "No reason was recorded.";
    const meta = document.createElement("div");
    meta.className = "tm-log-entry-meta";
    meta.textContent = [
      `Checked ${new Date(entry.at).toLocaleString()}`,
      entry.inboxReason ? `inbox reason: ${entry.inboxReason}` : null,
      entry.checkMs != null ? `check took ${formatMs(entry.checkMs)} (${plural(entry.requests, "GitHub request")})` : null,
      entry.doneMs != null ? `marking done took ${formatMs(entry.doneMs)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    el.append(head, summary, meta);

    if (entry.steps?.length || Object.keys(entry.facts || {}).length) {
      const details = document.createElement("details");
      const label = document.createElement("summary");
      label.textContent = "How it decided";
      const steps = document.createElement("ol");
      for (const step of entry.steps || []) {
        const item = document.createElement("li");
        item.textContent = step;
        steps.append(item);
      }
      const facts = document.createElement("pre");
      facts.textContent = JSON.stringify(entry.facts || {}, null, 2);
      details.append(label, steps, facts);
      el.append(details);
    }
    return el;
  }

  // outcome is an OUTCOMES key, "problems" for anything other than dismissed or kept, or "" for all.
  function matchesDecisionFilter(entry, query, outcome) {
    const problem = !["dismissed", "kept"].includes(entry.outcome);
    if (outcome === "problems" && !problem) return false;
    if (outcome && outcome !== "problems" && entry.outcome !== outcome) return false;
    if (!query) return true;
    const haystack = `${entry.key} ${entry.url} ${entry.title}`.toLowerCase();
    return query
      .toLowerCase()
      .split(/\s+/)
      .every((word) => haystack.includes(word.replace(/^#/, "")));
  }

  // Lists the logged decisions, newest filter pass first, so the user can see why a notification
  // left the inbox and copy the record into a bug report.
  function openDecisionLog() {
    document.getElementById(DECISION_DIALOG_ID)?.remove();
    const dialog = document.createElement("dialog");
    dialog.id = DECISION_DIALOG_ID;

    const heading = document.createElement("h2");
    heading.textContent = "Inbox filter decisions";
    const intro = document.createElement("p");
    intro.className = "tm-log-intro";
    intro.textContent =
      `Every PR the filter checked in the last ${DECISION_LOG_MAX_AGE_MS / 86400000} days, newest first. ` +
      "If one was dismissed by mistake, copy its entry into a bug report. Copy report copies every " +
      "decision the filters below leave showing.";

    const controls = document.createElement("div");
    controls.className = "tm-log-controls";
    const search = document.createElement("input");
    search.type = "search";
    search.className = "form-control input-sm";
    search.placeholder = "Filter by repo, PR number, or title";
    const outcome = document.createElement("select");
    outcome.className = "form-select select-sm";
    for (const [value, label] of [
      ["", "All decisions"],
      ["dismissed", "Dismissed"],
      ["kept", "Kept"],
      ["problems", "Problems"],
    ]) {
      outcome.append(new Option(label, value));
    }
    const list = document.createElement("div");
    list.className = "tm-log-list";
    let shown = [];
    const copyAll = alertButton("Copy report", "btn btn-sm btn-primary", (event) =>
      copyText(decisionLogText(shown), event.currentTarget, list)
    );
    const clear = alertButton("Clear log", "btn btn-sm btn-danger", () => {
      if (!window.confirm("Delete every logged decision? Every row will also be checked again on the next load.")) return;
      GM_deleteValue(DECISION_LOG_KEY);
      GM_deleteValue(PASS_STATS_KEY);
      GM_deleteValue(KEPT_CACHE_KEY);
      render();
    });
    const close = alertButton("Close", "btn btn-sm", () => dialog.close());
    controls.append(search, outcome, copyAll, clear, close);

    function render() {
      shown = readDecisionLog()
        .filter((entry) => matchesDecisionFilter(entry, search.value.trim(), outcome.value))
        .reverse();
      list.replaceChildren();
      if (!shown.length) {
        list.textContent = "No decisions match.";
        return;
      }
      const runs = new Map();
      for (const entry of shown) runs.set(entry.run, [...(runs.get(entry.run) || []), entry]);
      const passStats = new Map(readPassStats().map((stats) => [stats.run, stats]));
      for (const [run, entries] of runs) {
        const counts = Object.entries(
          entries.reduce((tally, entry) => {
            const label = (OUTCOMES[entry.outcome]?.label || entry.outcome).toLowerCase();
            return { ...tally, [label]: (tally[label] || 0) + 1 };
          }, {})
        ).map(([label, count]) => `${label} ${count}`);
        const group = document.createElement("h3");
        group.className = "tm-log-run";
        const stats = passStats.get(run);
        const timing = stats
          ? ` · took ${formatMs(stats.totalMs)}: ${plural(stats.requests, "GitHub request")}, ` +
            `${formatMs(stats.logWriteMs)} writing the log (${stats.logEntries} entries, ${Math.round(stats.logBytes / 1024)} KB)`
          : "";
        group.textContent = `Filter pass at ${new Date(run).toLocaleString()} · ${counts.join(", ")}${timing}`;
        list.append(group, ...entries.map((entry) => decisionEntryElement(entry, list)));
      }
    }

    search.addEventListener("input", render);
    outcome.addEventListener("change", render);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.append(heading, intro, controls, list);
    document.body.append(dialog);
    render();
    dialog.showModal();
  }

  // Cancel leaves everything as it was. Saving an empty token deletes it, which also has to stop a
  // pass still running with the old one.
  function saveTokenAndRefilter() {
    if (promptForToken(storedToken()) === null) return;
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

  // Shows every active problem in one box at the top of the inbox. Rebuilds only when the problems
  // or their wording change, because the page's MutationObserver calls this on every DOM change.
  // The text is part of the key because a section keeps its signature (its snooze key) while its
  // count, example PRs, or error message change from one pass to the next.
  function renderAlert() {
    const sections = activeAlertSections();
    const key = sections.length
      ? JSON.stringify(sections.map(({ signature, title, body }) => [signature, title, body]))
      : "";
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
    if (el.dataset.statusKey === "token-missing") return;
    el.dataset.statusKey = "token-missing";
    el.textContent = "Inbox filter idle: no GitHub token. ";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-link";
    button.textContent = "Save a token";
    button.addEventListener("click", saveTokenAndRefilter);
    el.append(button);
  }

  // Returns { noise, detail, steps, facts }. noise: true when the notification can be dismissed.
  // steps: the reasoning in order, ending with the verdict. facts: what GitHub reported about the PR,
  // so a surprising verdict can be checked against the data it was based on.
  async function inspectPullNotification(pr, token) {
    const data = await graphql(
      token,
      ACTIVITY_QUERY,
      { owner: pr.owner, name: pr.repo, number: pr.number },
      (error) => error.path?.includes("reviewRequests")
    );
    const pull = data.repository?.pullRequest;
    if (!pull) {
      return { noise: false, detail: "missing-pr", steps: ["Kept: GitHub returned no PR for this number."], facts: {} };
    }

    const login = data.viewer?.login;
    const nodes = (pull.timelineItems?.nodes || []).filter(Boolean);
    const steps = [];
    const facts = {
      viewer: login || null,
      author: pull.author?.login || null,
      state: pull.state || null,
      baseRefName: pull.baseRefName || null,
      headRefName: pull.headRefName || null,
      headRefOid: pull.headRefOid || null,
      timelineItemsRead: nodes.length,
      olderTimelineItems: Boolean(pull.timelineItems?.pageInfo?.hasPreviousPage),
    };
    const truncatedStep = (sinceMs) =>
      `Kept: the ${plural(nodes.length, "timeline item")} read all come after ${isoTime(sinceMs)}, ` +
      "and GitHub has older ones, so activity in the window may be missing.";

    if (pull.state && pull.state !== "OPEN") {
      const closedAt = Date.parse(pull.closedAt || "") || 0;
      facts.closedAt = pull.closedAt || null;
      facts.yourReviewRequested = viewerReviewRequested(pull, login);
      facts.timeline = nodes.map(describeNode);
      if (timelineMayBeIncomplete(pull, nodes, closedAt)) {
        return { noise: false, detail: "timeline-truncated", steps: [truncatedStep(closedAt)], facts };
      }
      const noise = !finishedPullNeedsAttention(pull, nodes, login, steps);
      return { noise, detail: pull.state.toLowerCase(), steps, facts };
    }
    const latestReview = (pull.reviews?.nodes || [])
      .filter((review) => review.author?.login === login && review.state && review.state !== "PENDING")
      .reduce(
        (latest, review) =>
          (Date.parse(review.submittedAt) || 0) > (Date.parse(latest?.submittedAt) || 0) ? review : latest,
        null
      );
    const latestReviewAt = Date.parse(latestReview?.submittedAt) || 0;
    facts.yourLatestReview = latestReview
      ? { state: latestReview.state, submittedAt: latestReview.submittedAt, commit: latestReview.commit?.oid || null }
      : null;
    const reviewPending = viewerReviewRequested(pull, login);
    facts.yourReviewRequested = reviewPending;
    if (reviewPending) {
      steps.push(
        "Your review is still requested, so a rebase or a merge from another branch can't dismiss this. Only sub-PRs you approved can."
      );
    }
    const cluster = latestReviewAt ? null : latestCluster(nodes, login);
    const sinceMs = latestReviewAt || cluster.sinceMs;
    if (timelineMayBeIncomplete(pull, nodes, sinceMs)) {
      facts.timeline = nodes.map(describeNode);
      return { noise: false, detail: "timeline-truncated", steps: [truncatedStep(sinceMs)], facts };
    }

    const window = latestReviewAt ? meaningfulNodesSince(nodes, latestReviewAt, login) : cluster.nodes;
    facts.window = window.map(describeNode);
    const baseForcePushes = (pull.baseForcePushes?.nodes || []).filter((node) => node?.createdAt);
    if (baseForcePushes.length) facts.baseForcePushes = baseForcePushes.map(describeNode);
    steps.push(
      latestReviewAt
        ? `Judged the activity after your ${latestReview.state.toLowerCase()} review at ${latestReview.submittedAt} ` +
            `on ${shortOid(latestReview.commit?.oid)}: ${plural(window.length, "item")}.`
        : "You haven't reviewed this PR, so only the newest burst of activity was judged: " +
            `items from ${isoTime(latestClusterStart(nodes, login))} on, plus commits written after ${isoTime(cluster.sinceMs)}. ` +
            `That's ${plural(window.length, "item")}.`
    );
    const noise = await isBranchUpdateOnly(pr, token, window, {
      login,
      ownReview: Boolean(latestReviewAt),
      ownPr: Boolean(login) && pull.author?.login === login,
      reviewedOid: latestReviewAt ? latestReview.commit?.oid : null,
      reviewedAt: latestReviewAt,
      baseRefName: pull.baseRefName,
      baseRefOid: pull.baseRefOid,
      baseForcePushes,
      headForcePushes: nodes.filter(isForcePushNode),
      headRefName: pull.headRefName,
      headRefOid: pull.headRefOid,
      reviewPending,
      steps,
    });
    return { noise, detail: latestReviewAt ? "after-own-review" : "latest-cluster", steps, facts };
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
        return {
          row,
          pr,
          key: prKey(pr),
          title: rowTitle(row, link),
          inboxReason: rowInboxReason(row),
          updatedAt: row.querySelector("relative-time[datetime], time[datetime]")?.getAttribute("datetime") || null,
        };
      })
      .filter(Boolean);
  }

  function rowTitle(row, link) {
    const title = row.querySelector(".markdown-title") || link;
    return String(title?.textContent || "").replace(/\s+/g, " ").trim();
  }

  // Only elements whose whole text is a known reason count, so a PR title that happens to contain
  // "comment" isn't mistaken for the reason.
  function rowInboxReason(row) {
    for (const el of row.querySelectorAll("span, div")) {
      if (el.children.length) continue;
      const text = String(el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (INBOX_REASONS.includes(text)) return text;
    }
    return null;
  }

  function readDecisionLog() {
    const log = GM_getValue(DECISION_LOG_KEY, []);
    return Array.isArray(log) ? log : [];
  }

  // Appends one decision and drops entries past the age and count limits, oldest first.
  function appendDecisionLog(entry, now = Date.now()) {
    const cutoff = now - DECISION_LOG_MAX_AGE_MS;
    const log = [...readDecisionLog(), entry]
      .filter((item) => (Date.parse(item?.at) || 0) > cutoff)
      .slice(-DECISION_LOG_LIMIT);
    GM_setValue(DECISION_LOG_KEY, log);
  }

  // Returns how long the write took, in ms, so the pass can report time spent on the log.
  function logDecision(item, run, outcome, details) {
    const { owner, repo, number } = item.pr;
    const started = performance.now();
    appendDecisionLog({
      run,
      at: new Date().toISOString(),
      version: GM_info.script.version,
      key: item.key,
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
      title: item.title || "",
      inboxReason: item.inboxReason || null,
      notificationUpdatedAt: item.updatedAt || null,
      outcome,
      ...details,
    });
    return performance.now() - started;
  }

  function readKeptCache() {
    const cache = GM_getValue(KEPT_CACHE_KEY, {});
    return cache && typeof cache === "object" ? cache : {};
  }

  // Returns the cached keep for a row whose notification hasn't changed since it was checked.
  // updatedAt is the row's timestamp. Rows without one are always checked.
  function cachedKeep(cache, key, updatedAt, now = Date.now()) {
    const entry = cache[key];
    if (!entry || !updatedAt || entry.updatedAt !== updatedAt) return null;
    if (entry.version !== GM_info.script.version || now - entry.checkedAt > KEPT_CACHE_MAX_AGE_MS) return null;
    return entry;
  }

  // Records a kept row, or forgets it when it wasn't kept, and drops expired entries.
  function rememberKeep(key, updatedAt, kept, now = Date.now()) {
    const cache = Object.fromEntries(
      Object.entries(readKeptCache()).filter(([, entry]) => now - entry.checkedAt <= KEPT_CACHE_MAX_AGE_MS)
    );
    if (kept && updatedAt) cache[key] = { updatedAt, version: GM_info.script.version, checkedAt: now };
    else delete cache[key];
    GM_setValue(KEPT_CACHE_KEY, cache);
  }

  function readPassStats() {
    const stats = GM_getValue(PASS_STATS_KEY, []);
    return Array.isArray(stats) ? stats : [];
  }

  function savePassStats(stats) {
    GM_setValue(PASS_STATS_KEY, [...readPassStats(), stats].slice(-PASS_STATS_LIMIT));
  }

  function formatMs(ms) {
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
  }

  // The last step is the verdict, so it doubles as the one-line summary.
  function decisionDetails(result) {
    const steps = result.steps || [];
    return { summary: steps[steps.length - 1] || "", detail: result.detail, steps, facts: result.facts || {} };
  }

  // Resolves false when GitHub didn't mark the row done. The row is shown again so a notification
  // never disappears from view while still being in the inbox. Its PR counts as kept, so the filter
  // doesn't retry the Done request on every pass. Saving a token or reloading the page tries again.
  function isKept(item) {
    return keptRows.has(item.key) && keptRows.get(item.key) === item.updatedAt;
  }

  function keep(item) {
    keptRows.set(item.key, item.updatedAt);
  }

  async function dismissInboxRow(item) {
    const { row } = item;
    if (!row || row.getAttribute(FILTERED_ATTR)) return true;
    row.setAttribute(FILTERED_ATTR, "1");
    row.hidden = true;
    if (await markNotificationDone(row)) return true;
    row.removeAttribute(FILTERED_ATTR);
    row.hidden = false;
    clearRowSpinner(row);
    keep(item);
    return false;
  }

  async function filterInboxBaseBranchUpdates() {
    if (filterInFlight || !filterAppliesHere()) return;
    const token = storedToken();
    if (!token) {
      console.warn(LOG, "inbox filter idle: no GitHub token. Use the Tampermonkey menu to save one.");
      showMissingTokenStatus();
      return;
    }
    filterInFlight = true;
    const generation = filterGeneration;
    const superseded = () => generation !== filterGeneration;
    const run = new Date().toISOString();
    const passStarted = performance.now();
    const requestsAtStart = apiRequestCount;
    let logWriteMs = 0;
    if (!filterRan) setFilterStatus("Inbox filter: checking…");

    try {
      const rows = notificationPrRows();
      const visibleKeys = new Set(rows.map((item) => item.key));
      for (const key of visibleKeys) {
        if (!previousVisibleKeys.has(key)) keptRows.delete(key);
      }
      previousVisibleKeys = visibleKeys;
      for (const key of [...checkFailures.keys()]) {
        if (!visibleKeys.has(key)) checkFailures.delete(key);
      }
      for (const key of [...archiveFailureKeys]) {
        if (!visibleKeys.has(key)) archiveFailureKeys.delete(key);
      }
      const candidates = [];
      const seen = new Set();

      for (const item of rows) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        candidates.push(item);
      }

      let kept = 0;
      let checked = 0;
      let unchanged = 0;
      let fatal = false;
      const archives = [];
      const keptCache = readKeptCache();
      for (const item of candidates) {
        if (isKept(item)) continue;
        if (cachedKeep(keptCache, item.key, item.updatedAt)) {
          keep(item);
          unchanged += 1;
          continue;
        }
        showRowSpinner(item.row);
      }
      for (const item of candidates) {
        if (isKept(item)) {
          clearRowSpinner(item.row);
          kept += 1;
          continue;
        }
        if (fatal) {
          keep(item);
          clearRowSpinner(item.row);
          kept += 1;
          logWriteMs += logDecision(item, run, "not-checked", {
            summary: "Kept without checking: an earlier check failed in a way every check would.",
          });
          continue;
        }

        checked += 1;
        const checkStarted = performance.now();
        const requestsBefore = apiRequestCount;
        const timing = () => ({
          checkMs: Math.round(performance.now() - checkStarted),
          requests: apiRequestCount - requestsBefore,
        });
        try {
          const result = await inspectPullNotification(item.pr, token);
          if (superseded()) return;
          console.info(LOG, item.key, result);
          checkFailures.delete(item.key);
          const details = { ...decisionDetails(result), ...timing() };
          if (!result.noise) {
            keep(item);
            clearRowSpinner(item.row);
            kept += 1;
            logWriteMs += logDecision(item, run, "kept", details);
            rememberKeep(item.key, item.updatedAt, true);
            continue;
          }
          const doneStarted = performance.now();
          archives.push(
            dismissInboxRow(item).then((ok) => {
              if (ok) archiveFailureKeys.delete(item.key);
              else archiveFailureKeys.add(item.key);
              const doneMs = Math.round(performance.now() - doneStarted);
              logWriteMs += logDecision(item, run, ok ? "dismissed" : "done-failed", { ...details, doneMs });
              return ok;
            })
          );
        } catch (error) {
          if (superseded()) return;
          console.warn(LOG, "inbox filter failed", item.key, error);
          const kind = error?.kind || "other";
          checkFailures.set(item.key, { pr: item.pr, kind, message: shortError(error) });
          logWriteMs += logDecision(item, run, "error", {
            summary: `Kept: the check failed (${kind}): ${shortError(error)}.`,
            ...timing(),
          });
          if (kind === "token") tokenRejected = true;
          fatal = FATAL_ERROR_KINDS.has(kind);
          keep(item);
          clearRowSpinner(item.row);
          kept += 1;
        }
      }

      const archiveFailures = (await Promise.all(archives)).filter((ok) => !ok).length;
      if (superseded()) return;
      const dismissed = archives.length - archiveFailures;
      kept += archiveFailures;
      const skipped = unchanged ? ` (${unchanged} unchanged since the last check)` : "";
      const summary = `Inbox filter: dismissed ${dismissed}, kept ${kept}${skipped}`;
      console.info(LOG, summary, { failures: checkFailures.size, archiveFailures });
      if (checked) {
        const log = readDecisionLog();
        savePassStats({
          run,
          totalMs: Math.round(performance.now() - passStarted),
          checked,
          requests: apiRequestCount - requestsAtStart,
          logWriteMs: Math.round(logWriteMs),
          logEntries: log.length,
          logBytes: JSON.stringify(log).length,
        });
      }
      setFilterStatus(summary, { log: true });
      setAlertSections("token", []);
      setAlertSections("checks", checkFailureSections([...checkFailures.values()]));
      setAlertSections(
        "archive",
        archiveFailureKeys.size
          ? [
              {
                signature: "archive",
                title: `${plural(archiveFailureKeys.size, "notification")} couldn't be marked done`,
                body: "They're back in your list. If this keeps happening, GitHub may have changed its inbox page.",
                link: REPORT_LINK,
              },
            ]
          : []
      );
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
      (item) => !previousVisibleKeys.has(item.key) || !isKept(item)
    );
  }

  function resetInboxFilterState() {
    filterGeneration += 1;
    filterRan = false;
    filterQueued = false;
    filterInFlight = false;
    keptRows.clear();
    previousVisibleKeys = new Set();
    checkFailures.clear();
    archiveFailureKeys.clear();
    if (!alertSections.size) return;
    alertSections.clear();
    renderAlert();
  }

  function scheduleInboxFilter() {
    if (!filterAppliesHere()) return;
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
    if (onDoneView()) {
      resetInboxFilterState();
      setFilterStatus("Inbox filter: off in the Done view, since these notifications are already done.");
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
  GM_registerMenuCommand("Show decision log", openDecisionLog);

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
