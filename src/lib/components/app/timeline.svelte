<script lang="ts">
	import Bot from '@lucide/svelte/icons/bot';
	import Calendar from '@lucide/svelte/icons/calendar';
	import Pencil from '@lucide/svelte/icons/pencil';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import { formatDate } from '$lib/format';
	import { cn } from '$lib/utils.js';
	import ExpandableText from './expandable-text.svelte';

	type Entry = {
		id: number;
		date: string;
		stageId: number | null;
		isArchived?: boolean;
		label: string;
		note: string | null;
		createdVia: 'manual' | 'assistant';
	};
	let {
		entries,
		onedit,
		scheduled = false,
		class: className
	}: {
		entries: Entry[];
		onedit: (entry: Entry) => void;
		/** True for future-dated entries: hollow marker and a Scheduled badge. */
		scheduled?: boolean;
		class?: string;
	} = $props();
</script>

<ol
	class={cn(
		'space-y-6 border-l pl-5',
		scheduled ? 'border-primary/30' : 'border-border',
		className
	)}
>
	{#each entries as entry (entry.id)}
		<li class="relative">
			<span
				class={cn(
					'absolute top-1.5 -left-[1.6rem] size-2.5 rounded-full ring-4 ring-card',
					scheduled ? 'border-2 border-primary bg-card' : 'bg-primary'
				)}
				aria-hidden="true"
			></span>
			<div class="flex items-start justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<p class="flex flex-wrap items-center gap-2 font-medium">
						{entry.label}{#if entry.isArchived}<Badge variant="outline">Archived</Badge>{/if}
						{#if scheduled}<Badge variant="secondary">Scheduled</Badge>{/if}
					</p>
					<p class="flex items-center gap-1.5 text-sm text-muted-foreground">
						<Calendar class="size-3.5 shrink-0" aria-hidden="true" />
						{formatDate(entry.date)}
						{#if entry.createdVia === 'assistant'}
							<span class="inline-flex items-center gap-1" title="Added by assistant">
								<Bot class="size-3.5" aria-hidden="true" />
								<span class="sr-only">Added by assistant</span>
							</span>
						{/if}
					</p>
				</div>
				<Button
					variant="ghost"
					size="sm"
					class="shrink-0 max-sm:size-11 max-sm:px-0 max-sm:has-data-[icon=inline-start]:pl-0"
					onclick={() => onedit(entry)}
					title="Edit history"
					aria-label={`Edit history: ${entry.label} · ${formatDate(entry.date)}`}
				>
					<Pencil data-icon="inline-start" class="size-4 sm:size-3.5" aria-hidden="true" /><span
						class="hidden sm:inline">Edit history</span
					>
				</Button>
			</div>
			{#if entry.note}
				<div class="mt-2 text-sm leading-relaxed break-words text-muted-foreground">
					<ExpandableText text={entry.note} limit={280} lines={4} />
				</div>
			{/if}
		</li>
	{/each}
</ol>
