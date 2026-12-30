# Equip

Equip manages AI agent skills and global instructions across your development computers. Choose skills in the dashboard, connect each computer once, and the background service installs the same selected revisions into detected agent profiles.

Signed-out visitors see an overview page first; **Explore the demo** opens the read-only sample workspace, and the dashboard brand link returns to the overview. The dashboard offers light, dark, and system themes and a ⌘K command palette.

Discovery and agent compatibility build on [Vercel Skills](https://github.com/vercel-labs/skills). Equip adds accounts, custom skill publishing, updates and rollback, local change review, and device receipts. Skills live in a canonical local store with agent symlinks wherever supported. Offline computers catch up when they reconnect; local edits require a decision before replacement. Idle workers check every 60–120 seconds, and visible dashboards check every 30 seconds. Unchanged checks read only version fields; skill content transfers when needed.

## Connect a computer

Create an account on your Equip instance, choose skills, then open **Connect computer** and copy its installation command. The macOS/Linux shell installer and Windows PowerShell installer install the CLI, runtime when needed, and background service, then start authorization. The background worker starts at boot on Windows and Linux when the system permits it (a boot-time scheduled task on Windows, user lingering on Linux) and otherwise at logon. When Windows runs the worker as a boot-time task, it can't use credentials Windows protects with your password, such as Git Credential Manager logins, so private sources resolve on another connected computer or when you run `equip sync` while logged on.

Press Enter to open the browser and approve the computer. Headless connections show a URL and device code. Once installed:

```sh
equip connect
equip connect --headless
equip status
equip sync
equip --help
```

Use the dashboard to inspect installation results, resolve local changes, publish instructions, and disconnect a computer with a choice to retain or remove managed files. Private repository credentials stay on each computer.

When local publishing is enabled, editing a managed global instruction file publishes it to your other computers. Conflicting local versions stay preserved for review.

Equip keeps every published revision of a skill or instruction file, with its time and source computer. After an edit, `equip note <name> "why"` publishes it and records the reason. `equip history` lists recent changes from any connected computer, `equip history <name>` lists one item's revisions, and `equip history <name> --diff [REV] [--from REV]` shows what changed. The dashboard's version history shows the same reasons and changes, and rolls back. Name instructions by title or as `AGENTS.md`.

Use `equip local remove <skill-name>` on a connected computer to delete a skill from Equip. Automatic sync removes unchanged managed installations on other computers as they reconnect. Edited and preexisting files remain preserved for review. This explicit command also works when automatic local publishing is disabled.

If a CLI update fails, `equip status` reports `lastUpdateError`. Skills continue syncing with the installed CLI.

`equip status` reports conflicted destinations in `lastError` and keeps `lastSync` at the last complete sweep. Each failure appears once per skill or instruction and message, with its destination count and the first five destinations, such as `ux-council: Canonical skill changed locally and was preserved (61 destinations: aider-desk, antigravity, … +56 more)`. `equip sync` prints the same lines after its count of synchronized installations and exits nonzero when any destination fails or conflicts.

## Claude chat, Cowork, and mobile

These apps read skills from your Claude account, not from your computer. Equip can keep a plugin there current through a private GitHub repository:

1. Create an empty private repository, and give the [Claude GitHub app](https://github.com/apps/claude) access to it.
2. On one computer that stays on and has Git signed in to GitHub over HTTPS, run `equip claude publish <owner/repo>`. Every enabled skill goes into one plugin, and later syncs publish only when a skill changes. Before each publish, Equip checks with GitHub that the repository is private, and stops if it isn't. Equip writes only `.claude-plugin/marketplace.json` and `plugins/equip`, and refuses a repository where either belongs to something else.
3. In Claude, open [Plugins](https://claude.ai/customize/plugins), choose **Add > Add marketplace**, pick the repository, keep **Sync automatically** on, and add the **equip** plugin.

Claude syncs a personal marketplace when a pull request is merged, but [not after a plain push](https://github.com/anthropics/claude-code/issues/93825). So Equip sends each change to an `equip/publish` branch, opens a pull request, and merges it itself. A required review or a failing check on that repository stops this.

`equip claude status` shows the last published commit. To see whether Claude has it, compare that with the commit under **Add > Manage marketplaces**. If Claude stays behind, choose **Check for updates** there. `equip claude stop` ends publishing. After connecting that computer to Equip again, repeat `equip claude publish <owner/repo>`.

Claude Code can load account plugins too, which would list each skill twice on a computer that Equip already syncs. If that happens, run `claude plugin disable equip@synced` there.

## T3 Code

T3 uses its native Codex and Claude providers to load instructions and skills. Equip discovers their homes from T3's `providerInstances`, using `T3CODE_HOME/userdata/settings.json` when set and `~/.t3/userdata/settings.json` otherwise. Enabled providers with omitted enablement or default homes are included. An explicit provider home takes precedence over its `CODEX_HOME` or `CLAUDE_CONFIG_DIR` environment override. Codex shadow homes and their shared configuration homes are both discovered; linked skill directories remain one physical sync target.

Global instructions synchronize as `AGENTS.md` for Codex and `CLAUDE.md` for Claude. Skills use the installed Vercel Skills integration's native destinations, including shared discovery where supported. There is no separate T3 copy of the policy or skill library. Project instructions stay local and additive. Restart a provider session after changing global instructions; a sync receipt proves the files are installed, not that an already-running agent has reloaded or obeyed them.

Run `equip sync`, then inspect the device's instruction locations and receipts in Equip. A conflicting local file or an `AGENTS.override.md` takes review rather than silent replacement. Check the provider's effective home when a skill appears in an ordinary CLI but not in T3. T3 settings must be readable by the Equip worker on the same computer; nonstandard service data directories need `T3CODE_HOME` in the worker environment too. Detection reads home settings without copying provider credentials or changing T3 account selection.

## Local improvement loop

CLI release 1.1.10 adds a local evidence ledger for task outcomes, explicit user feedback, and repeated baseline/candidate evaluations. It requires Node.js 22.20.0 or newer and uses built-in `node:sqlite` without new dependencies. Run `equip improve help` and confirm `feature: "improvement-loop"` before use; older CLIs may return status output instead.

```sh
equip improve help
equip improve record --file run.json
equip improve feedback --file feedback.json
equip improve summary --days 7
equip improve evaluate <experiment-id> --runner /absolute/trusted-runner.mjs --repetitions 3
equip improve compare <experiment-id>
```

The ledger lives at `$EQUIP_HOME/improvement/ledger.sqlite`. The installed `equip` wrapper sets `EQUIP_HOME` to `~/.equip/state`; without it, the default is `~/.equip`. Evidence stays local and separate from account sync. Missing user feedback stays unknown. Configuration snapshots identify declared inputs, not proof that a model loaded them. Evaluation runs only an explicitly supplied trusted runner in an environment you isolate; it provides no OS sandbox, automatic model calls, or recurring schedule.

Use the discoverable [improve skill](skills/improve/SKILL.md) for the full loop. Its [payload and runner examples](skills/improve/references/ledger.md) cover recording, case creation, experiment setup, and keep/revert decisions. Payloads follow [the CLI types](cli/improvement/types.ts). All commands return JSON; payload commands also accept `--file -` for stdin. Use `equip improve export --directory <new-private-directory>` and `equip improve import --directory <private-directory>` for chunked backups beyond single JSON input limits. Keep private payloads and exports outside the repository.

## Develop locally

Requires Node.js 22.20 or newer and npm.

```sh
npm ci
npm run build:cli
npm run dev
```

Open http://127.0.0.1:5173. The API listens on port 4310 and defaults to SQLite in the ignored `.equip-data` directory. Use a fresh `EQUIP_DATA_DIR` when testing against an existing checkout. The dashboard provides the local connection command.

```sh
npm test
npm run typecheck
npm run build
```

## Hosting and boundaries

The hosted setup uses Vercel for the dashboard, Railway for the API, Supabase PostgreSQL for persistence, and Resend for email. The Vercel build requires `EQUIP_API_URL` pointing to the API's HTTPS origin. The API uses `EQUIP_DATABASE_URL` for PostgreSQL and `EQUIP_PUBLIC_URL` for its public dashboard origin. Production CLI releases require `EQUIP_RELEASE_PRIVATE_KEY_V2`, an Ed25519 key matching the primary public key in `RELEASE_PUBLIC_KEYS` in [cli/update.ts](cli/update.ts); it signs `/cli/manifest/v2`, which the CLI and installers fetch. Self-hosted releases need their own signing key and corresponding CLI trust keys. Configure secrets in your hosting environment; keep credentials and local data out of Git.

PostgreSQL queries have a 30-second client deadline, separate from the 10-second pool acquisition limit. Failed transaction connections are discarded without replaying writes. Health reports database readiness; a background update failure is logged and retried at the next scheduled tick.

Device presence and configuration are stored separately from sync receipts. Local file snapshots are saved once per account and shared by matching receipts and instruction locations; account exports still include their full contents. Existing device reports migrate transactionally at startup. Stop older API processes before this first migration; pre-migration binaries cannot read the new report layout.

Vercel deployments from `main` are disabled for now; preview branches remain enabled. The existing hosted preview is restricted to personal access. A public repository does not make that instance a public registration service.

Connecting a computer installs into local agent destinations. Separately hosted agent sessions and account skill libraries require their supported import or publishing mechanism; unavailable integrations and native instruction limits are shown explicitly. Account uploads remain manual where no supported publishing API exists.

## License

Equip's source is [MIT licensed](LICENSE).
