<script lang="ts">
	import Clipboard from '@lucide/svelte/icons/clipboard';
	import Check from '@lucide/svelte/icons/check';
	import Notice from './notice.svelte';
	import SectionCard from './section-card.svelte';
	import { Button } from '$lib/components/ui/button/index.js';
	let { data, form, copied, copy, copyError } = $props();
</script>

<SectionCard
	id="assistant"
	title="Assistant"
	description="Let an assistant on this computer work with your jobs, network and documents in Saturday."
>
	{#if !data.access?.local}
		<p class="text-sm text-muted-foreground">
			Local assistant setup and configuration are available from the Saturday shortcut on the server
			computer.
		</p>
	{:else}
		{#if data.mcpReady}
			<Notice tone="success" title="MCP entry point is built"
				>The desktop client will start this process when it connects.</Notice
			>
		{:else}
			<Notice tone="info" title="Build the MCP entry point first"
				>Run <code>npm run build:mcp</code> in this project folder.</Notice
			>
		{/if}
		<div class="inset-surface px-4 py-3 text-sm">
			<p class="font-medium">Connection verification pending</p>
			<p class="mt-1 text-muted-foreground">
				Ask the client to call <code>get_saturday_info</code>, even when you have no jobs. Compare
				installation
				<code class="break-all">{data.installation.installation_id}</code>, dataset
				<code class="break-all">{data.diagnostics.datasetId}</code>, and build
				<code>{data.buildInfo.id}</code>. Then read a known job with <code>get_job</code>. Copying
				configuration does not verify a connection. Repeat after updates or changing clients.
			</p>
		</div>

		<div class="space-y-2">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<p class="text-sm font-medium" role="status">
					{copied === 'config' ? 'Configuration copied' : 'Local desktop configuration'}
				</p>
				<Button variant="outline" onclick={() => copy('config', data.configuration)}>
					{#if copied === 'config'}<Check data-icon="inline-start" />Copied{:else}<Clipboard
							data-icon="inline-start"
						/>Copy configuration{/if}
				</Button>
			</div>
			{#if copyError}<p class="text-sm text-muted-foreground">{copyError}</p>{/if}
			<details class="disclosure disclosure-quiet text-sm">
				<summary>Show configuration</summary>
				<div class="disclosure-body">
					<pre
						class="inset-surface bg-muted/50 p-4 text-sm leading-relaxed break-all whitespace-pre-wrap"><code
							>{data.configuration}</code
						></pre>
					<p class="meta-text text-muted-foreground">
						{#if data.installation?.mode === 'managed'}
							This configuration launches the managed MCP launcher beside
							<code>installation.json</code> using the pinned Node executable, so mutable storage and
							runtime paths stay in the descriptor and your connection survives ordinary updates.
						{:else}
							This configuration points at the same database path shown under Storage. It includes
							absolute paths for the current project and Node installation.
						{/if}
					</p>
				</div>
			</details>
		</div>
		<details class="disclosure disclosure-quiet text-sm">
			<summary>ChatGPT / Codex local configuration (TOML)</summary>
			<div class="mt-3 space-y-3">
				<p class="text-muted-foreground">
					Merge into the client’s supported config.toml, preserving other settings. If saturday
					already exists, review and replace only its tables. Reconnect after changes.
				</p>
				<Button variant="outline" size="sm" onclick={() => copy('toml', data.configurationToml)}
					>{copied === 'toml' ? 'Copied' : 'Copy TOML'}</Button
				>
				<pre class="overflow-x-auto text-sm whitespace-pre"><code>{data.configurationToml}</code
					></pre>
				<a
					class="link"
					href="https://learn.chatgpt.com/docs/extend/mcp"
					target="_blank"
					rel="noreferrer">Client setup documentation</a
				>
			</div>
		</details>

		<details class="disclosure disclosure-quiet text-sm">
			<summary>Setup steps</summary>
			<ol class="mt-3 list-decimal space-y-1.5 pl-5 text-muted-foreground">
				<li>
					If the entry point is missing, use Repair installation or <code>npm run build:mcp</code>.
				</li>
				<li>
					Use the configuration above in a desktop client that accepts <code>mcpServers</code> JSON. Local
					ChatGPT/Codex clients use the TOML snippet above where their execution mode permits local MCP.
					Hosted-only chats cannot launch this stdio server.
				</li>
				<li>
					Preserve other server entries. For managed installations updated from an earlier release,
					refresh your client configuration once so it points at the persistent managed launcher
					beside <code>installation.json</code> (with <code>--replace --confirm</code> for JSON
					clients). Once configured, ordinary updates keep the connection open and resume on the new
					build automatically; use <strong>Reconnect Saturday</strong> if your client uses a direct
					connection or disconnected, then ask for <code>get_saturday_info</code> and compare the identities
					below.
				</li>
			</ol>
		</details>
	{/if}
</SectionCard>
