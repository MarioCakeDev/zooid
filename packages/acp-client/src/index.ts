export { AcpClient } from './acp-client.js'
export { AgentProcess } from './agent-process.js'
export { SessionMap } from './session-map.js'
export { JsonFileSessionStore } from './session-store.js'
export type { SessionStoreLike } from './acp-client.js'
export { PRESETS, resolvePreset, isPreset } from './presets.js'
export type {
  PresetName,
  PresetSpec,
  PresetMount,
  PresetMountContext,
} from './presets.js'
export {
  acpUpdateToAgentEvent,
  approvalDecisionToPermissionResponse,
} from './event-mapping.js'
export type {
  AgentConfig,
  AgentEvent,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalToolCall,
  AgentMessageChunkEvent,
  AvailableCommandsEvent,
  ContentBlock,
  PlanEvent,
  PromptInput,
  PromptResult,
  ToolCallEvent,
  ToolCallUpdateEvent,
  SessionWedgeEvent,
} from './types.js'
export type { SessionKey, SessionRecord } from './session-map.js'
export type { AcpClientOptions, AcpClientTimeouts, SessionLifecycleEvent } from './acp-client.js'
export { TurnTracker } from './turn-tracker.js'
export {
  DEFAULT_GATED_TOOLS,
  analyzeCodeModeApproval,
  normalizeToolName,
  parseCodeModeCalls,
} from './code-mode.js'
export type { CodeModeAnalysis, ParsedCodeModeCalls } from './code-mode.js'
export type { TapEvent, SessionUpdate, TurnTrackerOpts } from './turn-tracker.js'
export { classify, AcpSessionWedgeError, isSessionWedge } from './errors.js'
export type { ErrorCode, Classified } from './errors.js'

export { ElicitationUnsupportedError, toElicitationRequest } from './elicitation.js'
export type { ElicitationRequest, ElicitationResponse, ElicitationSchema, ElicitationPropertySchema, ElicitationContentValue } from './types.js'
