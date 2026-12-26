import { FileTaskBoardStore, PostgresTaskBoardStore } from './adapters/task-board-store.js';
import { maxDerivationDepthFromEnv } from './lineage.js';
import { JsonChannelNoiseStore, PostgresChannelNoiseStore, type ChannelNoiseStore } from './channel-noise.js';
import pg from 'pg';
import { PostgresChangeAuditStore } from './adapters/postgres-change-audit.js';
import { LocalToolGateway, CombinedToolGateway } from './local-tools.js';
import { JsonOpenBotUsageStore, PostgresOpenBotUsageStore, type OpenBotUsageStore } from './open-bots.js';
import { remoteToolGateway } from './toolkit-config.js';
import { RoutedAgentTransport, ensureExecutorAdmitted, executorCard } from './executor.js';
import { resolveToolDefaults } from './tool-defaults.js';
import { collaborationPricesSchema, type CollaborationPrices } from './collaboration-budget.js';
import { FileRunRepository, NotFound, PostgresRunRepository } from './runtime/repository.js';
import { AgentpayModelAdapter, HttpModelAdapter, modelTransportConfig } from './runtime/model.js';
import { AgentEngine, digest } from './runtime/engine.js';
import { executionLimitsConfig } from './runtime/execution-limits.js';
import { LocalDispatcher, TemporalDispatcher, notifyRecoverableRuns } from './runtime/dispatcher.js';
import type { Dispatcher } from './runtime/dispatcher.js';
import type { ModelCatalog } from './integrations.js';
import { buildApp } from './runtime/http.js';
import { readinessToolsEnvMs } from './runtime/readiness-tools-config.js';
import { FileBrainStore } from './brain.js';
import { PostgresBrainStore } from './adapters/postgres-brain-store.js';
import { PostgresBrainSemanticIndex } from './adapters/postgres-brain-semantic-index.js';
import { OwnHowCliGovernance, PlanpriceHttpCatalog } from './integrations.js';
import { PlanpriceV1Catalog, type ProviderMapping } from './planprice-v1-adapter.js';
import { CatalogModelResolver, HttpCatalogModelFactory, StaticModelResolver, type ModelResolver } from './runtime/model-router.js';
import { AgentDirectory, AgentGateway, HttpAgentTransport, OAuthClientCredentialsProvider, type AgentDirectoryPort } from './agent-gateway.js';
import { PostgresAgentDirectory } from './adapters/postgres-agent-registry.js';
import { FileGrantLedger } from './agent-ledger.js';
import { PostgresGrantLedger } from './adapters/postgres-agent-ledger.js';
import { agentCardSchema } from './protocol.js';
import { FileKnowledgeProvider, HttpKnowledgeEmbeddingProvider, HttpKnowledgeProvider, PostgresKnowledgeProvider, type KnowledgeEmbeddingMaintenance, type KnowledgeProvider } from './knowledge.js';
import { FileEvolutionRepository, PostgresEvolutionRepository, RsiService } from './rsi.js';
import { FileEvolutionActivationStore, PostgresEvolutionActivationStore } from './evolution-activation.js';
import { CollaborationService, FileCollaborationRepository, PostgresCollaborationRepository } from './collaboration-service.js';
import { ModelPoolCandidateRunner, ModelPoolDebateOrchestrator, ModelPoolIndependentEvaluator } from './collaboration-pool.js';
import { JsonFileStore } from './adapters/json-store.js';
import { PostgresAeeisStore } from './adapters/postgres-store.js';
import { AeeisService } from './application/aeeis-service.js';
import { ThreadService } from './application/thread-service.js';
import { FileBotDialogueStore, PostgresBotDialogueStore } from './bot-dialogues.js';
import { ConversationService } from './application/conversation-service.js';
import { FileConversationStore, PostgresConversationStore } from './adapters/conversation-store.js';
import { FileConversationThreadIndex, PostgresConversationThreadIndex } from './adapters/conversation-thread-index.js';
import { ChatSummaryService, FileChatSummaryStore, PostgresChatSummaryStore, SummarizingConversationStore } from './chat-summaries.js';
import { DEFAULT_THREAD_HISTORY_BYTES } from './runtime/thread-history.js';
import { oauthClientConfigsSchema } from './oauth.js';
import { HttpRsiEvaluationHarness, evaluationSuiteSchema } from './evaluation.js';
import { FeishuAppProjectionSink, FeishuWebhookProjectionSink, FileProjectionOutbox, HermesCliProjectionSink, HttpProjectionSink, PostgresProjectionOutbox, RoutingProjectionSink, type ProjectionSink } from './collaboration-projection.js';
import { FileProjectSourceCheckpointStore, FileProjectSourceProvider, HttpProjectSourceProvider, type ProjectSourceCheckpointStore, type ProjectSourceProvider } from './project-sources.js';
import { PostgresProjectSourceCheckpointStore } from './adapters/postgres-project-source-checkpoints.js';
import { CombinedProjectSourceProvider, GitProjectSourceProvider, gitProjectConfigSchema } from './adapters/git-project-sources.js';
import { LinearProjectSourceProvider, linearProjectConfigSchema } from './adapters/linear-project-sources.js';
import { JiraProjectSourceProvider, jiraProjectConfigSchema } from './adapters/jira-project-sources.js';
import { principalTokensSchema } from './security/principal.js';
import { GoogleSignIn, googleUsersSchema } from './security/google-signin.js';
import { OidcPrincipalResolver, type OidcConfig } from './security/oidc.js';
import { z } from 'zod';
import type { ProjectionTarget } from './application/aeeis-service.js';
import { reconcileProjectionSnapshots, type ProjectionSnapshot } from './projection-reconciliation.js';
import type { AgentRun } from './runtime/contracts.js';
import type { EvolutionCandidate } from './evolution.js';
import type { CompetitionRecord, DebateRecord } from './collaboration-service.js';
import { FileTaskDispatchRepository, PostgresTaskDispatchRepository, TaskScheduler } from './task-scheduler.js';
import { createGlobalBudgetSelector, FileGlobalBudgetLedger, globalBudgetRuleSchema, PostgresGlobalBudgetLedger, type GlobalBudgetLedger } from './global-budget.js';
import { JsonRoomMembershipRepository, PostgresRoomMembershipRepository, type RoomMembershipRepository } from './room-membership.js';
import { JsonOwnedBotStore, PostgresOwnedBotStore, type OwnedBotStore } from './owned-bots.js';
import { JsonActionPolicyStore, PostgresActionPolicyStore, type ActionPolicyStore } from './action-policy-store.js';
import { JsonWorkGrantStore, PostgresWorkGrantStore, type WorkGrantStore } from './work-grant-store.js';
import { JsonRoutineStore, PostgresRoutineStore, type RoutineStore } from './routines.js';
import { feishuLifeRouteSchema, type FeishuLifeRoute } from './channel-ingress.js';
import { validateRuntimeConfig } from './config-validation.js';
import { FeishuDebateIngress, feishuDebateRouteSchema } from './feishu-debate-ingress.js';
import { HermesDebateIngress, hermesDebateRouteSchema } from './hermes-debate-ingress.js';
import { CollaborationTriggerService, FileCollaborationTriggerStore, PostgresCollaborationTriggerStore } from './collaboration-triggers.js';
import { CollaborationTriggerPump } from './collaboration-trigger-pump.js';
import { RsiProposalPump } from './rsi-proposal-pump.js';
import { RunEventScanner, FileRunScanCursorStore, PostgresRunScanCursorStore, RunScanIdleGate, RunScanIdlePass, RunScanDoneSince, type RunScanCursorStore } from './run-scan-cursor.js';
import { FileRsiProposalClaimStore, PostgresRsiProposalClaimStore, type RsiProposalClaimStore } from './rsi-proposal-claims.js';
import { DurableRsiProposalSynthesis, HttpRsiProposalSynthesizer } from './rsi-proposal-synthesizer.js';
import { defaultRsiEvaluationSuite, RsiAutomationPump, type RsiAutomationOptions } from './rsi-automation.js';
import { FileReminderStore, PostgresReminderStore, ReminderPump, type ReminderStore } from './reminders.js';
import { CachedPrincipalDirectory, HttpPrincipalDirectory, JsonPrincipalDirectory, type PrincipalDirectory } from './security/principal-directory.js';
import { HttpChannelIdentityResolver, JsonChannelIdentityResolver, type ChannelIdentityResolver } from './security/channel-identity.js';
import { JsonSessionEventRepository, PostgresSessionEventRepository, SessionEventService, type SessionEventRepository } from './session-events.js';
import { loadFileEnvironment } from './config-secrets.js';
import { mailerFromEnv } from './mail/smtp-mailer.js';
import { JsonDraftChangeStore, PostgresDraftChangeStore, type DraftChangeStore } from './draft-changes.js';
import { JsonRoutineMailStore, PostgresRoutineMailStore, type RoutineMailStore } from './routine-mail.js';
import { prepareDatabaseSecurity } from './database-security.js';
import { JsonDeviceSessionRepository, PostgresDeviceSessionRepository, type DeviceSessionRepository } from './device-sessions.js';
import { JsonUiEventCountStore, PostgresUiEventCountStore, type UiEventCountStore } from './ui-event-counts.js';
import { takeVaultEnvironment, vaultFromEnv } from './credential-vault.js';
import { credentialRooms } from './credential-rooms.js';
import { parseRunPassSeed, RunPassSigner, takeCredentialHostEnvironment, type RunPassClaims } from './run-pass.js';
import { runPassIssuer, type RunCredentialPort } from './runtime/run-credentials.js';
import { JsonPersonalMemoryStore, PersonalMemories, PostgresPersonalMemoryStore, type PersonalMemoryStore } from './personal-memories.js';
import { ChannelMemories } from './channel-memory.js';
import { JsonMemoryProposalQueue, PostgresMemoryProposalQueue, type MemoryProposalQueue } from './memory-proposals.js';
import { JsonMemoryUsageStore, PostgresMemoryUsageStore, type MemoryUsageStore } from './memory-usage.js';
import { JsonPersonUsageStore, PersonQuota, PostgresPersonUsageStore, type PersonUsageStore } from './person-quota.js';
import { JsonTenantMemberStore, MemberDirectory, PostgresTenantMemberStore, TenantMembers, type TenantMemberStore } from './tenant-members.js';
import { JsonMemberIndex, PostgresMemberIndex, type MemberIndex } from './member-index.js';
import { ApnsSender, FcmSender, JsonPushStore, PostgresPushStore, PushPump, WebPushSender, loadVapidKeys, channelPushAllowed, type PushChannel, type PushSender, type PushStore } from './push.js';
import { readFile } from 'node:fs/promises';
import { FileResourceRegistry, type ResourceRegistry } from './runtime/resources.js';
import { createPostgresPool, withSystemScope, withTenantScope } from './adapters/postgres-pool.js';
import { JsonMemberRemovalStore, MemberRemovals, forgetInBrain, PostgresMemberRemovalStore, type MemberRemovalStore } from './member-removal.js';

// Validate credentials before opening stores and acquiring writer locks.
loadFileEnvironment();
// The vault's master key leaves process.env before anything can spawn a child that would inherit it.
const vaultEnvironment = takeVaultEnvironment(process.env);
// So do the Run pass key and the credential host's token (stage 6a-2).
const credentialHostEnvironment = takeCredentialHostEnvironment(process.env);
validateRuntimeConfig();
// Before any store opens: once a key is configured nothing is written in plaintext.
const databaseSecurity = await prepareDatabaseSecurity();
if (process.env.AEEIS_AUTH_DISABLED === '1') {
  console.warn('WARNING: API AUTHENTICATION IS DISABLED (AEEIS_AUTH_DISABLED=1). All API callers have owner and operator access. This is only safe on loopback.');
}
const accessToken = process.env.AEEIS_ACCESS_TOKEN?.trim() ? process.env.AEEIS_ACCESS_TOKEN : undefined;
const principalTokens = process.env.AEEIS_PRINCIPAL_TOKENS === undefined ? undefined
  : principalTokensSchema.parse(JSON.parse(process.env.AEEIS_PRINCIPAL_TOKENS));
const oidcEnvPresent = ['AEEIS_OIDC_ISSUER', 'AEEIS_OIDC_AUDIENCE', 'AEEIS_OIDC_JWKS_URL'].some(name => process.env[name] !== undefined);
let oidcResolver: ReturnType<OidcPrincipalResolver['resolver']> | undefined;
if (oidcEnvPresent) {
  const issuer = process.env.AEEIS_OIDC_ISSUER;
  const audience = process.env.AEEIS_OIDC_AUDIENCE;
  const jwksUrl = process.env.AEEIS_OIDC_JWKS_URL;
  if (!issuer || !audience || !jwksUrl) throw new Error('OIDC requires AEEIS_OIDC_ISSUER, AEEIS_OIDC_AUDIENCE and AEEIS_OIDC_JWKS_URL');
  const config: OidcConfig = { issuer, audience, jwksUrl,
    ...(process.env.AEEIS_OIDC_TENANT_CLAIM ? { tenantClaim: process.env.AEEIS_OIDC_TENANT_CLAIM } : {}),
    ...(process.env.AEEIS_OIDC_ROLES_CLAIM ? { rolesClaim: process.env.AEEIS_OIDC_ROLES_CLAIM } : {}),
  };
  oidcResolver = new OidcPrincipalResolver(config).resolver();
}
// Google sign-in: each person signs in with their own Google account; there is no shared access token.
const googleSignIn = process.env.AEEIS_GOOGLE_CLIENT_ID?.trim() ? new GoogleSignIn({
  clientId: process.env.AEEIS_GOOGLE_CLIENT_ID,
  clientSecret: process.env.AEEIS_GOOGLE_CLIENT_SECRET ?? '',
  redirectUri: process.env.AEEIS_GOOGLE_REDIRECT_URI ?? '',
  sessionSecret: process.env.AEEIS_SESSION_SECRET ?? '',
  ...(process.env.AEEIS_GOOGLE_USERS ? { users: googleUsersSchema.parse(JSON.parse(process.env.AEEIS_GOOGLE_USERS)) } : {}),
  ...(process.env.AEEIS_GOOGLE_ALLOWED_DOMAINS?.trim() ? { allowedDomains: process.env.AEEIS_GOOGLE_ALLOWED_DOMAINS.split(',').map(domain => domain.trim()).filter(Boolean) } : {}),
  ...(process.env.AEEIS_GOOGLE_DOMAIN_TENANT?.trim() ? { domainTenantId: process.env.AEEIS_GOOGLE_DOMAIN_TENANT.trim() } : {}),
  ...(process.env.AEEIS_GOOGLE_DOMAIN_ROLES?.trim() ? { domainRoles: process.env.AEEIS_GOOGLE_DOMAIN_ROLES.split(',').map(role => role.trim()).filter(Boolean) as Array<'owner' | 'agent' | 'operator'> } : {}),
  ...(process.env.AEEIS_SESSION_TTL_HOURS?.trim() ? { sessionTtlSeconds: Math.round(Number(process.env.AEEIS_SESSION_TTL_HOURS) * 3600) } : {}),
}) : undefined;
if (googleSignIn && (accessToken || oidcResolver)) throw new Error('Google sign-in cannot be combined with AEEIS_ACCESS_TOKEN or OIDC authentication');
if (principalTokens !== undefined && (accessToken || oidcResolver)) throw new Error('Configure only one of AEEIS_ACCESS_TOKEN, AEEIS_PRINCIPAL_TOKENS or OIDC authentication');
if (oidcResolver && accessToken) throw new Error('OIDC authentication cannot be combined with AEEIS_ACCESS_TOKEN');
const projectionTargets: ProjectionTarget[] = process.env.AEEIS_PROJECTION_TARGETS === undefined ? [] : z.array(z.object({
  channel: z.string().trim().min(1).max(100), destination: z.string().trim().min(1).max(500),
  aggregateTypes: z.array(z.enum(['room', 'goal', 'plan', 'task', 'run', 'competition', 'debate', 'evolution', 'reminder', 'session_event'])).max(10).optional(),
}).strict()).max(20).parse(JSON.parse(process.env.AEEIS_PROJECTION_TARGETS));
const publicHosts = process.env.AEEIS_PUBLIC_HOSTS === undefined
  ? []
  : process.env.AEEIS_PUBLIC_HOSTS.split(',').map(host => host.trim()).filter(Boolean);
const trustedOrigins = process.env.AEEIS_TRUSTED_ORIGINS === undefined
  ? []
  : process.env.AEEIS_TRUSTED_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean);

const repository = process.env.DATABASE_URL
  ? new PostgresRunRepository(process.env.DATABASE_URL)
  : new FileRunRepository(process.env.AEEIS_DATA_DIR ?? 'data/runs');
await repository.init();
// The 消息 list's per-chat summaries. Every conversation write updates its summary through the
// wrapping store; room writes through the session event hook below, once the service exists.
const chatSummaryStore = process.env.DATABASE_URL
  ? new PostgresChatSummaryStore(process.env.DATABASE_URL)
  : new FileChatSummaryStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/chat-summaries.json`);
let chatSummaries: ChatSummaryService | undefined;
const conversationStore = new SummarizingConversationStore(process.env.DATABASE_URL
  ? new PostgresConversationStore(process.env.DATABASE_URL)
  : new FileConversationStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/conversations`), { conversationWritten: value => chatSummaries?.conversationWritten(value) ?? Promise.resolve() });
try { await conversationStore.init(); }
catch (error) { await repository.close(); throw error; }
// Run thread → conversation and task, so a finished Run's notice reaches its chat without the chat being open.
const conversationThreads = process.env.DATABASE_URL
  ? new PostgresConversationThreadIndex(process.env.DATABASE_URL)
  : new FileConversationThreadIndex(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/conversation-threads.json`);
try { await conversationThreads.init(); }
catch (error) { await conversationStore.close(); await repository.close(); throw error; }
try { await chatSummaryStore.init(); }
catch (error) { await conversationThreads.close(); await conversationStore.close(); await repository.close(); throw error; }
const brainEmbedding = process.env.AEEIS_BRAIN_EMBEDDING_URL
  ? new HttpKnowledgeEmbeddingProvider(process.env.AEEIS_BRAIN_EMBEDDING_URL, process.env.AEEIS_BRAIN_EMBEDDING_MODEL ?? 'text-embedding-3-small', process.env.AEEIS_BRAIN_EMBEDDING_API_KEY ?? '', Number(process.env.AEEIS_BRAIN_EMBEDDING_DIMENSIONS ?? 1536), 15_000, process.env.AEEIS_BRAIN_EMBEDDING_HEALTH_URL)
  : undefined;
const brainSemanticIndex = process.env.DATABASE_URL && brainEmbedding
  ? new PostgresBrainSemanticIndex(process.env.DATABASE_URL, brainEmbedding)
  : undefined;
const brainStore = process.env.DATABASE_URL
  ? new PostgresBrainStore(process.env.DATABASE_URL, brainSemanticIndex ? { semanticIndex: brainSemanticIndex } : {})
  : new FileBrainStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/brain`);
await brainStore.init();
const brain = await brainStore.load();
const evolutionRepository = process.env.DATABASE_URL
  ? new PostgresEvolutionRepository(process.env.DATABASE_URL)
  : new FileEvolutionRepository(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/evolution`);
await evolutionRepository.init();
const evolutionActivation = process.env.DATABASE_URL
  ? new PostgresEvolutionActivationStore(process.env.DATABASE_URL)
  : new FileEvolutionActivationStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/evolution`);
await evolutionActivation.init();
const collaborationRepository = process.env.DATABASE_URL
  ? new PostgresCollaborationRepository(process.env.DATABASE_URL)
  : new FileCollaborationRepository(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/collaboration`);
await collaborationRepository.init();
const globalBudgetRules = process.env.AEEIS_GLOBAL_BUDGETS === undefined ? [] : z.array(globalBudgetRuleSchema).max(100).parse(JSON.parse(process.env.AEEIS_GLOBAL_BUDGETS));
const globalBudgetLedger: GlobalBudgetLedger | undefined = globalBudgetRules.length === 0 ? undefined
  : process.env.DATABASE_URL
  ? new PostgresGlobalBudgetLedger(process.env.DATABASE_URL)
  : new FileGlobalBudgetLedger(process.env.AEEIS_GLOBAL_BUDGET_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/global-budget.json`);
await globalBudgetLedger?.init();
const rsi = new RsiService(evolutionRepository, evolutionActivation, globalBudgetLedger ? { ledger: globalBudgetLedger, select: createGlobalBudgetSelector(globalBudgetRules) } : undefined);
const rsiProposalClaims: RsiProposalClaimStore = process.env.DATABASE_URL
  ? new PostgresRsiProposalClaimStore(process.env.DATABASE_URL)
  : new FileRsiProposalClaimStore(process.env.AEEIS_RSI_PROPOSAL_CLAIMS_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/rsi-proposal-claims.json`);
await rsiProposalClaims.init?.();
const runScanCursors: RunScanCursorStore = process.env.DATABASE_URL
  ? new PostgresRunScanCursorStore(process.env.DATABASE_URL)
  : new FileRunScanCursorStore(process.env.AEEIS_RUN_SCAN_CURSOR_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/run-scan-cursors.json`);
await runScanCursors.init();
// Scanners rest after a quiet sweep and wake on Run change hints; enabled
// below only once the change feed is subscribed.
const runScanIdle = new RunScanIdleGate();
const runScanIdleMs = Number(process.env.AEEIS_RUN_SCAN_IDLE_MS ?? 60_000);
// While resting is on, sweeps skip Runs that settled unchanged; this often they
// forget that and re-read every Run anyway (0 = only on restart or policy change).
const runScanReplayMs = Number(process.env.AEEIS_RUN_SCAN_REPLAY_MS ?? 1_800_000);
if (!Number.isInteger(runScanReplayMs) || (runScanReplayMs !== 0 && (runScanReplayMs < 60_000 || runScanReplayMs > 86_400_000))) throw new Error('AEEIS_RUN_SCAN_REPLAY_MS must be 0 or between 60000 and 86400000 milliseconds');
if (!Number.isInteger(runScanIdleMs) || (runScanIdleMs !== 0 && (runScanIdleMs < 1000 || runScanIdleMs > 3_600_000))) throw new Error('AEEIS_RUN_SCAN_IDLE_MS must be 0 or between 1000 and 3600000 milliseconds');
// Stage 4b: whether a person may use AEEIS now. The member list is built further down; background pumps created before
// it ask through this, and every one of them checks before it starts work for someone.
let memberGate: ((scope: { owner: string; tenantId: string }) => Promise<boolean>) | undefined;
const ownerActive = (scope: { owner: string; tenantId: string }): Promise<boolean> => memberGate ? memberGate(scope) : Promise.resolve(true);
const rsiProposalPump = new RsiProposalPump(repository, rsi, {
  ownerActive,
  maxSignalsPerPass: Number(process.env.AEEIS_RSI_PROPOSAL_BATCH ?? 100),
  lowConfidenceThreshold: Number(process.env.AEEIS_RSI_LOW_CONFIDENCE_THRESHOLD ?? 0.5),
  claimLeaseMs: Number(process.env.AEEIS_RSI_PROPOSAL_CLAIM_LEASE_MS ?? 30_000),
  claimStore: rsiProposalClaims,
  scanCursorStore: runScanCursors,
  scanIdle: runScanIdle,
  onError: (error, run, event) => console.error('AEEIS RSI proposal pump failed', { runId: run.id, eventId: event.id, error: error instanceof Error ? error.message : error }),
});
let rsiProposalSynthesis: DurableRsiProposalSynthesis | undefined;
const grantLedger = process.env.DATABASE_URL
  ? new PostgresGrantLedger(process.env.DATABASE_URL)
  : new FileGrantLedger(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/agent-grants.json`);
await grantLedger.init();
const collaboration = new CollaborationService(collaborationRepository, globalBudgetLedger ? { ledger: globalBudgetLedger, select: createGlobalBudgetSelector(globalBudgetRules) } : undefined);
const collaborationTriggerStore = process.env.DATABASE_URL
  ? new PostgresCollaborationTriggerStore(process.env.DATABASE_URL)
  : new FileCollaborationTriggerStore(process.env.AEEIS_COLLABORATION_TRIGGERS_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/collaboration-triggers`);
await collaborationTriggerStore.init();
const maxDerivationDepth = maxDerivationDepthFromEnv(process.env);
const collaborationTriggers = new CollaborationTriggerService(collaborationTriggerStore, collaboration, undefined, { maxDerivationDepth, onPoliciesChanged: () => runScanIdle.replay() });
const collaborationTriggerPump = new CollaborationTriggerPump(repository, collaborationTriggers, {
  scanCursorStore: runScanCursors,
  scanIdle: runScanIdle,
  scanCursorName: 'collaboration-trigger-pump',
  ownerActive,
  onError: (error, run, event) => console.error('AEEIS collaboration trigger pump failed', { runId: run.id, eventId: event.id, error: error instanceof Error ? error.message : error }),
});
const projection = process.env.DATABASE_URL
  ? new PostgresProjectionOutbox(process.env.DATABASE_URL)
  : new FileProjectionOutbox(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/collaboration-projection`);
await projection.init();
const reminderStore: ReminderStore = process.env.DATABASE_URL
  ? new PostgresReminderStore(process.env.DATABASE_URL)
  : new FileReminderStore(process.env.AEEIS_REMINDER_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/reminders.json`);
await reminderStore.init();
const reminderPump = new ReminderPump(reminderStore, projection, {
  batchSize: Number(process.env.AEEIS_REMINDER_BATCH ?? 20),
  leaseMs: Number(process.env.AEEIS_REMINDER_LEASE_MS ?? 30_000),
  retryDelayMs: Number(process.env.AEEIS_REMINDER_RETRY_DELAY_MS ?? 30_000),
  ownerActive,
});
const feishuAppConfigured = Boolean(process.env.AEEIS_FEISHU_APP_ID || process.env.AEEIS_FEISHU_APP_SECRET);
if (feishuAppConfigured && (!process.env.AEEIS_FEISHU_APP_ID || !process.env.AEEIS_FEISHU_APP_SECRET)) throw new Error('Feishu application projection requires AEEIS_FEISHU_APP_ID and AEEIS_FEISHU_APP_SECRET together');
const feishuAllowedChatIds = new Set((process.env.AEEIS_FEISHU_ALLOWED_CHAT_IDS ?? '').split(',').map(value => value.trim()).filter(Boolean));
const projectionRoutes: Record<string, ProjectionSink> = {};
if (feishuAppConfigured) projectionRoutes.feishu = new FeishuAppProjectionSink(process.env.AEEIS_FEISHU_APP_ID!, process.env.AEEIS_FEISHU_APP_SECRET!, process.env.AEEIS_FEISHU_API_BASE_URL ?? 'https://open.feishu.cn', process.env.AEEIS_FEISHU_ALLOW_CONFIDENTIAL === '1', feishuAllowedChatIds);
else if (process.env.AEEIS_FEISHU_WEBHOOK_URL) projectionRoutes.feishu = new FeishuWebhookProjectionSink(process.env.AEEIS_FEISHU_WEBHOOK_URL, process.env.AEEIS_FEISHU_ALLOW_CONFIDENTIAL === '1');
if (process.env.AEEIS_HERMES_CLI_PATH) projectionRoutes.hermes = new HermesCliProjectionSink(process.env.AEEIS_HERMES_CLI_PATH, process.env.AEEIS_HERMES_ALLOW_CONFIDENTIAL === '1', Number(process.env.AEEIS_HERMES_CLI_TIMEOUT_MS ?? 30_000));
const genericProjectionSink = process.env.AEEIS_PROJECTION_SINK_URL
  ? new HttpProjectionSink(process.env.AEEIS_PROJECTION_SINK_URL, process.env.AEEIS_PROJECTION_SINK_TOKEN, 30_000, process.env.AEEIS_PROJECTION_SINK_HEALTH_URL)
  : undefined;
const projectionSink = Object.keys(projectionRoutes).length || genericProjectionSink
  ? new RoutingProjectionSink(projectionRoutes, genericProjectionSink)
  : undefined;
const domainStore = process.env.DATABASE_URL
  ? new PostgresAeeisStore(process.env.DATABASE_URL)
  : new JsonFileStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/domain.json`);
// Domain init includes 009 channel metadata; keep before databaseSecurity.finalize().
await domainStore.init();
const roomMemberships: RoomMembershipRepository = process.env.DATABASE_URL
  ? new PostgresRoomMembershipRepository(process.env.DATABASE_URL)
  : new JsonRoomMembershipRepository(process.env.AEEIS_ROOM_MEMBERSHIP_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/room-memberships.json`);
await (roomMemberships as JsonRoomMembershipRepository | PostgresRoomMembershipRepository).init();
const ownedBots: OwnedBotStore = process.env.DATABASE_URL
  ? new PostgresOwnedBotStore(process.env.DATABASE_URL)
  : new JsonOwnedBotStore(process.env.AEEIS_OWNED_BOTS_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/owned-bots.json`);
await ownedBots.init();
// Stage 3c: what others did with a Bot opened to them. Counts and tokens only.
const openBotUsage: OpenBotUsageStore = process.env.DATABASE_URL
  ? new PostgresOpenBotUsageStore(process.env.DATABASE_URL)
  : new JsonOpenBotUsageStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/open-bot-usage.json`);
await openBotUsage.init?.();
const actionPolicies: ActionPolicyStore = process.env.DATABASE_URL
  ? new PostgresActionPolicyStore(process.env.DATABASE_URL)
  : new JsonActionPolicyStore(process.env.AEEIS_ACTION_POLICIES_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/action-policies.json`);
await actionPolicies.init?.();
const workGrants: WorkGrantStore = process.env.DATABASE_URL
  ? new PostgresWorkGrantStore(process.env.DATABASE_URL)
  : new JsonWorkGrantStore(process.env.AEEIS_WORK_GRANTS_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/work-grants.json`);
await workGrants.init?.();
const routineStore: RoutineStore = process.env.DATABASE_URL
  ? new PostgresRoutineStore(process.env.DATABASE_URL)
  : new JsonRoutineStore(process.env.AEEIS_ROUTINES_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/routines.json`);
await routineStore.init?.();
const routineMailStore: RoutineMailStore = process.env.DATABASE_URL
  ? new PostgresRoutineMailStore(process.env.DATABASE_URL)
  : new JsonRoutineMailStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/routine-mail.json`);
await routineMailStore.init?.();
const draftChangeStore: DraftChangeStore = process.env.DATABASE_URL
  ? new PostgresDraftChangeStore(process.env.DATABASE_URL)
  : new JsonDraftChangeStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/draft-changes.json`);
await draftChangeStore.init?.();
const principalDirectoryBackend: PrincipalDirectory | undefined = process.env.AEEIS_PRINCIPAL_DIRECTORY_URL
  ? new HttpPrincipalDirectory(process.env.AEEIS_PRINCIPAL_DIRECTORY_URL, process.env.AEEIS_PRINCIPAL_DIRECTORY_TOKEN, Number(process.env.AEEIS_PRINCIPAL_DIRECTORY_TIMEOUT_MS ?? 5000), process.env.AEEIS_PRINCIPAL_DIRECTORY_ALLOW_INSECURE_HTTP === '1')
  : process.env.AEEIS_PRINCIPAL_DIRECTORY_PATH
  ? new JsonPrincipalDirectory(process.env.AEEIS_PRINCIPAL_DIRECTORY_PATH)
  : undefined;
const principalDirectory: PrincipalDirectory | undefined = principalDirectoryBackend
  ? new CachedPrincipalDirectory(principalDirectoryBackend, {
      ttlMs: Number(process.env.AEEIS_PRINCIPAL_DIRECTORY_CACHE_TTL_MS ?? 10_000),
      maxEntries: Number(process.env.AEEIS_PRINCIPAL_DIRECTORY_CACHE_MAX_ENTRIES ?? 10_000),
    })
  : undefined;
await principalDirectory?.init?.();
const channelIdentityResolver: ChannelIdentityResolver | undefined = process.env.AEEIS_CHANNEL_IDENTITY_URL
  ? new HttpChannelIdentityResolver(process.env.AEEIS_CHANNEL_IDENTITY_URL, process.env.AEEIS_CHANNEL_IDENTITY_TOKEN, Number(process.env.AEEIS_CHANNEL_IDENTITY_TIMEOUT_MS ?? 5000), process.env.AEEIS_CHANNEL_IDENTITY_ALLOW_INSECURE_HTTP === '1')
  : process.env.AEEIS_CHANNEL_IDENTITY_PATH
  ? new JsonChannelIdentityResolver(process.env.AEEIS_CHANNEL_IDENTITY_PATH)
  : undefined;
await channelIdentityResolver?.init?.();
// The people of each tenant (stage 3a) and, since stage 4a, their status, tenant administrators and invites. The
// sign-in index finds a Google account's tenant before the tenant is known. AEEIS_GOOGLE_USERS and the domain still
// admit people too, and the list always wins.
const tenantMemberStore: TenantMemberStore = process.env.DATABASE_URL
  ? new PostgresTenantMemberStore(process.env.DATABASE_URL)
  : new JsonTenantMemberStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/tenant-members.json`);
await tenantMemberStore.init?.();
const memberIndex: MemberIndex = process.env.DATABASE_URL
  ? new PostgresMemberIndex(process.env.DATABASE_URL)
  : new JsonMemberIndex(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/member-index.json`);
await memberIndex.init?.();
const tenantMembers = new TenantMembers(tenantMemberStore, googleSignIn?.listedUsers() ?? [], principalDirectory, { index: memberIndex, domain: googleSignIn?.domainPolicy() });
memberGate = scope => tenantMembers.active(scope);
// Stage 4b: each person's daily model allowance (default 300,000,000 tokens a day, UTC) and the member page's usage.
const personUsageStore: PersonUsageStore = process.env.DATABASE_URL
  ? new PostgresPersonUsageStore(process.env.DATABASE_URL)
  : new JsonPersonUsageStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/person-usage.json`);
await personUsageStore.init?.();
const personQuota = new PersonQuota(personUsageStore, tenantMembers);
// Stage 5a: 我的记忆 and each Bot's memory, one row each, sealed with the tenant's key.
const personalMemoryStore: PersonalMemoryStore = process.env.DATABASE_URL
  ? new PostgresPersonalMemoryStore(process.env.DATABASE_URL)
  : new JsonPersonalMemoryStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/personal-memories.json`);
await personalMemoryStore.init?.();
// Stage 5b: finished Runs and quiet chats a Bot may still propose memories for (ids and times only).
const memoryProposalQueue: MemoryProposalQueue = process.env.DATABASE_URL
  ? new PostgresMemoryProposalQueue(process.env.DATABASE_URL)
  : new JsonMemoryProposalQueue(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/memory-proposals.json`);
await memoryProposalQueue.init?.();
const personalMemories = new PersonalMemories(personalMemoryStore, {
  ownedBotIds: async scope => (await ownedBots.list(scope)).filter(bot => !bot.retiredAt && bot.owner === scope.owner && bot.tenantId === scope.tenantId).map(bot => bot.id),
});
// Stage 5c: when a memory went into a Run's summary and when memory.recall found it (ids and times only).
const memoryUsageStore: MemoryUsageStore = process.env.DATABASE_URL
  ? new PostgresMemoryUsageStore(process.env.DATABASE_URL)
  : new JsonMemoryUsageStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/memory-usage.json`);
await memoryUsageStore.init?.();
personalMemories.usage = memoryUsageStore;
// Stage 6a: the credential vault. On only with PostgreSQL and AEEIS_VAULT_KEY_FILE; otherwise settings say why.
const credentialSetup = await vaultFromEnv(vaultEnvironment, {
  ownedBotIds: async scope => (await ownedBots.list(scope)).filter(bot => !bot.retiredAt && bot.owner === scope.owner && bot.tenantId === scope.tenantId).map(bot => bot.id),
  // §5.6: a sign-up whose Run is over (or gone) shows as unconfirmed. Any other read error leaves it as it is.
  runEnded: async (tenantId, runId) => {
    const run = await withTenantScope(tenantId, () => repository.get(runId)).catch(error => { if (error instanceof NotFound) return undefined; throw error; });
    return !run || ['succeeded', 'failed', 'cancelled', 'unknown'].includes(run.status);
  },
  // §7 (6b): groups the person is in and that are not archived. Called on requests, after `domain` exists.
  activeRooms: async (tenantId, principalId) => (await withTenantScope(tenantId, () => domain.listRoomsForPrincipal(principalId, tenantId)))
    .filter(room => room.status === 'active').map(room => ({ id: room.id, title: room.title })),
  // §7.2: a group as its own credentials need it.
  groupRoom: (tenantId, roomId) => withTenantScope(tenantId, () => credentialRooms({ rooms: domainStore, memberships: roomMemberships, bots: ownedBots })(tenantId, roomId)),
});
if (credentialSetup.vault) console.log(JSON.stringify({ protocol: 'aeeis-credential-vault/1', enabled: true }));
// Stage 6a-2: the credential host's way in. It needs the vault, the pass key and the host's token; the public key is
// logged so the credential host can be configured with it (it is not a secret).
const runPassSigner = credentialHostEnvironment.passKey ? new RunPassSigner(parseRunPassSeed(credentialHostEnvironment.passKey)) : undefined;
const FINISHED_RUN = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);
const credentialHost = credentialSetup.vault && runPassSigner && credentialHostEnvironment.hostToken ? {
  token: credentialHostEnvironment.hostToken,
  verifyPass: (token: string) => runPassSigner.verify(token),
  runActive: async (claims: RunPassClaims) => {
    // Read as the person the Run works for: a pass naming someone else's Run finds nothing.
    const run = await withTenantScope(claims.tenantId, () => repository.get(claims.runId, { owner: claims.requester, tenantId: claims.tenantId })).catch(() => undefined);
    return Boolean(run && !FINISHED_RUN.has(run.status));
  },
  renewPass: ({ iat: _iat, exp: _exp, ...subject }: RunPassClaims) => runPassSigner.sign(subject),
  // §5.6: a sign-up's login browser reaches what the Run's own computer may reach, until the account exists.
  signUpEgress: async (claims: RunPassClaims) => localToolkit?.signUpEgress(claims.runId),
} : undefined;
if (credentialHost) console.log(JSON.stringify({ protocol: 'aeeis-credential-host-api/1', enabled: true, runPassPublicKey: runPassSigner!.publicKeyBase64() }));
// People already on the list are active members, and a listed operator is an administrator.
await withSystemScope(() => tenantMembers.syncListed());
const domain = new AeeisService(domainStore, projectionTargets, roomMemberships, new MemberDirectory(tenantMembers, principalDirectory), ownedBots);
const channelMemories = new ChannelMemories(domain);
// Invite mails (SMTP, e.g. Google Workspace smtp.gmail.com with an app password). Unset: the page shows a sentence to pass on.
const mailer = mailerFromEnv();
const sessionEventRepository: SessionEventRepository = process.env.DATABASE_URL
  ? new PostgresSessionEventRepository(process.env.DATABASE_URL)
  : new JsonSessionEventRepository(process.env.AEEIS_SESSION_EVENTS_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/session-events.json`);
await sessionEventRepository.init?.();
const channelNoise: ChannelNoiseStore = process.env.DATABASE_URL
  ? new PostgresChannelNoiseStore(process.env.DATABASE_URL)
  : new JsonChannelNoiseStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/channel-noise.json`);
await channelNoise.init?.();
const botDialogues = process.env.DATABASE_URL
  ? new PostgresBotDialogueStore(process.env.DATABASE_URL)
  : new FileBotDialogueStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/bot-dialogues.json`);
await botDialogues.init();
const taskBoardControls = process.env.DATABASE_URL
  ? new PostgresTaskBoardStore(process.env.DATABASE_URL)
  : new FileTaskBoardStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/task-board-relations.json`);
await taskBoardControls.init();
const sessionEvents = new SessionEventService(sessionEventRepository, domain, channelNoise);
chatSummaries = new ChatSummaryService(chatSummaryStore, sessionEventRepository, domain);
sessionEvents.onWritten = event => chatSummaries!.roomWritten(event.roomId, { owner: event.owner, tenantId: event.tenantId });
const deviceSessions: DeviceSessionRepository = process.env.DATABASE_URL
  ? new PostgresDeviceSessionRepository(process.env.DATABASE_URL)
  : new JsonDeviceSessionRepository(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/device-sessions.json`);
await deviceSessions.init?.();
const uiEvents: UiEventCountStore = process.env.DATABASE_URL
  ? new PostgresUiEventCountStore(process.env.DATABASE_URL)
  : new JsonUiEventCountStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/ui-event-counts.json`);
await uiEvents.init?.();
// §9.4 push to installed web apps and the phone apps. Web Push works with no setup (the VAPID key is generated into the
// data directory); APNs and FCM turn on only when their credentials are configured.
const pushStore: PushStore = process.env.DATABASE_URL
  ? new PostgresPushStore(process.env.DATABASE_URL)
  : new JsonPushStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/push-subscriptions.json`);
await pushStore.init?.();
const pushSenders: Partial<Record<PushChannel, PushSender>> = {};
let webPushPublicKey: string | undefined;
if (process.env.AEEIS_WEB_PUSH !== '0') {
  const vapid = await loadVapidKeys(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/push-vapid.json`, process.env.AEEIS_VAPID_PRIVATE_JWK || undefined);
  webPushPublicKey = vapid.publicKey;
  pushSenders.web = new WebPushSender(vapid, process.env.AEEIS_PUSH_SUBJECT ?? 'mailto:aeeis@localhost');
}
if (process.env.AEEIS_APNS_KEY_FILE) {
  const required = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required with AEEIS_APNS_KEY_FILE`); return value; };
  pushSenders.apns = new ApnsSender({ keyPem: await readFile(process.env.AEEIS_APNS_KEY_FILE, 'utf8'), keyId: required('AEEIS_APNS_KEY_ID'), teamId: required('AEEIS_APNS_TEAM_ID'), bundleId: required('AEEIS_APNS_BUNDLE_ID') });
}
if (process.env.AEEIS_FCM_SERVICE_ACCOUNT_FILE) pushSenders.fcm = new FcmSender(JSON.parse(await readFile(process.env.AEEIS_FCM_SERVICE_ACCOUNT_FILE, 'utf8')));
const taskDispatchRepository = process.env.DATABASE_URL
  ? new PostgresTaskDispatchRepository(process.env.DATABASE_URL)
  : new FileTaskDispatchRepository(process.env.AEEIS_TASK_DISPATCH_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/task-dispatch.json`);
await taskDispatchRepository.init();
const projectSourceCheckpoints: ProjectSourceCheckpointStore = process.env.DATABASE_URL
  ? new PostgresProjectSourceCheckpointStore(process.env.DATABASE_URL)
  : new FileProjectSourceCheckpointStore(process.env.AEEIS_PROJECT_SOURCE_CHECKPOINT_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/project-source-checkpoints.json`);
await projectSourceCheckpoints.init?.();
const rsiHarness = process.env.AEEIS_RSI_EVALUATOR_URL
  ? new HttpRsiEvaluationHarness(process.env.AEEIS_RSI_EVALUATOR_URL, process.env.AEEIS_RSI_EVALUATOR_TOKEN, 60_000, process.env.AEEIS_RSI_EVALUATOR_ALLOW_INSECURE_HTTP === '1', process.env.AEEIS_RSI_EVALUATOR_HEALTH_URL)
  : undefined;
let rsiAutomation: RsiAutomationPump | undefined;
if (process.env.AEEIS_RSI_AUTOMATION_ENABLED === '1') {
  if (!rsiHarness) throw new Error('RSI automation requires AEEIS_RSI_EVALUATOR_URL');
  let suite = defaultRsiEvaluationSuite;
  if (process.env.AEEIS_RSI_EVALUATION_SUITE) {
    const parsed: unknown = JSON.parse(process.env.AEEIS_RSI_EVALUATION_SUITE);
    // The suite is parsed once at startup and then treated as immutable for
    // the lifetime of the process. Candidate proposals cannot alter it.
    const parsedSuite = evaluationSuiteSchema.parse(parsed);
    suite = { replay: parsedSuite.replay, holdout: parsedSuite.holdout, safety: parsedSuite.safety, ...(parsedSuite.cost ? { cost: parsedSuite.cost } : {}), ...(parsedSuite.shadow ? { shadow: parsedSuite.shadow } : {}) };
  }
  const automationOptions: RsiAutomationOptions = {
    enabled: true,
    autoApproveLowRisk: process.env.AEEIS_RSI_AUTO_APPROVE_LOW_RISK === '1',
    autoRollout: process.env.AEEIS_RSI_AUTO_ROLLOUT !== '0',
    autoActivate: process.env.AEEIS_RSI_AUTO_ACTIVATE === '1',
    intervalMs: Number(process.env.AEEIS_RSI_AUTOMATION_INTERVAL_MS ?? 30_000),
    maxCandidatesPerPass: Number(process.env.AEEIS_RSI_AUTOMATION_BATCH ?? 10),
    suite,
    suiteVersion: process.env.AEEIS_RSI_EVALUATION_SUITE_VERSION ?? 'internal-v1',
    ...(process.env.AEEIS_RSI_AUTOMATION_MINIMUM_SCORE === undefined ? {} : { minimumScore: Number(process.env.AEEIS_RSI_AUTOMATION_MINIMUM_SCORE) }),
    ownerActive,
    onError: (candidate, error) => console.error('AEEIS RSI automation failed', { candidateId: candidate.id, status: candidate.status, error: error instanceof Error ? error.message : error }),
  };
  rsiAutomation = new RsiAutomationPump(rsi, rsiHarness, automationOptions);
}
const agentDirectory: AgentDirectoryPort & { close?: () => Promise<void> } = process.env.DATABASE_URL && !process.env.AEEIS_AGENT_REGISTRY_PATH
  ? new PostgresAgentDirectory(process.env.DATABASE_URL)
  : new AgentDirectory(process.env.AEEIS_AGENT_REGISTRY_PATH ?? `${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/agent-registry.json`);
if (agentDirectory instanceof PostgresAgentDirectory) await agentDirectory.init();
let engine: AgentEngine | undefined, dispatcher: Dispatcher | undefined, taskScheduler: TaskScheduler | undefined;
let resourceRegistry: ResourceRegistry | undefined;
let localToolkit: LocalToolGateway | undefined;
let runCredentials: RunCredentialPort | undefined;
let skillAuditPool: pg.Pool | undefined;
let competitionRunner: ModelPoolCandidateRunner | undefined;
let competitionEvaluator: ModelPoolIndependentEvaluator | undefined;
let debateRunner: ModelPoolDebateOrchestrator | undefined;
let feishuDebateIngress: FeishuDebateIngress | undefined;
let feishuLife: { routes: FeishuLifeRoute[]; encryptKey: string; verificationToken?: string } | undefined;
let hermesDebateIngress: HermesDebateIngress | undefined;
try {
  const remoteToolkit = remoteToolGateway(process.env);
  localToolkit = process.env.AEEIS_LOCAL_TOOLS_CONFIG ? await LocalToolGateway.load(process.env.AEEIS_LOCAL_TOOLS_CONFIG) : undefined;
  // Each Run's machine goes to its user's sandbox host and counts as that user's.
  if (localToolkit) localToolkit.principalOf = async runId => { const run = await repository.get(runId); return { owner: run.owner, tenantId: run.tenantId }; };
  // Stage 6a-3 (credential vault §5.1): a pass for a Run that may use saved logins, naming the sandbox host it is on.
  if (localToolkit && credentialHost && runPassSigner) localToolkit.issueRunPass = runPassIssuer(runId => repository.get(runId), subject => runPassSigner.sign(subject));
  // What a Run sees of the vault. Saved logins are offered only on a sandbox host that can use them.
  const vault = credentialSetup.vault;
  runCredentials = vault ? {
    listForRun: run => vault.listForRun(run), check: (run, id) => vault.check(run, id), grant: (scope, id, run, kind) => vault.grant(scope, id, run, kind),
    ready: async runId => Boolean(localToolkit && await localToolkit.savedLoginsReady(runId)),
  } : undefined;
  if (process.env.AEEIS_RESOURCE_REGISTRY_FILE) resourceRegistry = await FileResourceRegistry.load(process.env.AEEIS_RESOURCE_REGISTRY_FILE);
  const toolkit = localToolkit && remoteToolkit ? new CombinedToolGateway([localToolkit, remoteToolkit]) : localToolkit ?? remoteToolkit;
  const skillAuditStore = process.env.DATABASE_URL && process.env.AEEIS_OWNHOW_ENABLED === '1'
    ? new PostgresChangeAuditStore(skillAuditPool = createPostgresPool(process.env.DATABASE_URL), 'skill') : undefined;
  await skillAuditStore?.init();
  const skills = process.env.AEEIS_OWNHOW_ENABLED === '1'
    ? new OwnHowCliGovernance(process.env.AEEIS_OWNHOW_BIN ?? 'ownhow', process.env.AEEIS_OWNHOW_STATE_DIR, process.env.AEEIS_OWNHOW_RUNTIME, undefined, skillAuditStore)
    : undefined;
  if (process.env.AEEIS_FEISHU_EVENT_ENCRYPT_KEY) {
    const routes = process.env.AEEIS_FEISHU_DEBATE_ROUTES ? z.array(feishuDebateRouteSchema).max(100).parse(JSON.parse(process.env.AEEIS_FEISHU_DEBATE_ROUTES)) : [];
    const senderAgentIds = process.env.AEEIS_FEISHU_SENDER_AGENTS ? z.record(z.string().min(1).max(500), z.string().min(1).max(128)).parse(JSON.parse(process.env.AEEIS_FEISHU_SENDER_AGENTS)) : {};
    feishuDebateIngress = new FeishuDebateIngress({ collaboration, routes, senderAgentIds, ...(channelIdentityResolver ? { channelIdentityResolver } : {}), encryptKey: process.env.AEEIS_FEISHU_EVENT_ENCRYPT_KEY, onTrigger: collaborationTriggers.onChannelMessage, ownerActive, ...(process.env.AEEIS_FEISHU_VERIFICATION_TOKEN ? { verificationToken: process.env.AEEIS_FEISHU_VERIFICATION_TOKEN } : {}) });
  }
  if (process.env.AEEIS_FEISHU_LIFE_ROUTES) {
    if (!process.env.AEEIS_FEISHU_EVENT_ENCRYPT_KEY) throw new Error('AEEIS_FEISHU_LIFE_ROUTES requires AEEIS_FEISHU_EVENT_ENCRYPT_KEY');
    const routes = z.array(feishuLifeRouteSchema).max(100).parse(JSON.parse(process.env.AEEIS_FEISHU_LIFE_ROUTES));
    feishuLife = { routes, encryptKey: process.env.AEEIS_FEISHU_EVENT_ENCRYPT_KEY, ...(process.env.AEEIS_FEISHU_VERIFICATION_TOKEN ? { verificationToken: process.env.AEEIS_FEISHU_VERIFICATION_TOKEN } : {}) };
  }
  if (process.env.AEEIS_HERMES_SIGNING_KEYS) {
    const routes = process.env.AEEIS_HERMES_DEBATE_ROUTES ? z.array(hermesDebateRouteSchema).max(100).parse(JSON.parse(process.env.AEEIS_HERMES_DEBATE_ROUTES)) : [];
    const senderAgentIds = process.env.AEEIS_HERMES_SENDER_AGENTS ? z.record(z.string().min(1).max(500), z.string().min(1).max(128)).parse(JSON.parse(process.env.AEEIS_HERMES_SENDER_AGENTS)) : {};
    const signingKeys = z.record(z.string().min(1).max(128), z.string().min(16).max(1000)).parse(JSON.parse(process.env.AEEIS_HERMES_SIGNING_KEYS));
    hermesDebateIngress = new HermesDebateIngress({ collaboration, routes, senderAgentIds, ...(channelIdentityResolver ? { channelIdentityResolver } : {}), signingKeys, onTrigger: collaborationTriggers.onChannelMessage, ownerActive });
  }
  let signingKeys: Record<string, string> = {};
  if (process.env.AEEIS_AGENT_SIGNING_KEYS) {
    const parsed: unknown = JSON.parse(process.env.AEEIS_AGENT_SIGNING_KEYS);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AEEIS_AGENT_SIGNING_KEYS must be a JSON object');
    signingKeys = Object.fromEntries(Object.entries(parsed).map(([key, value]) => {
      if (typeof value !== 'string' || value.length < 16) throw new Error('Agent signing keys must be strings of at least 16 characters');
      return [key, value];
    }));
  }
  let oauthProvider: OAuthClientCredentialsProvider | undefined;
  if (process.env.AEEIS_AGENT_OAUTH_CONFIG) {
    const configs = oauthClientConfigsSchema.parse(JSON.parse(process.env.AEEIS_AGENT_OAUTH_CONFIG));
    oauthProvider = new OAuthClientCredentialsProvider(configs);
  }
  const agentEndpointHosts = process.env.AEEIS_AGENT_ALLOWED_HOSTS === undefined ? [] : process.env.AEEIS_AGENT_ALLOWED_HOSTS.split(',').map(host => host.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
  const httpAgents = new HttpAgentTransport(60_000, process.env.AEEIS_AGENT_BEARER_TOKEN, signingKeys, oauthProvider, process.env.AEEIS_AGENT_ALLOW_INSECURE_HTTP === '1', agentEndpointHosts);
  const executorTransport = localToolkit?.executorTransport();
  const agents: AgentGateway = new AgentGateway(agentDirectory, executorTransport ? new RoutedAgentTransport(executorTransport, httpAgents) : httpAgents, grantLedger, signingKeys);
  if (executorTransport && localToolkit?.config.executor) await ensureExecutorAdmitted(agentDirectory, executorCard(localToolkit.config.executor));
  if (process.env.AEEIS_AGENT_CARDS) {
    const cards = JSON.parse(process.env.AEEIS_AGENT_CARDS) as unknown;
    if (!Array.isArray(cards)) throw new Error('AEEIS_AGENT_CARDS must be a JSON array');
    for (const card of cards) await agentDirectory.register(agentCardSchema.parse(card));
  }
  let knowledge: KnowledgeProvider | undefined;
  if (process.env.AEEIS_KNOWLEDGE_URL) knowledge = new HttpKnowledgeProvider(process.env.AEEIS_KNOWLEDGE_URL, process.env.AEEIS_KNOWLEDGE_TOKEN, 15_000, process.env.AEEIS_KNOWLEDGE_HEALTH_URL);
  else if (process.env.AEEIS_KNOWLEDGE_FILE) knowledge = new FileKnowledgeProvider(process.env.AEEIS_KNOWLEDGE_FILE);
  else if (process.env.AEEIS_KNOWLEDGE_DATABASE_URL || process.env.DATABASE_URL) {
    const embedding = process.env.AEEIS_KNOWLEDGE_EMBEDDING_URL
      ? new HttpKnowledgeEmbeddingProvider(process.env.AEEIS_KNOWLEDGE_EMBEDDING_URL, process.env.AEEIS_KNOWLEDGE_EMBEDDING_MODEL ?? 'text-embedding-3-small', process.env.AEEIS_KNOWLEDGE_EMBEDDING_API_KEY ?? '', Number(process.env.AEEIS_KNOWLEDGE_EMBEDDING_DIMENSIONS ?? 1536))
      : undefined;
    const provider = new PostgresKnowledgeProvider(process.env.AEEIS_KNOWLEDGE_DATABASE_URL ?? process.env.DATABASE_URL!, embedding ? { embedding } : {});
    await provider.init(); knowledge = provider;
  }
  const remoteProjectSources: ProjectSourceProvider | undefined = process.env.AEEIS_PROJECT_SOURCES_URL
    ? new HttpProjectSourceProvider(process.env.AEEIS_PROJECT_SOURCES_URL, process.env.AEEIS_PROJECT_SOURCES_TOKEN, 15_000, process.env.AEEIS_PROJECT_SOURCES_HEALTH_URL)
    : process.env.AEEIS_PROJECT_SOURCES_FILE
    ? new FileProjectSourceProvider(process.env.AEEIS_PROJECT_SOURCES_FILE)
    : undefined;
  const gitProjects = process.env.AEEIS_PROJECT_GIT
    ? z.array(gitProjectConfigSchema).min(1).max(10).parse(JSON.parse(process.env.AEEIS_PROJECT_GIT)) : [];
  if (new Set(gitProjects.map(project => project.id)).size !== gitProjects.length) throw new Error('Git project IDs must be unique');
  const linearProjects = process.env.AEEIS_LINEAR_PROJECT_SOURCES
    ? z.array(linearProjectConfigSchema).min(1).max(20).parse(JSON.parse(process.env.AEEIS_LINEAR_PROJECT_SOURCES)) : [];
  if (new Set(linearProjects.map(project => project.id)).size !== linearProjects.length) throw new Error('Linear project IDs must be unique');
  const jiraProjects = process.env.AEEIS_JIRA_PROJECT_SOURCES
    ? z.array(jiraProjectConfigSchema).min(1).max(20).parse(JSON.parse(process.env.AEEIS_JIRA_PROJECT_SOURCES)) : [];
  if (new Set(jiraProjects.map(project => project.id)).size !== jiraProjects.length) throw new Error('Jira project IDs must be unique');
  const sourceProviders = [
    ...(remoteProjectSources ? [remoteProjectSources] : []),
    ...gitProjects.map(project => new GitProjectSourceProvider(project)),
    ...linearProjects.map(project => new LinearProjectSourceProvider(project)),
    ...jiraProjects.map(project => new JiraProjectSourceProvider(project)),
  ];
  const projectSources = sourceProviders.length ? new CombinedProjectSourceProvider(sourceProviders) : undefined;
  let modelServices: ConstructorParameters<typeof AgentEngine>[1] | undefined;
  let rsiModelResolver: ModelResolver | undefined;
  if (process.env.AEEIS_AGENTPAY_MCP_URL && process.env.AEEIS_AGENTPAY_TOKEN && process.env.AEEIS_MODEL) {
    const maxCredits = Number(process.env.AEEIS_AGENTPAY_MAX_CREDITS ?? '1');
    if (!Number.isFinite(maxCredits) || maxCredits <= 0 || maxCredits > 100) throw new Error('AEEIS_AGENTPAY_MAX_CREDITS must be between 0 and 100');
    const model = new AgentpayModelAdapter(process.env.AEEIS_AGENTPAY_MCP_URL, process.env.AEEIS_AGENTPAY_TOKEN, process.env.AEEIS_MODEL, maxCredits, 120_000, process.env.AEEIS_PLANPRICE_URL, process.env.AEEIS_PLANPRICE_BEARER_TOKEN);
    modelServices = { model }; rsiModelResolver = new StaticModelResolver(model);
  } else if (process.env.AEEIS_MODEL_BASE_URL && process.env.AEEIS_MODEL) {
    const model = new HttpModelAdapter(process.env.AEEIS_MODEL_BASE_URL, process.env.AEEIS_MODEL, process.env.AEEIS_MODEL_API_KEY ?? '', undefined, Number(process.env.AEEIS_MODEL_TIMEOUT_MS ?? 180_000), process.env.AEEIS_MODEL_HEALTH_URL, process.env.AEEIS_MODEL_ALLOW_INSECURE_HTTP === '1', undefined, modelTransportConfig(process.env));
    modelServices = { model }; rsiModelResolver = new StaticModelResolver(model);
  } else if (process.env.AEEIS_PLANPRICE_URL) {
    let endpoints: Record<string, string> = {};
    if (process.env.AEEIS_MODEL_PROVIDER_ENDPOINTS) {
      const parsed: unknown = JSON.parse(process.env.AEEIS_MODEL_PROVIDER_ENDPOINTS);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AEEIS_MODEL_PROVIDER_ENDPOINTS must be a JSON object');
      endpoints = Object.fromEntries(Object.entries(parsed).map(([key, value]) => {
        if (typeof value !== 'string') throw new Error('Model provider endpoint must be a string');
        return [key, value];
      }));
    }
    const cacheTtlRaw = process.env.AEEIS_PLANPRICE_CACHE_TTL_MS;
    const cacheTtlMs = cacheTtlRaw === undefined ? undefined : Number(cacheTtlRaw);
    if (cacheTtlMs !== undefined && (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0)) throw new Error('AEEIS_PLANPRICE_CACHE_TTL_MS must be a finite non-negative number');
    const allowInsecurePlanprice = process.env.AEEIS_PLANPRICE_ALLOW_INSECURE_HTTP === '1';
    let privateDataAllowed: Record<string, boolean> = {};
    if (process.env.AEEIS_MODEL_PRIVATE_DATA_ALLOWED) {
      const parsed: unknown = JSON.parse(process.env.AEEIS_MODEL_PRIVATE_DATA_ALLOWED);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AEEIS_MODEL_PRIVATE_DATA_ALLOWED must be a JSON object');
      privateDataAllowed = Object.fromEntries(Object.entries(parsed).map(([key, value]) => {
        if (!key.trim() || typeof value !== 'boolean') throw new Error('AEEIS_MODEL_PRIVATE_DATA_ALLOWED entries must map provider/model names to booleans');
        return [key, value];
      }));
    }
    const planpriceProtocol = process.env.AEEIS_PLANPRICE_PROTOCOL === 'v1' ? 'v1' : 'compatibility';
    const planpriceToken = process.env.AEEIS_PLANPRICE_BEARER_TOKEN;
    let catalog: ModelCatalog;
    let planpriceMappings: ProviderMapping[] = [];
    if (planpriceProtocol === 'v1') {
      if (process.env.AEEIS_PLANPRICE_MAPPINGS) {
        const parsed: unknown = JSON.parse(process.env.AEEIS_PLANPRICE_MAPPINGS);
        if (!Array.isArray(parsed)) throw new Error('AEEIS_PLANPRICE_MAPPINGS must be a JSON array');
        planpriceMappings = parsed as ProviderMapping[];
      }
      catalog = new PlanpriceV1Catalog(process.env.AEEIS_PLANPRICE_URL, { mappings: planpriceMappings, ...(planpriceToken ? { token: planpriceToken } : {}), ...(process.env.AEEIS_PLANPRICE_HEALTH_URL ? { healthUrl: process.env.AEEIS_PLANPRICE_HEALTH_URL } : {}), ...(cacheTtlMs === undefined ? {} : { cacheTtlMs }), allowAnonymousDevelopment: allowInsecurePlanprice });
    } else {
      catalog = new PlanpriceHttpCatalog(process.env.AEEIS_PLANPRICE_URL, endpoints, { ...(cacheTtlMs === undefined ? {} : { cacheTtlMs }), allowInsecureHttp: allowInsecurePlanprice, privateDataAllowed, protocol: planpriceProtocol, ...(planpriceToken ? { bearerToken: planpriceToken } : {}), ...(process.env.AEEIS_PLANPRICE_HEALTH_URL ? { healthUrl: process.env.AEEIS_PLANPRICE_HEALTH_URL } : {}) });
    }
    let providerKeys: Record<string, string> = {};
    if (process.env.AEEIS_MODEL_PROVIDER_KEYS) {
      const parsed: unknown = JSON.parse(process.env.AEEIS_MODEL_PROVIDER_KEYS);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AEEIS_MODEL_PROVIDER_KEYS must be a JSON object');
      providerKeys = Object.fromEntries(Object.entries(parsed).map(([key, value]) => {
        if (typeof value !== 'string') throw new Error('Model provider key must be a string');
        return [key, value];
      }));
    }
    let providerHealthUrls: Record<string, string> = {};
    if (process.env.AEEIS_MODEL_PROVIDER_HEALTH_URLS) {
      const parsed: unknown = JSON.parse(process.env.AEEIS_MODEL_PROVIDER_HEALTH_URLS);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AEEIS_MODEL_PROVIDER_HEALTH_URLS must be a JSON object');
      providerHealthUrls = Object.fromEntries(Object.entries(parsed).map(([key, value]) => {
        if (typeof value !== 'string') throw new Error('Model provider health URL must be a string');
        return [key, value];
      }));
    }
    const resolver = new CatalogModelResolver(catalog, new HttpCatalogModelFactory(providerKeys, providerHealthUrls, process.env.AEEIS_MODEL_PROVIDER_ALLOW_INSECURE_HTTP === '1', planpriceMappings, Number(process.env.AEEIS_MODEL_TIMEOUT_MS ?? 180_000), modelTransportConfig(process.env)));
    modelServices = { resolver }; rsiModelResolver = resolver;
  }
  if (process.env.AEEIS_RSI_PROPOSAL_SYNTHESIS_ENABLED === '1') {
    if (!rsiModelResolver) throw new Error('RSI proposal synthesis requires a configured model or Planprice resolver');
    const allowedPrivacy = z.array(z.enum(['public', 'internal', 'confidential', 'private'])).min(1).parse((process.env.AEEIS_RSI_PROPOSAL_SYNTHESIS_PRIVACY ?? 'public,internal').split(',').map(value => value.trim()));
    if (!allowedPrivacy.length) throw new Error('AEEIS_RSI_PROPOSAL_SYNTHESIS_PRIVACY must contain at least one supported privacy class');
    const synthesisPrices = process.env.AEEIS_RSI_PROPOSAL_SYNTHESIS_PRICES === undefined
      ? undefined
      : collaborationPricesSchema.parse(JSON.parse(process.env.AEEIS_RSI_PROPOSAL_SYNTHESIS_PRICES));
    if (synthesisPrices && !(rsiModelResolver instanceof StaticModelResolver)) throw new Error('Static RSI synthesis prices require a fixed model; catalog routing must use per-model Planprice prices');
    const synthesizer = new HttpRsiProposalSynthesizer(rsiModelResolver, allowedPrivacy, synthesisPrices);
    const synthesis = new DurableRsiProposalSynthesis(repository, synthesizer, {
      maxCallsPerRun: Number(process.env.AEEIS_RSI_PROPOSAL_SYNTHESIS_MAX_CALLS ?? 1),
      maxTokensPerRun: Number(process.env.AEEIS_RSI_PROPOSAL_SYNTHESIS_MAX_TOKENS ?? 16000),
      ...(globalBudgetLedger ? { globalBudget: { ledger: globalBudgetLedger, select: createGlobalBudgetSelector(globalBudgetRules) } } : {}),
    });
    rsiProposalSynthesis = synthesis;
    rsiProposalPump.setSynthesis(synthesis);
  }
  if (modelServices) {
    const verifier = localToolkit?.executorTransport();
    engine = new AgentEngine(repository, { ...modelServices, ...(verifier ? { verifier } : {}), maxDerivationDepth, executionLimits: executionLimitsConfig(process.env), actionPolicies, workGrants, domain, brain, brainPersistence: brainStore, ...(brainSemanticIndex ? { brainSemanticSearcher: brainSemanticIndex } : {}), evolution: rsi, projectSourceCheckpoints, ...(globalBudgetLedger ? { globalBudget: { ledger: globalBudgetLedger, select: createGlobalBudgetSelector(globalBudgetRules) } } : {}), ...(toolkit ? { tools: toolkit } : {}), ...(skills ? { skills } : {}), ...(agents ? { agents } : {}), ...(knowledge ? { knowledge } : {}), ...(projectSources ? { projectSources } : {}), ...(resourceRegistry ? { resourceRegistry } : {}), personQuota, personalMemory: personalMemories, channelMemory: channelMemories, ...(runCredentials ? { credentials: runCredentials } : {}) });
    const threadService = new ThreadService(repository, engine, Number(process.env.AEEIS_THREAD_CONTEXT_BUDGET_BYTES ?? DEFAULT_THREAD_HISTORY_BYTES));
    await new ConversationService(conversationStore, repository, threadService, undefined, undefined, undefined, undefined, conversationThreads).recover();
    await threadService.recover();
    await engine.recover();
    if (process.env.AEEIS_RUNNER === 'temporal') {
      if (!process.env.AEEIS_WORKER_TOKEN) throw new Error('Temporal requires AEEIS_WORKER_TOKEN');
      dispatcher = await TemporalDispatcher.connect(process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233', process.env.AEEIS_TASK_QUEUE ?? 'aeeis-agent', process.env.TEMPORAL_NAMESPACE ?? 'default', process.env.AEEIS_TEMPORAL_WORKER_HEALTH_URL);
    } else dispatcher = new LocalDispatcher(engine);
    taskScheduler = new TaskScheduler(domain, engine, dispatcher, taskDispatchRepository);
    await taskScheduler.init();
  }
  const collaborationResolver = modelServices && typeof modelServices === 'object' && 'resolver' in modelServices ? modelServices.resolver : undefined;
  const staticCompetitionAgents = Boolean(process.env.AEEIS_COMPETITION_AGENT_MODELS);
  const staticCompetitionEvaluator = Boolean(process.env.AEEIS_COMPETITION_EVALUATOR_BASE_URL && process.env.AEEIS_COMPETITION_EVALUATOR_MODEL);
  const allowInsecureCompetitionHttp = process.env.AEEIS_MODEL_ALLOW_INSECURE_HTTP === '1';
  // A Planprice-backed resolver can supply logical competition participants,
  // evaluator and debate roles. Static per-agent endpoints remain supported
  // for isolated model pools and tests.
  if (staticCompetitionAgents || collaborationResolver) {
    if (!staticCompetitionEvaluator && !collaborationResolver) throw new Error('Competition evaluator requires an endpoint/model or Planprice model resolver');
    const agents = new Map<string, HttpModelAdapter>();
    const prices = new Map<string, CollaborationPrices>();
    if (staticCompetitionAgents) {
      const parsed: unknown = JSON.parse(process.env.AEEIS_COMPETITION_AGENT_MODELS!);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AEEIS_COMPETITION_AGENT_MODELS must be a JSON object');
      for (const [agentId, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Competition model config for ${agentId} must be an object`);
        const config = value as Record<string, unknown>;
        if (typeof config.baseUrl !== 'string' || typeof config.model !== 'string') throw new Error(`Competition model config for ${agentId} requires baseUrl and model`);
        if (config.prices !== undefined) prices.set(agentId, collaborationPricesSchema.parse(config.prices));
        agents.set(agentId, new HttpModelAdapter(config.baseUrl, config.model, typeof config.apiKey === 'string' ? config.apiKey : '', typeof config.provider === 'string' ? config.provider : undefined, 60_000, undefined, allowInsecureCompetitionHttp));
      }
    }
    competitionRunner = new ModelPoolCandidateRunner(agents, prices, collaborationResolver);
    const evaluatorAgentId = process.env.AEEIS_COMPETITION_EVALUATOR_AGENT_ID ?? 'agent.evaluator';
    const evaluatorAdapter = staticCompetitionEvaluator
      ? new HttpModelAdapter(process.env.AEEIS_COMPETITION_EVALUATOR_BASE_URL!, process.env.AEEIS_COMPETITION_EVALUATOR_MODEL!, process.env.AEEIS_COMPETITION_EVALUATOR_API_KEY ?? '', undefined, 60_000, undefined, allowInsecureCompetitionHttp)
      : undefined;
    const evaluatorPrices = process.env.AEEIS_COMPETITION_EVALUATOR_PRICES
      ? collaborationPricesSchema.parse(JSON.parse(process.env.AEEIS_COMPETITION_EVALUATOR_PRICES))
      : undefined;
    competitionEvaluator = new ModelPoolIndependentEvaluator(evaluatorAgentId, evaluatorAdapter, evaluatorPrices, collaborationResolver);
    debateRunner = new ModelPoolDebateOrchestrator(collaboration, agents, {
      ...(process.env.AEEIS_DEBATE_MODERATOR_AGENT_ID ? { moderatorAgentId: process.env.AEEIS_DEBATE_MODERATOR_AGENT_ID } : {}),
      ...(process.env.AEEIS_DEBATE_ADJUDICATOR_AGENT_ID ? { adjudicatorAgentId: process.env.AEEIS_DEBATE_ADJUDICATOR_AGENT_ID } : {}),
    }, prices, collaborationResolver);
  }
  collaborationTriggers.setExecutors({
    runCompetition: async (id, scope) => {
      if (!competitionRunner || !competitionEvaluator) throw new Error('Internal competition model pool is not configured');
      return collaboration.runCompetition(id, competitionEvaluator.agentId, competitionRunner, competitionEvaluator, scope);
    },
    runDebate: async (id, scope) => {
      if (!debateRunner) throw new Error('Internal debate model pool is not configured');
      return debateRunner.run(id, scope);
    },
  });
  const trustedHosts = process.env.AEEIS_TRUSTED_HOSTS === undefined ? [] : process.env.AEEIS_TRUSTED_HOSTS.split(',').map(host => host.trim()).filter(Boolean);
  const knowledgeMaintenance = knowledge && 'runEmbeddingReindexBatch' in knowledge && 'enqueueEmbeddingReindex' in knowledge && 'getEmbeddingReindexStatus' in knowledge ? knowledge as unknown as KnowledgeEmbeddingMaintenance : undefined;
  const defaultAllowedTools = await resolveToolDefaults(process.env.AEEIS_DEFAULT_ALLOWED_TOOLS, localToolkit?.config.defaultAllowedTools ?? [], remoteToolkit, localToolkit?.toolRefs());
  const sandboxGateway = localToolkit;
  const previewProxy = localToolkit?.previewProxy();
  // Stage 4c: removing a member. The job rows say how far each deletion got, so a restart carries on.
  const memberRemovalStore: MemberRemovalStore = process.env.DATABASE_URL
    ? new PostgresMemberRemovalStore(process.env.DATABASE_URL)
    : new JsonMemberRemovalStore(`${process.env.AEEIS_DATA_DIR ?? 'data/runs'}/member-removals.json`);
  await memberRemovalStore.init?.();
  const backupDays = process.env.AEEIS_BACKUP_KEEP_DAYS ? Number(process.env.AEEIS_BACKUP_KEEP_DAYS) : undefined;
  const memberRemovals = new MemberRemovals({
    members: tenantMembers,
    ...(credentialSetup.vault ? { credentials: credentialSetup.vault } : {}),
    store: memberRemovalStore,
    ...(backupDays && Number.isFinite(backupDays) ? { backupDays } : {}),
    rooms: {
      owned: scope => domainStore.getRooms(scope),
      members: (roomId, tenantId) => roomMemberships.list(roomId, tenantId),
      setStatus: async (roomId, status, scope) => { await domain.updateRoom(roomId, { status }, undefined, scope.owner, scope.tenantId); },
    },
    targets: {
      domain: domainStore, sessionEvents: sessionEventRepository, channelNoise, chatSummaries: chatSummaryStore, taskBoard: taskBoardControls,
      roomMemberships: roomMemberships as JsonRoomMembershipRepository | PostgresRoomMembershipRepository, runs: repository, conversations: conversationStore,
      conversationThreads, botDialogues, ownedBots, openBotUsage, routines: routineStore, routineMail: routineMailStore, draftChanges: draftChangeStore, reminders: reminderStore, deviceSessions, push: pushStore,
      uiEvents, actionPolicies, workGrants, taskDispatches: taskDispatchRepository, collaboration: collaborationRepository, collaborationTriggers: collaborationTriggerStore,
      projection, rsiClaims: rsiProposalClaims, evolutionCandidates: evolutionRepository, evolutionActivation, ...(globalBudgetLedger ? { globalBudget: globalBudgetLedger } : {}), personUsage: personUsageStore,
      personalMemories: personalMemoryStore, memoryProposals: memoryProposalQueue, memoryUsage: memoryUsageStore,
      ...(credentialSetup.vault ? { credentials: credentialSetup.vault } : {}),
      // One row for the whole installation: the person's claims leave through the state's compare-and-swap save.
      brain: { forget: scope => forgetInBrain(brain, brainStore, scope) },
      ...(brainSemanticIndex ? { brainEmbeddings: brainSemanticIndex } : {}),
      runFiles: async runIds => { await localToolkit?.forgetRuns(runIds); },
    },
  });
  // Every store has migrated: turn on row-level security and check the app role before serving.
  const { secured } = await databaseSecurity.finalize();
  if (secured.length) console.log(JSON.stringify({ protocol: 'aeeis-row-level-security/1', tables: secured.length }));
  const app = buildApp({
    readinessToolsTimeoutMs: readinessToolsEnvMs(process.env, 'AEEIS_READY_TOOLS_TIMEOUT_MS', 3_000),
    readinessToolsRefreshMs: readinessToolsEnvMs(process.env, 'AEEIS_READY_TOOLS_REFRESH_MS', 60_000),
    readinessToolsLastGoodMs: readinessToolsEnvMs(process.env, 'AEEIS_READY_TOOLS_LAST_GOOD_MS', 900_000),
    conversationStore, conversationThreads, chatSummaries, botDialogues, taskBoardControls, localToolDefaults: defaultAllowedTools, demoMode: process.env.AEEIS_DEMO_MODE === '1', repository, domain, brain, brainStore, ...(brainSemanticIndex ? { brainSemanticIndex } : {}), rsi, ...(rsiProposalSynthesis ? { rsiProposalSynthesis } : {}), ...(rsiAutomation ? { rsiAutomation } : {}), ...(globalBudgetLedger ? { globalBudget: { ledger: globalBudgetLedger, select: createGlobalBudgetSelector(globalBudgetRules) } } : {}), ...(knowledgeMaintenance ? { knowledge: knowledgeMaintenance } : {}), ...(knowledge ? { knowledgeProvider: knowledge } : {}), ...(projectSources ? { projectSourcesProvider: projectSources } : {}), ...(trustedHosts.length ? { trustedHosts } : {}), ...(publicHosts.length ? { publicHosts } : {}), ...(trustedOrigins.length ? { trustedOrigins } : {}), ...(agentEndpointHosts.length ? { agentEndpointHosts } : {}), ...(rsiHarness ? { rsiHarness } : {}), ...(skills ? { skills } : {}), ...(toolkit ? { tools: toolkit } : {}), ...(sandboxGateway ? { runMachines: (runId: string) => sandboxGateway.describe(runId), runComputer: sandboxGateway } : {}), ...(previewProxy ? { previewProxy } : {}), collaboration, collaborationTriggers, projection, reminders: reminderStore, reminderPump, ...(projectionSink ? { projectionSink } : {}), ...(competitionRunner ? { competitionRunner } : {}), ...(competitionEvaluator ? { competitionEvaluator, competitionEvaluatorAgentId: competitionEvaluator.agentId } : {}), ...(debateRunner ? { debateRunner } : {}), ...(feishuDebateIngress ? { feishuDebateIngress } : {}), ...(hermesDebateIngress ? { hermesDebateIngress } : {}), ...(engine ? { engine } : {}), ...(dispatcher ? { dispatcher } : {}), ...(taskScheduler ? { taskScheduler } : {}),
    ...(accessToken ? { token: accessToken } : {}),
    ...(process.env.AEEIS_WORKER_TOKEN ? { workerToken: process.env.AEEIS_WORKER_TOKEN } : {}),
    ...(principalTokens ? { principalTokens } : {}),
    ...(oidcResolver ? { principalResolver: oidcResolver } : {}),
    ...(googleSignIn ? { googleSignIn, authMode: 'google-principal-scoped' } : oidcResolver ? { authMode: 'oidc-principal-scoped' } : principalTokens ? { authMode: 'static-principal-scoped' } : {}),
    agentDirectory,
    grantLedger,
    ...(principalDirectory ? { principalDirectory } : {}),
    ...(channelIdentityResolver ? { channelIdentityResolver } : {}),
    sessionEvents,
    deviceSessions,
    uiEvents,
    tenantMembers,
    personQuota,
    memories: personalMemories,
    memoryProposals: memoryProposalQueue,
    credentials: credentialSetup.vault ? { vault: credentialSetup.vault } : { disabledReason: credentialSetup.disabledReason },
    ...(credentialHost ? { credentialHost } : {}),
    memberRemovals,
    ...(localToolkit ? { releaseMachines: (scope: { owner: string; tenantId: string }) => localToolkit!.releasePrincipal(scope.owner, scope.tenantId) } : {}),
    ...(mailer ? { mailer } : {}),
    privacy: { contact: process.env.AEEIS_PRIVACY_CONTACT?.trim() || undefined, backupDays: process.env.AEEIS_BACKUP_KEEP_DAYS ? Number(process.env.AEEIS_BACKUP_KEEP_DAYS) : undefined, encrypted: Boolean(databaseSecurity.cipher) },
    push: { store: pushStore, channels: Object.keys(pushSenders) as PushChannel[], ...(webPushPublicKey ? { webPublicKey: webPushPublicKey } : {}) },
    ownedBots, openBotUsage,
    // Tools that run on a Bot computer (every local tool but web-fetch). Never opened to others.
    machineTools: (localToolkit?.toolRefs() ?? []).map(tool => tool.id).filter(id => id !== 'web-fetch'),
    actionPolicies,
    workGrants,
    routines: routineStore,
    routineMail: routineMailStore,
    draftChanges: draftChangeStore,
    ...(feishuLife ? { feishuLife } : {}),
    ...(process.env.AEEIS_THREAD_CONTEXT_BUDGET_BYTES !== undefined ? { threadContextBudgetBytes: Number(process.env.AEEIS_THREAD_CONTEXT_BUDGET_BYTES) } : {}),
    ...(process.env.AEEIS_MAX_SSE_CONNECTIONS ? { maxSseConnections: Number(process.env.AEEIS_MAX_SSE_CONNECTIONS) } : {}),
  });
  const compactRun = (run: AgentRun): unknown => ({
    schemaVersion: 'run-snapshot/1', id: run.id, owner: run.owner, tenantId: run.tenantId ?? 'local', goal: run.goal,
    ...(run.goalId ? { goalId: run.goalId } : {}), ...(run.domainPlanId ? { domainPlanId: run.domainPlanId } : {}), ...(run.taskExecution ? { taskExecution: run.taskExecution } : {}), ...(run.followUpPlanId ? { followUpPlanId: run.followUpPlanId } : {}),
    status: run.status, revision: run.revision, privacy: run.privacy, updatedAt: run.updatedAt,
    ...(run.modelBudget ? { modelBudget: run.modelBudget } : {}), ...(run.modelUsage ? { modelUsage: run.modelUsage } : {}),
    ...(run.externalBudget ? { externalBudget: run.externalBudget } : {}), ...(run.externalUsage ? { externalUsage: run.externalUsage } : {}),
    plans: run.plans.map(plan => ({ version: plan.version, summary: plan.summary, hash: plan.hash, nodes: plan.nodes.map(node => ({ id: node.id, title: node.title, dependsOn: node.dependsOn })) })),
    steps: run.steps.map(step => ({ taskId: step.taskId, status: step.status, attempts: step.attempts })),
    // Projection snapshots carry metadata and evidence links only. Structured
    // artifact content stays behind the owner-scoped /api/runs/:id boundary.
    artifacts: run.artifacts.map(artifact => ({ id: artifact.id, taskId: artifact.taskId, title: artifact.title, evidenceRefs: artifact.evidenceRefs, ...(artifact.artifactType ? { artifactType: artifact.artifactType } : {}), hash: artifact.hash })),
    ...(run.review ? { review: run.review } : {}), ...(run.error ? { error: run.error } : {}),
  });
  const compactEvolution = (candidate: EvolutionCandidate): Record<string, unknown> => ({
    schemaVersion: 'evolution-snapshot/1', id: candidate.id, owner: candidate.owner, tenantId: candidate.tenantId,
    ...(candidate.proposalSignalId ? { proposalSignalId: candidate.proposalSignalId } : {}),
    target: candidate.target, baseVersion: candidate.baseVersion, proposedVersion: candidate.proposedVersion, risk: candidate.risk,
    status: candidate.status, reason: candidate.reason, changeHash: digest(candidate.change), privacy: 'internal', sourceReceiptRefs: candidate.sourceReceiptRefs,
    evaluations: candidate.evaluations, ...(candidate.promotedAt ? { promotedAt: candidate.promotedAt } : {}),
    ...(candidate.rolledBackAt ? { rolledBackAt: candidate.rolledBackAt } : {}), createdAt: candidate.createdAt,
  });
  const compactCompetition = (record: CompetitionRecord): unknown => ({
    schemaVersion: 'competition-snapshot/1', id: record.id, owner: record.owner, tenantId: record.tenantId,
    status: record.status, ...(record.usage ? { usage: record.usage } : {}), brief: { ...(record.brief.modelBudget ? { modelBudget: record.brief.modelBudget } : {}), taskId: record.brief.taskId, contextVersion: record.brief.contextVersion, goal: record.brief.goal, expectedResultType: record.brief.expectedResultType, blindEvaluation: record.brief.blindEvaluation, context: { classification: record.brief.context?.classification ?? 'internal' } },
    candidates: record.candidates.map(candidate => ({ agentId: candidate.agentId, status: candidate.status, summary: candidate.summary, resultType: candidate.resultType, cost: candidate.cost })),
    attempts: record.attempts.map(attempt => ({ id: attempt.id, participantAgentId: attempt.participantAgentId, state: attempt.state, ...(attempt.model ? { model: { model: attempt.model.model, ...(attempt.model.provider ? { provider: attempt.model.provider } : {}), promptVersion: attempt.model.promptVersion, ...(attempt.model.catalogHash ? { catalogHash: attempt.model.catalogHash } : {}), ...(attempt.model.catalogRetrievedAt ? { catalogRetrievedAt: attempt.model.catalogRetrievedAt } : {}) } } : {}) })),
    ...(record.evaluatorAttempt ? { evaluatorAttempt: { id: record.evaluatorAttempt.id, state: record.evaluatorAttempt.state, ...(record.evaluatorAttempt.model ? { model: { model: record.evaluatorAttempt.model.model, ...(record.evaluatorAttempt.model.provider ? { provider: record.evaluatorAttempt.model.provider } : {}), promptVersion: record.evaluatorAttempt.model.promptVersion, ...(record.evaluatorAttempt.model.catalogHash ? { catalogHash: record.evaluatorAttempt.model.catalogHash } : {}), ...(record.evaluatorAttempt.model.catalogRetrievedAt ? { catalogRetrievedAt: record.evaluatorAttempt.model.catalogRetrievedAt } : {}) } } : {}) } } : {}),
    scores: record.scores, ...(record.selectedAgentId ? { selectedAgentId: record.selectedAgentId } : {}), totalCost: record.totalCost,
    ...(record.failureReason ? { failureReason: record.failureReason } : {}), updatedAt: record.updatedAt,
  });
  const compactDebate = (record: DebateRecord): unknown => ({
    ...(record.usage ? { usage: record.usage } : {}), ...(record.modelBudget ? { modelBudget: record.modelBudget } : {}),
    schemaVersion: 'debate-snapshot/1', id: record.id, owner: record.owner, tenantId: record.tenantId, status: record.status,
    roles: record.roles, attempts: record.attempts.map(attempt => ({ id: attempt.id, slot: attempt.slot, agentId: attempt.agentId, state: attempt.state, startedAt: attempt.startedAt, endedAt: attempt.endedAt, error: attempt.error, reconciliationReason: attempt.reconciliationReason, ...(attempt.model ? { model: { model: attempt.model.model, ...(attempt.model.provider ? { provider: attempt.model.provider } : {}), promptVersion: attempt.model.promptVersion, ...(attempt.model.catalogHash ? { catalogHash: attempt.model.catalogHash } : {}), ...(attempt.model.catalogRetrievedAt ? { catalogRetrievedAt: attempt.model.catalogRetrievedAt } : {}) } } : {}) })),
    room: { debateId: record.room.debateId, taskId: record.room.taskId, contextVersion: record.room.contextVersion, goal: record.room.goal, participantAgentIds: record.room.participantAgentIds, ...(record.room.maxRounds === undefined ? {} : { maxRounds: record.room.maxRounds }), context: { classification: record.room.context?.classification ?? 'internal' }, messages: record.room.messages.slice(-50).map(message => ({ messageId: message.messageId, round: message.round, speakerAgentId: message.speakerAgentId, type: message.type, content: message.content.slice(0, 2000), replyTo: message.replyTo })), moderation: (record.room.moderation ?? []).slice(-50), moderatorReviews: (record.room.moderatorReviews ?? []).slice(-50), ...(record.room.adjudication ? { adjudication: record.room.adjudication } : {}) },
    ...(record.closeReason ? { closeReason: record.closeReason } : {}), updatedAt: record.updatedAt,
  });
  const reconcileSnapshots = async (): Promise<void> => {
    if (projectionTargets.length === 0) return;
    const snapshots: ProjectionSnapshot[] = [];
    const flush = async (): Promise<void> => {
      if (!snapshots.length) return;
      const batch = snapshots.splice(0, snapshots.length);
      await reconcileProjectionSnapshots(projectionTargets, projection, batch);
    };
    if (projectionTargets.some(target => !target.aggregateTypes || target.aggregateTypes.includes('room'))) {
      let cursor: string | undefined;
      do {
        const page = await domain.pageRoomsForProjection(50, cursor);
        for (const item of page.items) {
          snapshots.push({ aggregateType: 'room', aggregateId: item.room.id, owner: item.room.owner ?? 'owner', tenantId: item.room.tenantId ?? 'local', payload: { ...item.room, members: item.members } });
          if (snapshots.length >= 50) await flush();
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    if (projectionTargets.some(target => !target.aggregateTypes || target.aggregateTypes.includes('run'))) {
      if (repository.scanPage) {
        let afterId: string | undefined;
        let throughId: string | undefined;
        do {
          const page = await repository.scanPage({ limit: 50, ...(afterId ? { afterId } : {}), ...(throughId ? { throughId } : {}) });
          for (const run of page.runs) {
            snapshots.push({ aggregateType: 'run', aggregateId: run.id, owner: run.owner, tenantId: run.tenantId ?? 'local', payload: compactRun(run) });
            if (snapshots.length >= 50) await flush();
          }
          throughId = page.throughId;
          afterId = page.runs.at(-1)?.id;
          if (page.done) break;
        } while (throughId && afterId);
      } else {
        for (const run of await repository.list()) {
          snapshots.push({ aggregateType: 'run', aggregateId: run.id, owner: run.owner, tenantId: run.tenantId ?? 'local', payload: compactRun(run) });
          if (snapshots.length >= 50) await flush();
        }
      }
    }
    if (projectionTargets.some(target => !target.aggregateTypes || target.aggregateTypes.includes('evolution'))) {
      let cursor: string | undefined;
      do {
        const page = await rsi.page(undefined, 50, cursor);
        // Traffic is stored in a separate activation aggregate. Fetch it once
        // per ownership scope for the page instead of issuing one repository
        // read for every candidate (which becomes an N+1 scan as RSI history
        // grows). The candidate page remains the stable bounded traversal.
        const trafficByScope = new Map<string, Awaited<ReturnType<typeof rsi.listTraffic>>>();
        for (const candidate of page.items) {
          const owner = candidate.owner ?? 'owner';
          const tenantId = candidate.tenantId ?? 'local';
          const scopeKey = `${owner}\u0000${tenantId}`;
          if (!trafficByScope.has(scopeKey)) {
            trafficByScope.set(scopeKey, await rsi.listTraffic({ owner, tenantId }));
          }
        }
        for (const candidate of page.items) {
          const scopeKey = `${candidate.owner ?? 'owner'}\u0000${candidate.tenantId ?? 'local'}`;
          const traffic = (trafficByScope.get(scopeKey) ?? []).filter(route => route.candidateId === candidate.id);
          snapshots.push({ aggregateType: 'evolution', aggregateId: candidate.id, owner: candidate.owner, tenantId: candidate.tenantId, payload: { ...compactEvolution(candidate), ...(traffic.length ? { traffic } : {}) } });
          if (snapshots.length >= 50) await flush();
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    if (projectionTargets.some(target => !target.aggregateTypes || target.aggregateTypes.includes('competition'))) {
      let cursor: string | undefined;
      do {
        const page = await collaboration.pageCompetitions(undefined, 50, cursor);
        for (const record of page.items) {
          snapshots.push({ aggregateType: 'competition', aggregateId: record.id, owner: record.owner, tenantId: record.tenantId, payload: compactCompetition(record) });
          if (snapshots.length >= 50) await flush();
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    if (projectionTargets.some(target => !target.aggregateTypes || target.aggregateTypes.includes('debate'))) {
      let cursor: string | undefined;
      do {
        const page = await collaboration.pageDebates(undefined, 50, cursor);
        for (const record of page.items) {
          snapshots.push({ aggregateType: 'debate', aggregateId: record.id, owner: record.owner, tenantId: record.tenantId, payload: compactDebate(record) });
          if (snapshots.length >= 50) await flush();
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    await flush();
  };
  let projectionPumpBusy = false;
  const runProjectionPump = async (): Promise<void> => {
    if (projectionPumpBusy) return;
    projectionPumpBusy = true;
    try { await domain.drainProjectionIntents(projection); await reconcileSnapshots(); }
    catch (error) { console.error('AEEIS projection pump failed', error instanceof Error ? error.message : error); }
    finally { projectionPumpBusy = false; }
  };
  // Shutdown is a first-class lifecycle boundary. Timers and LISTEN callbacks
  // can otherwise enqueue a new scan while the stores are being closed.
  let closing = false;
  const backgroundWork = new Set<Promise<unknown>>();
  const trackBackground = (work: Promise<unknown>): void => {
    backgroundWork.add(work);
    void work.then(
      () => { backgroundWork.delete(work); },
      () => { backgroundWork.delete(work); },
    );
  };
  if (databaseSecurity.cipher) {
    // Rows written before the key existed are sealed in the background; reads accept both forms meanwhile.
    trackBackground(databaseSecurity.backfill(() => closing)
      .then(sealed => { if (sealed) console.log(JSON.stringify({ protocol: 'aeeis-content-backfill/1', sealed })); })
      .catch(error => console.error('AEEIS content backfill failed', error instanceof Error ? error.message : error)));
  }
  let sandboxReaperBusy = false;
  const sandboxReaper = localToolkit ? setInterval(() => {
    if (closing || sandboxReaperBusy) return;
    sandboxReaperBusy = true;
    trackBackground(localToolkit!.reap(async id => (await repository.get(id)).status)
      .catch(error => console.error('AEEIS sandbox cleanup failed', error instanceof Error ? error.message : error))
      .finally(() => { sandboxReaperBusy = false; }));
  }, 15000) : undefined;
  sandboxReaper?.unref();
  const projectionPump = setInterval(() => { if (!closing) trackBackground(runProjectionPump()); }, 1000);
  projectionPump.unref();
  const boardScanner = new RunEventScanner(repository, runScanCursors, 'task-board-controls', 25, { useEventProjection: true, idle: runScanIdle });
  // The full relation scan and board rebuild are safety nets: the board scanner above already recovers the boards of
  // each changed Run's owner, and a board GET repairs itself. Rebuilding every board loads every task's Run in full,
  // which kept the API at a full core in bursts every minute (2026-12-15, 398 Runs of ~440 kB). So they rest
  // AEEIS_BOARD_RECOVERY_REST_MS between quiet passes, and Run changes do not cut that short; a replay still does.
  const boardRecoveryRestMs = Number(process.env.AEEIS_BOARD_RECOVERY_REST_MS ?? 1_800_000);
  if (!Number.isInteger(boardRecoveryRestMs) || boardRecoveryRestMs < 1000 || boardRecoveryRestMs > 86_400_000) throw new Error('AEEIS_BOARD_RECOVERY_REST_MS must be between 1000 and 86400000 milliseconds');
  const boardScanPass = new RunScanIdlePass(runScanIdle, { restMs: boardRecoveryRestMs, wakeOnChange: false });
  const boardRecoveryPass = new RunScanIdlePass(runScanIdle, { restMs: boardRecoveryRestMs, wakeOnChange: false });
  const boardRecovered = new RunScanDoneSince();
  let boardWork: Promise<void> | undefined;
  const boardPump = () => {
    if (boardWork) return boardWork;
    boardWork = (async () => {
      const batch = await boardScanner.batch(100);
      const scopes = new Map<string, { scope: { tenantId: string; owner: string }; newest: number | undefined }>();
      for (const { run, event } of batch.entries) {
        const key = JSON.stringify([run.tenantId ?? 'local',run.owner]);
        const at = Date.parse(event.at);
        const seen = scopes.get(key);
        const newest = !Number.isFinite(at) || (seen && seen.newest === undefined) ? undefined : Math.max(at, seen?.newest ?? at);
        scopes.set(key, { scope: { tenantId: run.tenantId ?? 'local',owner: run.owner }, newest });
      }
      // Only for events newer than the owner's last rebuild: a full re-read delivers every old event again in
      // hundreds of batches, and each rebuild loads every task's Run in full.
      for (const [key, { scope, newest }] of scopes) await boardRecovered.run(key, newest, async () => { await app.aeeisBoardRecover?.(scope); });
      // The relation scan and board recovery read every conversation and Room
      // board in full; they rest with the Run scanners while nothing changes.
      await boardScanPass.run(async () => await app.aeeisBoardScan?.() ?? true);
      await boardRecoveryPass.run(async () => await app.aeeisBoard?.pump() ?? true);
      await batch.commit();
    })().catch(error => console.error('AEEIS task board recovery failed', error instanceof Error ? error.message : error)).finally(() => { boardWork = undefined; });
    return boardWork;
  };
  trackBackground(boardPump());
  const boardTimer = setInterval(() => { if (!closing) trackBackground(boardPump()); }, 2000); boardTimer.unref();
  // Run notices: every sweep sees every Run again; the thread index skips the
  // ones already noticed, so only a real change opens a conversation.
  const noticeScanner = new RunEventScanner(repository, runScanCursors, 'conversation-run-notices', 25, { useEventProjection: true, idle: runScanIdle });
  let noticeWork: Promise<void> | undefined;
  let noticeSeeded = false;
  // Until the one-time fill succeeds no notice is written (otherwise every old
  // Run would notify). A failing fill is logged once per error and retried with
  // a growing pause instead of every tick.
  let seedRetryAt = 0, seedDelayMs = 2000, seedError = '';
  const noticePump = () => {
    if (noticeWork) return noticeWork;
    noticeWork = (async () => {
      if (!noticeSeeded) {
        if (Date.now() < seedRetryAt) return;
        try { await app.aeeisSeedThreadIndex?.(); noticeSeeded = true; }
        catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (detail !== seedError) console.error('AEEIS run notices are waiting for the thread index fill', detail);
          seedError = detail; seedRetryAt = Date.now() + seedDelayMs; seedDelayMs = Math.min(seedDelayMs * 2, 300_000);
          return;
        }
      }
      const batch = await noticeScanner.batch(200);
      const runs = new Map(batch.entries.map(({ run }) => [run.id, run]));
      let failed = 0;
      for (const run of runs.values()) {
        try { await app.aeeisRunNotice?.(run); }
        catch (error) { failed += 1; console.error('AEEIS run notice failed', run.id, error instanceof Error ? error.message : error); }
        // Stage 5b: a Run that succeeded in a chat is queued once for its Bot to propose memories.
        try { await app.aeeisMemoryRunEnded?.(run); }
        catch (error) { failed += 1; console.error('AEEIS memory proposal was not queued', run.id, error instanceof Error ? error.message : error); }
      }
      await batch.commit({ settled: failed === 0 });
    })().catch(error => console.error('AEEIS run notices failed', error instanceof Error ? error.message : error)).finally(() => { noticeWork = undefined; });
    return noticeWork;
  };
  trackBackground(noticePump());
  const noticeTimer = setInterval(() => { if (!closing) trackBackground(noticePump()); }, 2000); noticeTimer.unref();
  // Stage 5b: the Bots' memory proposals that are due, a few at a time.
  let proposalWork: Promise<void> | undefined;
  const proposalPump = (): Promise<void> => {
    if (proposalWork) return proposalWork;
    const proposer = app.aeeisMemoryProposals;
    if (!proposer) return Promise.resolve();
    proposalWork = proposer.pump().then(() => undefined, error => console.error('AEEIS memory proposals failed', error instanceof Error ? error.message : error)).finally(() => { proposalWork = undefined; });
    return proposalWork;
  };
  const proposalTimer = setInterval(() => { if (!closing) trackBackground(proposalPump()); }, 30_000); proposalTimer.unref();
  // One-time fill of chat summaries; existing chats start fully read. Retried with a growing pause on failure.
  let summarySeedDelayMs = 2000, summarySeedError = '';
  const seedSummaries = async (): Promise<void> => {
    try { await chatSummaries!.seed(conversationStore, sessionEventRepository); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail !== summarySeedError) console.error('AEEIS chat summary fill failed; retrying', detail);
      summarySeedError = detail;
      const wait = summarySeedDelayMs; summarySeedDelayMs = Math.min(summarySeedDelayMs * 2, 300_000);
      await new Promise(resolve => { const timer = setTimeout(resolve, wait); timer.unref(); });
      if (!closing) return seedSummaries();
    }
  };
  trackBackground(seedSummaries());
  const digestTimer = setInterval(() => { if (!closing) trackBackground(sessionEvents.delivery.pump()); }, 15_000);
  digestTimer.unref();
  const pushPump: PushPump = new PushPump(pushStore, pushSenders, scope => withTenantScope(scope.tenantId, () => app.aeeisPushMessages!(scope)), message => console.error(`AEEIS push: ${message}`), async (message, scope) => {
    if (!message.roomId) return true;
    const room = await domain.getRoomForPrincipal(message.roomId, scope.owner, scope.tenantId);
    return channelPushAllowed(message, await channelNoise.get({ roomId: room.id, owner: room.owner ?? 'owner', tenantId: scope.tenantId }));
  });
  pushPump.ownerActive = ownerActive;
  const pushIntervalMs = Number(process.env.AEEIS_PUSH_INTERVAL_MS ?? 15_000);
  const pushTimer = Object.keys(pushSenders).length && pushIntervalMs > 0 ? setInterval(() => { if (!closing) trackBackground(pushPump.tick()); }, pushIntervalMs) : undefined;
  pushTimer?.unref();
  // Run repositories may provide a low-latency change hint (PostgreSQL
  // LISTEN/NOTIFY or the local in-process adapter). It never advances a
  // cursor and never carries business state: the replayable scanners remain
  // the recovery boundary. A dropped notification therefore only adds the
  // normal polling latency.
  const rsiProposalIntervalMs = Number(process.env.AEEIS_RSI_PROPOSAL_INTERVAL_MS ?? 1000);
  let lastChangeWakeAt = 0;
  let unsubscribeRunChanges: (() => Promise<void>) | undefined;
  if (repository.subscribeChanges) {
    try {
      unsubscribeRunChanges = await repository.subscribeChanges(() => {
        if (closing) return;
        runScanIdle.wake();
        if (Date.now() - lastChangeWakeAt < 250) return;
        lastChangeWakeAt = Date.now();
        trackBackground(boardPump());
        const collaborationWork = collaborationTriggerPump.pump().catch(error => console.error('AEEIS collaboration trigger changefeed failed', error instanceof Error ? error.message : error));
        trackBackground(collaborationWork);
        if (rsiProposalIntervalMs > 0) {
          const rsiWork = rsiProposalPump.pump().catch(error => console.error('AEEIS RSI proposal changefeed failed', error instanceof Error ? error.message : error));
          trackBackground(rsiWork);
        }
      });
      if (runScanIdleMs > 0) runScanIdle.enable(runScanIdleMs, { replayMs: runScanReplayMs });
    } catch (error) {
      // Notifications are an optional latency optimization. Startup and the
      // durable polling pumps remain available when LISTEN is unavailable.
      console.error('AEEIS run change notifications unavailable; using polling', error instanceof Error ? error.message : error);
    }
  }
  const collaborationTriggerPumpTimer = setInterval(() => {
    if (closing) return;
    const work = collaborationTriggerPump.pump().catch(error => console.error('AEEIS collaboration trigger pump failed', error instanceof Error ? error.message : error));
    trackBackground(work);
  }, 1000);
  collaborationTriggerPumpTimer.unref();
  if (!Number.isFinite(rsiProposalIntervalMs) || (rsiProposalIntervalMs !== 0 && rsiProposalIntervalMs < 1000)) throw new Error('AEEIS_RSI_PROPOSAL_INTERVAL_MS must be 0 or at least 1000 milliseconds');
  const rsiProposalPumpTimer = rsiProposalIntervalMs > 0 ? setInterval(() => {
    if (closing) return;
    const work = rsiProposalPump.pump().catch(error => console.error('AEEIS RSI proposal pump failed', error instanceof Error ? error.message : error));
    trackBackground(work);
  }, rsiProposalIntervalMs) : undefined;
  rsiProposalPumpTimer?.unref();
  const rsiAutomationTimer = rsiAutomation ? setInterval(() => {
    if (closing) return;
    const work = rsiAutomation!.pump().catch(error => console.error('AEEIS RSI automation pump failed', error instanceof Error ? error.message : error));
    trackBackground(work);
  }, rsiAutomation.status().intervalMs) : undefined;
  rsiAutomationTimer?.unref();
  const taskSchedulerPump = taskScheduler ? setInterval(() => {
    if (closing) return;
    const work = (async () => {
      const scopes = taskDispatchRepository.listScopes
        ? await taskDispatchRepository.listScopes()
        : [...new Map((await taskDispatchRepository.list()).map(record => [`${record.owner}:${record.tenantId}`, { owner: record.owner, tenantId: record.tenantId }])).values()];
      // A suspended person's scheduled tasks do not dispatch (stage 4b).
      await Promise.all(scopes.map(async scope => { if (await ownerActive(scope)) await taskScheduler!.reconcileAll(scope); }));
    })().catch(error => console.error('AEEIS task scheduler pump failed', error instanceof Error ? error.message : error));
    trackBackground(work);
  }, 1000) : undefined;
  taskSchedulerPump?.unref();
  const reminderIntervalMs = Number(process.env.AEEIS_REMINDER_INTERVAL_MS ?? 1000);
  if (!Number.isFinite(reminderIntervalMs) || (reminderIntervalMs !== 0 && reminderIntervalMs < 250)) throw new Error('AEEIS_REMINDER_INTERVAL_MS must be 0 or at least 250 milliseconds');
  const reminderPumpTimer = reminderIntervalMs > 0 ? setInterval(() => {
    if (closing) return;
    const work = reminderPump.pump().catch(error => console.error('AEEIS reminder pump failed', error instanceof Error ? error.message : error));
    trackBackground(work);
  }, reminderIntervalMs) : undefined;
  reminderPumpTimer?.unref();
  // Routines poll their own durable schedule; a restart resumes from the stored next start.
  const routineIntervalMs = Number(process.env.AEEIS_ROUTINE_INTERVAL_MS ?? 15_000);
  if (!Number.isFinite(routineIntervalMs) || (routineIntervalMs !== 0 && routineIntervalMs < 1000)) throw new Error('AEEIS_ROUTINE_INTERVAL_MS must be 0 or at least 1000 milliseconds');
  let routineWork: Promise<unknown> | undefined;
  // Stage 4c: deletes the data of people whose grace period ended (or who were deleted at once), a batch at a time.
  const memberRemovalIntervalMs = Number(process.env.AEEIS_MEMBER_REMOVAL_INTERVAL_MS ?? 60_000);
  if (!Number.isFinite(memberRemovalIntervalMs) || (memberRemovalIntervalMs !== 0 && memberRemovalIntervalMs < 1000)) throw new Error('AEEIS_MEMBER_REMOVAL_INTERVAL_MS must be 0 or at least 1000 milliseconds');
  const memberRemovalTimer = memberRemovalIntervalMs > 0 ? setInterval(() => {
    if (closing) return;
    trackBackground(memberRemovals.pump().catch(error => console.error('AEEIS member removal pump failed', error instanceof Error ? error.message : error)));
  }, memberRemovalIntervalMs) : undefined;
  memberRemovalTimer?.unref();
  const routinePumpTimer = routineIntervalMs > 0 && app.aeeisRoutines ? setInterval(() => {
    if (closing || routineWork) return;
    const work = app.aeeisRoutines!.pump().catch(error => console.error('AEEIS routine pump failed', error instanceof Error ? error.message : error)).finally(() => { routineWork = undefined; });
    routineWork = work;
    trackBackground(work);
  }, routineIntervalMs) : undefined;
  routinePumpTimer?.unref();
  // Routine reports by mail, for the routines whose owner asked for it.
  let routineMailWork: Promise<unknown> | undefined;
  const routineMailTimer = app.aeeisRoutineMails ? setInterval(() => {
    if (closing || routineMailWork) return;
    routineMailWork = app.aeeisRoutineMails!.pump().catch(error => console.error('AEEIS routine mail pump failed', error instanceof Error ? error.message : error)).finally(() => { routineMailWork = undefined; });
    trackBackground(routineMailWork as Promise<void>);
  }, 30_000) : undefined;
  routineMailTimer?.unref();
  // Bots catch up after a restart, finish open handoffs, and hand twice-failed work to someone else.
  const botIntervalMs = Number(process.env.AEEIS_BOT_SWEEP_INTERVAL_MS ?? 30_000);
  if (!Number.isFinite(botIntervalMs) || (botIntervalMs !== 0 && botIntervalMs < 5000)) throw new Error('AEEIS_BOT_SWEEP_INTERVAL_MS must be 0 or at least 5000 milliseconds');
  let botWork: Promise<unknown> | undefined;
  const botPumpTimer = botIntervalMs > 0 && app.aeeisBots ? setInterval(() => {
    if (closing || botWork) return;
    const work = (async () => {
      const scopes = new Map<string, { owner: string; tenantId: string }>();
      for (const { room } of await domain.listRoomsForProjection()) {
        if (closing) return;
        const scope = { owner: room.owner ?? 'owner', tenantId: room.tenantId ?? 'local' };
        scopes.set(`${scope.tenantId}\u0000${scope.owner}`, scope);
        if (room.status !== 'active' || (room.chat !== 'group' && room.chat !== 'direct')) continue;
        await app.aeeisBots!.sweep(room, scope).catch(error => console.error('AEEIS bot sweep failed', room.id, error instanceof Error ? error.message : error));
        await app.aeeisBots!.reassignFailures(room, scope).catch(error => console.error('AEEIS bot reassign failed', room.id, error instanceof Error ? error.message : error));
      }
      // Handoffs started from a private chat live on the conversation, not a room; finish any left open.
      for (const scope of scopes.values()) {
        if (closing) return;
        await app.aeeisBots!.sweepDirect(scope).catch(error => console.error('AEEIS bot direct handoff sweep failed', error instanceof Error ? error.message : error));
      }
      await app.aeeisBots!.drain();
    })().catch(error => console.error('AEEIS bot pump failed', error instanceof Error ? error.message : error)).finally(() => { botWork = undefined; });
    botWork = work;
    trackBackground(work);
  }, botIntervalMs) : undefined;
  botPumpTimer?.unref();
  const reindexIntervalMs = Number(process.env.AEEIS_KNOWLEDGE_REINDEX_INTERVAL_MS ?? 0);
  if (!Number.isFinite(reindexIntervalMs) || (reindexIntervalMs !== 0 && reindexIntervalMs < 1000)) throw new Error('AEEIS_KNOWLEDGE_REINDEX_INTERVAL_MS must be 0 or at least 1000 milliseconds');
  const knowledgeReindexPump = knowledgeMaintenance && reindexIntervalMs > 0 ? setInterval(() => {
    if (closing) return;
    const work = knowledgeMaintenance.runEmbeddingReindexBatch().catch(error => console.error('AEEIS knowledge embedding reindex failed', error instanceof Error ? error.message : error));
    trackBackground(work);
  }, reindexIntervalMs) : undefined;
  knowledgeReindexPump?.unref();
  await runProjectionPump();
  await collaborationTriggerPump.pump();
  if (rsiProposalIntervalMs > 0) await rsiProposalPump.pump();
  if (rsiAutomation) await rsiAutomation.pump();
  await reminderPump.pump();
  // Reattach pre-existing reminders to their deterministic Temporal timer
  // workflows after an API restart. Starting an already-running workflow is
  // idempotent in TemporalDispatcher, while the Reminder store/Outbox remain
  // the authority for claim and delivery.
  if (dispatcher?.notifyReminder) {
    if (reminderStore.listActivePage) {
      let cursor: string | undefined;
      do {
        const page = await reminderStore.listActivePage(100, cursor);
        for (const reminder of page.items) await dispatcher.notifyReminder(reminder.id);
        cursor = page.nextCursor;
      } while (cursor);
    } else {
      for (const reminder of await reminderStore.list()) {
        if (!['projected', 'cancelled'].includes(reminder.status)) await dispatcher.notifyReminder(reminder.id);
      }
    }
  }
  if (taskScheduler) {
    const scopes = taskDispatchRepository.listScopes
      ? await taskDispatchRepository.listScopes()
      : [...new Map((await taskDispatchRepository.list()).map(record => [`${record.owner}:${record.tenantId}`, { owner: record.owner, tenantId: record.tenantId }])).values()];
    await Promise.all(scopes.map(scope => taskScheduler!.reconcileAll(scope)));
  }
  const port = Number(process.env.PORT ?? 4323);
  const host = process.env.AEEIS_HOST ?? '127.0.0.1';
  await app.listen({ port, host });
  console.log(`AEEIS: http://${host}:${port} (${engine ? 'model configured' : 'model configuration required'})`);
  if (dispatcher) {
    if (repository.scanPage) {
      let afterId: string | undefined;
      let throughId: string | undefined;
      do {
        const page = await repository.scanPage({ limit: 50, ...(afterId ? { afterId } : {}), ...(throughId ? { throughId } : {}) });
        await notifyRecoverableRuns(dispatcher, page.runs);
        throughId = page.throughId;
        afterId = page.runs.at(-1)?.id;
        if (page.done) break;
      } while (throughId && afterId);
    } else {
      await notifyRecoverableRuns(dispatcher, await repository.list());
    }
  }
  const close = async () => {
    if (closing) return; closing = true;
    // Drain first: no new step starts, in-flight model/tool calls finish and
    // persist before the process exits (compose stop_grace_period covers it).
    const drainMs = Number(process.env.AEEIS_SHUTDOWN_DRAIN_MS ?? 240_000);
    if (engine && !(await engine.drain(Number.isFinite(drainMs) && drainMs > 0 ? drainMs : 240_000))) console.error('AEEIS: shutdown drain timed out; in-flight runs will be recovered on boot');
    clearInterval(routineMailTimer); clearInterval(sandboxReaper); clearInterval(memberRemovalTimer); clearInterval(projectionPump); clearInterval(digestTimer); clearInterval(boardTimer); clearInterval(noticeTimer); clearInterval(proposalTimer); clearInterval(pushTimer); clearInterval(collaborationTriggerPumpTimer); if (rsiProposalPumpTimer) clearInterval(rsiProposalPumpTimer); if (rsiAutomationTimer) clearInterval(rsiAutomationTimer); if (taskSchedulerPump) clearInterval(taskSchedulerPump); if (reminderPumpTimer) clearInterval(reminderPumpTimer); if (routinePumpTimer) clearInterval(routinePumpTimer); if (botPumpTimer) clearInterval(botPumpTimer); if (knowledgeReindexPump) clearInterval(knowledgeReindexPump);
    // Detach change notifications before draining pumps. A callback already
    // in flight is covered by the pump drains; no callback can start another
    // scan after this point.
    await unsubscribeRunChanges?.(); await localToolkit?.close(); await app.close(); await app.aeeisBots?.drain(); await Promise.allSettled([...backgroundWork]); await reminderPump.drain(); await rsiProposalPump.drain(); await rsiAutomation?.drain(); await collaborationTriggerPump.drain(); await dispatcher?.close(); await memoryProposalQueue.close?.(); await memoryUsageStore.close?.(); await conversationStore.close(); await conversationThreads.close(); await chatSummaryStore.close(); await repository.close(); await domainStore.close(); await sessionEventRepository.close(); await channelNoise.close?.(); await botDialogues.close(); await taskBoardControls.close(); await deviceSessions.close?.(); await uiEvents.close?.(); await tenantMemberStore.close?.(); await personalMemoryStore.close?.(); await credentialSetup.close?.(); await memberRemovalStore.close?.(); await memberIndex.close?.(); await pushStore.close?.(); await taskDispatchRepository.close(); await reminderStore.close(); await brainStore.close(); await skillAuditPool?.end(); await evolutionRepository.close(); await evolutionActivation.close(); await collaborationRepository.close(); await collaborationTriggerStore.close(); await projection.close(); await grantLedger.close(); await globalBudgetLedger?.close(); await agentDirectory.close?.(); await projectSourceCheckpoints.close?.(); await roomMemberships.close(); await ownedBots.close(); await openBotUsage.close?.(); await actionPolicies.close?.(); await workGrants.close?.(); await routineStore.close?.(); await routineMailStore.close?.(); await draftChangeStore.close?.(); await rsiProposalClaims.close?.(); await runScanCursors.close(); await principalDirectory?.close?.(); await channelIdentityResolver?.close?.(); await databaseSecurity.close();
  };
  process.once('SIGINT', () => void close()); process.once('SIGTERM', () => void close());
} catch (error) { await localToolkit?.close(); await dispatcher?.close(); await memoryProposalQueue.close?.(); await memoryUsageStore.close?.(); await conversationStore.close(); await conversationThreads.close(); await chatSummaryStore.close(); await repository.close(); await domainStore.close(); await sessionEventRepository.close(); await channelNoise.close?.(); await botDialogues.close(); await taskBoardControls.close(); await deviceSessions.close?.(); await uiEvents.close?.(); await tenantMemberStore.close?.(); await personalMemoryStore.close?.(); await credentialSetup.close?.(); await memberIndex.close?.(); await pushStore.close?.(); await taskDispatchRepository.close(); await reminderStore.close(); await brainStore.close(); await skillAuditPool?.end(); await evolutionRepository.close(); await evolutionActivation.close(); await collaborationRepository.close(); await collaborationTriggerStore.close(); await projection.close(); await grantLedger.close(); await globalBudgetLedger?.close(); await agentDirectory.close?.(); await projectSourceCheckpoints.close?.(); await roomMemberships.close(); await ownedBots.close(); await openBotUsage.close?.(); await actionPolicies.close?.(); await workGrants.close?.(); await routineStore.close?.(); await routineMailStore.close?.(); await draftChangeStore.close?.(); await rsiProposalClaims.close?.(); await runScanCursors.close(); await principalDirectory?.close?.(); await channelIdentityResolver?.close?.(); await databaseSecurity.close(); throw error; }
