<script lang="ts">
	import { checkAuthResponse } from '$lib/auth-notice.svelte';
	import { tick } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { SAVED_MESSAGES, toast } from '$lib/toast.svelte';
	import { applyAction, deserialize, enhance } from '$app/forms';
	import { withPending, enhanceWithFocus, focusFirstError } from '$lib/forms';
	import { page } from '$app/state';
	import { formatBytes, formatDateTime } from '$lib/format';
	import { documentDesignations } from '$lib/file-types';
	import Archive from '@lucide/svelte/icons/archive';
	import Pagination from './pagination.svelte';
	import BackupList from './backup-list.svelte';
	import ConfirmDialog from './confirm-dialog.svelte';
	import Field from './field.svelte';
	import NativeSelect from './native-select.svelte';
	import Notice from './notice.svelte';
	import RestorePreview from './restore-preview.svelte';
	import SectionCard from './section-card.svelte';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	let { data, form } = $props();
	let deleteOpen = $state(false);
	let confirmDelete = $state<{ id: string; contents: string } | null>(null);
	let confirmRestore = $state(false);
	let confirmFiles = $state(false);
	let confirmPair = $state(false);
	let uploading = $state(false),
		uploadError = $state('');
	async function importArchive(e: Event, bundle = false) {
		const file = (e.currentTarget as HTMLInputElement).files?.[0];
		if (!file) return;
		await uploadArchive(file, bundle);
	}
	async function uploadArchive(file: File, bundle: boolean) {
		uploading = true;
		uploadError = '';
		try {
			const r = await fetch(`/settings/files/import${bundle ? '?bundle=true' : ''}`, {
				method: 'POST',
				headers: { 'content-type': 'application/zip' },
				body: file
			});
			checkAuthResponse(r, { label: file.name, run: () => uploadArchive(file, bundle) });
			const body = await r.json();
			if (!r.ok) throw new Error(body.error);
			if (bundle && body?.file_backup_id) {
				// Prepare the coordinated restore preview via POST so GET /settings stays read-only.
				const formData = new FormData();
				formData.set('file_backup_id', body.file_backup_id);
				const prep = await fetch('?/filePairPrepare', { method: 'POST', body: formData });
				checkAuthResponse(prep, { label: file.name, run: () => uploadArchive(file, bundle) });
				const result = deserialize(await prep.text());
				await invalidateAll();
				if (result.type === 'success') {
					await applyAction(result);
					toast.show('Backup imported. Review the restore preview to continue.');
				} else if (result.type === 'failure') {
					const detail = result.data?.fileError;
					uploadError = detail
						? `Backup imported and saved in Saved backups, but preview preparation failed: ${detail}`
						: 'Backup imported and saved in Saved backups, but coordinated preview preparation failed. Choose it in Saved backups to try again.';
					await tick();
					focusFirstError();
				} else {
					throw new Error(
						'Backup imported and saved in Saved backups, but coordinated preview preparation failed. Choose it in Saved backups to try again.'
					);
				}
				return;
			}
			toast.show('Backup imported. Choose it in Saved backup to preview restore.');
			await invalidateAll();
		} catch (e) {
			uploadError = (e as Error).message;
			await tick();
			focusFirstError();
		} finally {
			uploading = false;
		}
	}
	const records = (counts: Record<string, number | undefined>) => ({
		jobs: counts.job_count ?? 0,
		updates: counts.update_count ?? 0,
		people: counts.network_count ?? 0,
		links: counts.network_link_count ?? 0,
		interactions: counts.network_update_count ?? 0,
		reminders: counts.reminder_count ?? 0,
		jobTags: counts.job_tag_count ?? 0,
		peopleTags: counts.network_tag_count ?? 0,
		tagLinks: (counts.job_tag_assignment_count ?? 0) + (counts.network_tag_assignment_count ?? 0)
	});
	function databaseRows(
		current: Record<string, number | undefined>,
		incoming: Record<string, number | undefined>
	) {
		const a = records(current);
		const b = records(incoming);
		return [
			{ label: 'Jobs', current: a.jobs, incoming: b.jobs },
			{ label: 'Job updates', current: a.updates, incoming: b.updates },
			{ label: 'People', current: a.people, incoming: b.people },
			{ label: 'Relationships', current: a.links, incoming: b.links },
			{ label: 'Interactions', current: a.interactions, incoming: b.interactions },
			{ label: 'Reminders', current: a.reminders, incoming: b.reminders },
			{ label: 'Job tags', current: a.jobTags, incoming: b.jobTags },
			{ label: 'People tags', current: a.peopleTags, incoming: b.peopleTags },
			{ label: 'Tag assignments', current: a.tagLinks, incoming: b.tagLinks }
		];
	}
	const backupRows = $derived(
		data.backupHistory.map((b: any) => ({
			id: b.backup_id,
			kind: b.kind,
			createdAt: b.created_at,
			detail: `${b.status === 'partial' ? 'Incomplete set · ' : ''}${b.contents === 'files' ? `${b.file_count} files` : `${b.job_count} jobs`}${b.files ? ` · ${b.files.file_count} files` : ''} · ${formatBytes(b.bytes + (b.files?.bytes ?? 0))}`,
			href: `/settings/backups/${b.backup_id}?contents=${b.contents}`,
			status: b.status,
			scope: b.contents,
			filename: b.filename,
			contents:
				b.contents === 'all'
					? 'Database + files'
					: b.contents === 'files'
						? 'Files only'
						: 'Database only',
			downloadLabel: b.status === 'partial' ? 'Download available artifact' : 'Download'
		}))
	);
</script>

<SectionCard
	id="backups"
	title="Backups"
	description="Back up your Saturday database and documents together or separately. Extension databases have separate backups. Backups contain private data and are not encrypted."
>
	{#if form?.backupError}<Notice tone="error" title="Backup operation failed"
			>{form.backupError}</Notice
		>{/if}
	{@const recoveryId = form?.recoveryBackupId || page.url.searchParams.get('recovery')}
	{#if recoveryId}
		<Notice tone="success" title="Backup restored"
			>Your previous records are saved in a recovery backup.
			<a class="link" href={`/settings/backups/${recoveryId}`}>Download recovery backup</a>
		</Notice>
	{/if}
	{#if data.filesError || form?.fileError || uploadError}<Notice
			tone="error"
			title="File operation failed">{data.filesError || form?.fileError || uploadError}</Notice
		>{/if}
	{#if data.fileSummary && !data.fileSummary.dataset_matches_database && data.fileSummary.unmatched.length}
		<Notice title="Job attachments need a matching database">
			These files belong to another dataset. Restore matching database and file backups to use job
			attachments. User documents remain available, and existing files are kept for recovery.
		</Notice>
	{/if}
	<h3 class="text-sm font-semibold">Export a backup</h3>
	<form
		method="POST"
		action="?/exportSnapshot"
		use:enhance={withPending(() => async ({ result, update }) => {
			if (result.type === 'redirect') {
				window.location.assign(result.location);
				await invalidateAll();
				return;
			}
			await update();
			await tick();
			focusFirstError();
		})}
		class="form-actions"
	>
		<Button type="submit" variant="outline"
			><Archive data-icon="inline-start" />Download database and files</Button
		>
	</form>
	<p class="meta-text text-muted-foreground">
		One ZIP holds your database and every document. Keep it somewhere other than this machine:
		importing that same file restores both. Each download also saves a local copy in Saved backups
		below until you delete it.
	</p>
	<details class="disclosure disclosure-quiet">
		<summary>Advanced backup options</summary>
		<div class="disclosure-body">
			<form
				method="POST"
				action="?/backup"
				use:enhance={withPending(() => async ({ result, update }) => {
					await update();
					if (result.type === 'success') toast.show(SAVED_MESSAGES.backup);
					await tick();
					focusFirstError();
				})}
				class="space-y-4"
			>
				<Field id="backup_contents" label="Include">
					{#snippet control(attrs)}<NativeSelect {...attrs} name="contents">
							<option value="all">Database and files</option><option value="files"
								>Files only</option
							><option value="database">Database only</option>
						</NativeSelect>{/snippet}
				</Field>
				<div class="form-actions">
					<Button type="submit" variant="outline"
						><Archive data-icon="inline-start" />Back up now</Button
					>
				</div>
			</form>
		</div>
	</details>
	{#if form?.preview}
		<RestorePreview
			title="Restore preview"
			rows={databaseRows(form.preview.current, form.preview.incoming)}
		>
			<p class="text-sm">{form.preview.warning}</p>
			{#if form.preview.unmatched_job_folders?.length}<p class="text-sm">
					{form.preview.unmatched_job_folders.length} job document folders will have no matching job after
					this restore. Their files will be kept.
				</p>{/if}
			<p class="text-sm text-muted-foreground">
				Expires {new Date(form.preview.expires_at).toLocaleTimeString()}. If records change, preview
				again.
			</p>
			<form
				method="POST"
				action="?/restore"
				id="restore-backup-form"
				use:enhance={withPending(() => async ({ result, update }) => {
					confirmRestore = false;
					await update();
					if (result.type === 'success') toast.show(SAVED_MESSAGES.restored);
					await tick();
					focusFirstError();
				})}
				class="form-actions"
			>
				<input type="hidden" name="restore_id" value={form.preview.restore_id} />
				<input type="hidden" name="confirm" value="true" />
				<Button type="button" variant="outline" onclick={() => (confirmRestore = true)}
					>Restore this backup</Button
				>
			</form>
		</RestorePreview>
		<ConfirmDialog
			bind:open={confirmRestore}
			title="Replace current records?"
			description="All current jobs, people, relationships, tags, reminders and history will be replaced. A complete recovery backup will be kept."
			confirmLabel="Replace records"
			formId="restore-backup-form"
			destructive
		/>
	{/if}
	{#if form?.filePairPreview}
		<RestorePreview
			title="Coordinated restore preview"
			columns={['Current', 'After restore']}
			rows={[
				...databaseRows(
					form.filePairPreview.database.current,
					form.filePairPreview.database.incoming
				),
				{
					label: 'Files',
					current: form.filePairPreview.files.current_count,
					incoming: form.filePairPreview.files.result_count
				}
			]}
		>
			<p class="text-sm">
				Both collections will be replaced; {form.filePairPreview.files.removed} files will be removed.
				Separate recovery artifacts are kept. An interrupted restore requires offline recovery before
				writes resume.
			</p>
			<p class="text-sm">{form.filePairPreview.database.warning}</p>
			<p class="text-sm">{form.filePairPreview.files.warning}</p>
			<form
				method="POST"
				action="?/filePairRestore"
				id="restore-file-pair"
				use:enhance={withPending(() => async ({ result, update }) => {
					confirmPair = false;
					await update();
					if (result.type === 'success') toast.show(SAVED_MESSAGES.restored);
					await tick();
					focusFirstError();
				})}
				class="form-actions"
			>
				<input type="hidden" name="restore_id" value={form.filePairPreview.restore_id} /><input
					type="hidden"
					name="confirm"
					value="true"
				/><Button type="button" variant="outline" onclick={() => (confirmPair = true)}
					>Restore everything</Button
				>
			</form>
		</RestorePreview>
		<ConfirmDialog
			bind:open={confirmPair}
			title="Replace database and files?"
			description="Apply both previewed snapshots. Recovery copies will be kept."
			confirmLabel="Restore everything"
			formId="restore-file-pair"
			destructive
		/>
	{/if}
	{#if form?.filePreview}
		<RestorePreview
			title="File restore preview"
			columns={['Current', 'After restore']}
			rows={[
				{
					label: 'Files',
					current: form.filePreview.current_count,
					incoming: form.filePreview.result_count
				},
				...Object.entries(documentDesignations).map(([key, definition]) => ({
					label: definition.label,
					current: form.filePreview.designations_before?.[key] ?? 'Not selected',
					incoming: form.filePreview.designations_after?.[key] ?? 'Not selected'
				}))
			]}
		>
			<p class="text-sm">
				The backup contains {form.filePreview.incoming_count} files; {form.filePreview.removed} will be
				removed.
			</p>
			<p class="text-sm">{form.filePreview.warning}</p>
			<form
				method="POST"
				action="?/fileRestore"
				id="restore-files"
				use:enhance={withPending(() => async ({ result, update }) => {
					confirmFiles = false;
					await update();
					if (result.type === 'success') toast.show(SAVED_MESSAGES.restored);
					await tick();
					focusFirstError();
				})}
				class="form-actions"
			>
				<input type="hidden" name="restore_id" value={form.filePreview.restore_id} /><input
					type="hidden"
					name="confirm"
					value="true"
				/><Button variant="outline" type="button" onclick={() => (confirmFiles = true)}
					>Restore files</Button
				>
			</form>
		</RestorePreview>
		<ConfirmDialog
			bind:open={confirmFiles}
			title="Restore file backup?"
			description="Apply the previewed changes to your files. A complete recovery backup of the current files will be kept."
			confirmLabel="Restore files"
			formId="restore-files"
			destructive
		/>
	{/if}
	{#if !backupRows.length}<p class="text-sm text-muted-foreground">
			No saved backups yet. Choose Back up now to create the first one.
		</p>{/if}
	<BackupList
		title="Saved backups"
		items={backupRows}
		note={`${data.backupTotal} saved backups. Delete only backups you no longer need.`}
	>
		{#snippet extra(item)}
			<form method="POST" action="?/prepare" use:enhance={enhanceWithFocus}>
				<input
					type="hidden"
					name="backup_id"
					value={`${item.status === 'partial' ? (item.scope === 'files' ? 'files' : 'database') : item.scope}:${item.id}`}
				/>
				<Button type="submit" variant="outline" size="sm">Restore</Button>
			</form>
			<Button
				variant="ghost"
				size="sm"
				onclick={() => {
					confirmDelete = { id: item.id, contents: item.scope ?? 'database' };
					deleteOpen = true;
				}}>Delete</Button
			>
		{/snippet}
	</BackupList>
	<Pagination
		page={data.backupPage}
		totalPages={data.backupPages}
		label="Backup history pages"
		previous={`/settings?backup_page=${data.backupPage - 1}#backups`}
		next={`/settings?backup_page=${data.backupPage + 1}#backups`}
	/>
	<form
		method="POST"
		action="?/deleteBackup"
		id="delete-backup"
		use:enhance={withPending(() => async ({ result, update }) => {
			deleteOpen = false;
			await update();
			if (result.type === 'success') toast.show(SAVED_MESSAGES['backup-deleted']);
			await tick();
			focusFirstError();
		})}
	>
		<input type="hidden" name="backup_id" value={confirmDelete?.id ?? ''} />
		<input type="hidden" name="contents" value={confirmDelete?.contents ?? ''} />
		<input type="hidden" name="confirm" value="true" />
	</form>
	<ConfirmDialog
		bind:open={deleteOpen}
		title="Delete this backup?"
		description="The selected backup artifacts will be permanently deleted. Your current records and documents will remain."
		confirmLabel="Delete backup"
		formId="delete-backup"
		destructive
	/>
	<details class="disclosure disclosure-quiet" open={uploading}>
		<summary>Import a backup</summary>
		<div class="disclosure-body space-y-6">
			<Field
				id="bundle_import"
				label={uploading ? 'Importing backup…' : 'Import a combined backup ZIP'}
			>
				{#snippet control(attrs)}<Input
						{...attrs}
						type="file"
						accept=".zip"
						disabled={uploading}
						onchange={(e) => importArchive(e, true)}
					/>{/snippet}
			</Field>
			<form
				method="POST"
				action="?/prepare"
				enctype="multipart/form-data"
				use:enhance={enhanceWithFocus}
				class="space-y-4"
			>
				<Field
					id="backup_file"
					label="Import a database backup"
					hint="A SQLite file up to 100 MiB. Choose it, then preview the restore."
				>
					{#snippet control(attrs)}<Input
							{...attrs}
							type="file"
							name="backup_file"
							accept=".sqlite,.db"
						/>{/snippet}
				</Field>
				<div class="form-actions">
					<Button type="submit" variant="outline">Preview restore</Button>
				</div>
			</form>
		</div>
	</details>
	{#if uploadError}<Notice tone="error" title="Backup import failed">{uploadError}</Notice>{/if}
	<details class="disclosure disclosure-quiet" open={Boolean(form?.fileError || uploadError)}>
		<summary>Advanced file recovery</summary>
		<div class="disclosure-body space-y-4">
			{#if data.fileSummary?.root}<p class="inset-surface p-3 font-mono text-sm break-all">
					{data.fileSummary.root}
				</p>{/if}
			<Field
				id="file_import"
				label={uploading ? 'Importing and validating archive…' : 'Import a file backup ZIP'}
			>
				{#snippet control(attrs)}<Input
						{...attrs}
						type="file"
						accept=".zip"
						disabled={uploading}
						onchange={importArchive}
					/>{/snippet}
			</Field>
			<form method="POST" action="?/filePrepare" use:enhance={enhanceWithFocus} class="space-y-4">
				<h3 class="font-medium">Restore file backup</h3>
				<Field id="file_backup_id" label="Saved file backup" required>
					{#snippet control(attrs)}
						<NativeSelect {...attrs} name="backup_id" required>
							<option value="">Choose a backup</option>
							{#each data.fileBackups as b (b.backup_id)}<option value={b.backup_id}
									>{b.kind} · {formatDateTime(b.created_at)} · {b.file_count} files</option
								>{/each}
						</NativeSelect>
					{/snippet}
				</Field>
				<Field id="file_restore_mode" label="Restore mode">
					{#snippet control(attrs)}
						<NativeSelect {...attrs} name="mode">
							<option value="add">Add missing files</option>
							<option value="replace">Replace entire file collection</option>
						</NativeSelect>
					{/snippet}
				</Field>
				<div class="form-actions">
					<Button type="submit" variant="outline">Preview file restore</Button>
				</div>
			</form>

			{#if data.fileSummary?.unmatched.length}
				<div class="space-y-2">
					<h3 class="font-medium">Unmatched job folders</h3>
					<p class="text-sm text-muted-foreground">
						These files belong to jobs absent from the current database. They are preserved in
						backups.
					</p>
					{#each data.fileSummary.unmatched as id (id)}<a
							class="link block break-all"
							href={`/settings/files/recovery/${id}`}>{id}</a
						>{/each}
				</div>
			{/if}
			{#if data.pdfStatus}<p class="text-sm text-muted-foreground">
					{data.pdfStatus.message}
				</p>{/if}
		</div>
	</details>
</SectionCard>
