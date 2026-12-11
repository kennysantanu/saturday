import { z } from 'zod';
import { reminderInputShape } from '../../domain/reminders.js';
import { recordIdSchema } from '../../domain/validation.js';

const reminderOwner = { job_id: recordIdSchema.optional(), network_id: recordIdSchema.optional() };
const reminderIdentity = { ...reminderOwner, reminder_id: recordIdSchema };

export function reminders(app) {
	return [
		{
			name: 'create_reminder',
			operation: 'createReminder',
			description:
				'Add an independent reminder to exactly one job or person. Fixed YYYY-MM-DDTHH:mm schedule, no timezone conversion. Does not create history. Inspect after uncertain responses before retrying.',
			inputSchema: z.object({ ...reminderOwner, ...reminderInputShape }),
			execute: async (i) => await app.createReminder(i),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'list_reminders',
			operation: 'listReminders',
			description:
				'List scoped active, inactive or all reminders. Fixed schedules use the server local clock. Midnight times remain in raw results; the UI hides them.',
			inputSchema: z.object({
				...reminderOwner,
				view: z.enum(['active', 'inactive', 'all']).optional(),
				page: z.number().int().min(1).optional(),
				limit: z.number().int().min(1).max(100).optional()
			}),
			execute: app.listReminders,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'edit_reminder',
			operation: 'editReminder',
			description:
				'Edit a scoped reminder schedule, note or is_active boolean. Omitted fields remain unchanged. Explicit is_active true restores a dismissed reminder. Never changes job placement or history.',
			inputSchema: z.object({
				...reminderIdentity,
				scheduled_at: reminderInputShape.scheduled_at.optional(),
				note: z.string().max(10000).nullable().optional(),
				is_active: z.boolean().optional()
			}),
			execute: app.editReminder,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'dismiss_reminder',
			operation: 'dismissReminder',
			description:
				'Dismiss a scoped reminder without claiming an appointment or task was completed. Preserves it in past reminders; repeat dismissal is a no-op.',
			inputSchema: z.object(reminderIdentity),
			execute: app.dismissReminder,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'delete_reminder',
			operation: 'deleteReminder',
			description:
				'Permanently delete a scoped reminder after explicit user authorization. Keeps the owner and history. Inspect after uncertain responses before retrying.',
			inputSchema: z.object({ ...reminderIdentity, confirm: z.literal(true) }),
			execute: app.deleteReminder,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		}
	];
}
