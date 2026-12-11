import { z } from 'zod';
import { tagCollectionSchema, tagInputShape } from '../../domain/tags.js';
import { recordIdSchema } from '../../domain/validation.js';

const tagScope = { collection: tagCollectionSchema };
const tagIdentity = { ...tagScope, tag_id: recordIdSchema };
const tagOwner = { ...tagScope, owner_id: recordIdSchema };

export function tags(app) {
	return [
		{
			name: 'list_tags',
			operation: 'listTags',
			description:
				'List job or person tags independently. Search ignores case and treats spaces and underscores equally. Names are canonical lowercase, display_name uses spaces. Paginated, with usage counts.',
			inputSchema: z.object({
				...tagScope,
				query: z.string().max(200).optional(),
				page: z.number().int().positive().optional(),
				limit: z.number().int().min(1).max(100).optional()
			}),
			execute: app.listTags,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'create_tag',
			operation: 'createTag',
			description:
				'Create a reusable tag in one collection. ASCII letters/numbers and spaces or underscores only; stored lowercase. Six-digit hex color. Inspect after uncertain writes; duplicates never recolor or merge.',
			inputSchema: z.object({ ...tagScope, ...tagInputShape }),
			execute: app.createTag,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'edit_tag',
			operation: 'editTag',
			description:
				'Rename or recolor a tag everywhere in its collection. Omitted fields are preserved. Does not merge collisions.',
			inputSchema: z.object({
				...tagIdentity,
				name: tagInputShape.name.optional(),
				color: tagInputShape.color.optional()
			}),
			execute: app.editTag,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'delete_tag',
			operation: 'deleteTag',
			description:
				'Permanently delete a tag and all its assignments after explicit authorization. Keeps jobs and people. Read current definition and usage first.',
			inputSchema: z.object({ ...tagIdentity, confirm: z.literal(true) }),
			execute: app.deleteTag,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'merge_tags',
			operation: 'mergeTags',
			description:
				'Merge exactly two tags within one collection after explicit authorization. First ID survives; union references once and remove second definition. Name/color default to first tag. Inspect state after uncertain response before retrying.',
			inputSchema: z.object({
				...tagScope,
				first_tag_id: recordIdSchema,
				second_tag_id: recordIdSchema,
				name: tagInputShape.name.optional(),
				color: tagInputShape.color.optional(),
				confirm: z.literal(true)
			}),
			execute: app.mergeTags,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'add_tag',
			operation: 'changeTagAssignment',
			description:
				'Assign an existing tag to a saved owner in its collection. Idempotent; does not change other assignments.',
			inputSchema: z.object({ ...tagOwner, tag_id: recordIdSchema }),
			execute: async (input) => await app.changeTagAssignment(input, true),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'remove_tag',
			operation: 'changeTagAssignment',
			description:
				'Remove one tag assignment from an owner. Idempotent; keeps the reusable definition and other assignments.',
			inputSchema: z.object({ ...tagOwner, tag_id: recordIdSchema }),
			execute: async (input) => await app.changeTagAssignment(input, false),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		}
	];
}
