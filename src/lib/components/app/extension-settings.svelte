<script lang="ts">
	import { tick } from 'svelte';
	import { SAVED_MESSAGES, toast } from '$lib/toast.svelte';
	import { enhance } from '$app/forms';
	import { withPending, focusFirstError, trackChanges } from '$lib/forms';
	import Notice from './notice.svelte';
	import Checkbox from './checkbox.svelte';
	import SectionCard from './section-card.svelte';
	import { Button } from '$lib/components/ui/button/index.js';
	let { data, form } = $props();
	let extensionsDirty = $state<boolean | null>(null);
</script>

<SectionCard
	id="extensions"
	title="Extensions"
	description="Trusted custom pages and MCP tools. Installed code runs with Saturday’s access."
>
	{#if data.extensionsError}<Notice tone="error" title="Extensions unavailable"
			>{data.extensionsError}</Notice
		>{/if}
	{#if form?.extensionError}<Notice tone="error" title="Extension setting was not saved"
			>{form.extensionError}</Notice
		>{/if}
	<form
		method="POST"
		action="?/extensions"
		use:enhance={withPending(() => async ({ result, update }) => {
			await update({ reset: false });
			if (result.type === 'success') toast.show(SAVED_MESSAGES.extension);
			await tick();
			focusFirstError();
		})}
		use:trackChanges={{
			set: (value) => (extensionsDirty = value),
			key: data.extensionsEnabled
		}}
		class="space-y-4"
	>
		<Checkbox name="enabled" label="Enable extensions" checked={data.extensionsEnabled} />
		<div class="form-actions">
			<Button variant="outline" href="/extensions">Installed extensions and recovery</Button><Button
				type="submit"
				disabled={extensionsDirty === false}>Save extension setting</Button
			>
		</div>
	</form>
	<p class="text-sm text-muted-foreground">
		Core database and file backups exclude extension databases. Back up each extension from its list
		actions.
	</p>
</SectionCard>
