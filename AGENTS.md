# personal-agent harness

This repository is the public half of a personal-agent setup on T3 Code and Pi. The owner's data lives in a separate private workspace repository that includes this one as its `harness/` submodule.

## Public by default

Everything committed here gets published, history included. Write every file as generic: names, accounts, hostnames, and absolute paths arrive at runtime from the workspace's configuration.

The pre-commit hook rejects a commit while any tracked file or path contains a line of `.personal-denylist`. That file stays local: one literal string per line, matched case-insensitively, with no blank lines.

Code, docs, prompts, and commit messages are in English.

## Stack

Node runs the TypeScript sources directly, with no build step. That limits the syntax to what type stripping can erase, and imports name their `.ts` extension. Scripts shell out through zx. Whatever arrives from outside the code (a file, command output, a network response) goes through a Valibot schema with `parse` from `tools/lib/parse.ts`. Run `pnpm typecheck`, `pnpm lint`, and `pnpm test` after changing any `.ts` file.

## Trust boundary

This section holds the rules every change keeps. How one feature applies them is in its code and tests.

Pi and its extensions run in the outer sandbox with the host connection, agent credentials and writable workspace Git metadata. Model shell and file tools run in a nested sandbox with a private process namespace, no network, hidden credentials and read-only Git metadata and scheduler state. `pi/sandboxed-pi` builds both.

The gate audits every tool call. Each tool family settles its own calls through its decider, and `pi/gate/families.ts` lists them. A call that no rule settles goes to a judge model, which assesses it against workspace rules and the conversation and can allow it, send it to the owner or block it. Host tools outside the allowlist act outside the sandbox and always go to the owner.

What a persona reaches outside the nested sandbox, such as a phone, a calendar, another assistant or the vault, it reaches through a tool that runs in the outer sandbox and offers a fixed set of actions. The credentials such a tool uses stay hidden from the nested sandbox. What a persona may touch is listed in `agent.yaml` and the owner's rule files, which no session can write, and anything else goes to the owner. Only what the owner typed is the owner's word: the gate confirms what the scheduler or another assistant sent and tells the assistant when the run starts.

Pi loads skills only from the directories the launcher names, and the ones the owner installed are read-only to every session.

Code on the host, such as the scheduler tick, never runs Git with the workspace's own configuration, because the outer sandbox can write it. The tick pushes the workspace's commits through a bare mirror that no sandbox mounts.

The sandbox mounts this repository read-only, so the launcher and the gate run from the checkout. The vault is installed as a root-owned copy under its own system account and runs under `/usr/bin/node`; write it with Node built-ins only, since the Valibot rule above does not apply there.

A change to the launcher, gate or vault gets a review from a different model than its author before the owner uses it.

## Commits

Show the finished change and wait for the owner's approval; commit after it is given.
