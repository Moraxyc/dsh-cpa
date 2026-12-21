import {
  attributionHeaders,
  ToolCallId,
  contentHasImage,
  EMPTY_RESPONSE_CODE,
  INVALID_CREDENTIAL_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  ProviderRequestId,
  ReasoningEffortId,
  requestImageHandleText,
  RETRY_CODE_CHOICES,
} from '@deepseek-ai/dsh-llm'
import type { ImageRequestTarget, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import type {
  BuiltinLlmFailureCode,
  ContentBlock,
  ImageBlock,
  FinishReason,
  GenerateOptions,
  LlmErrorOptions,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  LlmReasoningEffortInfo,
  LlmResolvedModelInfo,
  Message,
  RequestMessage,
  StreamChunk,
  TokenUsage,
  ToolCallBlock,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { CpaModel } from './config.js'
import { isFunction, isJsonRecord, isNonEmptyString, isString } from './json.js'
import { quotaObservationFromHeaders } from './quota-headers.js'
import type { CpaQuotaObservation } from './quota-headers.js'
import type { CpaRoutePlan, CpaPreflightResult } from './router.js'

export function chatCompletionsUrl(baseURL: string): string {
  const base = baseURL.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`
}

const DONE = '[DONE]'
const EMPTY_RESPONSE = EMPTY_RESPONSE_CODE
const FALLBACK_ERROR_CODES = new Set<string>([
  ...RETRY_CODE_CHOICES,
  'HTTP_408',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
])

export interface CpaTrace {
  traceId: string
  authIndex: string
  requestId: ProviderRequestId
}

export interface CpaExecutionEvent {
  authIndex?: string
  traceId?: string
  requestId?: ProviderRequestId
  sessionId?: GenerateOptions['sessionId']
  provider: string
  model: string
  purpose?: GenerateOptions['purpose']
  outcome: 'success' | 'failure'
  inputTokens?: number
  outputTokens?: number
  requestedModel?: string
  attempt?: number
  route?: string[]
  preflightStatus?: CpaPreflightResult['status']
  preflightIssues?: string[]
  fallbackFrom?: string
  fallbackReason?: string
  errorCode?: string
  quota?: CpaQuotaObservation
}

type ImageRef = ImageBlock['attachment']
type ImageAccess = Parameters<typeof offloadedImageText>[1]

export type CpaImageTarget = ImageRequestTarget

export type CpaRequestImage = Pick<RequestImageAttachment, 'data' | 'mediaType' | 'width' | 'height'>

/** Narrow view of the dsh attachments service the adapter needs. */
export interface CpaAttachmentStore {
  readImageRequest(ref: ImageRef, target: CpaImageTarget, signal?: AbortSignal): Promise<CpaRequestImage>
  imageHostPath(ref: ImageRef): string | undefined
}

export interface CpaRequestImages {
  versions: ReadonlyMap<string, CpaRequestImage>
  access(ref: ImageRef): ImageAccess
}

const REQUEST_IMAGE_MAX_PIXELS = 4_194_304
const REQUEST_IMAGE_MAX_BYTES = 1_048_576

export function cpaImageTarget(image: Pick<ImageRef, 'width' | 'height'>): CpaImageTarget {
  const pixels = image.width * image.height
  if (pixels <= REQUEST_IMAGE_MAX_PIXELS) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
      imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
    }
  }
  const scale = Math.sqrt(REQUEST_IMAGE_MAX_PIXELS / pixels)
  return {
    width: Math.max(1, Math.floor(image.width * scale)),
    height: Math.max(1, Math.floor(image.height * scale)),
    maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
    imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
  }
}

export interface CpaAdapterOptions {
  baseURL: string
  resolveBaseURL?: () => string
  provider: string
  defaultContextWindow: number
  defaultMaxTokens: number
  getModels: () => CpaModel[]
  resolveApiKey: () => Promise<string>
  resolveRoute?: (options: GenerateOptions) => Promise<readonly string[] | CpaRoutePlan>
  onExecution?: (execution: CpaExecutionEvent) => void | Promise<void>
  resolveAttachments?: () => CpaAttachmentStore | undefined
  resolveImageAccess?: (attachments: CpaAttachmentStore, ref: ImageRef) => ImageAccess
}

export interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface WireMessage {
  role: string
  content: string | WireContentPart[]
  tool_calls?: WireToolCall[]
  tool_call_id?: ToolCallId
}

export interface WireTool {
  type: 'function'
  function: { name: string; description: string; parameters: ToolSchema['parameters'] }
}

export interface WireRequest {
  model: string
  messages: WireMessage[]
  stream: boolean
  tools?: WireTool[]
  reasoning_effort?: string
  temperature?: number
  max_tokens?: number
  stop?: string[]
}

interface WireUsage {
  prompt_tokens: number
  completion_tokens: number
  prompt_tokens_details?: { cached_tokens?: number }
  prompt_cache_hit_tokens?: number
  completion_tokens_details?: { reasoning_tokens?: number }
}

interface WireToolCallDelta {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
}

interface WireDelta {
  content?: unknown
  reasoning_content?: unknown
  reasoning?: { content?: unknown }
  tool_calls?: WireToolCallDelta[]
}

interface WireChoice {
  delta?: WireDelta
  finish_reason?: unknown
}

interface WireChunk {
  choices?: WireChoice[]
  usage?: WireUsage
}

type BlockKind = 'text' | 'reasoning' | 'tool-call'

interface Block {
  index: number
  kind: BlockKind
  text: string
  callId?: string
  name?: string
}

export interface CredentialHit {
  value: string
}

export interface CredentialsService {
  resolve(ref: string): Promise<CredentialHit | undefined>
}

export interface ApiKeyContext {
  get<T>(key: string): T | undefined
}

function providerRetryAfterMs(headers: Headers): number | undefined {
  const msHeader = headers.get('retry-after-ms')?.trim()
  if (msHeader !== undefined && msHeader !== '') {
    const ms = Number(msHeader)
    if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms)
  }
  const value = headers.get('retry-after')?.trim()
  if (value === undefined || value === '') return undefined
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const delay = Math.ceil(Number(value) * 1000)
    return Number.isFinite(delay) && delay > 0 ? delay : undefined
  }
  const delay = Date.parse(value) - Date.now()
  return Number.isFinite(delay) && delay > 0 ? delay : undefined
}

function requestId(headers: Headers): ProviderRequestId | undefined {
  const value = headers.get('x-request-id')
    ?? headers.get('openai-request-id')
    ?? headers.get('x-cpa-request-id')
    ?? headers.get('x-cli-proxy-request-id')
  return value === null || value.length === 0 ? undefined : ProviderRequestId(value)
}

export function parseCpaTraceId(value: string | undefined): CpaTrace | undefined {
  if (!isString(value)) return undefined
  const trimmed = value.trim()
  const match = /^\d{14}-(.+)-([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)$/i.exec(trimmed)
  const authIndex = match?.[1]
  const requestIdValue = match?.[2]
  if (authIndex === undefined || requestIdValue === undefined) return undefined
  return {
    traceId: trimmed,
    authIndex,
    requestId: ProviderRequestId(requestIdValue),
  }
}

function cpaTrace(headers: Headers): CpaTrace | undefined {
  return parseCpaTraceId(headers.get('x-cpa-trace-id') ?? undefined)
}

function responseRequestId(headers: Headers): ProviderRequestId | undefined {
  return requestId(headers) ?? cpaTrace(headers)?.requestId
}

function httpErrorCode(status: number, detail: string): BuiltinLlmFailureCode {
  if (status === 401 || status === 403) return 'AUTH'
  if (isQuotaExceededError(detail)) return 'QUOTA'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) {
    if (isContextWindowExceededError(detail)) return 'CONTEXT_WINDOW_EXCEEDED'
    return 'INVALID_REQUEST'
  }
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

function routePrefix(id: string): string {
  const slash = id.lastIndexOf('/')
  return slash > 0 ? id.slice(0, slash) : ''
}

// dsh selectors display only model names; qualify collisions with routes.
function modelNames(models: readonly CpaModel[]): Map<string, string> {
  const groups = new Map<string, CpaModel[]>()
  for (const model of models) {
    const label = model.displayName ?? model.id
    const group = groups.get(label)
    if (group === undefined) groups.set(label, [model])
    else group.push(model)
  }
  const names = new Map<string, string>()
  const claimed = new Set<string>()
  for (const [label, group] of groups) {
    const model = group[0]
    if (group.length !== 1 || model === undefined) continue
    names.set(model.id, label)
    claimed.add(label)
  }
  for (const [label, group] of groups) {
    if (group.length < 2) continue
    const qualified = group.map(model => {
      const prefix = routePrefix(model.id)
      const redundant = prefix === '' || label.startsWith(`${prefix}/`)
      return { model, name: redundant ? label : `${label} (${prefix})` }
    })
    const distinct = new Set(qualified.map(entry => entry.name)).size === qualified.length
    const free = qualified.every(entry => !claimed.has(entry.name))
    for (const { model, name } of qualified) {
      const selected = distinct && free ? name : `${label} (${model.id})`
      names.set(model.id, selected)
      claimed.add(selected)
    }
  }
  return names
}

function modelInfo(provider: string, model: CpaModel, name = model.displayName ?? model.id): LlmModelInfo {
  const info: LlmModelInfo = {
    provider,
    id: model.id,
    name,
    inputModalities: model.inputModalities ?? ['text'],
  }
  if (model.id !== name) info.description = model.id
  return info
}

function flattenText(blocks: readonly ContentBlock[]): string {
  let text = ''
  for (const block of blocks) {
    if (block.type === 'text') text += block.text
  }
  return text
}

function assertTextOnly(blocks: readonly ContentBlock[]): void {
  if (contentHasImage(blocks)) {
    throw new LlmError('CPA accepts images only in user and tool messages', 'UNSUPPORTED_CONTENT')
  }
}

function imageParts(block: ImageBlock, images: CpaRequestImages | undefined): WireContentPart[] {
  const access = images?.access(block.attachment)
  if (block.offloaded === true) {
    return [{ type: 'text', text: offloadedImageText(block.attachment, access) }]
  }
  const version = images?.versions.get(block.attachment.attachmentId)
  if (version === undefined) {
    throw new LlmError('CPA image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
  }
  const data = Buffer.from(version.data).toString('base64')
  return [
    { type: 'text', text: requestImageHandleText(block.attachment, version, access) },
    { type: 'image_url', image_url: { url: `data:${version.mediaType};base64,${data}` } },
  ]
}

function contentParts(blocks: readonly ContentBlock[], images: CpaRequestImages | undefined): WireContentPart[] {
  const parts: WireContentPart[] = []
  for (const block of blocks) {
    if (block.type === 'text' && block.text.length > 0) parts.push({ type: 'text', text: block.text })
    else if (block.type === 'image') parts.push(...imageParts(block, images))
  }
  return parts
}

function joinText(parts: readonly WireContentPart[]): string {
  return parts.map(part => part.type === 'text' ? part.text : '').join('')
}

export function requestImageRefs(messages: readonly RequestMessage[]): ImageRef[] {
  const refs = new Map<string, ImageRef>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) refs.set(block.attachment.attachmentId, block.attachment)
    }
  }
  return [...refs.values()]
}

function serializeAssistant(message: Message): WireMessage {
  const text = flattenText(message.content)
  const toolCalls: WireToolCall[] = message.content
    .filter((block): block is ToolCallBlock => block.type === 'tool-call')
    .map(block => ({
      id: block.id,
      type: 'function' as const,
      function: { name: block.name, arguments: block.arguments },
    }))
  const wire: WireMessage = { role: 'assistant', content: text }
  if (toolCalls.length > 0) wire.tool_calls = toolCalls
  return wire
}

/**
 * Tool-result images follow the tool-result run in a user message because
 * chat-completions tool messages accept only text.
 */
export function serializeMessages(
  messages: readonly RequestMessage[],
  images?: CpaRequestImages,
): WireMessage[] {
  const wire: WireMessage[] = []
  let toolImages: WireContentPart[] = []
  const flushToolImages = () => {
    if (toolImages.length === 0) return
    wire.push({ role: 'user', content: toolImages })
    toolImages = []
  }
  for (const message of messages) {
    if (message.role !== 'tool') flushToolImages()
    if (message.role === 'user') {
      if (!contentHasImage(message.content)) {
        wire.push({ role: 'user', content: flattenText(message.content) })
        continue
      }
      const parts = contentParts(message.content, images)
      wire.push({
        role: 'user',
        content: parts.every(part => part.type === 'text') ? joinText(parts) : parts,
      })
      continue
    }
    if (message.role === 'tool') {
      const parts = contentParts(message.content, images)
      wire.push({
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: joinText(parts) || '(no output)',
      })
      toolImages.push(...parts.filter(part => part.type === 'image_url'))
      continue
    }
    assertTextOnly(message.content)
    if (message.role === 'system') {
      wire.push({ role: 'system', content: flattenText(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      wire.push(serializeAssistant(message))
      continue
    }
    wire.push({ role: 'developer', content: flattenText(message.content) })
  }
  flushToolImages()
  return wire
}

export function serializeRequest(options: GenerateOptions, images?: CpaRequestImages): WireRequest {
  const messages: WireMessage[] = []
  if (options.system !== undefined) {
    messages.push({ role: 'system', content: options.system })
  }
  messages.push(...serializeMessages(options.messages, images))
  const request: WireRequest = {
    model: options.model,
    messages,
    stream: true,
  }
  const tools = options.tools?.map(tool => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
  if (tools !== undefined && tools.length > 0) request.tools = tools
  if (options.reasoningEffort !== undefined) request.reasoning_effort = options.reasoningEffort
  if (options.temperature !== undefined) request.temperature = options.temperature
  if (options.maxTokens !== undefined) request.max_tokens = options.maxTokens
  if (options.stop !== undefined) request.stop = options.stop
  return request
}

async function* ssePayloads(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  const flush = (): string | undefined => {
    if (data.length === 0) return undefined
    const payload = data.join('\n')
    data = []
    return payload
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let newline: number
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line === '') {
        const payload = flush()
        if (payload !== undefined) {
          yield payload
          if (payload === DONE) return
        }
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''))
      }
    }
  }
  const payload = flush()
  if (payload !== undefined) yield payload
}

export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let done = false
  for await (const payload of ssePayloads(stream)) {
    if (payload === DONE) {
      done = true
      yield payload
      return
    }
    yield payload
  }
  if (!done) {
    throw new LlmError('stream ended without [DONE]', 'STREAM_CLOSED')
  }
}

function mapFinishReason(reason: string): FinishReason {
  switch (reason) {
    case 'stop': return { kind: 'stop' }
    case 'tool_calls': return { kind: 'tool-calls' }
    case 'length': return { kind: 'max-tokens' }
    default:
      return {
        kind: 'error',
        failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() },
      }
  }
}

function mapUsage(usage: WireUsage): TokenUsage {
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  const mapped: TokenUsage = {
    inputTokens: usage.prompt_tokens - (cacheRead ?? 0),
    outputTokens: usage.completion_tokens,
  }
  if (cacheRead !== undefined) mapped.cacheReadTokens = cacheRead
  if (reasoning !== undefined) mapped.reasoningTokens = reasoning
  return mapped
}

function closeBlock(block: Block): ContentBlock {
  switch (block.kind) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning': return { type: 'reasoning', text: block.text }
    case 'tool-call': return {
      type: 'tool-call',
      id: ToolCallId(block.callId ?? ''),
      name: block.name ?? '',
      arguments: block.text,
    }
  }
}

export async function* translate(payloads: AsyncIterable<string>): AsyncGenerator<StreamChunk> {
  let nextIndex = 0
  let textBlock: Block | undefined
  let reasoningBlock: Block | undefined
  const toolBlocks = new Map<number, Block>()
  const order: Block[] = []
  let pendingFinish: FinishReason | undefined
  let pendingUsage: TokenUsage | undefined

  const open = (kind: BlockKind): Block => {
    const block: Block = { index: nextIndex, kind, text: '' }
    nextIndex += 1
    order.push(block)
    return block
  }

  for await (const payload of payloads) {
    if (payload === DONE) {
      for (const block of order) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
      }
      if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
      const reason = pendingFinish ?? { kind: 'stop' }
      yield {
        type: 'finish',
        reason: reason.kind === 'stop' && order.length === 0
          ? {
              kind: 'error',
              failure: { message: 'empty response', code: EMPTY_RESPONSE },
            }
          : reason,
      }
      return
    }

    let chunk: WireChunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      throw new LlmError(`malformed SSE: ${payload.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }

    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {}
      const reasoning = isString(delta.reasoning_content)
        ? delta.reasoning_content
        : isString(delta.reasoning?.content)
          ? delta.reasoning.content
          : undefined
      if (isNonEmptyString(reasoning)) {
        if (!reasoningBlock) {
          reasoningBlock = open('reasoning')
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.text += reasoning
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
      }

      const content = delta.content
      if (isNonEmptyString(content)) {
        if (!textBlock) {
          textBlock = open('text')
          yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
        }
        textBlock.text += content
        yield { type: 'text-delta', index: textBlock.index, text: content }
      }

      for (const call of delta.tool_calls ?? []) {
        const callIndex = call.index ?? 0
        let block = toolBlocks.get(callIndex)
        if (!block) {
          block = open('tool-call')
          toolBlocks.set(callIndex, block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        if (call.id !== undefined) block.callId = call.id
        if (call.function?.name !== undefined) block.name = call.function.name
        const fragment = call.function?.arguments ?? ''
        block.text += fragment
        const deltaEvent: StreamChunk = {
          type: 'tool-call-delta',
          index: block.index,
          id: ToolCallId(block.callId ?? ''),
          argumentsDelta: fragment,
        }
        if (block.name !== undefined) deltaEvent.name = block.name
        yield deltaEvent
      }

      if (isString(choice.finish_reason)) {
        pendingFinish = mapFinishReason(choice.finish_reason)
      }
    }

    if (chunk.usage) pendingUsage = mapUsage(chunk.usage)
  }

  throw new LlmError('stream ended without [DONE]', 'STREAM_CLOSED')
}

async function readError(response: Response): Promise<never> {
  let message = `CPA HTTP ${response.status}`
  let detail = ''
  try {
    const body: unknown = await response.json()
    const parsed = isJsonRecord(body) ? body : null
    const error = isJsonRecord(parsed?.error) ? parsed.error : null
    message = isNonEmptyString(error?.message)
      ? error.message
      : isNonEmptyString(parsed?.error)
        ? parsed.error
        : isNonEmptyString(parsed?.message)
          ? parsed.message
          : message
    detail = [
      error?.code,
      error?.type,
      error?.message,
      isString(parsed?.error) ? parsed.error : undefined,
      parsed?.message,
    ]
      .filter((value): value is string => isString(value))
      .join(' ')
  } catch {
  }
  const delay = providerRetryAfterMs(response.headers)
  const trace = cpaTrace(response.headers)
  const id = responseRequestId(response.headers)
  const options: LlmErrorOptions & { authIndex?: string } = { status: response.status }
  if (delay !== undefined) options.providerRetryAfterMs = delay
  if (id !== undefined) options.requestId = id
  if (trace !== undefined) options.authIndex = trace.authIndex
  throw new LlmError(message, httpErrorCode(response.status, detail), options)
}

export class CpaAdapter extends LlmAdapter {
  constructor(readonly options: CpaAdapterOptions) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'CLI Proxy API' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = this.options.getModels()
    const names = modelNames(models)
    return Promise.resolve(models.map(model => modelInfo(provider, model, names.get(model.id))))
  }

  override resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const models = this.options.getModels()
    const configured = models.find(entry => entry.id === model)
    const resolved: LlmResolvedModelInfo = configured === undefined
      ? { provider, id: model, name: model, inputModalities: ['text'] }
      : modelInfo(provider, configured, modelNames(models).get(configured.id))
    resolved.context = {
      contextWindow: configured?.contextLength ?? this.options.defaultContextWindow,
    }
    resolved.defaultMaxTokens = configured?.maxCompletionTokens ?? this.options.defaultMaxTokens
    const reasoning = configured?.reasoning
    if (reasoning !== undefined) {
      const efforts: LlmReasoningEffortInfo[] = reasoning.efforts.map(effort => {
        const info: LlmReasoningEffortInfo = {
          id: ReasoningEffortId(effort.id),
          name: effort.name,
        }
        if (effort.description !== undefined) info.description = effort.description
        return info
      })
      const reasoningInfo: LlmModelReasoningInfo = { efforts }
      if (reasoning.defaultEffort !== undefined) {
        reasoningInfo.defaultEffort = ReasoningEffortId(reasoning.defaultEffort)
      }
      resolved.reasoning = reasoningInfo
    }
    return Promise.resolve(resolved)
  }

  override async * stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    let models: readonly string[] = [options.model]
    let routePlan: CpaRoutePlan | undefined
    try {
      const resolved = await this.options.resolveRoute?.(options)
      if (resolved !== undefined) {
        if (Array.isArray(resolved)) {
          if (resolved.length > 0) models = [...new Set([options.model, ...resolved])]
        } else if (isRoutePlan(resolved) && resolved.models.length > 0) {
          routePlan = resolved
          models = [...new Set([options.model, ...resolved.models])]
        }
      }
    } catch {}

    const imageRefs = requestImageRefs(options.messages)
    let images: CpaRequestImages | undefined
    if (imageRefs.length > 0) {
      if (!this.acceptsImages(options.model, true)) {
        throw new LlmError(`CPA model "${options.model}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      models = models.filter(model => model === options.model || this.acceptsImages(model, false))
      images = await this.prepareImages(imageRefs, options.signal)
    }

    let lastError: unknown
    let previousModel: string | undefined
    let previousErrorCode: string | undefined
    for (const [index, model] of models.entries()) {
      let emitted = false
      const context: AttemptContext = {
        requestedModel: options.model,
        attempt: index + 1,
        route: models,
        preflight: routePlan?.preflight,
        fallbackFrom: previousModel,
        fallbackReason: previousErrorCode,
      }
      try {
        for await (const event of this.streamAttempt({ ...options, model }, context, images)) {
          emitted = true
          yield event
        }
        return
      } catch (error) {
        lastError = error
        previousModel = model
        previousErrorCode = errorCode(error)
        if (emitted || !isFallbackError(error) || model === models[models.length - 1]) throw error
      }
    }
    if (lastError !== undefined) throw lastError
  }

  override imageRequestTarget(_provider: string, _model: string, image: ImageRef): CpaImageTarget {
    return cpaImageTarget(image)
  }

  private acceptsImages(model: string, requested: boolean): boolean {
    const configured = this.options.getModels().find(entry => entry.id === model)
    if (configured === undefined) return requested
    return configured.inputModalities?.includes('image') === true
  }

  private async prepareImages(refs: readonly ImageRef[], signal?: AbortSignal): Promise<CpaRequestImages> {
    const attachments = this.options.resolveAttachments?.()
    if (attachments === undefined) {
      throw new LlmError('CPA image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    const prepared = await Promise.all(refs.map(ref => attachments.readImageRequest(ref, cpaImageTarget(ref), signal)))
    const versions = new Map<string, CpaRequestImage>()
    for (const [index, ref] of refs.entries()) {
      const version = prepared[index]
      if (version !== undefined) versions.set(ref.attachmentId, version)
    }
    return {
      versions,
      access: ref => this.options.resolveImageAccess?.(attachments, ref),
    }
  }

  private async * streamAttempt(
    options: GenerateOptions,
    context: AttemptContext,
    images?: CpaRequestImages,
  ): AsyncGenerator<StreamChunk> {
    const apiKey = await this.options.resolveApiKey()
    const baseURL = this.options.resolveBaseURL?.() ?? this.options.baseURL
    const url = chatCompletionsUrl(baseURL)
    const body = serializeRequest(options, images)
    const payload = JSON.stringify(body)
    const headers = new Headers(attributionHeaders())
    headers.set('authorization', `Bearer ${apiKey}`)
    headers.set('content-type', 'application/json')
    headers.set('accept', 'text/event-stream')
    if (options.sessionId !== undefined && String(options.sessionId) !== '') {
      headers.set('x-session-id', String(options.sessionId))
    }

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: payload,
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal?.aborted) {
        const failure = new LlmError('aborted', 'ABORTED', { cause: error })
        await this.reportExecution(this.executionEvent(options, context, undefined, 'failure', failure.code))
        throw failure
      }
      const failure = new LlmError('request failed', 'TRANSPORT', { cause: error })
      await this.reportExecution(this.executionEvent(options, context, undefined, 'failure', failure.code))
      throw failure
    }

    if (!response.ok) {
      const trace = cpaTrace(response.headers)
      const quota = quotaObservationFromHeaders(options.model, response.headers)
      let failure: unknown
      try {
        await readError(response)
      } catch (error) {
        failure = error
      }
      await this.reportExecution(this.executionEvent(
        options,
        context,
        trace,
        'failure',
        errorCode(failure),
        quota,
      ))
      throw failure
    }
    const trace = cpaTrace(response.headers)
    const quota = quotaObservationFromHeaders(options.model, response.headers)
    if (!response.body) {
      const failure = new LlmError('empty response', 'EMPTY_RESPONSE')
      await this.reportExecution(this.executionEvent(options, context, trace, 'failure', failure.code, quota))
      throw failure
    }

    let executionUsage: TokenUsage | undefined
    let completed = false
    let failureCode: string | undefined
    try {
      for await (const event of translate(parseSse(response.body))) {
        if (event.type === 'finish' && event.reason.kind === 'error') {
          throw LlmError.fromFailure(event.reason.failure)
        }
        if (event.type === 'usage' && event.usage !== undefined) executionUsage = event.usage
        yield event
      }
      completed = true
    } catch (error) {
      failureCode = errorCode(error)
      throw error
    } finally {
      const execution = this.executionEvent(
        options,
        context,
        trace,
        completed ? 'success' : 'failure',
        failureCode,
        quota,
      )
      if (executionUsage !== undefined) {
        execution.inputTokens = executionUsage.inputTokens
        execution.outputTokens = executionUsage.outputTokens
      }
      await this.reportExecution(execution)
    }
  }

  private executionEvent(
    options: GenerateOptions,
    context: AttemptContext,
    trace: CpaTrace | undefined,
    outcome: CpaExecutionEvent['outcome'],
    failureCode: string | undefined,
    quota?: CpaQuotaObservation,
  ): CpaExecutionEvent {
    const execution: CpaExecutionEvent = {
      sessionId: options.sessionId,
      provider: this.options.provider,
      model: options.model,
      purpose: options.purpose,
      outcome,
      requestedModel: context.requestedModel,
      attempt: context.attempt,
      route: [...context.route],
      preflightStatus: context.preflight?.status,
      preflightIssues: context.preflight?.issues.map(issue => issue.code),
      fallbackFrom: context.fallbackFrom,
      fallbackReason: context.fallbackReason,
      errorCode: failureCode,
    }
    if (trace !== undefined) {
      execution.authIndex = trace.authIndex
      execution.traceId = trace.traceId
      execution.requestId = trace.requestId
    }
    if (quota !== undefined) execution.quota = quota
    return execution
  }

  private async reportExecution(execution: CpaExecutionEvent): Promise<void> {
    try {
      await this.options.onExecution?.(execution)
    } catch {}
  }
}

interface AttemptContext {
  requestedModel: string
  attempt: number
  route: readonly string[]
  preflight?: CpaPreflightResult
  fallbackFrom?: string
  fallbackReason?: string
}

function errorCode(cause: unknown): string | undefined {
  if (!isJsonRecord(cause) || !isString(cause.code)) return undefined
  return cause.code
}

function isRoutePlan(value: readonly string[] | CpaRoutePlan): value is CpaRoutePlan {
  return !Array.isArray(value)
}

function isFallbackError(cause: unknown): boolean {
  if (!isJsonRecord(cause) || !isString(cause.code)) return false
  return FALLBACK_ERROR_CODES.has(cause.code)
}

const LEGAL_API_KEY = /^[\x21-\x7E]+$/

export function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const value = raw.trim()
  if (value.length === 0) {
    throw new LlmError(
      `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key`,
      INVALID_CREDENTIAL_CODE,
    )
  }
  if (!LEGAL_API_KEY.test(value)) {
    throw new LlmError(
      `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone`,
      INVALID_CREDENTIAL_CODE,
    )
  }
  return value
}

export function resolveApiKey(
  ctx: ApiKeyContext,
  ref: string,
  provided: string | (() => Promise<string | undefined> | string | undefined),
): () => Promise<string> {
  return async () => {
    const configured = isFunction(provided) ? await provided() : provided
    if (configured !== undefined && configured !== null && configured !== '') {
      return assertUsableApiKey(configured, 'dsh-cpa', ref)
    }
    const credentials = ctx.get<CredentialsService>('credentials')
    if (credentials !== undefined) {
      const hit = await credentials.resolve(ref)
      if (hit !== undefined) {
        return assertUsableApiKey(hit.value, 'dsh-cpa', ref)
      }
    }
    throw new LlmError(`no API key for ${ref}`, 'MISSING_CREDENTIAL')
  }
}
