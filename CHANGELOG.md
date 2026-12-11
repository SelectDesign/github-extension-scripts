# Changelog

What changed in each release, for the people using the scripts.

## Noise-Free Inbox

### 1.3.0

First release from this repo. Install it from the [README](README.md#install). If you installed an
earlier copy by hand, delete it from the Tampermonkey dashboard first so you don't run both.

- Updates itself from this repo.
- Works with a read-only fine-grained token: Pull requests Read and Contents Read.
- Dismisses notifications whose only new activity is sub-PRs you already approved being merged into
  the PR's branch.
- Keeps notifications on merged or closed PRs when someone @-mentions you afterwards, or when a person
  comments on your own PR after it closes. Earlier versions dismissed every merged or closed PR.
