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
// - Merges of another branch into the PR branch ("Merge branch 'main' into …") are ignored.
// - Force pushes are ignored when the PR's own diff is identical before and after (a rebase).
// - Commits from sub-PRs merged into this PR's head branch are ignored when you approved the sub-PR
//   and nothing but branch merges landed on it after your approval.
// - Approvals by others are ignored on PRs you reviewed but did not author. On your own PRs they
//   stay, because you want to know when you can merge.
// - Labels, mentions, review requests, and similar bookkeeping events are ignored.
// Anything else keeps the notification. A status line above the list reports what was dismissed.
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
          headRefName
          reviews(last: 50) {
            nodes {
              state
              submittedAt
              author { login }
            }
          }
          timelineItems(last: 40, itemTypes: [${TIMELINE_ITEM_TYPES.join(", ")}]) {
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
                beforeCommit {
                  oid
                  parents(first: 1) { nodes { oid } }
                }
                afterCommit {
                  oid
                  parents(first: 1) { nodes { oid } }
                }
              }
              ... on IssueComment { createdAt body author { __typename login } }
              ... on PullRequestReview {
                createdAt
                state
                body
                author { __typename login }
                comments(first: 30) { nodes { createdAt body author { __typename login } } }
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
  `);

  let mountQueued = false;
  let filterQueued = false;
  let filterInFlight = false;
  let filterRan = false;
  const filterVerdicts = new Map();
  let previousVisibleKeys = new Set();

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
    return raw.replace(/\s+/g, " ").trim().slice(0, 90);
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

  async function apiOk(method, path, token, body) {
    const { status, payload } = await apiRequest(method, path, token, body);
    if (status === 401) {
      GM_deleteValue(TOKEN_KEY);
    }
    if (status < 200 || status >= 300) {
      throw new Error(apiErrorMessage(status, payload));
    }
    return payload;
  }

  async function graphql(token, query, variables) {
    const { status, payload } = await apiRequest("POST", "/graphql", token, { query, variables });
    if (status === 401) GM_deleteValue(TOKEN_KEY);
    if (status < 200 || status >= 300) throw new Error(apiErrorMessage(status, payload));
    if (payload?.errors?.length) {
      const paths = [
        ...new Set(
          payload.errors.map((error) =>
            (error.path || []).map((part) => (typeof part === "number" ? "*" : part)).join(".")
          )
        ),
      ];
      console.warn(LOG, "GraphQL errors", paths, payload.errors);
      throw new Error(payload.errors[0].message || "GraphQL error");
    }
    return payload.data;
  }

  function apiErrorMessage(status, payload) {
    const message = payload?.message || `GitHub API ${status}`;
    if (status === 401) return "Token rejected. Save a new one from the Tampermonkey menu.";
    if (status === 403 && /sso/i.test(message)) {
      return "Authorize this token for the org (SSO), then try again.";
    }
    if (status === 403 && /resource not accessible/i.test(message)) {
      return "Token needs Pull requests and Contents: Read.";
    }
    return message;
  }

  function markNotificationDone(row) {
    const form = row?.querySelector(
      ".notification-list-item-actions form[action='/notifications/beta/archive']"
    );
    if (!form) return;

    const action = form.getAttribute("action") || "/notifications/beta/archive";
    const method = (form.getAttribute("method") || "post").toUpperCase();
    fetch(action, {
      method,
      body: method === "GET" ? undefined : new FormData(form),
      credentials: "same-origin",
      headers: {
        Accept: "text/html",
        "X-Requested-With": "XMLHttpRequest",
      },
    }).catch((error) => console.warn(LOG, "archive failed", error));
  }

  function nodeTime(node) {
    return Date.parse(node?.commit?.committedDate || node?.createdAt || "") || 0;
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

  function isOtherApprovalNode(node, login) {
    return (
      node?.__typename === "PullRequestReview" &&
      node.state === "APPROVED" &&
      Boolean(node.author?.login) &&
      node.author.login !== login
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

  async function loadChildPulls(pr, token, numbers) {
    const fields = numbers
      .map((number, index) => `p${index}: pullRequest(number: ${number}) { ${CHILD_PULL_FIELDS} }`)
      .join("\n");
    const data = await graphql(
      token,
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
      { owner: pr.owner, name: pr.repo }
    );
    return numbers.map((_, index) => data.repository?.[`p${index}`]).filter(Boolean);
  }

  // Returns the oids of commits that came from sub-PRs merged into this PR's head branch after the
  // viewer approved them. Those commits do not change the viewer's assessment of this PR.
  async function commitsFromApprovedChildPulls(pr, token, commitNodes, { login, headRefName }) {
    const covered = new Set();
    if (!login || !headRefName) return covered;
    const numbers = [
      ...new Set(
        commitNodes
          .map((node) => referencedPullNumber(node.commit))
          .filter((number) => number && number !== pr.number)
      ),
    ];
    if (!numbers.length || numbers.length > MAX_CHILD_PULLS) return covered;

    let pulls;
    try {
      pulls = await loadChildPulls(pr, token, numbers);
    } catch (error) {
      console.warn(LOG, "child PR lookup failed", prKey(pr), numbers, error);
      return covered;
    }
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

  async function uniqueDiffFingerprint(pr, onto, head, token) {
    const payload = await apiOk(
      "GET",
      `/repos/${pr.owner}/${pr.repo}/compare/${onto}...${head}`,
      token
    );
    const files = (payload.files || [])
      .map((file) => `${file.filename}:${file.sha}:${file.additions}:${file.deletions}`)
      .sort();
    return `${payload.ahead_by ?? files.length}:${files.join("|")}`;
  }

  async function isRebaseOnlyForcePush(pr, token, node) {
    const before = node.beforeCommit;
    const after = node.afterCommit;
    const beforeOnto = before?.parents?.nodes?.[0]?.oid;
    const afterOnto = after?.parents?.nodes?.[0]?.oid;
    if (!before?.oid || !after?.oid || !beforeOnto || !afterOnto) return false;
    if (before.oid === after.oid) return true;
    try {
      const [left, right] = await Promise.all([
        uniqueDiffFingerprint(pr, beforeOnto, before.oid, token),
        uniqueDiffFingerprint(pr, afterOnto, after.oid, token),
      ]);
      const ok = Boolean(left) && left === right;
      console.info(LOG, "rebase compare", prKey(pr), { ok, before: before.oid, after: after.oid, left, right });
      return ok;
    } catch (error) {
      console.warn(LOG, "rebase compare failed", prKey(pr), error);
      return false;
    }
  }

  function meaningfulNodesSince(nodes, sinceMs) {
    return nodes.filter((node) => nodeTime(node) > sinceMs);
  }

  async function isBranchUpdateOnly(pr, token, nodes, { login, ownReview, ownPr, headRefName } = {}) {
    if (!nodes.length) return false;
    const leftover = [];
    const pushes = [];
    for (const node of nodes) {
      if (isNoiseCommitNode(node)) continue;
      if (node.__typename === "ClosedEvent") continue;
      if (ownReview && !ownPr && isOtherApprovalNode(node, login)) continue;
      if (isForcePushNode(node)) {
        pushes.push(node);
        continue;
      }
      if (node.__typename === "PullRequestCommit") {
        leftover.push(node);
        continue;
      }
      return false;
    }
    if (leftover.length && !pushes.length) {
      const covered = await commitsFromApprovedChildPulls(pr, token, leftover, { login, headRefName });
      if (leftover.some((node) => !covered.has(node.commit?.oid))) return false;
    }
    for (const push of pushes) {
      if (!(await isRebaseOnlyForcePush(pr, token, push))) return false;
    }
    return true;
  }

  // Conversation comments, review summaries, and inline review comments, in one list.
  function discussionComments(nodes) {
    const comments = [];
    const add = (comment) => {
      const at = Date.parse(comment?.createdAt || "") || 0;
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
  // needs an org permission the token does not have.
  function finishedPullNeedsAttention(pull, nodes, login) {
    if (!login) return true;
    const ownPr = pull.author?.login === login;
    const closedAt = Date.parse(pull.closedAt || "") || 0;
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

  function latestClusterNodes(nodes) {
    const dated = meaningfulNodesSince(nodes, 0).filter((node) => nodeTime(node));
    if (!dated.length) return [];
    const newest = Math.max(...dated.map(nodeTime));
    return dated.filter((node) => newest - nodeTime(node) <= 20 * 60 * 1000);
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
    resetInboxFilterState();
    scheduleInboxFilter();
  }

  function showMissingTokenStatus() {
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
      return {
        noise: !finishedPullNeedsAttention(pull, nodes, login),
        detail: pull.state.toLowerCase(),
      };
    }
    const latestReviewAt = Math.max(
      0,
      ...(pull.reviews?.nodes || [])
        .filter((review) => review.author?.login === login && review.state && review.state !== "PENDING")
        .map((review) => Date.parse(review.submittedAt) || 0)
    );

    const window = latestReviewAt ? meaningfulNodesSince(nodes, latestReviewAt) : latestClusterNodes(nodes);
    const noise = await isBranchUpdateOnly(pr, token, window, {
      login,
      ownReview: Boolean(latestReviewAt),
      ownPr: Boolean(login) && pull.author?.login === login,
      headRefName: pull.headRefName,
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

  function dismissInboxRow(row) {
    if (!row || row.getAttribute(FILTERED_ATTR)) return;
    row.setAttribute(FILTERED_ATTR, "1");
    row.hidden = true;
    markNotificationDone(row);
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
    if (!filterRan) setFilterStatus("Inbox filter: checking…");

    try {
      const rows = notificationPrRows();
      const visibleKeys = new Set(rows.map((item) => item.key));
      for (const key of visibleKeys) {
        if (!previousVisibleKeys.has(key) && filterVerdicts.get(key) === "keep") {
          filterVerdicts.delete(key);
        }
      }
      previousVisibleKeys = visibleKeys;
      const candidates = [];
      const seen = new Set();

      for (const item of rows) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        candidates.push(item);
      }

      let dismissed = 0;
      let kept = 0;
      for (const item of candidates) {
        if (!filterVerdicts.has(item.key)) showRowSpinner(item.row);
      }
      for (const item of candidates) {
        if (filterVerdicts.get(item.key) === "keep") {
          clearRowSpinner(item.row);
          kept += 1;
          continue;
        }
        if (filterVerdicts.get(item.key) === "noise") {
          dismissInboxRow(item.row);
          dismissed += 1;
          continue;
        }

        try {
          const result = await inspectPullNotification(item.pr, token);
          filterVerdicts.set(item.key, result.noise ? "noise" : "keep");
          console.info(LOG, item.key, result);
          if (!result.noise) {
            clearRowSpinner(item.row);
            kept += 1;
            continue;
          }
          dismissInboxRow(item.row);
          dismissed += 1;
        } catch (error) {
          console.warn(LOG, "inbox filter failed", item.key, error);
          filterVerdicts.set(item.key, "keep");
          clearRowSpinner(item.row);
          kept += 1;
        }
      }

      const summary = `Inbox filter: dismissed ${dismissed}, kept ${kept}`;
      console.info(LOG, summary);
      setFilterStatus(summary);
      filterRan = true;
    } catch (error) {
      console.warn(LOG, "inbox filter skipped", error);
      setFilterStatus(`Inbox filter error: ${shortError(error)}`);
    } finally {
      filterInFlight = false;
    }
  }

  function hasUncheckedInboxRows() {
    return notificationPrRows().some((item) => {
      if (!previousVisibleKeys.has(item.key) && filterVerdicts.get(item.key) === "keep") return true;
      return !filterVerdicts.has(item.key);
    });
  }

  function resetInboxFilterState() {
    filterRan = false;
    filterQueued = false;
    filterInFlight = false;
    filterVerdicts.clear();
    previousVisibleKeys = new Set();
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
