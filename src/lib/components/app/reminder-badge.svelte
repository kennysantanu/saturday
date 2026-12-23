<script lang="ts">
	import { Badge } from '$lib/components/ui/badge/index.js';
	import { formatReminder } from '$lib/format';
	let {
		schedule,
		now,
		class: className
	}: { schedule: string; now: string; class?: string } = $props();
</script>

<Badge variant={schedule < now ? 'destructive' : 'secondary'} class={className}
	>{schedule < now ? 'Overdue · ' : ''}{formatReminder(schedule)}</Badge
>
