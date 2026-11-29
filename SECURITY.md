# Reporting a security problem

ExecWard runs scripts written by an AI model in a sandbox and checks every tool call
they make. If you have found a way round any of that, the project owner wants to know.

## How to report

Use GitHub's private reporting for this repository: open the **Security** tab and choose
**Report a vulnerability**. The report is seen only by the project owner until it is
fixed.

Please do not open a public issue for a security problem.

## What helps

- What you did, step by step, and what happened.
- The script or request, if there is one.
- What you think an attacker could gain.

## What to test, and what not to

- Test your own copy. The code and its tests are here (`npm ci`, then `npm test`).
  Running the sandbox itself needs your own Cloudflare account.
- Do not test the owner's deployed service, and do not test Cloudflare's platform
  through it. Neither is yours to attack.

## What to expect

One person maintains this project. There is no paid bounty. A report gets a reply,
credit in the fix if you want it, and a record of what was done in `docs/reviews/`.

## What has and has not been reviewed

This project has not had a security review by a person. It has been reviewed by AI
models (`docs/reviews/`), it has a suite of scripted attacks that runs against the
deployed system, and GitHub's code scanning reads each change. A brief for a human
review is in `docs/governance/security-review-brief.md`; none has been commissioned.
