<script lang="ts">
	import TagCollectionSettings from '$lib/components/app/tag-collection-settings.svelte';
	import ThemeSettings from '$lib/components/app/theme-settings.svelte';
	import NavigationSettings from '$lib/components/app/navigation-settings.svelte';
	import WorkflowSettings from '$lib/components/app/workflow-settings.svelte';
	import { toast } from '$lib/toast.svelte';
	import { enhance } from '$app/forms';
	import { enhanceWithFocus } from '$lib/forms';
	import { formatBytes } from '$lib/format';
	import Clipboard from '@lucide/svelte/icons/clipboard';
	import Check from '@lucide/svelte/icons/check';
	import Archive from '@lucide/svelte/icons/archive';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import ListOrdered from '@lucide/svelte/icons/list-ordered';
	import TagIcon from '@lucide/svelte/icons/tag';
	import Bot from '@lucide/svelte/icons/bot';
	import Puzzle from '@lucide/svelte/icons/puzzle';
	import HardDrive from '@lucide/svelte/icons/hard-drive';
	import KeyRound from '@lucide/svelte/icons/key-round';
	import Wifi from '@lucide/svelte/icons/wifi';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import ServerIcon from '@lucide/svelte/icons/server';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import PasswordSettings from '$lib/components/app/password-settings.svelte';
	import LanSettings from '$lib/components/app/lan-settings.svelte';
	import AssistantSettings from '$lib/components/app/assistant-settings.svelte';
	import ExtensionSettings from '$lib/components/app/extension-settings.svelte';
	import BackupSettings from '$lib/components/app/backup-settings.svelte';
	import InstallationSettings from '$lib/components/app/installation-settings.svelte';
	import Notice from '$lib/components/app/notice.svelte';
	import PageHeader from '$lib/components/app/page-header.svelte';
	import PageShell from '$lib/components/app/page-shell.svelte';
	import SectionCard from '$lib/components/app/section-card.svelte';
	import { Button } from '$lib/components/ui/button/index.js';
	let { data, form } = $props();
	// Saves that finish with a result (not a redirect) confirm with a toast; it repeats for every save.
	$effect(() => {
		if (form?.navigationMessage) toast.show(form.navigationMessage);
		if (form?.workflowSaved)
			toast.show('Workflow saved. Refresh other open windows to see the changes.');
	});
	let serverState = $state('');
	let copied = $state<'path' | 'config' | 'toml' | null>(null);
	let copyError = $state('');

	// Grouped for the section navigation; the page renders sections in this order.
	const sectionGroups = [
		{
			label: 'General',
			sections: [{ id: 'preferences', label: 'Preferences', icon: SlidersHorizontal }]
		},
		{
			label: 'Job search',
			sections: [
				{ id: 'workflow', label: 'Workflow', icon: ListOrdered },
				{ id: 'tags', label: 'Tags', icon: TagIcon }
			]
		},
		{
			label: 'Assistant',
			sections: [
				{ id: 'assistant', label: 'Assistant', icon: Bot },
				{ id: 'extensions', label: 'Extensions', icon: Puzzle }
			]
		},
		{
			label: 'Data',
			sections: [
				{ id: 'backups', label: 'Backups', icon: Archive },
				{ id: 'storage', label: 'Storage', icon: HardDrive }
			]
		},
		{
			label: 'Security and access',
			sections: [
				{ id: 'password', label: 'Password', icon: KeyRound },
				{ id: 'lan', label: 'LAN access', icon: Wifi }
			]
		},
		{
			label: 'Application',
			sections: [
				{ id: 'updates', label: 'Updates', icon: RefreshCw },
				{ id: 'server', label: 'Server', icon: ServerIcon },
				{ id: 'uninstall', label: 'Uninstall', icon: Trash2 }
			]
		}
	];
	const sections = sectionGroups.flatMap((group) => group.sections);
	// Hash links to the two preference areas still land on them.
	const setupRequired = $derived(
		typeof data.setupRequired === 'boolean'
			? data.setupRequired
			: !data.installation?.descriptor_path
	);
	let activeSection = $state('preferences');
	let pickerOpen = $state(false);
	let pickerBar = $state<HTMLElement>();
	const currentGroup = $derived(
		sectionGroups.find((group) => group.sections.some((section) => section.id === activeSection))
	);
	const currentSection = $derived(sections.find((section) => section.id === activeSection));
	// Opening the sheet brings the current section into view.
	$effect(() => {
		if (pickerOpen)
			document
				.querySelector('.section-picker-sheet a[aria-current="location"]')
				?.scrollIntoView({ block: 'center' });
	});
	function closePicker(refocus = false) {
		pickerOpen = false;
		if (refocus) pickerBar?.focus();
	}

	function updateActiveSection() {
		const root = document.documentElement;
		// The last short section never reaches the top, so the page bottom selects it.
		if (window.scrollY > 0 && window.innerHeight + window.scrollY >= root.scrollHeight - 4) {
			activeSection = sections[sections.length - 1].id;
			return;
		}
		let current = sections[0].id;
		for (const section of sections) {
			const top = document.getElementById(section.id)?.getBoundingClientRect().top;
			if (top !== undefined && top <= 260) current = section.id;
		}
		activeSection = current;
	}
	$effect(() => {
		updateActiveSection();
	});

	async function copy(kind: 'path' | 'config' | 'toml', text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copied = kind;
			copyError = '';
			setTimeout(() => (copied = null), 2000);
		} catch {
			copyError = 'Select the text and copy it manually.';
		}
	}
</script>

{#snippet sectionLinks(closeOnPick: boolean)}
	{#each sectionGroups as group (group.label)}
		<div class="section-nav-group" role="group" aria-label={group.label}>
			<p class="section-nav-heading" aria-hidden="true">{group.label}</p>
			{#each group.sections as section (section.id)}
				<a
					href={`#${section.id}`}
					aria-current={activeSection === section.id ? 'location' : undefined}
					onclick={() => {
						if (closeOnPick) pickerOpen = false;
					}}><section.icon aria-hidden="true" /><span>{section.label}</span></a
				>
			{/each}
		</div>
	{/each}
{/snippet}

<svelte:window
	onscroll={updateActiveSection}
	onresize={updateActiveSection}
	onkeydown={(event) => {
		if (event.key === 'Escape' && pickerOpen) {
			event.preventDefault();
			closePicker(true);
		}
	}}
/>

<PageShell title="Settings">
	<PageHeader
		title="Settings"
		description="Preferences, your job-search workflow, assistant, backups and storage, security, and updates."
	/>

	<div class="settings-layout">
		<nav aria-label="Settings sections" class="section-nav">
			{@render sectionLinks(false)}
		</nav>
		<div class="section-picker">
			<details class="section-picker-details" bind:open={pickerOpen}>
				<summary class="section-picker-bar" bind:this={pickerBar}>
					<span class="section-picker-label">
						<span class="sr-only">Jump to section: </span>
						<span class="section-picker-group">{currentGroup?.label}</span>
						<span aria-hidden="true" class="section-picker-group">·</span>
						<strong>{currentSection?.label}</strong>
					</span>
					<ChevronDown aria-hidden="true" />
				</summary>
				{#if pickerOpen}<button
						type="button"
						class="section-picker-backdrop"
						tabindex="-1"
						aria-hidden="true"
						onclick={() => closePicker(true)}
					></button>{/if}
				<nav aria-label="Settings sections" class="section-picker-sheet">
					{@render sectionLinks(true)}
				</nav>
			</details>
		</div>

		<div class="settings-sections space-y-10">
			{#if setupRequired}
				<Notice title="Finish Saturday setup">
					Reload Settings after setup to use the host controls: updates, server, password login and
					LAN access. Setup preserves existing records and files.
				</Notice>
			{:else if !data.server.controlsAvailable}
				<Notice title="Some controls are host-only">
					{#if data.updateView}
						Server restart and stop, login startup, access settings, Repair, Retry start, branch
						moves and uninstall are available from the Saturday shortcut on the server computer.
					{:else}
						Updates, restart and stop, login startup and uninstall are available from the Saturday
						shortcut on the server computer.
					{/if}
				</Notice>
			{/if}
			<div class="settings-group" role="group" aria-labelledby="group-general">
				<p class="settings-group-label" id="group-general">General</p>
				<SectionCard
					id="preferences"
					title="Preferences"
					description="How Saturday looks in this browser and what it remembers about your recent work."
				>
					<ThemeSettings />
					<NavigationSettings settings={data.navigationSettings} error={form?.navigationError} />
				</SectionCard>
				<a class="settings-top-link" href="#main">Back to top</a>
			</div>
			<div class="settings-group" role="group" aria-labelledby="group-job-search">
				<p class="settings-group-label" id="group-job-search">Job search</p>
				<WorkflowSettings
					stages={data.workflowStages}
					unavailable={data.workflowError}
					form={form ?? undefined}
				/>
				<SectionCard
					id="tags"
					title="Tags"
					description="Organize jobs and people with separate colored tag collections."
				>
					{#if data.tagCollections}<div class="space-y-8">
							<TagCollectionSettings
								collection="job"
								initial={data.tagCollections.job}
							/><TagCollectionSettings collection="person" initial={data.tagCollections.person} />
						</div>{:else}<Notice tone="error" title="Tags unavailable"
							>Repair storage before editing tags.</Notice
						>{/if}
				</SectionCard>
				<a class="settings-top-link" href="#main">Back to top</a>
			</div>
			<div class="settings-group" role="group" aria-labelledby="group-assistant">
				<p class="settings-group-label" id="group-assistant">Assistant</p>
				<AssistantSettings {data} {form} {copied} {copy} {copyError} />
				<ExtensionSettings {data} {form} />
				<a class="settings-top-link" href="#main">Back to top</a>
			</div>
			<div class="settings-group" role="group" aria-labelledby="group-data">
				<p class="settings-group-label" id="group-data">Data</p>
				<BackupSettings {data} {form} />
				<SectionCard
					id="storage"
					title="Storage"
					description="Where Saturday keeps your jobs, history and documents on this computer."
				>
					{#if form?.storageError}<Notice tone="error" title="Folder could not be opened"
							>{form.storageError}</Notice
						>{/if}
					<dl class="space-y-4">
						{#if data.access.local && data.installation}
							<div class="space-y-2">
								<div class="status-row">
									<dt>Data directory</dt>
									<dd>
										<form method="POST" action="?/openFolder" use:enhance={enhanceWithFocus}>
											<Button
												type="submit"
												variant="outline"
												disabled={!data.folderSupported || !data.access.local}>Open folder</Button
											>
										</form>
									</dd>
								</div>
								<p
									id="data_path"
									class="rounded-[var(--r-group)] bg-muted px-3 py-2.5 font-mono text-sm break-all text-muted-foreground select-text"
								>
									{data.installation.data_root}
								</p>
							</div>
							<div class="space-y-2">
								<div class="status-row">
									<dt>Database file</dt>
									<dd>
										<Button
											variant="outline"
											aria-label="Copy database path"
											onclick={() => copy('path', data.databasePath)}
										>
											{#if copied === 'path'}<Check
													data-icon="inline-start"
												/>Copied{:else}<Clipboard data-icon="inline-start" />Copy path{/if}
										</Button>
									</dd>
								</div>
								<p
									class="rounded-[var(--r-group)] bg-muted px-3 py-2.5 font-mono text-sm break-all text-muted-foreground select-text"
								>
									{data.databasePath}
								</p>
							</div>
						{/if}
						{#if data.fileSummary}
							<div class="status-row">
								<dt>Documents</dt>
								<dd class="status-value">
									{data.fileSummary.count}
									{data.fileSummary.count === 1 ? 'file' : 'files'} · {formatBytes(
										data.fileSummary.bytes
									)}
								</dd>
							</div>
						{/if}
					</dl>
					<p class="text-sm text-muted-foreground">
						{#if data.access.local}
							Setup preserves existing storage paths. Managed installations share their installation
							descriptor across the web app, CLI and MCP.
						{:else}
							Storage paths and local folder controls are only shown on the server computer.
						{/if}
					</p>
					<details class="disclosure disclosure-quiet">
						<summary>Diagnostics</summary>
						<div class="disclosure-body space-y-4">
							<p class="text-sm text-muted-foreground">
								Select and copy these details when reporting a problem. Development builds remain
								unversioned until the 0.1.0 release.
							</p>
							<dl class="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
								{#if data.access.local && data.installation}
									{#each [['Installation', data.installation.installation_id], ['Installation descriptor', data.installation.descriptor_path ?? 'Source workspace; run npm run setup to persist identity'], ['Logs', data.installation.logs], ['Development build', data.buildInfo.id], ['Database schema', data.diagnostics.databaseVersion], ['Database format', data.diagnostics.databaseFormat], ['File manifest version', data.diagnostics.manifestVersion ?? 'Unavailable'], ['File manifest format', data.diagnostics.manifestFormat ?? 'Unavailable'], ['Database', data.diagnostics.databasePaths.database], ['Database backups', data.diagnostics.databasePaths.backups], ['Database restore staging', data.diagnostics.databasePaths.restore], ['Files', data.diagnostics.filePaths.root], ['File backups', data.diagnostics.filePaths.backups], ['File recovery state', data.diagnostics.filePaths.state]] as [label, value] (label)}
										<div class="min-w-0">
											<dt class="font-medium">{label}</dt>
											<dd class="mt-1 font-mono break-all text-muted-foreground select-text">
												{value}
											</dd>
										</div>
									{/each}
								{:else}
									{#each [['Build', data.buildInfo.id], ['Database schema', data.diagnostics?.databaseVersion ?? 'Unavailable'], ['Database format', data.diagnostics?.databaseFormat ?? 'Unavailable'], ['File manifest version', data.diagnostics?.manifestVersion ?? 'Unavailable'], ['File manifest format', data.diagnostics?.manifestFormat ?? 'Unavailable']] as [label, value] (label)}
										<div class="min-w-0">
											<dt class="font-medium">{label}</dt>
											<dd class="mt-1 font-mono break-all text-muted-foreground select-text">
												{value}
											</dd>
										</div>
									{/each}
								{/if}
							</dl>
						</div>
					</details>
				</SectionCard>
				<a class="settings-top-link" href="#main">Back to top</a>
			</div>
			<div class="settings-group" role="group" aria-labelledby="group-security">
				<p class="settings-group-label" id="group-security">Security and access</p>
				<PasswordSettings
					access={data.access}
					error={form?.accessError}
					{setupRequired}
					lanActive={data.network.effective_allow_lan === true}
				/>
				<LanSettings
					network={data.network}
					local={data.access.local}
					controlsAvailable={data.server.controlsAvailable}
					{setupRequired}
					error={form?.lanError}
					saved={form?.lanSaved}
					lifecycle={serverState}
				/>
				<a class="settings-top-link" href="#main">Back to top</a>
			</div>
			<div class="settings-group" role="group" aria-labelledby="group-application">
				<p class="settings-group-label" id="group-application">Application</p>
				<InstallationSettings {data} {form} {setupRequired} bind:serverState />
				<a class="settings-top-link" href="#main">Back to top</a>
			</div>
		</div>
	</div>
</PageShell>
