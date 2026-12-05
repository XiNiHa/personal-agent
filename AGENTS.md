# personal-agent harness

This repository is the public half of a personal-agent setup on T3 Code and Pi. The owner's data lives in a separate private workspace repository that includes this one as its `harness/` submodule.

## Public by default

Everything committed here gets published, history included. Write every file as generic: names, accounts, hostnames, and absolute paths arrive at runtime from the workspace's configuration.

The pre-commit hook rejects a commit while any tracked file or path contains a line of `.personal-denylist`. That file stays local: one literal string per line, matched case-insensitively, with no blank lines.

Code, docs, prompts, and commit messages are in English.

## Stack

Node runs the TypeScript sources directly, with no build step. That limits the syntax to what type stripping can erase, and imports name their `.ts` extension. Scripts shell out through zx. Whatever arrives from outside the code (a file, command output, a network response) goes through a Valibot schema with `parse` from `tools/lib/parse.ts`. Run `pnpm typecheck`, `pnpm lint`, and `pnpm test` after changing any `.ts` file.

## Trust boundary

Pi and its extensions run in the outer sandbox with the host connection, agent credentials and writable workspace Git metadata. Model shell and file tools run in a nested sandbox with a private process namespace, no network, hidden credentials and read-only Git metadata and scheduler state. The gate audits tool calls. A call that its rules do not settle goes to a judge model, which assesses the call against workspace rules and the conversation. The judge can allow the call, send it to the owner or block it as critical. Host tools outside the allowlist act outside the sandbox and always go to the owner. Pi loads skills only from the directories the launcher names. Skills the owner installed are read-only to every session, and a persona's own skills change only through a judged tool that, when it has to ask, shows the owner the draft as a file. A persona reaches a phone only through a trusted tool that runs the host's device client in the outer sandbox. The client's token can drive every device the host manages, so the inner sandbox does not see it and the tool offers a fixed set of actions. The tool reads and touches only the apps that `agent.yaml` lists for that persona on that device; any other screen goes to the owner. The owner's rule files for an app reach the judge with each call made in it. A device that `agent.yaml` marks `ask` is the owner's own phone: every open goes to the owner and a scheduled run cannot open it. The tool never turns it off or stops its apps, and it switches the keyboard only for the moment it enters text. While a session holds that phone, the gate keeps its screen from timing out by sending one fixed command through the host's adb server. A persona's `data` directory holds its tables and is read-only to its shell and file tools. Only the `sql` tool writes it, running the model's SQL in the nested sandbox with the database engine confined to a scratch directory. The gate lets a statement that reads or only adds rows through and sends any other to the judge, and the tool refuses a statement that does more than its class allows. A persona's calendar tools reach Google in one of two ways, chosen by `calendar.backend` in `agent.yaml`. Through Google's Calendar MCP server, Google asks for a confirmation where its policy requires one, and the tool takes it to the owner or, for the events of a calendar that `agent.yaml` lists for the persona, answers it itself. Through the Calendar API there is no such confirmation, so the tools only read: the gate lets through the events of a listed calendar and sends every other call to the owner. Only the outer sandbox mounts the vault socket. Its trusted tool asks the owner for a one-time authenticator code for each read or write and returns a requested value to the model.

Code on the host, such as the scheduler tick, never runs Git with the workspace's own configuration, because the outer sandbox can write it. The tick pushes the workspace's commits through a bare mirror that no sandbox mounts.

The sandbox mounts this repository read-only, so the launcher and the gate run from the checkout. The vault is installed as a root-owned copy under its own system account and runs under `/usr/bin/node`; write it with Node built-ins only, since the Valibot rule above does not apply there.

A change to the launcher, gate or vault gets a review from a different model than its author before the owner uses it.

## Commits

Show the finished change and wait for the owner's approval; commit after it is given.
