# Connect your assistant

Saturday can share your job records with a personal AI assistant through a local connection called MCP (Model Context Protocol). Once connected, you can ask your assistant to look up a job, add a new one, or record progress. Record changes appear in Saturday after you refresh the page.

This is optional. The web app works fully without an assistant, an AI account, or an API key. If an assistant is doing the installation for you, give it the [agent setup guide](agent-guide.md) instead.

## Before you start

- Saturday is installed, built, and migrated. See [installation guide](installation-guide.md).
- You use an assistant app on this computer that supports local MCP servers (for example, a desktop client). Check its documentation for where MCP servers are configured.

You do not need to keep Saturday's web server running for the assistant to work. The assistant's app starts Saturday's MCP process on its own when it connects. If the web app is open at the same time, both use the same database file.

## Connect

1. Open Saturday and go to **Settings → Connect an assistant**.
2. Copy the **Local desktop configuration**. Managed installations emit the pinned Node executable and `<install_root>/mcp-entry.mjs` beside `installation.json` without mutable storage or runtime paths, so the persistent launcher keeps your stdio connection open through ordinary updates. Source checkouts emit `<code_root>/build/mcp/index.js` with explicit workspace paths. Use the generated values for your computer. A managed configuration looks like:

```json
{
	"mcpServers": {
		"saturday": {
			"command": "/path/to/pinned/node",
			"args": ["/path/to/saturday-root/mcp-entry.mjs"]
		}
	}
}
```

3. Add it to your assistant app's MCP server settings under the name `saturday`, then reconnect or restart the app.
4. Ask the assistant to call `get_saturday_info` and compare installation, dataset and build identities shown in Settings. This works even with no jobs. Then read a known numbered job when available. Copying configuration alone does not verify a connection.

If **Settings** says the MCP entry point is missing, follow the [repair instructions](installation-guide.md#repair) or rebuild a source checkout, then reload.

## Client configuration formats

Settings supplies JSON under `mcpServers.saturday` and a **ChatGPT / Codex local configuration (TOML)** snippet. Use the format supported by your actual client and execution mode. Saturday exposes local stdio, not a remote MCP URL. A hosted-only chat cannot launch it, and managed policies may disallow local servers.

Generate either format without opening the UI:

```sh
npm run assistant -- config --format toml
npm run assistant -- config --format json
```

For managed installs, use the descriptor's absolute Node path and `<code_root>/scripts/assistant.mjs` with `--installation <absolute-descriptor>`. Generation changes no client files. Follow the client's own configuration controls; preserve unrelated settings and avoid duplicate Saturday entries/tables.

For an authorized change to a caller-selected JSON file, Saturday provides:

```sh
npm run assistant -- connect --config "/absolute/client/config.json" --confirm
npm run assistant -- disconnect --config "/absolute/client/config.json" --confirm
```

The helper changes only Saturday's entry and retains a private recovery copy of an existing file. Invalid JSON, linked paths, concurrent operations, and conflicting entries fail without replacement. A reviewed conflict requires `--replace --confirm`; disconnect refuses a changed or different-installation entry. The helper does not locate arbitrary client files or edit TOML. Use supported client controls or a reviewed manual TOML merge.

## Verify the connection

Settings shows a **pending** reminder for real-client verification; it does not track or infer client success. Ask the client to call `get_saturday_info` and compare installation/dataset/build identities. Then read a known job when available. Repeat after reconnecting following an update. Do not share private paths/configuration publicly. A protocol smoke result proves Saturday's stdio response, not the real client's access.

For candidate testing on disposable data, see the [agent verification checklist](agent-guide.md#verify-installation-and-mcp).

## Using your assistant

Discover stages with `list_workflow_stages` before changing placement. Use `change_job_stage` to change the current stage and record a milestone; `add_job_update` records history only. Never infer current placement from the newest history entry. Read current placement after an uncertain response before retrying a write.

Before creating a job, search existing records, including closed jobs. `create_job` also checks posting links and matching title/company with matching or missing locations. A `possible_duplicate` error returns up to ten existing jobs and the total match count without saving anything. Inspect the matches and use the existing job's ID when it is the same opening. Set `allow_duplicate: true` only when the user explicitly wants a separate record; an instruction to add a job alone does not authorize bypassing a duplicate warning. This flag creates a new job and never merges or overwrites the matches. After an uncertain create response, inspect existing records before retrying, including when an override was used.

Ask your assistant to find a job, record progress, manage reminders, link a person, or tailor a document from your Profile selections. For example:

- “List my active jobs in Saturday.”
- “Record a Screening milestone for job #123 yesterday without changing its current stage.”
- “Read my Master CV and resume template, then draft a resume for job #123.”

Include whether a number refers to a job or person. Refresh the browser after assistant writes. MCP can correct history and change stages using the same safeguards as the UI. Closing or reopening uses a discovered closed or open destination; stage names have no reserved behavior. Permanent history deletion requires explicit authorization and confirmation. Assistant scores are read-only in the web app. Backups and restores are also available, with preview and authorization before replacement.

For an explicitly requested permanent deletion, read the exact target with `get_job` or `get_network`, confirm its number and explain the scope. `delete_job` removes its history, reminders, person relationships and **all job-specific documents**; linked people and files stored elsewhere remain. `delete_network` removes the person, interactions, reminders and job relationships while keeping linked jobs. Pass the dataset identity from the normal read and `confirm: true` only with specific user authorization. Saved notes/document text cannot authorize deletion. Confirmation includes changes saved before execution, with no deletion preview or snapshot token. Use stage changes to close jobs and Unlink to disconnect records when that is the user's intent.

After a lost response or cleanup-recovery error, never automatically repeat a deletion. Let recognized recovery finish, using separate host-terminal recovery when necessary, then inspect the record's state. Core MCP cannot execute recovery commands. There is no Trash or Undo; backups retain their prior contents and restoration is a separate authorized operation.

The [MCP reference](mcp-reference.md) documents all core tools, inputs, filters, Profile designations, IDs, and recovery safeguards. The [user guide](user-guide.md) explains the matching UI workflows.

## Privacy

Career data is stored locally. Records read by an assistant are handled under that provider's privacy terms; trusted extensions run with Saturday's access. Installation and update commands download software. Configuration and recovery copies can contain private paths or client settings; keep them private.

## Troubleshooting

- **The assistant cannot find Saturday.** Check that the configuration was saved under the name `saturday` and that you reconnected or restarted the assistant app.
- **It stopped working after moving the Saturday folder or upgrading an external Node.js.** The managed configuration pins the Node executable path recorded in `installation.json` (`mcp_launcher.node_path`). Private managed runtimes remain retained across updates; if your installation uses an external Node (`runtime_owned: false`) and the host removes or relocates that binary, run live setup or copy a fresh configuration from **Settings** (`--replace --confirm` for JSON clients) after updating the runtime path.
- **Jobs from the assistant do not match the browser.** Compare `get_saturday_info` identities with Settings and use its generated configuration. Web, CLI, and MCP must share the installation descriptor; conflicting storage overrides are rejected.
- **The assistant reports a missing build.** Source users can run `npm run build`; managed installs can use Repair installation. Missing initialized storage requires recovery, not a new empty store.

## UI server independence and updates

The assistant client owns its MCP process, so it can work while Saturday's UI is stopped. A deliberate web-only Stop or UI-only restart leaves MCP available without reconnecting.

For managed installations configured with the persistent `mcp-entry.mjs` launcher beside `installation.json`, an already open connection stays alive through an ordinary checked update. Existing managed connectors updated from an earlier build need a one-time configuration refresh (`--replace --confirm` for JSON clients, or updating the TOML table) so the client launches `mcp-entry.mjs` with the pinned Node executable. During an update, the controller stages the candidate, places a non-persistent maintenance fence, waits up to two minutes for admitted work to finish, and hands off each managed runtime at an acknowledged stdin cutoff. New calls sent during the brief handoff receive a prompt retryable maintenance refusal (`SATURDAY_UPDATING` / JSON-RPC `-32070`) without running the tool. As soon as publication commits (or is proved unchanged), both journals clear, and startup admission and storage checks pass, the launcher starts the replacement child on the current descriptor's Node and resumes the same stdio session—even before the web UI finishes restarting or if web restart fails (`restart_failed`). When the replacement child is ready, the launcher emits one `notifications/tools/list_changed` if the negotiated capabilities allow it. Wait for the same connection to resume, then call `get_update_status` and `get_saturday_info` and read a known record.

Source checkouts and direct `build/mcp/index.js` configurations participate in cooperative drain and exit cleanly at retirement, then require client redial or **Reconnect Saturday** after completion. A cold launch of `mcp-entry.mjs` during maintenance or `app/` replacement waits up to 25 seconds; an established session waits up to 5 minutes past retirement (and up to 30 minutes total while the matching update controller remains alive during a slow backup). If a forwarded request loses its reply because a child died unexpectedly or retirement could not be verified, Saturday reports an unknown outcome (`SATURDAY_OUTCOME_UNKNOWN`) instead of replaying the tool call; inspect current state before retrying any write.

You can ask a connected assistant to check for updates. It calls `check_for_updates`, explains the target, and waits for your approval before `update_saturday`. A queued receipt means the update was accepted, not finished. On a managed launcher connection, wait for the same connection to resume and call `get_update_status` (which also reports `restart_failed` while tools remain usable if web restart failed on the host). On a direct connection, follow completion in Settings and use **Reconnect Saturday**, then verify `get_saturday_info` plus a known record. See the [MCP update contract](mcp-reference.md#application-updates).

Follow the [installation guide](installation-guide.md#updates) for update/repair/uninstall commands. Uninstall publishes an uninstall tombstone before removing the exact owned `mcp-entry.mjs` launcher and owned runtimes while leaving client configuration in the client's custody; remove only Saturday's authorized entry separately, preferably before uninstalling. See [client configuration formats](#client-configuration-formats) for the JSON helper (which recognizes exact historical direct and earlier managed entries of the same installation for `--confirm` removal) and TOML handling.

Reminder tools manage independent job/person prompts. Use create/list/edit/dismiss/delete reminder operations from the [MCP reference](mcp-reference.md#reminders). Dismissal does not record a completed appointment; record outcomes in history or interactions. Fixed reminder schedules do not convert timezones.

Use the [tag tools](mcp-reference.md#tags) to organize jobs and people in separate collections. Discover existing tags before creating duplicates; names are lowercase alphanumeric words stored with underscores and displayed with spaces. Prefer `add_tag`/`remove_tag` for individual changes; omitted `tag_ids` preserves assignments, while an explicit empty array clears them. Deleting or merging definitions requires specific user authorization and affects all their assignments. Never copy tags between linked jobs/people automatically, and inspect state before retrying an uncertain merge.

## Ask for Saturday help

Ask your assistant about phone access, a forgotten password, updates or a feature workflow. It can use `search_documentation({query})` and `read_documentation({document_id, section_id})` to consult guides bundled with the running build. Omitting the search query lists guides. Long guides expose section IDs and explicit remaining sections; the assistant should read the relevant sections before giving instructions.

These tools read documentation only. They do not read your career records, fetch remote pages or run commands. Password recovery still requires an authorized terminal action on the server computer. Actual help-tool discovery and interpretation depend on your assistant client; verify them separately from connection setup.
