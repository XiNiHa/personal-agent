# personal-agent harness

This repository is the public half of a personal-agent setup on T3 Code and Pi. The owner's data lives in a separate private workspace repository that includes this one as its `harness/` submodule.

## Public by default

Everything committed here gets published, history included. Write every file as generic: names, accounts, hostnames, and absolute paths arrive at runtime from the workspace's configuration.

The pre-commit hook rejects a commit while any tracked file or path contains a line of `.personal-denylist`. That file stays local: one literal string per line, matched case-insensitively, with no blank lines.

Code, docs, prompts, and commit messages are in English.

## Stack

Node runs the TypeScript sources directly, with no build step. That limits the syntax to what type stripping can erase, and imports name their `.ts` extension. Scripts shell out through zx. Whatever arrives from outside the code (a file, command output, a network response) goes through a Valibot schema with `parse` from `tools/lib/parse.ts`. Run `pnpm typecheck`, `pnpm lint`, and `pnpm test` after changing any `.ts` file.

## Trust boundary

Three pieces constrain the agents. `pi/sandboxed-pi` starts Pi inside a sandbox and decides what an agent can see. The Pi gate extension judges what leaves that sandbox. `vault/` holds the secrets that need a code from the owner.

The sandbox mounts this repository read-only, so the launcher and the gate run from the checkout. The vault is installed as a root-owned copy under its own system account and runs under `/usr/bin/node`; write it with Node built-ins only, since the Valibot rule above does not apply there.

A change to any of the three gets a review from a different model than its author before the owner uses it.

## Commits

Show the finished change and wait for the owner's approval; commit after it is given.
