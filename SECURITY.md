# Security

These scripts run in your browser on github.com and use a GitHub token you create. This page covers
what they can and can't do, where the token lives, and how changes reach you.

## What runs, and where

- Each script is one plain JavaScript file in this repo. There's no build step and no dependencies,
  so the file reviewed in a pull request is exactly the file Tampermonkey installs.
- Scripts run only on `https://github.com/*`.
- Scripts may only send network requests to `api.github.com`. Tampermonkey enforces this through the
  script's `@connect` line and asks you before allowing any other host.
- The scripts send no analytics and contact no third-party servers.

## What the token can do

Noise-Free Inbox needs a fine-grained token with two read-only permissions:

| Permission | Why |
| --- | --- |
| Pull requests: Read | Read each PR's timeline, reviews, and sub-PRs |
| Contents: Read | Read commit details and compare diffs |

With those, anyone holding the token can read PRs and code in the repos you selected, and nothing
else. It can't approve, merge, push, comment, change settings, or touch other orgs or your personal
repos.

Marking notifications done doesn't use the token. The script submits the same **Done** form GitHub
shows on each inbox row, with your normal browser session. GitHub's notifications API rejects
fine-grained tokens, so the script couldn't use the token for this anyway.

To keep the token's reach small:

- Choose only the repos whose PRs you review.
- Set an expiry of 90 days or less.
- Don't reuse a classic token or the GitHub CLI's token (`gh auth token`). Those can usually write to
  every repo you can reach and often never expire.

## Where the token is stored

The token is saved in the script's own Tampermonkey storage, in your browser profile.

- **Can't read it:** github.com's page code, other websites, other userscripts, and other browser
  extensions.
- **Can read it:** anyone using your unlocked computer (Tampermonkey's editor shows saved values),
  malware on your machine, and the script's own code.

The storage isn't encrypted. Treat the token like any other credential on your laptop.

## How changes reach your browser

Tampermonkey installs a new version automatically when `main` has a higher `@version`, usually
within a day. So `main` is protected:

- **Every change needs a pull request with one approval.** Admins can't bypass this, force pushes
  are blocked, and pushing a new commit dismisses earlier approvals.
- **CI must pass.** [`bin/check-userscripts.js`](bin/check-userscripts.js) fails any change that
  widens a script's reach: a new network host, running outside github.com, loading remote code
  (`@require`, `@resource`), a Tampermonkey permission outside the allowlist, `eval`, or
  `unsafeWindow`. The unit tests cover the inbox filter's decisions.
- **The CI workflow can only read the repo,** and the one GitHub Action it uses is pinned to an exact
  commit.

## If something goes wrong

- **To revoke a token,** delete it on [GitHub's token page](https://github.com/settings/personal-access-tokens).
  It stops working immediately.
- **To remove a script,** delete it in the Tampermonkey dashboard. That also deletes its saved token.
- **To report a problem,** open an issue in this repo, or message the team directly if it involves a
  leaked token.
