# Changelog

What changed in each release, for the people using the scripts.

## Noise-Free Inbox

### 1.3.1

- Dismisses a PR in a stack when the whole stack was only rebased. Earlier versions kept it every
  time, because the rebase also rewrote the branch the PR is based on.
- When a rebased PR's diff did change, the decision log names the files that changed. GitHub can't
  open the old commit from the inbox, so this is the only place that says what changed.

### 1.3.0

First release from this repo. Install it from the [README](README.md#install). If you installed an
earlier copy by hand, delete it from the Tampermonkey dashboard first so you don't run both.

- Updates itself from this repo.
- Works with a read-only fine-grained token: Pull requests Read and Contents Read.
- Dismisses notifications whose only new activity is sub-PRs you already approved being merged into
  the PR's branch.
- Keeps notifications on merged or closed PRs when someone @-mentions you afterwards, or when a person
  comments on your own PR after it closes. Earlier versions dismissed every merged or closed PR.
- Keeps a merged PR that was still waiting on your review, so a PR merged after someone else's
  approval doesn't leave your inbox before you've seen it.
- Shows an alert over the inbox when the script can't do its job: no token, a rejected token, PRs it
  couldn't check, or notifications GitHub wouldn't mark done. Earlier versions only logged these to
  the browser console. You can dismiss the alert for a day.
- Shows a row again if GitHub didn't mark it done. Earlier versions hid it either way.
- Keeps a PR that's waiting on your review when it's rebased or merges `main`. Earlier versions
  dismissed it, so restacking a stack you hadn't reviewed yet cleared it from your inbox.
- Dismisses a review request still in your inbox after you reviewed, when nothing has happened since.
- Skips rows it kept earlier when their notification hasn't changed, so reloading the inbox makes
  far fewer GitHub requests. The decision log shows how long each check and each pass took.
- Stays off in the Done view, where every notification is already done.
- Click `dismissed N, kept N` to see why each notification was dismissed or kept, step by step, for
  the last 14 days. Copy an entry into an issue to report a wrong dismissal.
