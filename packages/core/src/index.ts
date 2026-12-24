export {
  loadZooidConfig,
  mergeCliFlags,
  validateApprovalBrokerUrl,
  findTransport,
  findMatrixTransport,
  findHttpTransport,
  findConfigFile,
} from './config.js'
export type { LoadZooidConfigOptions } from './config.js'
export { renderTemplate } from './render-template.js'
export { compileMatch, evaluateMatch } from './match-expression.js'
export type { MatchContext } from './match-expression.js'
export { AcpAgentRegistry, resolveAcpAgentSpec } from './acp-registry.js'
export { resolveAgentRuntime, isContainerRuntime, containerEngineOf } from './runtime-resolve.js'
export {
  ApprovalCorrelator,
  type RegisteredApproval,
  type RegisterOptions,
} from './approval-correlator.js'
export type {
  AcpRegistry,
  AcpAgentRegistryOptions,
  AcpRegistryEventHandler,
  AcpRegistryApprovalHandler,
  ContextSpawnFactory,
  ExtraMcpSpawnFactory,
} from './acp-registry.js'
export type { TapEvent } from '@zooid/acp-client'
export type { SessionLifecycleEvent } from '@zooid/acp-client'
export type { AcpAgentSpec, AcpMount, AcpRuntime, AcpSpawnSpec } from './acp-types.js'
export type {
  AgentConfig,
  AnnounceConfig,
  AgentAnnounceConfig,
  ContainerConfig,
  MountConfig,
  ZooidContainerConfig,
  RuntimeKind,
  VmConfig,
  MatrixBinding,
  RoomBinding,
  HttpBinding,
  ZooidConfig,
  TransportConfig,
  MatrixTransportConfig,
  HttpTransportConfig,
  CliFlags,
  Transport,
  InboundMessage,
  ThreadRef,
  TriggerConfig,
  TriggerMessage,
  WebhookTriggerConfig,
} from './types.js'
export type {
  HistoryOptions,
  HistoryPage,
  Message,
  Member,
  RoomInfo,
  SendMessageInput,
  SendAttachmentInput,
  SendAttachmentResult,
  SendMessageResult,
  ThreadOverview,
  ThreadOverviewPage,
  TransportContextProvider,
} from './transport-context.js'
export * from './task-actions.js'

export { ElicitationCorrelator } from './elicitation-correlator.js'
export type { ElicitationResolution, ElicitationStatus, PendingElicitation, RegisterElicitationInput } from './elicitation-correlator.js'
export { unsupportedSchemaReasons, validateElicitationContent } from './elicitation-schema.js'
export type { ElicitationContent, ElicitationValidation } from './elicitation-schema.js'
export type { AcpRegistryElicitationHandler } from './acp-registry.js'

export {
  ApprovalGate,
} from './approval-gate.js'
export {
  classifyGateAction,
  resolveApprovalPosture,
  DEFAULT_APPROVAL_BROKER_NAME,
  DEFAULT_APPROVAL_GRANT_TTL_SECONDS,
  DEFAULT_APPROVAL_PROMPT_TIMEOUT_SECONDS,
} from './approval-policy.js'
export {
  MCP_POLICY,
  KNOWN_MCP_SERVERS,
  KNOWN_MCP_TOOL_CATALOGS,
  MCP_ARGUMENTS_MAX_BYTES,
  MCP_ARGUMENTS_PROMPT_MAX_CHARS,
  MCP_ARGUMENTS_PROMPT_ESCAPED_MAX_CHARS,
  htmlEscapeLength,
  MCP_AUDIT_ARGS_MAX_CHARS,
  classifyMcpAction,
  validateMcpArguments,
  canonicalizeMcpArguments,
  canonicalizeJson,
  canonicalJson,
  prettyMcpJson,
  boundText,
  sha256Hex,
} from './mcp-policy.js'
export type {
  McpActionPolicy,
  McpToolPolicy,
  McpServerPolicy,
  McpPolicyTier,
  ValidMcpArguments,
  InvalidMcpArguments,
} from './mcp-policy.js'
export {
  GrantStore,
  SessionTokenStore,
  grantScopeKey,
  resolveApprovalConfig,
} from './approval-grants.js'
export {
  createShellClassifier,
  type ShellClassifier,
  type ShellClassifierOptions,
} from './shell-classifier.js'
export {
  normalizePolicyPath,
  isProtectedWritePath,
  isBlockDevicePath,
  isRootPath,
  isHighRiskWritePath,
  isSafeRemotePath,
} from './approval-paths.js'
export {
  ALLOW_ONCE_REACTION,
  GRANT_REACTION,
  DENY_REACTION,
  DESTRUCTIVE_CONFIRM_REACTION,
  REVOKE_REACTION,
  gateReactionForKey,
  type GateReaction,
} from './approval-reactions.js'
export { APPROVAL_PROMPT_ACTION_LIMIT_CHARS } from './approval-types.js'
export type {
  ApprovalConfig,
  ApprovalMcpConfig,
  ApprovalPolicyRuleConfig,
  ApprovalPosture,
  ApprovalTier,
  ApprovalGateHooks,
  ApprovalGateOptions,
  ApprovalPromptRequest,
  ApprovalPromptOutcome,
  ApprovalGrant,
  ApprovalGrantAuditRecord,
  ApprovalAuditRecord,
  AuthorizeRequest,
  Classification,
  GateDecision,
  GatePromptAnswer,
  SessionTokenBinding,
  SessionValidationResult,
} from './approval-types.js'
