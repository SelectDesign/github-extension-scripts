# github-extension-scripts

Tampermonkey userscripts that make GitHub quieter and faster for the SelectDesign team. Each script
is a single file you can read top to bottom before installing. Scripts update themselves from
`main`, which only changes through reviewed pull requests. See [SECURITY.md](SECURITY.md) for what
that means for your token and your browser.

| Script | What it does | Install |
| --- | --- | --- |
| Noise-Free Inbox | Marks GitHub notifications done when nothing in them needs you | [Install](https://github.com/SelectDesign/github-extension-scripts/raw/main/github-noise-free-inbox.user.js) |

## Noise-Free Inbox

Open [github.com/notifications](https://github.com/notifications) and the script checks each pull
request row. It looks at what happened on the PR since your last review. If none of it would change
your assessment, it marks the notification done. A status line above the list reports how many were
dismissed and kept.

It dismisses a notification when the only new activity is:

- **The PR was merged or closed**, and nobody needs you since. The notification stays when, after
  the PR closed, someone @-mentioned you, or a person commented on a PR you wrote. Bot comments,
  like deploy notices, don't count. If you replied after the PR closed, comments before your reply
  count as seen. A PR that was merged while your review was still requested also stays, for
  example when the author merged after another reviewer approved and before you looked.
- **Another branch was merged into the PR branch**, like `Merge branch 'main' into my-feature`.
- **A force push that only rebased the PR.** The PR's own diff is identical before and after. In a
  stack of PRs, rebasing also rewrites the branch this PR is based on. The script then compares the
  old commit against that branch as it was back then. When the diff did change, the decision log
  names the files that changed. GitHub can't open the old commit in that case.
- **Sub-PRs you already approved were merged into this PR's branch.** For example, a feature branch
  PR picks up the squash commit of a smaller PR you approved. If the sub-PR changed after your
  approval (other than merging its base), the notification stays.
- **Someone else approved a PR you reviewed but didn't write**, without leaving a comment. An
  approval with a summary or inline comments stays. On your own PRs, approvals stay, because you
  want to know when you can merge.
- **Bookkeeping**, like labels, mentions, review requests, and project moves.

Anything else keeps the notification: new commits, comments, reviews asking for changes, the PR
being reopened, and so on. New commits are judged against the commit you last reviewed, not by their
dates, so a commit written before your review but pushed after it still counts. When the script can't
tell, for example because a request failed, it keeps the notification.

The rules are also listed in the comment at the top of
[`github-noise-free-inbox.user.js`](github-noise-free-inbox.user.js).

### Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension. In Chrome, also turn
   on **Allow User Scripts** in Tampermonkey's extension details.
2. Click the [install link](https://github.com/SelectDesign/github-extension-scripts/raw/main/github-noise-free-inbox.user.js).
   Tampermonkey shows the script and the permissions it asks for. Click **Install**.
3. Create a token (next section) and save it.

### Create a token

The script reads PR history through GitHub's API, so it needs a token. Use a fine-grained token,
which is read-only and limited to the org:

1. Open [GitHub's new fine-grained token page](https://github.com/settings/personal-access-tokens/new).
2. **Resource owner:** SelectDesign.
3. **Expiration:** 90 days or less.
4. **Repository access:** only the repos whose PRs you review.
5. **Permissions:** Pull requests **Read**, Contents **Read**. Metadata Read is added automatically.
   Leave everything else as No access.
6. Generate the token. If the org requires approval, it works once an owner approves it.
7. Open your inbox and click **Save a token** in the status line above the list, or use the
   Tampermonkey menu: **GitHub Noise-Free Inbox → Set GitHub token**. Paste the token.

Why each permission:

- **Pull requests Read** lets the script read each PR's timeline, reviews, and sub-PRs.
- **Contents Read** lets it read commit details and compare diffs. GitHub requires this permission for
  commit data, even through a PR. It also lets the token read the code in the repos you chose, which
  is why you should only choose repos you review.

The token can't approve, merge, push, comment, or change anything.

### Check that it's working

- The status line above your notifications says `Inbox filter: dismissed N, kept N`.
- No red **Noise-Free Inbox isn't fully working** box appears over the inbox. That box shows up
  whenever the script can't do its job: no token saved, a rejected token, PRs it couldn't check, or
  notifications GitHub wouldn't mark done. Each problem says what to fix. **Dismiss for a day**
  hides those problems for 24 hours. A different problem still shows right away.
- The browser console (Cmd+Option+J on a Mac) shows one `[noise-free-inbox]` line per PR, with
  `noise: true` for dismissed rows and `noise: false` for kept ones.

### See why a notification was dismissed

Click `dismissed N, kept N` in the status line, or choose **Show decision log** in the Tampermonkey
menu. The log lists every PR the script checked in the last 14 days, grouped by filter pass, with the
reason for each decision. Open **How it decided** on an entry to see each step and the PR data it was
based on: your latest review, the activity it judged, and the commits it compared.

Each entry also says how long its check took and how many GitHub requests it made. Each pass says
how long it took in total and how much of that was spent writing the log.

A row the script kept isn't checked again while its notification shows the same updated time, for
up to 24 hours. The status line counts those as `unchanged since the last check`. **Clear log** makes
the next load check every row again.

If a notification was dismissed by mistake, type its PR number in the filter box, click **Copy**,
and paste the result into an issue. **Copy report** copies every entry the filters leave showing.

The log stays in the script's Tampermonkey storage in your browser and is never sent anywhere. It
holds PR titles, logins, and commit titles. **Clear log** deletes it.

### Troubleshooting

| What you see | What it means |
| --- | --- |
| **Save a GitHub token to start filtering** | No token saved yet. Click **Save a token**. |
| **GitHub rejected your token** | It expired or was revoked. Create a new one and click **Save a token**. |
| **Your token is missing a permission** | Edit the token and add Pull requests Read and Contents Read. |
| **Your token doesn't cover some repos** | Those repos aren't in the token's repository list, or are in another org. Add them to filter their notifications, or dismiss the alert. |
| **N notifications couldn't be checked** | Something unexpected, like a timeout. Those rows stay in your inbox. The console has details. |
| **N notifications couldn't be marked done** | GitHub refused the Done request, or changed its inbox page. Report it if it keeps happening. |
| Nothing happens, no `[noise-free-inbox]` lines | The script isn't running. Check it's enabled in the Tampermonkey dashboard, then reload. |

### Known limitations

- **Only the current page.** Rows on later pages are checked when you page to them.
- **Team mentions after a merge don't count.** On a merged PR you didn't write, a comment that
  mentions a team you're on (like `@SelectDesign/backend`) is dismissed. Seeing your teams would need
  an org permission the token doesn't have.
- **Review requests to a team don't count.** A rebase or a merge from `main` doesn't dismiss a PR
  that's waiting on your review, but only when you were asked by name. When the request went to a
  team you're on, the script can't tell, for the same reason as team mentions.
- **Rebase merges aren't recognized as sub-PRs.** GitHub doesn't put the PR number in rebased
  commits, so they count as new commits and the notification stays.
- **One org per token.** Notifications from other orgs or personal repos always stay.
- **On PRs you haven't reviewed, commits are judged by date.** With no reviewed commit to compare
  against, the script looks at the latest burst of activity plus commits written since the activity
  before it. A commit written before a comment but pushed later, along with a merge from `main`, is
  missed, and the notification is dismissed. GitHub doesn't record when an ordinary push happened.

### Uninstall

1. Delete the script in the Tampermonkey dashboard. That also deletes the saved token.
2. Revoke the token on [GitHub's token page](https://github.com/settings/personal-access-tokens).

## Updates

Tampermonkey checks for a newer version about once a day and installs it. Each release raises the
script's `@version` and adds an entry to [CHANGELOG.md](CHANGELOG.md). To update right away, open
the Tampermonkey dashboard and choose **Check for userscript updates**.

## Contributing

Changes land through a pull request with one approval. Every merge to `main` ships to everyone's
browser within a day, so review the diff as if it were production code.

- **Raise `@version`** in the script's metadata block for any change to it. CI fails otherwise,
  because Tampermonkey only updates when the version goes up.
- **Add a CHANGELOG entry** saying what changed for the people using the script.
- **Run the checks locally** before pushing (Node 20 or newer, no install step):

  ```bash
  node bin/check-userscripts.js --base origin/main
  node --test test/noise-free-inbox.test.js
  ```

- **Try it in your browser.** Paste your edited script into a new Tampermonkey script, disable the
  installed one, and load your inbox.

`bin/check-userscripts.js` fails a PR that widens what a script can do: contacting a host other than
`api.github.com`, running outside github.com, loading code from elsewhere, or using a Tampermonkey
permission outside its allowlist. Changing those limits means changing that file, in its own
reviewed PR.
