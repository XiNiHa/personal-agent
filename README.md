# personal-agent

A harness for running always-on personal agents on [T3 Code](https://t3.codes) with [Pi](https://pi.dev).

The harness holds the generic parts: scripts, Pi extensions, the base system prompt, and installers. Your personas, memory, routines, and secrets live in a separate private workspace repository that includes this one as a `harness/` submodule.

Status: early work in progress. Linux with systemd only.

## How it works

Each assistant is a directory in the workspace and a project in T3 Code. Its sessions run Pi inside two nested [bubblewrap](https://github.com/containers/bubblewrap) sandboxes, and a gate extension audits every tool call: its own rules settle most calls, a judge model assesses the rest, and what reaches other people or is hard to undo comes to you as an approval card. A systemd timer wakes an assistant when a reminder or a routine is due, and pushes the workspace's commits. [AGENTS.md](AGENTS.md) describes the trust boundary.

## Requirements

- Linux with systemd, and T3 Code with a Pi instance
- Node 26 or later, and pnpm
- git, bubblewrap, age 1.3 or later, and `flock` from util-linux

## Setup

1. Create the workspace from a checkout of this repository:

   ```sh
   pnpm install
   node tools/init.ts ~/agent-workspace --persona work --persona life --timezone Europe/Paris
   ```

   It creates a Git repository that holds this harness as its `harness/` submodule, a directory for each persona, `agent.yaml`, and the agent's age key under `~/.config/personal-agent/`. Review what it created, commit it, and push it to a private remote. Running it again adds personas and keeps what is there. The commands below run from the workspace root.

2. In T3 Code, add a Pi instance whose executable is the absolute path of `harness/pi/sandboxed-pi`. Create a project for the workspace root and one for each persona directory, all on that instance.

3. Write each assistant's instructions in `personas/<name>/AGENTS.md`: who it is and what it is for.

4. Give the assistants a way to reach you. Notifications go to a Discord webhook, which is stored as a secret:

   ```sh
   node harness/tools/secret.ts set shared discord-webhook   # paste the URL, then press Ctrl-D
   ```

5. Install the scheduler, which runs every five minutes:

   ```sh
   harness/install/tick.sh
   ```

   Then give each persona a thread that the scheduler can wake. In a new thread of the persona's project, ask the assistant to create a scheduled task with a webhook trigger, bound to that thread, with a fresh session for each run and a prompt such as "The scheduler woke you. Handle what is due." The thread ID lets the scheduler hold a wake while that thread is working or you were just talking in it. Put the URL and thread ID the assistant reports in `~/.config/personal-agent/hooks.json`, readable only by you:

   ```json
   { "work": { "url": "https://…", "thread": "<thread id>" } }
   ```

Everything else is off until you set it up:

- **Judge model.** `gate.model` in `agent.yaml` names the model that assesses the calls the gate's rules do not settle. Without it, the session's own model does. `gate.budget` limits a run that nobody attends: its minutes, tool calls, cost and delegations.
- **Image generation.** List image models under `image.models` to let personas generate pictures and edit their earlier ones. The first model is the default. `image.per_run` limits each run to four calls unless you set it.
- **Vault**, for secrets that need your authenticator code each time they are used: `harness/install/vault.sh`.
- **Fastmail.** An assistant can read the owner's mail and calendars through [Fastmail's MCP server](https://www.fastmail.help/hc/en-us/articles/15869557281295). Create an API token for MCP, store it as the persona's `fastmail-api-token` secret, and set `fastmail: true` for the persona. With a token that may make changes, the assistant can also propose events, drafts and filing, and each change comes to you as a card that says what it applies to. A persona with Fastmail gets no Google Calendar tools.
- **Google Calendar.** Store an OAuth client as the persona's `google-oauth-client-id` and `google-oauth-client-secret` secrets, then run `node harness/tools/calendar-login.ts <persona>`. `calendar.backend` chooses between Google's Calendar MCP server (`mcp`, the default) and the Calendar API (`api`, read-only).
- **Brokerage.** An assistant can read holdings, assets, filled orders and realised profit from Korea Investment & Securities accounts; it has no way to place an order. List account names under the persona's `kis.accounts`, and store each one's `kis-<name>-app-key`, `kis-<name>-app-secret` and `kis-<name>-account` (the eight-digit account number followed by the two-digit product code) as the persona's secrets.
- **Phones.** Declare a device under `devices`, and list the apps a persona may use on it. Your rules for an app go in `apps/<package>.md`.
- **Asking each other.** Put each persona's T3 Code project id under its name as `project`. An assistant can then ask another one and read its answer.
- **Skills.** What you install under `.agents/skills` at the workspace root is available to every assistant and read-only to all of them.

An `agent.yaml` with these pieces looks like this:

```yaml
timezone: Europe/Paris
gate:
  model: provider/model
  budget:
    minutes: 60
    calls: 400
    cost: 5
    delegations: 8
image:
  models: [provider/image-model]
  per_run: 4
calendar:
  backend: api
devices:
  spare-phone:
personas:
  life:
    project: example-life
    devices:
      spare-phone:
        apps:
          - com.example.messenger
    calendar:
      # Events on these calendars are read without asking you.
      read_without_asking:
        - primary
    kis:
      accounts: [main]
secrets:
  recipients:
    - age1…
```

## License

AGPL-3.0-or-later
