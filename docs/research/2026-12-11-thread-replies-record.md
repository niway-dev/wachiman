# Thread replies: the record behind the decisions

This page keeps the evidence and the longer reasoning behind [thread replies](../features/thread-replies.md):
why a reply is answered without waiting for a push, why Wachiman never resolves a thread, and what is
still unverified. The feature doc holds the current rules.

## Why replies are answered without a push: kaipu-record #475

On kaipu-record#475 the author replied "Fixed in 1bcab524" to both Wachiman threads. An inline reply
is a `pull_request_review_comment` event, which then started nothing, so neither got an answer; the
engine read replies only inside the next review run. The two competitors on the same pull request
answered within minutes. The review body even said "Reply in a comment's thread to answer it"
([evidence](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-10-31/pr-475.md)).

Rejected: read replies only on the next push. A reply without a push stays unanswered, which is the
failure on #475.

On the same pull request Pullfrog called a fix with two bugs "addressed cleanly". A wrong resolve
hides the warning; this is why a reply reports and never resolves.

**Timing behind the reviewed-head gate.** The author's agent replies about 13 s after it pushes. The
push's review reads the same replies, so a thread run on an unreviewed head would answer them twice.
With one concurrency group and `cancel-in-progress`, that reply would also cancel the push's review.

## Why Wachiman never resolves a thread

Pullfrog resolves its own threads during incremental reviews when the model judges them addressed. It
leaves them open when unsure, because "false-positive resolutions erode trust faster than false
negatives".

The owner's reply often comes from an agent acting under the owner's identity. A model that judges
"fixed" and a model that wrote the fix can agree on the same mistaken premise, so their agreement is
not verification.

**What it gives up.** Never resolving means the thread list grows: the owner, or the owner's reply
agent, has to resolve the threads the model reports as addressed, or the list becomes noise.

**What could change it.** Automatic resolution on model judgment needs a measured false-resolution
rate (under about 5% wrong in a sample of 50 or more "appears addressed" replies). A later opt-in
setting could then offer it to teams that want it; it is not built.

## Status unclear (owner to confirm)

- **Secrets on `pull_request_review_comment`.** GitHub documents that same-repository runs of this
  event get the repository's secrets, like `pull_request`. When thread runs shipped, this was to be
  verified on the first real install before thread replies were called done. No record of that
  verification exists in this repository.

## Out of scope

- Reading other bots' comments. A thread run reads Wachiman's own threads and replies from people with
  access, never another bot's comments, so its judgment stays independent of other reviewers.
