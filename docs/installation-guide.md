# Installation and maintenance

Use this guide to install, open, update, repair, or remove Saturday. For assistant-led execution, also read the [agent guide](agent-guide.md). For connecting a client after installation, use the [assistant guide](assistant-guide.md).

Saturday is preparing its first published release. Setup preserves existing data and rejects incompatible storage unchanged. See the [compatibility policy](contributing.md#release-and-compatibility-policy) and [provisional support matrix](contributing.md#provisional-support-matrix).

## Requirements

Version `0.1.0` is the frozen first release baseline but is not yet published, and later versions are in development. Automated macOS checks and an isolated managed installation have passed; Windows/Ubuntu and real desktop/client/device acceptance remain user tests. Until a release is published, installations follow `main`; once one exists they move to releases when that is a step forward (see [Updates](#updates)).

The managed installer targets macOS 14+ (Apple silicon/x64), Windows 11 x64, and Ubuntu 22.04/24.04 x64 with graphical GNOME. Platform, reboot/login and accessibility certification remains pending.

Installation needs network access for runtime/dependency downloads. The bootstrap provisions a verified private Node/npm runtime without replacing global tools or requiring administrator access. Git is unnecessary for app installation, but required for Git-sourced extensions.

| Platform           | Shell prerequisites                                                |
| ------------------ | ------------------------------------------------------------------ |
| macOS              | curl, tar, shasum                                                  |
| Linux              | curl, tar, sha256sum                                               |
| Windows            | curl.exe, tar.exe, certutil.exe; Windows Script Host for shortcuts |
| Source development | Node.js 22.13+ and npm 10+; Git to clone the repository            |

## Managed installation

Download and extract the selected repository revision, then open Terminal or Command Prompt in that folder:

```sh
# macOS or Linux
sh install.sh --source .
```

```bat
rem Windows Command Prompt
install.bat --source .
```

The installer prepares its private runtime, installs dependencies, builds web/MCP, initializes or validates storage, prepares optional PDF export, and opens Dashboard after readiness. It reports the actual URL, data/descriptor paths, and desktop shortcut or exact reopen command.

Use the **Saturday** shortcut on the desktop afterward. It shows the Saturday icon and, on Windows, the tooltip “Saturday Career Dashboard”. If another item is already named Saturday it is left alone and the shortcut is named “Saturday (2)”; shortcuts from earlier versions (named “Open Saturday …”) are replaced. The Linux start-at-login entry is named Saturday with the same icon; an entry written by an earlier version is recognized and renamed the next time the installation updates. The macOS icon has the standard margin and shadow. Windows caches icons, so an old icon can linger until you sign out and in. Linux may require **Allow Launching** on the generated desktop file. If shortcut creation is blocked, use the printed fallback; installation does not bypass OS protections. Closing the browser or launch terminal leaves the background UI running.

Fresh storage seeds the eight default workflow stages and internal metadata only; jobs, people, tags and documents start empty. Keep the same descriptor/data paths when reopening or repeating setup.

Repeating installation reuses the installed code, data, and login settings. Use the [update workflow](#updates) to change builds. After uninstall, reinstall reuses retained data, or creates a fresh workspace if data was explicitly deleted.

Without `--source`, the installer resolves official GitHub `main` to one exact commit and verifies the downloaded source against its Git tree/blob identities. That route requires the installer revision to be available upstream.

### Installer options and retries

`SATURDAY_INSTALL_ROOT` selects an absolute custom root. Supported options include `--root`, `--source`, `--commit <full-sha>`, `--no-open`, `--json`, `--skip-pdf`, and `--retry-pdf`; macOS/Linux also support `--desktop <folder>`. Set `SATURDAY_NONINTERACTIVE=1` in Windows for assistant-run commands so errors do not wait at the window-close prompt.

PDF setup can fail without preventing basic app use. Rerun the same installer with `--retry-pdf` to download/validate Chrome, or `--skip-pdf` to omit it deliberately. Managed Chrome uses the installation's shared cache. Linux also needs Chrome's platform libraries/fonts; retain its sandbox.

Repeat the same command after an interrupted setup. Downloads/setup failures retain data. Preserve unfamiliar locks, publication journals, and recovery directories rather than deleting them to force progress. Missing initialized storage requires recovery; recreating the descriptor is not a repair.

## Source checkout

For development:

```sh
git clone https://github.com/kennysantanu/saturday.git
cd saturday
npm run setup
npm run open
```

Setup installs dependencies, prepares optional PDF support, builds both web/MCP, and initializes or validates storage. Repeating it preserves data and records step results/logs for retry. A configured missing descriptor or existing managed storage without a descriptor stops setup for recovery rather than creating a replacement identity. `npm run dev` starts the loopback development server; `npm run open` opens the production build in the background.

`npm run setup:pdf` installs Puppeteer's Chrome. Source setup options `--skip-dependencies`, `--skip-build`, and `--skip-pdf` deliberately skip those steps; they do not establish readiness. Production needs its runtime dependencies, including Puppeteer/ZIP packages, alongside the build. Development and verification commands are in [Contributing](contributing.md#commands-and-verification).

## Data locations and installation descriptor

Managed installations separate app, runtime, and data under these per-user roots:

| OS      | Installation root                                                                             |
| ------- | --------------------------------------------------------------------------------------------- |
| macOS   | `~/Library/Application Support/Saturday`                                                      |
| Windows | `%USERPROFILE%\Saturday`                                                                      |
| Linux   | `$XDG_DATA_HOME/saturday` when XDG_DATA_HOME is absolute; otherwise `~/.local/share/saturday` |

New Windows installs use `%USERPROFILE%\Saturday` so assistant-run setup avoids packaged-app redirection of `LocalAppData`. Existing installations in `%LOCALAPPDATA%\Saturday` are reused when the new default has no workspace; existing data or an interrupted installation without a descriptor still requires recovery. No workspace is moved. An explicit custom root selects that installation instead. For a managed `--source` install, keep the installation root outside the source checkout.

Source setup defaults to `data/saturday.db` and `data/files/` inside the repository. Before initial source setup, use `SATURDAY_DB_PATH` and `SATURDAY_FILES_PATH` to select other locations; relative values resolve from the project root. Extension paths can also be configured as described in the [extension guide](extension-guide.md#independent-backup-and-restore). Source setup preserves existing paths without relocation.

`installation.json` records installation identity, runtime/code/storage paths, build, port, and setup state. Source setup stores it beside the database; managed bootstrap stores it at the installation root. Use the same `SATURDAY_INSTALLATION_PATH` for web, CLI, and MCP. Descriptor paths take precedence; conflicting path overrides fail. Do not delete/edit the descriptor to bypass missing-store errors.

**Settings → Local database** shows actual storage locations and Open folder. Diagnostics includes build, storage versions, descriptor, backup/recovery, and log paths. Data and local backups are unencrypted; download copies elsewhere. See [backup and restore](user-guide.md#backup-and-restore) for UI workflows and the [agent recovery commands](agent-guide.md#backup-and-recovery-commands) for CLI/offline recovery.

### Running commands for a managed installation

Use the descriptor's absolute `node_path` with scripts under `code_root`, rather than assuming global Node points to this installation. Replace the placeholders below with actual paths:

```sh
"<node_path>" "<code_root>/scripts/start.mjs" open --installation "<descriptor>" --json
"<node_path>" "<code_root>/scripts/assistant.mjs" config --installation "<descriptor>" --format json
```

`start.mjs`, `install.mjs`, `assistant.mjs`, and `access.mjs` accept `--installation`. For scripts without that option (including status, backup, restore, files, and extension commands), set `SATURDAY_INSTALLATION_PATH` in their environment. Use absolute script paths outside `code_root`.

Maintenance examples below use `node scripts/...` for readability; substitute managed paths as above. When parsing output, invoke scripts directly because npm may add a banner. Setup's `--json` emits one final result on stdout and progress/logs on stderr.

## Open, stop, and restart

Use the desktop shortcut, the installer's reopen command, or these source-checkout commands:

| Command                    | Purpose                                                          |
| -------------------------- | ---------------------------------------------------------------- |
| `npm run open`             | Start/reuse the background UI and open Dashboard after readiness |
| `npm run status -- --json` | Verify installation/build readiness and report the actual URL    |
| `npm run restart`          | Request a UI restart                                             |
| `npm run stop`             | Stop only this installation's UI                                 |
| `npm run start`            | Production start with foreground control when creating a server  |

Open reuses an existing owned UI. Occupied preferred ports fall back to another local port without stopping unrelated apps. Closing the browser leaves the background server running. Ctrl-C stops a server created by foreground `npm run start`.

**Settings → Saturday server** provides Restart and confirmed Stop. Active data operations or backup streaming can block these controls; wait for completion before retrying. Stop/restart acknowledge requests; after restarting, use `node scripts/status.mjs --json` to verify `/health` readiness and identity. The UI polls readiness and reloads, or shows log/reopen guidance on timeout. Without JavaScript, reopen/reload after readiness.

The supervisor owns only the UI. Stopping or restarting it does not stop client-owned MCP or require an MCP reconnect. Code updates do require reconnecting MCP to load new code. Ownership/credentials/state live under `<data_root>/server.state/`; keep `server.json` private and never share controller tokens.

## LAN access and startup

Normal use is **Saturday desktop shortcut → Settings → LAN access → Allow LAN access → warning → Restart now/Later → Phone address**. See [LAN access](user-guide.md#lan-access) for the phone workflow and connection help. Both LAN access and password login default off; either can be enabled independently.

The owned supervisor reads the saved preference for every web-process start, including restart, desktop shortcut, and Start at login. Local-only mode binds `127.0.0.1`; LAN mode binds `0.0.0.0` for IPv4. The local browser/readiness URL remains loopback. Port reservation checks the intended bind address and falls back to a free port without killing unrelated processes. Opening a running instance reuses its current mode even if a different preference is pending. The supervisor’s control listener always stays on loopback.

The production entry `scripts/web.mjs` serves the built adapter handler with literal local/interface hosts, the actual request origin, and actual socket identity. It overrides its internal protocol header and ignores forwarded identity/origin headers; SvelteKit CSRF checks remain enabled. Non-local Settings responses use explicit allowlists that omit the installation descriptor, filesystem paths, logs, `poll_url`, assistant configuration and notices, raw receipts/errors, branch/recovery artifacts, and control metadata while preserving ordinary permitted actions (including path-free backup previews). Remote browsers cannot invoke host-only controls (server restart/stop, login startup, access/password changes, opening folders, Retry start, Repair, Uninstall, branch moves, `/health`, or unscoped installation progress), including with forged loopback/proxy headers or password protection off. Signed-in LAN browsers may check for, start, and follow ordinary updates when both saved and running LAN modes and password login are enabled (see [Updates](#updates)). Phone addresses refresh from current IPv4 interfaces and show the actual port, including VPN/virtual candidate labels. HTTPS/proxy deployment and public hosting are outside this feature.

The developer server and `npm run preview` stay on loopback. To apply a LAN setting from a development checkout, stop the dev/preview server and open the production build through the Saturday shortcut or `npm run open`. The UI explains this when an owned restart is unavailable. A failed reconnect can mean a changed port or a failed restart; use the desktop shortcut to open the actual address and inspect Settings/Diagnostics.

For explicitly authorized host-terminal maintenance, `access.mjs` supports:

```sh
node scripts/access.mjs status --json
node scripts/access.mjs lan --enable --confirm --json
node scripts/access.mjs lan --disable --json
```

For installed copies, use the private runtime and `--installation "<descriptor>"` as described above. LAN preference commands save for the next restart without stopping the UI or changing password/session state. Status includes saved/effective mode, restart-required state, and current candidate phone addresses. LAN commands refuse competing installation operations. Password/timeout maintenance still requires confirmed web shutdown; local credential disable/recovery also saves LAN off. No command changes firewall/router settings.

LAN mode allows reachable devices on all IPv4 interfaces, not just the current Wi-Fi. Use trusted networks. HTTP does not encrypt credentials, session cookies, or records; password protection controls application access independently. No preferred-port setting, npm dependency, or career database migration is added.

## Password login and local recovery

Configure optional browser protection through **Settings → Password login**, after opening the installed desktop shortcut. See the [user guide](user-guide.md#password-login) for inactivity, No expiration, logout, and restart behavior. Source developers must run setup to persist an installation descriptor before changing sign-in settings.

Access preferences and the password verifier live in `<data_root>/access.json`, with an initialization marker in `installation.json`. Sessions exist only in the web process. These settings are independent of career database migrations and excluded from career database/file/extension backups. Repeated setup, retained-data reinstall, and ordinary updates retain them; deleting owned user data during uninstall removes them. Missing or corrupt initialized access settings block UI startup rather than opening unprotected records.

The following local-owner maintenance commands are for an authorized agent or technical support, not ordinary startup. Substitute the managed installation's `node_path`, `code_root`, and `--installation <descriptor>` as described above:

```sh
node scripts/access.mjs status --json
node scripts/access.mjs timeout --hours 2 --json
node scripts/access.mjs timeout --no-expiration --json
node scripts/access.mjs disable --confirm --json
node scripts/access.mjs recover --confirm --json
```

Mutating authentication commands stop an owned UI and verify it has exited, then hold the lifecycle maintenance guard while saving. A competing operation/shutdown failure refuses the change. An independently launched development/preview UI must be stopped first; current local MCP may remain connected. Processes without an identified runtime role must stop before access maintenance. The command leaves the UI stopped; use the **Saturday** shortcut afterward. `recover --confirm` explicitly clears password protection, repairs the access settings file, and saves LAN off while retaining career data. It refuses linked settings files. No browser endpoint can reset a forgotten password.

`set-password --stdin` accepts JSON containing `password` and `confirm_password` through protected standard input. It follows the same stop/save rules. Never put passwords in command-line arguments, shell history, diagnostics, or assistant configuration. Results are JSON with account-enabled status and inactivity hours; no verifier, cookie, or plaintext password is returned.

### Locked out of Saturday

If you are signed in and know the current password, use **Settings → Password login → Disable password login** on the server computer and confirm. This takes effect immediately without stopping Saturday.

Forgotten-password recovery is command-line-only. Run the command on the computer hosting Saturday, using an OS account allowed to manage that installation. Saturday's MCP tools cannot disable, reset, or change browser authentication. An AI agent must have a separate terminal/process capability on the server computer; a connection to Saturday through MCP is insufficient. There is no browser recovery endpoint or recovery desktop launcher.

1. Open a terminal on the server computer (Command Prompt on Windows). Locate its `installation.json` using [Data locations](#data-locations-and-installation-descriptor). Source setup normally keeps it in `<Saturday folder>/data/installation.json`; custom database paths keep it beside the database.
2. Read `node_path` and `code_root` from that descriptor. Run the following command there, replacing all three placeholders with absolute paths:

   ```sh
   "<node_path>" "<code_root>/scripts/access.mjs" disable --installation "<descriptor>" --confirm --json
   ```

   For a source checkout with Node available, run `node scripts/access.mjs disable --confirm --json` from the Saturday folder instead. The old password is not required. Do not send passwords to an AI agent or paste them into this command.

3. Confirm the result reports `ok: true` and `password_enabled: false`. The command stops the owned UI, clears password protection, saves LAN off and leaves Saturday stopped. If it refuses because an independently launched development/preview server is still running, stop that server and retry. Wait for any installation operation to finish rather than removing its locks.
4. Open the **Saturday** desktop shortcut again. It opens without a password. Optionally enable a new password through Settings. Career records, documents, and backups are preserved.

If access settings are missing/corrupt, use the same invocation with `recover --confirm` instead of `disable --confirm`. Recovery also resets inactivity to its default and keeps LAN off. Preserve `installation.json`; do not delete credentials/settings files or edit initialization markers to bypass protection. A missing/invalid installation descriptor needs setup repair, not password recovery.

With protection enabled, updates must advertise `saturday.access_api: 1`; an incompatible candidate is refused rather than silently dropping login protection. With a saved LAN preference, candidates must also advertise `saturday.lan_api: 1` so a build cannot silently ignore network startup settings. The installer’s optional password support adds no npm dependency or career database migration. LAN access is configured separately as described above; HTTPS is not added.

## Start at login

**Settings → Saturday server → Start at login** is off by default. Save the checkbox to start the UI after sign-in without opening a browser. Reinstall preserves actual startup registration. Stop leaves Saturday stopped until you reopen it or sign in again; it does not automatically respawn.

From the installation's runtime:

```sh
node scripts/start.mjs login --json
node scripts/start.mjs login --enable
node scripts/start.mjs login --disable
```

The first command reads actual OS registration. Enable/disable affects only this installation's per-user startup. If the OS reports the feature unavailable, use the shortcut/CLI and retain the diagnostic message.

## Updates

Use **Settings → Updates → Check for updates**, review the installed and target versions and short commits (plus **See changes since your build**), then confirm **Update Saturday**. Checks and updates are manual. Settings renders one status region for the current update state: idle, checking, available, up to date, blocked, updating by step, restarting and verifying, ready, failed, restart failed, or recovery required. Active work and unresolved recovery take precedence over check results. A check expires after 15 minutes or is consumed once installed; Settings then asks you to check again. A failed, stale, or blocked check never reports the app as up to date. For equal versions on a tracked branch, Settings shows **Newer _branch_ build available** only when Git ancestry proves the branch head is ahead; unknown, diverged, installed-ahead, and held-release outcomes remain distinct.

Updates can run while a compatible assistant is connected. Preflight checks leases at admission and again before building, allowing genuine v2 MCP runtimes advertising `drain_api: 1` and the verified owned web server while blocking older v2 runtimes without cooperative drain, live legacy leases, unverified leases, and unmanaged or extra web servers with distinct guidance. After staging, the controller places a non-persistent maintenance fence with one shared two-minute deadline for admitted web requests and streamed responses, active backup locks, and every connected MCP runtime. New writes and assistant tool work are refused with retryable guidance while active work finishes. If work outlasts the deadline or a blocker appears, the fence is released without issuing an exit instruction so active connections stay open and the web listener stays up. Once everything is quiet, connected MCP runtimes flush final stdout writes, close cleanly, and exit; the controller then stops the owned web child under its live claim, captures verified backups, validates migrations on disposable copies, writes the `prepared` journal, atomically promotes the same fence token to persistent, and only then performs the first live rename. If saved LAN access differs from the running server, restart Saturday in **Settings → Server** before updating so network access does not change unexpectedly. Updates require candidates advertising `saturday.strict_port_api: 1` at both check and staging.

Managed setup installs a persistent, dependency-free `mcp-entry.mjs` launcher beside `installation.json` and records its contract version, pinned Node executable, and file digest under `mcp_launcher` in the descriptor. Because `mcp-entry.mjs` resolves its adjacent descriptor at runtime, managed assistant configuration needs only the pinned Node command and `mcp-entry.mjs` argument (no mutable storage or runtime paths). Existing managed connectors updated from earlier builds need a one-time configuration refresh (`--replace --confirm` for JSON clients) to switch to the persistent launcher. Once configured, an open assistant session stays connected across ordinary checked updates: each child retires at an acknowledged stdin cutoff, and the launcher starts the replacement child on the current descriptor's Node as soon as publication commits (or is proved unchanged), both journals clear, and startup admission and storage checks pass—even before the web UI finishes restarting or if web restart fails (`restart_failed`). Candidates on launcher-enabled installations must also declare `saturday.mcp_launcher_api: 1` at check, staging, and child startup. Source checkouts and direct `build/mcp/index.js` entries keep working and exit cleanly at retirement, requiring client redial or **Reconnect Saturday**. Cold launches wait up to 25 seconds; established sessions wait up to 5 minutes past retirement (and up to 30 minutes total while the matching update controller remains alive). Foreign or edited files at `mcp-entry.mjs` are preserved and reported rather than overwritten (during updates, branch moves, and repair, a launcher conflict is reported as a warning without blocking completion). Branch switching, standalone Repair, and Uninstall retain strict stop-first gates and refuse connected assistants rather than cooperatively draining them.

During an update restart, Saturday holds its startup reservation across stop and restart and binds strictly to the original port and LAN mode without falling back to another port or terminating unrelated listeners. It verifies the expected installation, new server generation, LAN mode, endpoint, installed build ID and full commit (when known), and healthy storage over loopback `/health` before reporting completion, retrying a transient startup failure at most once after waiting for the owned web child, supervisor, and `controller.lock` to clear. Ordinary starts and restarts retain port fallback.

Publication and startup verification are separate. If a failure occurs before publication moves any files and the original installation is proved intact, Saturday clears the unused journal, persists unchanged publication proof before releasing the fence, and verifies restarting the unchanged build on its original endpoint; connected managed launchers resume on the unchanged build. If the update controller dies during backup before journal preparation while the receipt is still pending, both a waiting launcher and a cold launch prove the installed build unchanged against the prior build and resume while the operation stays `interrupted` for status and a new checked update remains available. If publication is interrupted after files move or evidence is uncertain, the journal and backups are retained for host **Repair now** (waiting if live storage setup is still finishing). If publication commits and live setup succeeds, but the restarted server fails verification, Settings reports **Restart failed** with the installed build name and offers **Retry start** on the host, which validates the committed receipt and only starts and verifies the installed build; connected managed assistants already resume on the installed build and can read `restart_failed` through `get_update_status` while continuing to use normal tools. With password login on, Settings shows progress until the UI stops, preserves the last confirmed step with **Check status again** on connection loss, and reloads once the restarted Saturday is ready so you can sign in and see the saved result.

When saved and running LAN mode and password login are all enabled, a signed-in LAN browser on an allowed network address can check for updates, start a checked update (submitting only `check_id` and confirmation, validated against the running managed server generation and rechecked against saved access at fenced cutover before retiring runtimes), and poll passive, `no-store` scoped status at `/settings/installation?scope=update` with bounded backoff. Update checks remain concurrency- and frequency-bounded, and writes require an exact same-origin `Origin` header. During downtime, the browser retains the last confirmed step without repeating Start on a lost response. Once the restarted server answers with authentication required, the browser navigates to ordinary sign-in with a safe relative return to Settings; submitting sign-in while a maintenance fence is active returns HTTP 409 and shows **Updating** while keeping the return path so normal sign-in succeeds and displays the saved receipt once the fence clears. If the listener remains unreachable, Settings shows **Status unavailable** and directs you to an already configured host-admin connection on the server computer for status, **Retry start**, or **Repair**; normal results resume once service returns. Passwordless LAN and saved/running LAN mismatches keep Updates local-only, and unscoped progress, `/health`, server controls, access changes, **Retry start**, **Repair**, **Uninstall**, and branch moves always remain host-only.

Source-checkout shortcuts:

```sh
npm run update:check
npm run update -- --confirm
```

The update command performs a fresh check, prints the target, changes link and notes, then asks `Install …? [y/N]`. Without an interactive terminal, or with `--json`, it installs nothing and prints the exact `--check-id` command instead. Ordinary updates proceed with compatible `drain_api: 1` assistants connected and stop before staging when local source changes, an older or unverified assistant lease, or an unmanaged web server would block the update. Standalone repairs, branch moves, and uninstalls retain strict gates and refuse connected assistants. To pin the exact reviewed check or retry a committed restart, use the controller:

```sh
node scripts/install.mjs check --installation <descriptor> --json
node scripts/install.mjs update --installation <descriptor> --check-id <reviewed-id> --confirm --json
node scripts/install.mjs retry-start --installation <descriptor> --operation-id <operation-id> --json
node scripts/install.mjs status --installation <descriptor> --json
```

Wait for persisted status `complete`. `--background` returns an operation receipt, not completion. `install.mjs status` reports installation operations; `status.mjs` checks UI readiness. With password login off, progress remains available through the external local controller while the UI is stopped, and readiness reloads the UI. With password login on, the separate browser progress gateway is disabled; the operation continues, and the **Saturday** shortcut followed by sign-in shows its durable result. CLI status and local logs remain available. Keep operation logs/recovery paths if reopening fails.

An installation explicitly tracking a branch compares exact commits on that branch; legacy source-channel checks fall back to `main` when release selection does not apply. Stable-release selection uses verified release metadata and version ordering; released installations never silently fall back to `main`. A `main` build moves to the newest release only when that release is newer than the build and supports its storage versions; otherwise the check reports `held_back` with the reason and the build stays put. Dirty source checkouts block updates. Successful source updates retain the previous HEAD/build and switch to a pinned detached checkout. Managed updates retain the most recent previous build and independent database/file/extension recovery snapshots. Older previous builds and leftover staging/controller folders under `installation.state/` are removed when the next operation starts, never while an interrupted publication awaits Repair. Updates never silently reset data or downgrade over migrated storage.

After completion, reconnect MCP and [verify installation/dataset/build identities](assistant-guide.md#verify-the-connection). Regenerate configuration if runtime paths changed.

A connected assistant can use `check_for_updates`, show the checked target for approval, then call `update_saturday` with its check ID and `confirm: true`. A queued receipt means the update was accepted, not finished. The independent controller stages software, waits up to two minutes for active work to finish, cooperatively disconnects compatible MCP runtimes, and then backs up, migrates, and publishes. Check completion in Settings, use **Reconnect Saturday** if your client did not reconnect automatically, and verify app/storage versions and installation/dataset/build identity plus a known record. See the [MCP update contract](mcp-reference.md#application-updates). Password recovery remains host-terminal-only.

### Moving between branches

Managed installations can use Settings → Updates → Advanced to move between the available `main` and `dev` branches in the same installation root. Source checkouts use Git; Settings does not switch their branches. Choose a branch and review its commit and data-format verdict. Only those two branch names are accepted, and a missing branch cannot be selected.

Download backup creates one coordinated database-and-files ZIP. Wait for the download to finish and check that the file is actually saved outside the installation. Saturday records completion of its stream, but cannot verify your browser’s save dialog. Each move requires a fresh export for the reviewed branch commit. If the branch changes before the move is accepted, review it and download again.

Quit your assistant app or disconnect Saturday and leave it disconnected until readiness is confirmed. Choose Move to this branch, read the second warning, and confirm Move. If data formats differ, type MOVE. Every move replaces code and clears the database, documents, Profile designations, settings, local backups, extension code and extension data. Password and LAN settings return to defaults and must be configured again. This also applies when the target supports the current formats or points to the same commit. No previous data folder or automatic data-recovery snapshot is kept for a branch move; the installation descriptor, maintenance journal, operation logs and most recent previous code build remain outside the cleared data.

After the restart, use the Saturday shortcut to open the actual local address and reconnect your assistant only when Saturday is ready. Later manual update checks follow the selected branch. An unknown installed commit is reported as cannot compare rather than up to date. Ordinary updates continue to preserve the workspace.

To return, install a build compatible with the downloaded backup’s database and file formats fresh, then use Settings → Backups → Import a backup to upload the combined ZIP, review the coordinated preview and confirm restore. The ZIP restores database and documents; reinstall extensions and configure password/LAN separately. Older builds may not read backups created with newer formats. If a move is interrupted, keep the ZIP and use Repair to finish preparing the selected build. Data may already have been cleared; Repair does not automatically restore the downloaded ZIP.

## Repair

**Repair installation** retries compatible setup without resetting records. From a source checkout, use `npm run repair -- --retry-pdf`; for an explicit installation:

```sh
node scripts/install.mjs repair --installation <descriptor> --retry-pdf --json
```

Interrupted publication stays guarded until repair resolves it. Keep displayed operation logs and recovery paths; use the CLI if the UI cannot start. Repair does not blindly restore recovery snapshots or downgrade over migrations. `repair --source <local-source>` explicitly rebuilds a local snapshot when its original commit is unknown, using a local fingerprint identity.

Missing/corrupt stores need [data recovery](agent-guide.md#backup-and-recovery-commands), not an empty replacement. Unsupported schemas/manifests need a compatible build; never edit migration records or dataset IDs to bypass validation.

## Uninstall

Disconnect MCP first. Remove Saturday's client entry separately, preferably while its runtime still exists; the [assistant guide](assistant-guide.md#client-configuration-formats) describes the JSON disconnect helper and TOML handling.

**Settings → Updates and installation → Uninstall Saturday** publishes an uninstall tombstone in `installation.json` so any racing launcher exits before spawning, verifies exact file ownership immediately before unlinking `mcp-entry.mjs`, and confirms removal of owned application and private runtime files (including retained runtimes in `runtime_history`), shortcuts, and login registration. Data, backups, and extensions are kept by default. On Windows, if a live launcher or another process holds an owned executable open (sharing violation), Uninstall retries briefly and then retains a partial-cleanup receipt directing you to disconnect Saturday in your assistant client and finish Uninstall. External runtimes (`runtime_owned: false`) stay outside Saturday's cleanup set. CLI equivalent:

```sh
node scripts/install.mjs uninstall --installation <descriptor> --confirm --json
```

**Delete all Saturday data** is a separate unchecked UI option with a directory preview and literal `DELETE DATA` confirmation. The CLI requires explicit `--delete-data --confirm`; review exact directories and authorize deletion first. Download backups elsewhere before deletion.

Shared/external storage and unowned source checkouts are retained with cleanup guidance. Partial cleanup reports remaining work. Reinstall reuses retained data, or creates a fresh workspace after explicitly confirmed deletion. App uninstall does not discover or delete arbitrary assistant-client configuration.

## Troubleshooting

- **Dashboard does not open:** use the shortcut or Open command, check actual readiness/address, and inspect the reported server log. Do not kill unrelated processes using a preferred port.
- **Setup interrupted:** repeat the same command. For interrupted update publication, use Repair and preserve journals/logs.
- **Initial managed setup/build failed:** the installer prints a `Build diagnostics saved` folder under the installation's `logs/failed-build-*`. It retains available Vite manifests, route metadata and package/runtime/path details before removing temporary setup files. Keep that folder and `logs/installer.log` when reporting a failure; unavailable artifacts are recorded in `report.json`.
- **Windows packaged-app folder redirection:** new default installs use `%USERPROFILE%\Saturday`. If an existing/custom root resolves into an assistant's package cache and Vite reports mismatched manifest paths, use an ordinary Windows Command Prompt or select a separate nonredirected root. Set `SATURDAY_INSTALL_ROOT` before running `install.bat` so the private runtime and application use the same selected root. Existing initialized source workspaces are still reused; use a clean source archive for a separate fresh test. Keep previous data and diagnostics; do not move or reset an existing installation.
- **PDF unavailable:** retry the installer with `--retry-pdf`, or source setup with `npm run setup:pdf`. Check platform libraries/fonts and that the same runtime user can read Chrome's cache.
- **Missing initialized storage or unsupported format:** preserve the original stores and use compatible recovery. Deleting the descriptor or editing dataset/migration metadata bypasses safeguards and is not a repair.
- **Assistant fails or shows different records:** follow [assistant troubleshooting](assistant-guide.md#troubleshooting), recopy configuration, reconnect, and compare identities.
- **Maintenance blocked by a legacy or unverified process lease:** Saturday `0.1.4+` verifies runtime leases using a private loopback identity challenge and removes a runtime's own lease on clean exit. When an update, repair, or sign-in change reports a legacy lease missing a v2 identity endpoint, a timed-out probe, or an unrecognized lease file, first stop all Saturday web and MCP runtimes and retry, then reconnect upgraded assistants so they publish v2 identity proof. If the reported PID belongs to an unrelated live process, inspect that PID's owner while all Saturday runtimes are stopped and move only that identified file to a retained recovery location; never kill unrelated processes or delete every file in `processes/`. Crash or `SIGKILL` exits may still leave a v2 file on disk; readers ignore stale v2 entries whose endpoint refuses connections or fails proof verification.
