<script lang="ts">
	import { checkAuthResponse } from '$lib/auth-notice.svelte';
	import { tick } from 'svelte';
	import { applyAction, deserialize, enhance } from '$app/forms';
	import { withPending, focusFirstError, trackChanges } from '$lib/forms';
	import { formatBytes, formatDateTime } from '$lib/format';
	import {
		activeInstallationStates,
		pollInstallationProgress
	} from '$lib/installation-progress.js';
	import { parseReleaseNotes } from '$lib/release-notes.js';
	import ConfirmDialog from './confirm-dialog.svelte';
	import Field from './field.svelte';
	import NativeSelect from './native-select.svelte';
	import Notice from './notice.svelte';
	import Checkbox from './checkbox.svelte';
	import SectionCard from './section-card.svelte';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	let { data, form, serverState = $bindable(''), setupRequired } = $props();
	let updateDialog = $state(false),
		uninstallDialog = $state(false),
		deleteUserData = $state(false);
	let installationProgress = $state<any>(null);
	let advancedOpen = $state(false);
	let advancedTouched = $state(false);
	let branchList = $state<any>(null);
	let branchListFetched = $state(false);
	let branchListLoading = $state(false);
	let branchListError = $state('');
	let selectedRef = $state('');
	let selectedRefTouched = $state(false);
	let branchReview = $state<any>(null);
	let reviewTouched = $state(false);
	let branchReviewExpired = $state(false);
	let reviewLoading = $state(false);
	let reviewError = $state('');
	let reviewGeneration = 0;
	let switchExport = $state<any>(null);
	let exportTouched = $state(false);
	let switchDownloadPending = $state(false);
	let switchDownloadError = $state('');
	let switchDialog = $state(false);
	let switchConfirmText = $state('');
	let moveButtonRef = $state<HTMLButtonElement | null>(null);
	let pageDestroyed = false;
	$effect(() => {
		return () => {
			pageDestroyed = true;
		};
	});
	const effectiveAdvancedOpen = $derived(
		advancedTouched
			? advancedOpen
			: Boolean(form?.branches || form?.branchReview || form?.downloadUrl || form?.switchExport)
	);
	const effectiveBranchList = $derived(branchList ?? form?.branches ?? null);
	const effectiveReview = $derived(
		reviewTouched ? branchReview : (form?.branchReview ?? data.branchSwitch?.review ?? null)
	);
	const effectiveExport = $derived(
		exportTouched ? switchExport : (form?.switchExport ?? data.branchSwitch?.export ?? null)
	);
	const effectiveSelectedRef = $derived(
		selectedRefTouched
			? selectedRef
			: (form?.branchReview?.target?.ref ?? data.branchSwitch?.review?.target?.ref ?? '')
	);
	const activeOperation = $derived(installationProgress || data.installationOperation);
	// The controller refuses updates until Repair finishes an interrupted publication.
	const repairPending = $derived(
		['recovery_required', 'interrupted'].includes(activeOperation?.status)
	);
	const operationActive = $derived(
		Boolean(
			activeOperation &&
			activeInstallationStates.includes(activeOperation.status) &&
			!activeOperation.error
		)
	);
	const branchCurrentRef = $derived(
		effectiveBranchList?.current_ref ??
			data.branchSwitch?.currentRef ??
			data.installation.tracking_ref ??
			(data.installation.release ? null : 'main')
	);
	const branchCurrentLabel = $derived(
		branchCurrentRef ??
			(data.installation.release ? `release ${data.installation.release}` : 'main')
	);
	const currentShortSha = $derived(
		typeof data.installation.build?.commit === 'string' &&
			/^[a-f0-9]{40}$/.test(data.installation.build.commit)
			? data.installation.build.commit.slice(0, 12)
			: 'unknown'
	);
	const branchOptions = $derived(
		effectiveBranchList?.branches ?? [
			{ ref: 'main', commit: null, missing: false },
			{ ref: 'dev', commit: null, missing: false }
		]
	);
	const missingBranches = $derived(
		(effectiveBranchList?.branches ?? []).filter((row: any) => row.missing)
	);
	const reviewExpiredNow = $derived(
		Boolean(
			branchReviewExpired ||
			(!reviewTouched && data.branchSwitch?.reviewExpired) ||
			(effectiveReview?.checked_at &&
				Date.now() - Date.parse(effectiveReview.checked_at) > 15 * 60 * 1000)
		)
	);
	const activeReview = $derived(
		effectiveReview &&
			!reviewExpiredNow &&
			(!effectiveSelectedRef || effectiveReview.target?.ref === effectiveSelectedRef)
			? effectiveReview
			: null
	);
	const completedSwitchExport = $derived(
		effectiveExport &&
			activeReview &&
			effectiveExport.status === 'complete' &&
			effectiveExport.check_id === activeReview.id &&
			effectiveExport.ref === activeReview.target?.ref &&
			effectiveExport.commit === activeReview.target?.commit &&
			Date.now() <= Date.parse(effectiveExport.expires_at)
			? effectiveExport
			: null
	);
	const switchRequiresTypedMove = $derived(
		Boolean(activeReview && activeReview.compatibility?.verdict !== 'compatible')
	);
	const verifiedClientExport = $derived(
		Boolean(
			completedSwitchExport &&
			typeof completedSwitchExport.download_sha256 === 'string' &&
			/^[a-f0-9]{64}$/.test(completedSwitchExport.download_sha256) &&
			Number.isSafeInteger(completedSwitchExport.download_bytes) &&
			completedSwitchExport.download_bytes > 0
		)
	);
	const restoredUnverifiedExport = $derived(
		Boolean(completedSwitchExport && !verifiedClientExport)
	);
	const canMoveBranch = $derived(
		Boolean(
			activeReview &&
			completedSwitchExport &&
			verifiedClientExport &&
			!reviewLoading &&
			!switchDownloadPending &&
			!repairPending &&
			!operationActive
		)
	);
	async function loadBranchList(force = false) {
		if ((!force && branchListFetched) || branchListLoading) return;
		branchListLoading = true;
		branchListError = '';
		try {
			const response = await fetch('?/branches', {
				method: 'POST',
				headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
				body: new FormData()
			});
			checkAuthResponse(response, { label: 'Load branches', run: () => loadBranchList(true) });
			const result = deserialize(await response.text());
			if (result.type === 'success' && result.data?.branches) {
				branchList = result.data.branches;
				branchListFetched = true;
				branchListError = '';
			} else if (result.type === 'failure') {
				branchListError =
					String(result.data?.installationError || '') ||
					'Branches could not be loaded. Check your connection or GitHub rate limit and retry.';
			} else {
				branchListError =
					'Branches could not be loaded. Check your connection or GitHub rate limit and retry.';
			}
		} catch {
			branchListError =
				'Branches could not be loaded. Check your connection or GitHub rate limit and retry.';
		} finally {
			branchListLoading = false;
		}
	}
	function handleAdvancedToggle(event: Event) {
		const el = event.currentTarget as HTMLDetailsElement;
		advancedTouched = true;
		advancedOpen = el.open;
		if (el.open && data.branchSwitch && !branchListFetched) {
			void loadBranchList(false);
		}
	}
	async function reviewSelectedBranch(ref: string) {
		const generation = ++reviewGeneration;
		selectedRefTouched = true;
		selectedRef = ref;
		reviewTouched = true;
		branchReview = null;
		branchReviewExpired = false;
		reviewError = '';
		exportTouched = true;
		switchExport = null;
		switchDownloadError = '';
		switchDownloadPending = false;
		switchDialog = false;
		switchConfirmText = '';
		if (!ref) {
			reviewLoading = false;
			return;
		}
		reviewLoading = true;
		try {
			const body = new FormData();
			body.set('ref', ref);
			const response = await fetch('?/branchCompatibility', {
				method: 'POST',
				headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
				body
			});
			checkAuthResponse(response, {
				label: `Review ${ref}`,
				run: () => reviewSelectedBranch(ref)
			});
			const result = deserialize(await response.text());
			if (pageDestroyed || generation !== reviewGeneration) return;
			if (result.type === 'success' && result.data?.branchReview) {
				branchReview = result.data.branchReview;
				branchReviewExpired = false;
				switchExport = null;
				reviewError = '';
			} else if (result.type === 'failure') {
				reviewError =
					String(result.data?.installationError || '') ||
					'Branch compatibility could not be checked.';
				await tick();
				focusFirstError();
			} else {
				reviewError = 'Branch compatibility could not be checked.';
				await tick();
				focusFirstError();
			}
		} catch {
			if (pageDestroyed || generation !== reviewGeneration) return;
			reviewError = 'Branch compatibility could not be checked.';
			await tick();
			focusFirstError();
		} finally {
			if (!pageDestroyed && generation === reviewGeneration) reviewLoading = false;
		}
	}
	async function pollSwitchExportCompletion(exportId: string, generation: number) {
		for (let attempt = 0; attempt < 20; attempt++) {
			if (pageDestroyed || generation !== reviewGeneration) return null;
			const body = new FormData();
			body.set('export_id', exportId);
			try {
				const response = await fetch('?/switchExportStatus', {
					method: 'POST',
					headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
					body
				});
				checkAuthResponse(response);
				const result = deserialize(await response.text());
				if (pageDestroyed || generation !== reviewGeneration) return null;
				const exportData = result.type === 'success' ? (result.data?.switchExport as any) : null;
				if (exportData?.status === 'complete') {
					return exportData;
				}
			} catch {
				// Retry within bounded attempts.
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		return null;
	}
	async function streamSwitchBackup(downloadUrl: string, pendingExport: any, generation: number) {
		switchDownloadPending = true;
		switchDownloadError = '';
		exportTouched = true;
		switchExport = pendingExport;
		try {
			const response = await fetch(downloadUrl, {
				credentials: 'include',
				cache: 'no-store'
			});
			checkAuthResponse(response);
			if (!response.ok) throw new Error('Backup download failed.');
			const blob = await response.blob();
			if (pageDestroyed || generation !== reviewGeneration) return;
			const downloadBuffer = await blob.arrayBuffer();
			const downloadDigest = await crypto.subtle.digest('SHA-256', downloadBuffer);
			if (pageDestroyed || generation !== reviewGeneration) return;
			const downloadSha256 = Array.from(new Uint8Array(downloadDigest), (byte) =>
				byte.toString(16).padStart(2, '0')
			).join('');
			const downloadBytes = downloadBuffer.byteLength;
			const disposition = response.headers.get('content-disposition') ?? '';
			const match = /filename="([^"]+)"/.exec(disposition);
			const filename = match?.[1] || `saturday-backup-${pendingExport.backup_id}.zip`;
			const objectUrl = URL.createObjectURL(blob);
			try {
				const link = document.createElement('a');
				link.href = objectUrl;
				link.download = filename;
				document.body.appendChild(link);
				link.click();
				link.remove();
			} finally {
				setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
			}
			const completed = await pollSwitchExportCompletion(pendingExport.id, generation);
			if (pageDestroyed || generation !== reviewGeneration) return;
			if (!completed) {
				switchExport = null;
				switchDownloadError =
					'The backup download did not complete. Download it again before moving.';
				await tick();
				focusFirstError();
				return;
			}
			switchExport = {
				...completed,
				download_sha256: downloadSha256,
				download_bytes: downloadBytes
			};
			switchDownloadError = '';
		} catch {
			if (pageDestroyed || generation !== reviewGeneration) return;
			switchExport = null;
			switchDownloadError =
				'The backup download did not complete. Download it again before moving.';
			await tick();
			focusFirstError();
		} finally {
			if (!pageDestroyed && generation === reviewGeneration) switchDownloadPending = false;
		}
	}
	let stopDialog = $state(false),
		serverMessage = $state('');
	let startupDirty = $state<boolean | null>(null);
	async function reconnectServer(operation: any) {
		serverState = operation.operation === 'stop' ? 'stopped' : 'restarting';
		serverMessage =
			operation.operation === 'stop'
				? 'The UI server is stopped. Use the Saturday desktop shortcut to return. Your assistant connection remains independent.'
				: 'Restarting Saturday…';
		if (operation.operation !== 'restart') return;
		const deadline = Date.now() + 25000;
		while (Date.now() < deadline) {
			try {
				const response = await fetch('/health', {
					cache: 'no-store',
					signal: AbortSignal.timeout(1500)
				});
				const health = await response.json();
				if (
					response.ok &&
					health.status === 'ready' &&
					health.installation_id === operation.installation_id &&
					health.server_generation === operation.generation
				) {
					window.location.reload();
					return;
				}
			} catch {}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		serverState = 'failed';
		serverMessage =
			'Saturday has not reconnected. Its address may have changed or restart may have failed. Use the Saturday desktop shortcut to reopen the actual server, then check Diagnostics.';
	}
	$effect(() => {
		if (form?.serverOperation) void reconnectServer(form.serverOperation);
	});
	// Branch builds show their package version with ref and commit for exact identity.
	const targetLabel = (target: any) => {
		const commit = target?.commit?.slice(0, 12);
		if (target?.release) return target.release;
		const refCommit = target?.ref && commit ? `${target.ref}@${commit}` : commit;
		return target?.version ? `${target.version} (${refCommit})` : refCommit;
	};
	// Strip CLI-only repair hints from server update notes shown in Settings.
	const uiTargetNotes = (target: any) => {
		if (!target?.notes) return '';
		if (target.kind === 'development' && target.direction === 'behind') {
			return String(target.notes)
				.replace(/\s*Use\s+repair\s+--source\s+instead\s+of\s+updating\.?/i, '')
				.trim();
		}
		return String(target.notes);
	};
	$effect(() => {
		const operation = form?.installationOperation || data.installationOperation;
		if (operation && activeInstallationStates.includes(operation.status) && !operation.error) {
			let cancelled = false;
			void pollInstallationProgress({
				initial: operation,
				passwordLogin: data.access.password_enabled,
				request: (path) =>
					fetch(path, {
						credentials: 'include',
						cache: 'no-store',
						signal: AbortSignal.timeout(2000)
					}),
				navigate: (url) => window.location.assign(url),
				report: (progress) => (installationProgress = progress),
				cancelled: () => cancelled
			});
			return () => {
				cancelled = true;
			};
		}
	});
</script>

<!-- Release notes render as text elements only; parseReleaseNotes never produces HTML. -->
{#snippet inlines(parts: any[])}
	{#each parts as part, index (index)}
		{#if part.type === 'strong'}<strong>{part.text}</strong>
		{:else if part.type === 'code'}<code>{part.text}</code>
		{:else if part.type === 'link'}<a class="link" href={part.href} target="_blank" rel="noreferrer"
				>{part.text}</a
			>
		{:else}{part.text}{/if}
	{/each}
{/snippet}

<SectionCard
	id="updates"
	title="Updates"
	description="Check manually. Ordinary updates preserve your workspace; Advanced branch moves clear it. Reconnect your assistant afterward."
>
	<div class="status-row">
		<p class="status-label">Installed</p>
		<p class="status-value select-text">
			{data.applicationVersion}
		</p>
	</div>
	{#if form?.installationError}<Notice tone="error" title="Installation operation failed"
			>{form.installationError}</Notice
		>{/if}
	{#if data.updateCheck?.error}<Notice tone="error" title="Update check failed"
			>{data.updateCheck.error}</Notice
		>{/if}
	{#if installationProgress || data.installationOperation}
		{@const operation = installationProgress || data.installationOperation}
		<Notice
			tone={operation.error || repairPending ? 'error' : 'info'}
			title={repairPending
				? 'Repair needed'
				: operation.error_code === 'MCP_CONNECTED'
					? operation.error?.startsWith('Could not verify')
						? 'Assistant connection unverified'
						: 'Assistant still connected'
					: operation.operation === 'uninstall' && operation.status === 'complete'
						? 'Saturday uninstalled'
						: 'Installation status'}
		>
			{#if repairPending}<p class="mb-2">
					{#if operation.reset_data}
						The branch move stopped partway. Installation data may already have been cleared. Keep
						your downloaded backup. Run Repair to finish preparing the selected branch; Repair will
						not restore the downloaded backup automatically.
					{:else}
						The operation stopped partway. Your data is retained, and recovery snapshots are kept.
						Run Repair to finish safely; it never resets records.
					{/if}
				</p>{/if}
			{operation.step}{#if operation.error && operation.error !== operation.step}<p class="mt-2">
					{operation.error}
				</p>{/if}
			{#if operation.warning}<p class="mt-2">{operation.warning}</p>{/if}
			{#if operation.logs}<p class="mt-2 text-sm break-all">Log: {operation.logs}</p>{/if}
			{#if operation.status === 'complete' && operation.operation === 'uninstall'}<p class="mt-2">
					The UI is stopped. {operation.retained_paths?.length
						? 'Your data and backups are retained for reinstall.'
						: 'The confirmed owned data was removed.'}
				</p>{/if}
		</Notice>
	{/if}
	{#if data.updateCheck?.target}
		{@const target = data.updateCheck.target}
		{@const trackedRef = target.ref || 'main'}
		{@const isAheadOfTracked = target.kind === 'development' && target.direction === 'behind'}
		{@const isDivergedFromTracked =
			target.kind === 'development' && target.direction === 'diverged'}
		{@const installedCommitKnown = /^[a-f0-9]{40}$/.test(data.updateCheck.installed?.commit || '')}
		{@const visibleNotes = uiTargetNotes(target)}
		<p class="text-sm">
			{#if target.available === true}
				{target.kind === 'release' ? 'Release available' : `Latest ${trackedRef} available`}:
				{data.applicationVersion} →
				<a class="link" href={target.url} target="_blank" rel="noreferrer">{targetLabel(target)}</a>
			{:else if target.available === null}
				Cannot compare this build with {trackedRef}:
				<a class="link" href={target.url} target="_blank" rel="noreferrer">{targetLabel(target)}</a>
			{:else if target.held_back}
				Latest release:
				<a class="link" href={target.url} target="_blank" rel="noreferrer"
					>{target.release || target.commit?.slice(0, 12)}</a
				>
			{:else if isAheadOfTracked}
				This build is ahead of {trackedRef}:
				<a class="link" href={target.url} target="_blank" rel="noreferrer">{targetLabel(target)}</a>
			{:else if isDivergedFromTracked}
				This build has diverged from {trackedRef}:
				<a class="link" href={target.url} target="_blank" rel="noreferrer">{targetLabel(target)}</a>
			{:else}
				{target.kind === 'development'
					? `You’re up to date on ${trackedRef}`
					: 'You’re up to date'}:
				<a class="link" href={target.url} target="_blank" rel="noreferrer"
					>{target.release || targetLabel(target)}</a
				>
			{/if}
		</p>
		{#if target.available === null}<p class="text-sm text-muted-foreground">
				{#if installedCommitKnown}
					Saturday cannot find the installed commit on GitHub, or the two builds share no history.
					Use Advanced to move with a downloaded backup.
				{:else}
					The installed commit is unknown. Repair its build identity or use Advanced to move with a
					downloaded backup.
				{/if}
			</p>{:else if isAheadOfTracked}<p class="text-sm text-muted-foreground">
				This installation is ahead of {trackedRef} and is not updated because that would move it backwards.
				Use Advanced to move with a downloaded backup.
			</p>{:else if isDivergedFromTracked}<p class="text-sm text-muted-foreground">
				This installation has diverged from {trackedRef} and is not updated because Saturday will not
				guess which build is newer. Use Advanced to move with a downloaded backup.
			</p>{/if}
		{#if target.available === true && target.compare_url}<p class="text-sm">
				<a class="link" href={target.compare_url} target="_blank" rel="noreferrer"
					>See changes since your build</a
				>
			</p>{/if}
		{#if data.updateCheck.checked_at}<p class="text-sm text-muted-foreground">
				Last checked {formatDateTime(data.updateCheck.checked_at)}
			</p>{/if}
		{#if target.available === true && data.updateCheckExpired}<Notice title="Check expired"
				>This check is more than 15 minutes old. Check again before updating.</Notice
			>{:else if target.available === true && data.assistantConnected}<Notice
				title={data.assistantNotice?.title || 'Assistant connected'}
				>{data.assistantNotice?.message ||
					'An assistant is connected to Saturday. Quit the assistant app or disconnect Saturday before the update finishes building. Saturday waits up to two minutes, then stops without changing anything.'}</Notice
			>{/if}
		{#if data.updateCheck.local?.dirty}<Notice title="Local changes retained"
				>Local source changes block updating. Commit or preserve them before checking again.</Notice
			>{/if}
		{#if data.updateCheck.local?.unknown}<Notice title="Source identity unknown"
				>The original source fingerprint is unknown. Review the selected snapshot; your current code
				will be retained in recovery.</Notice
			>{/if}
		{#if target.held_back}<Notice title="Staying on this build">{target.held_back}</Notice>{/if}
		{#if visibleNotes && !target.held_back}<details
				class="disclosure"
				open={(target.kind === 'release' && target.available === true) ||
					isAheadOfTracked ||
					isDivergedFromTracked}
			>
				<summary>{target.kind === 'release' ? 'What’s new' : 'Update notes'}</summary>
				<div class="disclosure-body gap-2 text-sm">
					{#each parseReleaseNotes(visibleNotes) as block, index (index)}
						{#if block.type === 'heading'}
							{#if block.level < 3}<h3 class="pt-1 font-semibold">
									{@render inlines(block.inlines)}
								</h3>
							{:else}<h4 class="font-medium">{@render inlines(block.inlines)}</h4>{/if}
						{:else if block.type === 'list'}
							<ul class="list-disc space-y-1 pl-5">
								{#each block.items as item, itemIndex (itemIndex)}
									<li>{@render inlines(item)}</li>
								{/each}
							</ul>
						{:else}<p>{@render inlines(block.inlines)}</p>{/if}
					{/each}
				</div>
			</details>{/if}
	{/if}
	{#if data.server.controlsAvailable}
		<div class="flex flex-wrap gap-2">
			<form
				method="POST"
				action="?/checkUpdates"
				use:enhance={withPending(() => async ({ update }) => {
					// Fresh server data replaces any earlier live progress notice.
					installationProgress = null;
					await update();
					await tick();
					focusFirstError();
				})}
			>
				<Button type="submit" variant="outline" disabled={!data.server.controlsAvailable}
					>Check for updates</Button
				>
			</form>
			{#if data.updateCheck?.target?.available === true && !data.updateCheck.local?.dirty && !data.updateCheckExpired && !repairPending}<Button
					variant="outline"
					disabled={!data.server.controlsAvailable}
					onclick={() => (updateDialog = true)}>Update Saturday</Button
				>{/if}
			<form
				method="POST"
				action="?/installationOperation"
				use:enhance={withPending(() => async ({ result }) => {
					installationProgress = null;
					await applyAction(result);
					await tick();
					focusFirstError();
				})}
			>
				<input type="hidden" name="operation" value="repair" /><Button
					type="submit"
					variant={repairPending ? 'default' : 'outline'}
					disabled={!data.server.controlsAvailable}
					>{repairPending ? 'Repair now' : 'Repair installation'}</Button
				>
			</form>
		</div>
	{:else}<p class="text-sm text-muted-foreground">
			Check for and install updates from the Saturday shortcut on the server computer.
		</p>{/if}
	<form
		id="update-saturday"
		method="POST"
		action="?/installationOperation"
		use:enhance={withPending(() => async ({ result }) => {
			updateDialog = false;
			installationProgress = null;
			await applyAction(result);
			await tick();
			focusFirstError();
		})}
	>
		<input type="hidden" name="operation" value="update" /><input
			type="hidden"
			name="check_id"
			value={data.updateCheck?.id || ''}
		/><input type="hidden" name="confirm" value="true" /><input
			type="hidden"
			name="wait_for_disconnect"
			value="true"
		/>
	</form>
	<ConfirmDialog
		bind:open={updateDialog}
		title="Update Saturday?"
		description={`Install ${targetLabel(data.updateCheck?.target) || 'the checked build'} after staging and verified recovery backups. Quit your assistant app or disconnect Saturday; Saturday waits up to two minutes after building. Data will be preserved.`}
		confirmLabel="Update Saturday"
		formId="update-saturday"
	/>
	{#if data.installation.mode === 'managed'}
		<details
			class="disclosure disclosure-quiet"
			open={effectiveAdvancedOpen}
			ontoggle={handleAdvancedToggle}
		>
			<summary>Advanced</summary>
			<div class="disclosure-body space-y-4">
				{#if !data.branchSwitch}
					<p class="text-sm text-muted-foreground">
						{setupRequired
							? 'Finish Saturday setup and reload Settings to switch branches.'
							: 'Branch switching is available from the Saturday shortcut on the server computer.'}
					</p>
				{:else}
					{#if data.branchSwitch.exportError}
						<Notice tone="error" title="Branch export state invalid"
							>{data.branchSwitch.exportError}</Notice
						>
					{/if}
					{#if branchListError}
						<Notice tone="error" title="Branches unavailable">
							<p>
								Branches could not be loaded. You can retry or review main or dev directly; Saturday
								will verify the branch on GitHub before moving.
							</p>
							<form
								method="POST"
								action="?/branches"
								class="mt-3"
								use:enhance={withPending(() => async () => {
									await loadBranchList(true);
								})}
							>
								<Button type="submit" variant="outline" size="sm" disabled={branchListLoading}
									>Retry loading branches</Button
								>
							</form>
						</Notice>
					{/if}
					{#if branchListLoading}
						<p class="text-sm text-muted-foreground" role="status">Loading branches…</p>
					{/if}
					<form
						method="POST"
						action="?/branchCompatibility"
						class="space-y-3"
						use:enhance={withPending(() => async ({ formData }) => {
							const ref = String(formData.get('ref') ?? '');
							selectedRef = ref;
							await reviewSelectedBranch(ref);
						})}
					>
						<Field id="branch_switch_ref" label="Move installation to branch">
							{#snippet control(attrs)}
								<NativeSelect
									{...attrs}
									name="ref"
									value={effectiveSelectedRef}
									disabled={branchListLoading}
									onchange={(event) => {
										const next = (event.currentTarget as HTMLSelectElement).value;
										void reviewSelectedBranch(next);
									}}
								>
									<option value="">Choose a branch</option>
									{#each branchOptions as option (option.ref)}
										<option value={option.ref} disabled={option.missing}>
											{#if option.missing}
												{option.ref} (missing)
											{:else if branchCurrentRef === option.ref}
												{option.ref} (current)
											{:else}
												{option.ref}
											{/if}
										</option>
									{/each}
								</NativeSelect>
							{/snippet}
						</Field>
						<noscript>
							<div class="form-actions">
								<Button type="submit" variant="outline">Review branch</Button>
							</div>
						</noscript>
					</form>
					{#each missingBranches as missingRow (missingRow.ref)}
						<p class="text-sm text-muted-foreground">
							Branch {missingRow.ref} is missing on GitHub. Choose another available branch.
						</p>
					{/each}
					{#if reviewLoading}
						<p class="text-sm text-muted-foreground" role="status">Reviewing branch…</p>
					{/if}
					{#if reviewError}
						<Notice tone="error" title="Branch review failed">{reviewError}</Notice>
					{/if}
					{#if reviewExpiredNow}
						<Notice title="Branch review expired">
							This branch review has expired. Review the branch and download a new backup.
						</Notice>
					{/if}
					{#if activeReview}
						{@const chosen = activeReview.target.ref}
						{@const shortSha = activeReview.target.commit.slice(0, 12)}
						{@const verdict = activeReview.compatibility.verdict}
						<div class="space-y-3" aria-live="polite">
							{#if verdict === 'compatible'}
								<p class="text-sm">
									This branch supports your current database and file formats. Moving still clears
									all installation data.
								</p>
							{:else if verdict === 'data_newer'}
								<Notice tone="error" title="Current data is newer">
									This branch cannot read your current data formats. Moving clears the data and
									starts empty. To use your backup again, install a build that supports the backup’s
									formats.
								</Notice>
							{:else}
								<Notice title="This branch uses newer data formats">
									Moving starts an empty workspace using this branch’s formats. Older builds may not
									read backups made afterward.
								</Notice>
							{/if}
							<p class="meta-text text-muted-foreground">
								Current formats: database v{activeReview.compatibility.live.database.version}
								({activeReview.compatibility.live.database.format}), files v{activeReview
									.compatibility.live.manifest.version} ({activeReview.compatibility.live.manifest
									.format}). Target formats: database v{activeReview.compatibility.candidate
									.database.minimumVersion}–v{activeReview.compatibility.candidate.database
									.currentVersion}, files v{activeReview.compatibility.candidate.manifest
									.minimumVersion}–v{activeReview.compatibility.candidate.manifest.version}.
							</p>
							<Notice tone="error" title="Moving clears this installation">
								<div class="space-y-2">
									<p>
										You are moving this installation from {branchCurrentLabel}@{currentShortSha}
										to {chosen}@{shortSha}. Moving replaces the running code and clears all
										installation data, even when the formats are compatible. Download your database
										and files backup first. Move stays unavailable until Saturday finishes streaming
										the ZIP. Keep the downloaded file; Saturday cannot verify that your browser
										saved it to disk.
									</p>
									<p>
										Jobs, network, documents, Profile designations, settings, local backups,
										extension code and extension data will be removed. Password and LAN settings
										must be set again. The ZIP restores your database and documents; it does not
										include extensions, password or LAN settings.
									</p>
									<p>
										Quit your assistant app or disconnect Saturday, and leave it disconnected until
										Saturday is ready. To return, install a compatible build fresh and import the
										ZIP under Settings → Backups → Import a backup.
									</p>
									{#if activeReview.target.comparison === 'same'}
										<p>
											This branch points to your installed commit. Moving still changes branch
											tracking and clears all installation data.
										</p>
									{/if}
								</div>
							</Notice>
							{#if switchDownloadError}
								<Notice tone="error" title="Backup download failed">
									{switchDownloadError}
								</Notice>
							{/if}
							{#if completedSwitchExport}
								<p class="text-sm break-all text-muted-foreground" role="status">
									{#if verifiedClientExport}
										Backup streamed: {completedSwitchExport.filename} · {formatBytes(
											completedSwitchExport.bytes
										)}. Check that the file is saved before moving.
									{:else}
										Backup streamed earlier: {completedSwitchExport.filename} · {formatBytes(
											completedSwitchExport.bytes
										)}. Download again to verify the file in this browser before moving.
									{/if}
								</p>
							{/if}
							{#if form?.downloadUrl}
								<noscript>
									<p class="text-sm">
										<a class="link" href={form.downloadUrl}>Download backup ZIP</a>. Reload Settings
										after the download finishes to enable Move.
									</p>
								</noscript>
							{/if}
							<div class="flex flex-wrap items-center gap-2">
								<form
									method="POST"
									action="?/backupForSwitch"
									use:enhance={withPending(() => async ({ result, update }) => {
										const generation = reviewGeneration;
										if (
											result.type === 'success' &&
											result.data?.downloadUrl &&
											result.data?.switchExport
										) {
											await streamSwitchBackup(
												String(result.data.downloadUrl),
												result.data.switchExport,
												generation
											);
											return;
										}
										await update({ reset: false });
										await tick();
										focusFirstError();
									})}
								>
									<input type="hidden" name="check_id" value={activeReview.id} />
									<Button
										type="submit"
										variant="outline"
										disabled={switchDownloadPending ||
											reviewLoading ||
											repairPending ||
											operationActive}
									>
										{switchDownloadPending
											? 'Downloading backup…'
											: restoredUnverifiedExport
												? 'Download again to verify'
												: 'Download backup'}
									</Button>
								</form>
								<Button
									bind:ref={moveButtonRef}
									type="button"
									variant="destructive"
									disabled={!canMoveBranch}
									onclick={() => {
										switchConfirmText = '';
										switchDialog = true;
									}}
								>
									Move to this branch
								</Button>
							</div>
							{#if completedSwitchExport}
								<form
									id="branch-switch"
									method="POST"
									action="?/switchBranch"
									use:enhance={withPending(() => async ({ result }) => {
										switchDialog = false;
										switchConfirmText = '';
										installationProgress = null;
										if (result.type === 'success') {
											exportTouched = true;
											switchExport = null;
										}
										await applyAction(result);
										await tick();
										focusFirstError();
									})}
								>
									<input type="hidden" name="ref" value={chosen} />
									<input type="hidden" name="commit" value={activeReview.target.commit} />
									<input type="hidden" name="check_id" value={activeReview.id} />
									<input type="hidden" name="export_id" value={completedSwitchExport.id} />
									<input type="hidden" name="backup_id" value={completedSwitchExport.backup_id} />
									{#if verifiedClientExport}
										<input
											type="hidden"
											name="download_sha256"
											value={completedSwitchExport.download_sha256}
										/>
										<input
											type="hidden"
											name="download_bytes"
											value={String(completedSwitchExport.download_bytes)}
										/>
									{/if}
									<input type="hidden" name="confirm" value="true" />
									<noscript>
										<input type="hidden" name="export_proof" value="server-eof" />
										<div
											class="mt-4 space-y-3 rounded-[var(--r-group)] border border-destructive/30 p-4"
										>
											<p class="text-sm font-medium">
												Move to {chosen}@{shortSha}?
											</p>
											<p class="text-sm text-muted-foreground">
												This removes the database, documents, Profile designations, settings, local
												backups, extension code and extension data. Password and LAN settings must
												be set again. Your downloaded backup
												{completedSwitchExport.filename} ({formatBytes(
													completedSwitchExport.bytes
												)}) is not affected. The ZIP restores database and documents only. Keep it
												somewhere you can find it.
											</p>
											{#if switchRequiresTypedMove}
												<Notice tone="error" title="Data formats differ">
													This move starts empty and may cross data-format boundaries. The selected
													branch may not read your backup, and older builds may not read backups
													created on this branch. Install a build compatible with the backup when
													restoring. Type MOVE to confirm clearing this installation.
												</Notice>
												<Field
													id="branch_switch_confirmation_noscript"
													label="Type MOVE to confirm"
													required
												>
													{#snippet control(attrs)}
														<Input {...attrs} name="confirmation" required autocomplete="off" />
													{/snippet}
												</Field>
											{/if}
											<div class="form-actions">
												<Button type="submit" variant="destructive">Move</Button>
											</div>
										</div>
									</noscript>
								</form>
								<ConfirmDialog
									bind:open={switchDialog}
									title={`Move to ${chosen}@${shortSha}?`}
									description={`Move from ${branchCurrentLabel}@${currentShortSha}, replace the code, clear this installation’s data and restart Saturday?`}
									confirmLabel="Move"
									formId="branch-switch"
									destructive
									focusCancel
									disabled={switchRequiresTypedMove && switchConfirmText !== 'MOVE'}
									returnFocus={() => moveButtonRef?.focus()}
								>
									<div class="space-y-3">
										<p class="text-sm text-muted-foreground">
											This removes the database, documents, Profile designations, settings, local
											backups, extension code and extension data. Password and LAN settings must be
											set again. Your downloaded backup
											<span class="font-medium break-all text-foreground"
												>{completedSwitchExport.filename}</span
											>
											({formatBytes(completedSwitchExport.bytes)}) is not affected. The ZIP restores
											database and documents only. Keep it somewhere you can find it.
										</p>
										{#if switchRequiresTypedMove}
											<Notice tone="error" title="Data formats differ">
												This move starts empty and may cross data-format boundaries. The selected
												branch may not read your backup, and older builds may not read backups
												created on this branch. Install a build compatible with the backup when
												restoring. Type MOVE to confirm clearing this installation.
											</Notice>
											<Field id="branch_switch_confirmation" label="Type MOVE to confirm" required>
												{#snippet control(attrs)}
													<Input
														{...attrs}
														form="branch-switch"
														name="confirmation"
														required
														autocomplete="off"
														bind:value={switchConfirmText}
													/>
												{/snippet}
											</Field>
										{/if}
									</div>
								</ConfirmDialog>
							{/if}
						</div>
					{/if}
				{/if}
			</div>
		</details>
	{:else}
		<p class="text-sm text-muted-foreground">
			Branch switching is for installed copies; in a source checkout, use git.
		</p>
	{/if}
</SectionCard>
<SectionCard
	id="server"
	title="Server"
	description="Control the UI server. MCP is managed separately by your assistant."
>
	{#if form?.serverError}<Notice tone="error" title="Server operation failed"
			>{form.serverError}</Notice
		>{/if}
	{#if serverState || form?.serverOperation}
		<Notice
			title={serverState === 'restarting'
				? 'Restarting Saturday'
				: serverState === 'failed'
					? 'Reconnect needed'
					: 'Saturday stopped'}
			>{serverMessage ||
				'The server operation was accepted. Refresh after restart, or use the Saturday shortcut to start it again.'}</Notice
		>
	{:else}
		<p class="text-sm text-muted-foreground">
			{data.server.controlsAvailable
				? 'The UI server stays running when you close the browser.'
				: 'Use the Saturday shortcut on the server computer to operate these controls.'}
		</p>
		{#if data.server.error}<Notice title="Server status">{data.server.error}</Notice>{/if}
		{#if data.server.controlsAvailable}
			<div class="flex flex-wrap gap-2">
				<form
					method="POST"
					action="?/serverControl"
					use:enhance={withPending(() => async ({ result }) => {
						await applyAction(result);
						await tick();
						focusFirstError();
					})}
				>
					<input type="hidden" name="operation" value="restart" /><Button
						type="submit"
						variant="outline"
						disabled={!data.server.controlsAvailable}>Restart server</Button
					>
				</form>
				<Button
					variant="outline"
					disabled={!data.server.controlsAvailable}
					onclick={() => (stopDialog = true)}>Stop server</Button
				>
			</div>
			<form
				method="POST"
				action="?/serverControl"
				id="stop-server"
				use:enhance={withPending(() => async ({ result }) => {
					stopDialog = false;
					await applyAction(result);
					await tick();
					focusFirstError();
				})}
			>
				<input type="hidden" name="operation" value="stop" /><input
					type="hidden"
					name="confirm"
					value="true"
				/>
			</form>
			<ConfirmDialog
				bind:open={stopDialog}
				title="Stop Saturday’s UI server?"
				description="The dashboard will become unavailable. Use the Saturday shortcut or npm run open to start it again. Your assistant’s MCP connection will remain independent."
				confirmLabel="Stop server"
				destructive
				formId="stop-server"
			/>
		{/if}
	{/if}
	{#if form?.loginSaved}<Notice title="Startup setting saved"
			>Login startup now matches the setting below.</Notice
		>{/if}
	{#if form?.loginError}<Notice tone="error" title="Startup setting failed"
			>{form.loginError}</Notice
		>{/if}
	{#if data.loginStartup.error}<Notice title="Login startup unavailable"
			>{data.loginStartup.error}</Notice
		>{/if}
	{#if data.server.controlsAvailable && data.loginStartup.available}
		<form
			method="POST"
			action="?/loginStartup"
			use:enhance={withPending(() => async ({ update }) => {
				await update({ reset: false });
				await tick();
				focusFirstError();
			})}
			use:trackChanges={{
				set: (value) => (startupDirty = value),
				key: data.loginStartup.enabled
			}}
		>
			<Checkbox name="enabled" label="Start at login" checked={data.loginStartup.enabled} />
			<p class="mt-2 text-sm text-muted-foreground">
				Start the UI server after you sign in, without opening a browser. Stopping Saturday keeps it
				stopped until you reopen it or sign in again.
			</p>
			<div class="mt-3">
				<Button type="submit" variant="outline" disabled={startupDirty === false}
					>Save startup setting</Button
				>
			</div>
		</form>
	{:else}
		<div class="status-row">
			<p class="status-label">Start at login</p>
			<p class="status-value">
				<strong class="text-foreground">{data.loginStartup.enabled ? 'On' : 'Off'}</strong>
			</p>
		</div>
		<p class="text-sm text-muted-foreground">
			Change this from the Saturday shortcut on the server computer.
		</p>
	{/if}
</SectionCard>
<SectionCard
	id="uninstall"
	title="Uninstall Saturday"
	class="settings-danger"
	description="Removes the application. Your data and backups are kept unless you choose to delete them."
>
	{#if data.server.controlsAvailable}
		<div>
			<Button variant="outline" class="text-destructive" onclick={() => (uninstallDialog = true)}
				>Uninstall Saturday</Button
			>
		</div>
	{:else}
		<p class="text-sm text-muted-foreground">
			Uninstall from the Saturday shortcut on the server computer.
		</p>
	{/if}
	<form
		id="uninstall-saturday"
		method="POST"
		action="?/installationOperation"
		use:enhance={withPending(() => async ({ result }) => {
			uninstallDialog = false;
			await applyAction(result);
			await tick();
			focusFirstError();
		})}
	>
		<input type="hidden" name="operation" value="uninstall" /><input
			type="hidden"
			name="confirm"
			value="true"
		/>
	</form>
	<ConfirmDialog
		bind:open={uninstallDialog}
		title={deleteUserData ? 'Delete data and uninstall Saturday?' : 'Uninstall Saturday?'}
		description="Disconnect your assistant first. The UI will stop; owned application files, shortcuts and login registration will be removed. Data and backups are kept unless you select deletion."
		confirmLabel={deleteUserData ? 'Delete data and uninstall' : 'Uninstall Saturday'}
		formId="uninstall-saturday"
		destructive
	>
		<Checkbox
			form="uninstall-saturday"
			name="delete_data"
			label="Delete all Saturday data"
			bind:checked={deleteUserData}
			disabled={Boolean(data.deletionUnavailable)}
		/>
		{#if data.deletionUnavailable}<p class="text-sm text-muted-foreground">
				{data.deletionUnavailable}
			</p>{/if}
		{#if deleteUserData}<Notice tone="error" title="Permanent deletion"
				>This permanently deletes your jobs, network, documents, Profile designations, settings,
				local backups and extension data. This cannot be undone. Download any backups you want to
				keep first.</Notice
			>
			<ul class="list-disc space-y-1 pl-5 text-sm">
				{#each data.deleteDataPaths as path}<li class="break-all">{path}</li>{/each}
			</ul>
			<Field id="delete_data_confirmation" label="Type DELETE DATA to confirm"
				>{#snippet control(attrs)}<Input
						{...attrs}
						form="uninstall-saturday"
						name="confirmation"
						required
						autocomplete="off"
					/>{/snippet}</Field
			>{/if}
	</ConfirmDialog>
</SectionCard>
