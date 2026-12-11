// Shared manual installation operations. No web framework or store initialization on import.
export { compareVersions, validateRelease, validateDistribution } from '../distribution.js';
export { BRANCH_REFS, npmCliCandidates, resolveNpmCli } from './installation.js';
export {
	CHECK_TTL_MS,
	PREVIOUS_BUILDS_RETAINED,
	operationPaths,
	operationStatus,
	installedCheck,
	codeFingerprint,
	localCodeState
} from './installation/shared.js';
export {
	prepareRuntime,
	developmentHold,
	selectTarget,
	checkUpdates
} from './installation/update.js';
export {
	listBranches,
	branchCompatibility,
	readSwitchExport,
	validateSwitchCheckForExport,
	beginSwitchExport,
	completeSwitchExport,
	clearSwitchExport
} from './installation/branch.js';
export { ownedRemovalTargets, assertSafeRemoval, resetLiveData } from './installation/removal.js';
export {
	queueOperation,
	queueBranchSwitch,
	blockingClientLeases,
	formatAssistantConnectionNotice,
	assistantConnectionNotice,
	connectedClients
} from './installation/queue.js';
export { pruneOperationArtifacts, executeOperation } from './installation/execute.js';
