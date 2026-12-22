# Security Policy

## Supported Versions

`@hivecommons/pluk` is published to npm on an automated release train: every
push to `main` that bumps `package.json`'s version is tagged and published as
the new `latest` dist-tag. There are no maintenance branches.

| Version | Supported |
| ------- | --------- |
| latest published npm release | ✅ |
| earlier `0.x` releases | ❌ |

**Only the latest published npm release receives security fixes.** Fixes land
on `main` and ship in the next release; they are not backported to earlier
`0.x` versions. Operators on an older install must upgrade to `latest` to
receive a fix. When preparing a report, please test and report against the
latest published version.

## Reporting a Vulnerability

Please do not report security vulnerabilities through public GitHub issues,
pull requests, or discussions.

Report it privately through one of these channels:

- Email **security@hivecommons.dev** — the contact published in the
  organization's [security.txt](https://hivecommons.dev/.well-known/security.txt).
- GitHub private vulnerability reporting, if it is enabled for this repository:
  *Security* tab → *Report a vulnerability*.
- Otherwise, contact a repository maintainer directly (see the maintainers
  listed on the [hivecommons organization](https://github.com/hivecommons)).

Please include:

- The affected component and the commit or published npm version. Only the
  latest published release is in scope (see [Supported Versions](#supported-versions));
  please test against it before reporting.
- A description of the issue and its potential impact.
- Steps to reproduce, with any proof-of-concept or logs.

## What to Expect

We aim to acknowledge reports within 5 business days, investigate, and
coordinate a fix and disclosure timeline with you. Please allow a reasonable
time to remediate before public disclosure.
