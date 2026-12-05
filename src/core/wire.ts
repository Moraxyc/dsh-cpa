export const STATUS_PATH = '/dsh-cpa/status'
export const SUMMARY_PATH = '/dsh-cpa/summary'
export const DIAGNOSTICS_PATH = '/dsh-cpa/diagnostics'
export const PREFLIGHT_PATH = '/dsh-cpa/preflight'
export const REPORT_PATH = '/dsh-cpa/report'
export const SETTINGS_PATH = '/dsh-cpa/settings'
export const PANEL_PATH = '/dsh-cpa/management'
export const EXECUTION_STATUS_PATH = '/dsh-cpa/execution-status'

export type CpaMode = 'internal' | 'external' | 'off'
export type CpaRoutingStrategy = 'balanced' | 'quality' | 'availability' | 'quota'
export type QuotaRisk = 'unknown' | 'critical' | 'warning' | 'normal'
export type QuotaStatus = 'unknown' | 'exhausted' | 'low' | 'medium' | 'high' | 'full'

export interface QuotaWindow {
  id: string
  label: string
  remainingPercent: number | null
  resetLabel: string
  exhausted: boolean
  risk: QuotaRisk
}

export interface CpaQuotaReport {
  provider: string
  authIndex: string
  label: string
  planType: string
  status: QuotaStatus
  risk: QuotaRisk
  windows: QuotaWindow[]
  refreshedAt?: string
}

export interface CpaAccountPublic {
  authIndex: string
  label: string
  name?: string
  provider: string
  status: string
  source: string
  statusMessage?: string
  disabled: boolean
  unavailable: boolean
  success: number
  failed: number
  recentRequests: number
  planType: string
  organizationType?: string
  rateLimitTier?: string
  oauthProvider?: string
  priority?: number
  note?: string
  lastRefresh?: string
  nextRetryAfter?: string
  websockets?: boolean
  runtimeOnly?: boolean
  quotaAutoDisabled?: boolean
  weight?: number
  requestRetry?: number
  requiresSignIn?: boolean
  nextAction?: string
  recoveryHint?: string
  refreshErrorCode?: string
  refreshErrorMessage?: string
  tosAppealUrl?: string
  tosAppealUrlText?: string
  renewalState?: string
  recoveryStage?: string
  quotaBlocked?: boolean
  quotaPluginId?: string
  siwcStatus?: string
  useSiwc?: boolean
  baseUrl?: string
  prefix?: string
  modelAliases?: string[]
  disableCooling?: boolean
}

export interface CpaAccountSummary extends CpaAccountPublic {
  models: string[]
}

export interface CpaConfig {
  routingStrategy: string
  proxyUrl: string
  requestRetry: number
  maxRetryInterval: number
  debug: boolean
  requestLog: boolean
  loggingToFile: boolean
  usageStatisticsEnabled: boolean
  websocketAuth: boolean
  forceModelPrefix: boolean
  logsMaxTotalSizeMb: number
  errorLogsMaxFiles: number
}

export interface UsageTotals {
  totalRequests: number
  successRequests: number
  failedRequests: number
  totalPromptTokens: number
  totalCompletionTokens: number
  totalTokens: number
  successRate: number
}

export interface UsageModel extends UsageTotals {
  modelId: string
  firstRequestAt: string
  lastRequestAt: string
}

export interface CpaUsage {
  fetchedAt: string
  totals: UsageTotals
  models: UsageModel[]
}

export interface CpaSummaryError {
  source: string
  message: string
}

export interface CpaSummary {
  available: boolean
  fetchedAt: string
  instance: {
    version: string
    latestVersion: string
    updateAvailable: boolean
    config: CpaConfig
  }
  usage: CpaUsage
  accounts: CpaAccountSummary[]
  models: string[]
  errors: CpaSummaryError[]
}

export interface CpaReasoningEffort {
  id: string
  name: string
  description?: string
}

export interface CpaReasoning {
  efforts: CpaReasoningEffort[]
  defaultEffort?: string
}

export type CpaInputModality = 'text' | 'image'

export interface CpaModel {
  id: string
  displayName?: string
  contextLength?: number
  maxCompletionTokens?: number
  reasoning?: CpaReasoning
  inputModalities?: CpaInputModality[]
}

export type CpaQuotaWindowObservation = {
  id: string
  label: string
  remainingPercent: number
  /** Epoch milliseconds. */
  resetAt?: number
}

/** Quota for the account that served one inference response. */
export type CpaQuotaObservation = {
  provider: string
  windows: CpaQuotaWindowObservation[]
  observedAt: number
}

export interface ExecutionRecord {
  authIndex?: string
  sessionId?: string
  provider: string
  model: string
  purpose: string
  outcome: string
  traceId: string
  requestId: string
  time: number
  inputTokens?: number
  outputTokens?: number
  requestedModel?: string
  attempt?: number
  route?: string[]
  preflightStatus?: 'ready' | 'warning' | 'blocked'
  preflightIssues?: string[]
  fallbackFrom?: string
  fallbackReason?: string
  errorCode?: string
  quota?: CpaQuotaObservation
}

export interface CpaDiagnosticCheck {
  id: string
  status: 'pass' | 'warn' | 'fail' | 'unknown'
  detail: string
}

export interface LocalUsageModel {
  modelId: string
  totalRequests: number
  successRequests: number
  failedRequests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

export interface LocalUsageSummary {
  since: string
  fetchedAt: string
  retainedRecords: number
  totals: {
    totalRequests: number
    successRequests: number
    failedRequests: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    successRate: number
  }
  models: LocalUsageModel[]
}

export interface CpaDiagnostics {
  available: boolean
  status: 'healthy' | 'warning' | 'unavailable'
  fetchedAt: string
  checks: CpaDiagnosticCheck[]
  models: CpaModel[]
  accounts: CpaAccountPublic[]
  quota: Record<string, CpaQuotaReport>
  modelAccounts: Record<string, string[]>
  localUsage: LocalUsageSummary
  budget: {
    dailyRequestLimit: number
    requests: number
    exceeded: boolean
  }
  errors: string[]
}

export interface CpaControllerState {
  mode: CpaMode
  active: boolean
  activeUrl: string
  internalRunning: boolean
  externalRunning: boolean
  managementAvailable: boolean
  external: {
    url: string
    apiKeySet: boolean
    managementKeySet: boolean
  }
  bin: string
  usageStatisticsEnabled: boolean
  routingStrategy: CpaRoutingStrategy
  dailyRequestLimit: number
  refreshIntervalMs: number
  port: number
  configPath: string
  settingsPath: string
  executionsPath: string
  authFilesTtlMs: number
  quotaTtlMs: number
  quotaConcurrency: number
  error: string
}

export interface CpaExecutionStatusResponse {
  /** Whether a management key is configured. */
  available: boolean
  route?: string
  accounts: CpaAccountPublic[]
  quota: Record<string, CpaQuotaReport>
  execution: ExecutionRecord | null
  executions: ExecutionRecord[]
}
