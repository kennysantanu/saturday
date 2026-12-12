import { z } from 'zod';
import { jobForMcp } from '../../job-fields.js';
import { reminderInputShape } from '../../domain/reminders.js';
import {
	recordIdSchema,
	jobSearchShape,
	jobMcpInputShape,
	jobCreationOptionsSchema,
	assessmentSchema,
	ServiceError,
	recordDeletionShape
} from '../../domain/validation.js';

const historyShape = {
	job_id: recordIdSchema,
	stage_id: recordIdSchema.nullable().optional(),
	event_date: z.string(),
	note: z.string().max(10000).nullable().optional(),
	reminder: z.object(reminderInputShape).optional()
};

export function jobs(app) {
	return [
		{
			name: 'create_job',
			operation: 'createJob',
			description:
				'Create a job with the exact title and company. Checks active and closed jobs for a matching posting URL or title/company with matching or missing location. A possible_duplicate error returns existing matches without writing. Inspect them and use allow_duplicate:true only when the user explicitly wants a separate record. After an uncertain response, search before retrying. Optional fields are plain text.',
			inputSchema: z.object({
				...jobMcpInputShape({ assessment: true }),
				...jobCreationOptionsSchema.shape
			}),
			execute: async (input) => {
				const job = await app.createJob(input);
				return {
					id: job.id,
					title: job.title,
					company: job.company,
					status: job.status.label,
					current_stage_id: job.currentStageId,
					current_stage: job.currentStage,
					tags: job.tags
				};
			}
		},
		{
			name: 'list_jobs',
			operation: 'searchJobs',
			description:
				'Find jobs with AND across filters and OR within category selections. Search matches title, company or location. Defaults to all jobs, 50 per page, recently updated. Current-stage and milestone-stage filters include active and closed jobs. Dates use the local calendar; score has no fixed scale. Returns total and pagination metadata.',
			inputSchema: z.object({ ...jobSearchShape, view: jobSearchShape.view.default('all') }),
			execute: async (input) => {
				const { jobs, total, page, limit, totalPages, unavailableTagIds } =
					await app.searchJobs(input);
				return {
					jobs: jobs.map((job) => ({
						...jobForMcp(job, { list: true }),
						status: job.status.label
					})),
					unavailableTagIds,
					total,
					page,
					limit,
					totalPages
				};
			}
		},
		{
			name: 'get_job',
			operation: 'getJob',
			description:
				'Read one job, its dataset identity and dated update history using its stable Saturday job ID. Read before authorizing deletion; document counts are available through list_documents with this job scope.',
			inputSchema: z.object({
				job_id: recordIdSchema.describe('Stable ID returned by list_jobs or create_job.')
			}),
			execute: async ({ job_id }) => {
				const job = await app.getJob(job_id);
				if (!job)
					throw new ServiceError('Job not found. Check the job ID and try again.', 'not_found');
				return {
					...jobForMcp(job),
					dataset_id: job.dataset_id,
					status: job.status.label,
					updates: job.updates.map(({ id, stageId, date, note, createdVia }) => ({
						id,
						stage_id: stageId,
						event_date: date,
						note,
						created_via: createdVia
					}))
				};
			}
		},
		{
			name: 'list_workflow_stages',
			operation: 'listWorkflowStages',
			description:
				'Read saved stage IDs, names, ordering, closure and archive flags. Discover IDs before changing placement or adding history.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true },
			execute: async () => {
				return { stages: await app.listWorkflowStages() };
			}
		},
		{
			name: 'change_job_stage',
			operation: 'moveJobStage',
			description:
				'Change current placement now and record one milestone atomically. Confirm the job and destination stage IDs first. Last committed move wins; after an uncertain response inspect the job before retrying. Future dates are not allowed.',
			inputSchema: z.object({ ...historyShape, stage_id: recordIdSchema }),
			execute: async ({ job_id, ...input }) => {
				return jobForMcp(await app.moveJobStage(job_id, input));
			}
		},
		{
			name: 'add_job_update',
			operation: 'addJobUpdate',
			description:
				'Add history only: a note, past milestone or scheduled milestone. Never changes current placement, even for a closed stage. Omit stage_id for a general note, which requires text.',
			inputSchema: z.object(historyShape),
			execute: async (input) => {
				const row = await app.addJobUpdate(input);
				return {
					id: row.id,
					job_id: row.jobId,
					stage_id: row.stageId,
					event_date: row.date,
					note: row.note
				};
			}
		},
		{
			name: 'edit_job_update',
			operation: 'correctJobUpdate',
			description:
				'Correct one scoped history entry after reading it. Never changes placement. Removing sole evidence for current placement is blocked; change stage first.',
			inputSchema: z.object({
				job_id: recordIdSchema,
				update_id: recordIdSchema,
				stage_id: recordIdSchema.nullable().optional(),
				event_date: z.string().optional(),
				note: z.string().max(10000).nullable().optional()
			}),
			execute: async ({ update_id, ...input }) => {
				return jobForMcp(await app.correctJobUpdate(update_id, input));
			}
		},
		{
			name: 'delete_job_update',
			operation: 'correctJobUpdate',
			description:
				'Permanently delete one scoped history entry only after explicit user authorization and reading it. Never changes placement. Sole current-stage evidence cannot be deleted. No automatic retry.',
			inputSchema: z.object({
				job_id: recordIdSchema,
				update_id: recordIdSchema,
				confirm: z.literal(true)
			}),
			execute: async ({ job_id, update_id }) => {
				return jobForMcp(await app.correctJobUpdate(update_id, { job_id, remove: true }));
			}
		},
		{
			name: 'edit_job',
			operation: 'editJob',
			description:
				'Edit job details. Omitted fields are preserved; null or empty optional values clear them. Assessment fields are changed with set_job_score.',
			inputSchema: z.object({
				job_id: recordIdSchema,
				...jobMcpInputShape({ partial: true })
			}),
			execute: async (input) =>
				jobForMcp(await (async ({ job_id, ...input }) => await app.editJob(job_id, input))(input)),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'set_job_score',
			operation: 'setJobScore',
			description:
				'Set the AI assistant assessment and its explanation. Score accepts finite numbers, including decimals, without a fixed scale. Null means unscored; omitted comment clears the previous explanation. These fields are read-only in the UI.',
			inputSchema: assessmentSchema.extend({ job_id: recordIdSchema }),
			execute: async (input) =>
				jobForMcp(
					await (async ({ job_id, ...input }) => await app.setJobScore(job_id, input))(input)
				),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		}
	];
}

export function deleteJob(app) {
	return [
		{
			name: 'delete_job',
			operation: 'deleteJob',
			description:
				'Permanently delete exactly one job only after explicit user authorization and reading get_job. Requires its job_id, dataset_id and confirm:true; confirm alone is not authorization. Deletes all history, reminder, person relationships and ALL job-specific documents present at execution time, including changes saved after the read. Keeps linked people and documents elsewhere. Uses coordinated document cleanup and interruption recovery. No automatic retry: inspect current/recovery state after an uncertain response.',
			inputSchema: z.object({ job_id: recordIdSchema, ...recordDeletionShape }),
			execute: app.deleteJob,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		}
	];
}
