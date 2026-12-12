import { operationPolicies } from './operations.js';
import { capabilityStatus } from './capabilities.js';
import { parseSchema } from '../domain/validation.js';
import { info } from './assistant-catalog/info.js';
import { jobs, deleteJob } from './assistant-catalog/jobs.js';
import { reminders } from './assistant-catalog/reminders.js';
import { tags } from './assistant-catalog/tags.js';
import { backups, fileBackups } from './assistant-catalog/backups.js';
import { documents } from './assistant-catalog/documents.js';
import { network, deleteNetwork } from './assistant-catalog/network.js';
// One validated command catalog for stdio MCP and future in-process assistants.
// Results are plain domain values; protocol envelopes and provider messages stay outside.
export function createAssistantCatalog(app, capabilities) {
	const definitions = [
		...info(app),
		...jobs(app),
		...reminders(app),
		...tags(app),
		...backups(app),
		...documents(app),
		...fileBackups(app),
		...network(app),
		...deleteJob(app),
		...deleteNetwork(app)
	];
	return Object.freeze(
		definitions
			.filter(
				(definition) =>
					!capabilities ||
					capabilityStatus(capabilities, operationPolicies[definition.operation].capability)
						.available
			)
			.map(({ execute, ...definition }) =>
				Object.freeze({
					...definition,
					execute: async (input) => execute(parseSchema(definition.inputSchema, input))
				})
			)
	);
}
