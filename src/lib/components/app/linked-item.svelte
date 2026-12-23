<script lang="ts">
	import type { Snippet } from 'svelte';

	/**
	 * One linked record inside a card: a link and subtitle with an optional top-right header action,
	 * an optional relationship note, then bottom actions.
	 */
	let {
		href,
		title,
		recordNumber,
		subtitle,
		note,
		headerAction,
		actions
	}: {
		href: string;
		title: string;
		recordNumber?: number;
		subtitle?: string;
		note?: string | null;
		headerAction?: Snippet;
		actions?: Snippet;
	} = $props();
</script>

<div class="space-y-3 border-b pb-4 last:border-0 last:pb-0" data-linked-item>
	<div class="flex items-start justify-between gap-3">
		<div class="min-w-0">
			<a class="link break-words" {href}>{title}</a>{#if recordNumber}
				<span class="meta-text ml-2 whitespace-nowrap text-muted-foreground">#{recordNumber}</span
				>{/if}
			{#if subtitle}<p class="text-sm break-words text-muted-foreground">{subtitle}</p>{/if}
		</div>
		{#if headerAction}{@render headerAction()}{/if}
	</div>
	{#if note}
		<p class="text-sm break-words whitespace-pre-wrap">
			<span class="text-muted-foreground">Relationship note:</span>{' '}{note}
		</p>
	{/if}
	{#if actions}<div class="flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
</div>
