import { AsyncLocalStorage } from 'node:async_hooks'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import SandboxPwshExecutor from '@deepseek-ai/dsh-pwsh-sandbox'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import * as sessionApi from '@deepseek-ai/dsh-session'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import * as pipeline from '@deepseek-ai/dsh-tools/pipeline'
import { archive, plain, streamPlain } from './archive.js'

// DSH moved plugin records and native tool dispatch in separate releases.
const require = createRequire(import.meta.url)
const appendPluginRecord = sessionApi.appendPluginRecord ?? require('@deepseek-ai/dsh-session-store').appendPluginRecord
const RECORD = 'plugin:codex-mode/archive'
const MARKER = 'codex-mode-archive'
const windows = process.platform === 'win32'
const shellBackend = windows ? 'pwsh' : 'bash'
const shellName = 'exec_command'
const BACKEND_NAMES = new Map([[shellName, shellBackend], ['request_user_input', 'ask_user_question']])
const TOOLS = new Set([...BACKEND_NAMES.keys(), 'read_image', 'apply_patch'])
const HEAD_PREVIEW = 6 * 1024
const TAIL_PREVIEW = 14 * 1024
const PREVIEW_BUDGET = HEAD_PREVIEW + TAIL_PREVIEW
const CWD_KIND = 'codex-mode-cwd'
const CWD_TEXT = /^Working directory: (.*)$/
const escalationHint = /(?:^|\r?\n)\[sandbox: escalation available[^\r\n\]]*\](?=\r?\n|$)/g
const activeCall = new AsyncLocalStorage()
const pendingSpills = new WeakMap()
const sessionSpills = new WeakMap()
const retries = new WeakMap()
const human = message => message?.source?.kind === 'user'
const instructions = message => message?.source?.kind === 'agent-instructions'
const cwdContext = message => message?.source?.kind === CWD_KIND
const nativeContext = message => instructions(message) || cwdContext(message)
const admitted = message => human(message) || nativeContext(message)

function cwdOf(message) {
  if (!cwdContext(message)) return undefined
  if (typeof message.source.cwd === 'string') return message.source.cwd
  return message.content.length === 1 ? message.content[0].text.match(CWD_TEXT)?.[1] : undefined
}

function createCwdMessage(cwd) {
  return createUserMessage({
    source: { kind: CWD_KIND, cwd },
    content: [{ type: 'text', text: `Working directory: ${cwd}` }],
  })
}

export function describeShell(schema, config) {
  const maximum = config.maxTimeoutMs.get()
  const defaultMs = Math.min(config.timeoutMs.get(), maximum)
  const parameters = {
    ...schema.parameters,
    properties: {
      cmd: { type: 'string' },
      timeout_ms: {
        type: 'integer', minimum: 1, maximum,
        description: `Deadline in milliseconds (1–${maximum}). Set only to override the default of ${defaultMs} ms.`,
      },
    },
    required: ['cmd'],
  }
  const shell = windows ? 'PowerShell 7 (-NoProfile)' : 'Bash'
  const description = `Run ${shell} synchronously in the foreground with closed stdin in the host-provided working directory. Long outputs are previewed and archived.`
  return { ...schema, description, parameters }
}

function prepareShellArgs(exec, config) {
  const { cmd, timeout_ms } = exec.arguments ?? {}
  if (typeof cmd !== 'string') return { kind: 'deny', reason: 'cmd must be a string' }
  const args = { command: cmd, description: windows ? 'PowerShell' : 'Bash' }
  if (timeout_ms !== undefined) {
    const max = config.maxTimeoutMs.get()
    if (!Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > max) {
      return { kind: 'deny', reason: `timeout_ms must be an integer from 1 to ${max} milliseconds` }
    }
    args.timeoutMs = timeout_ms
  }
  exec.arguments = Object.freeze(args)
}

function describeTool(tool, config) {
  if (tool.name === shellName) return describeShell(tool, config)
  if (tool.name === 'request_user_input') {
    const option = { type: 'object', required: ['label', 'description'], properties: {
      label: { type: 'string' }, description: { type: 'string' },
    } }
    const question = { type: 'object', required: ['id', 'header', 'question'], properties: {
      id: { type: 'string' }, header: { type: 'string' }, question: { type: 'string' },
      options: { type: 'array', items: option },
    } }
    return { ...tool, description: 'Ask the user questions and wait for answers.', parameters: {
      type: 'object', required: ['questions'], properties: { questions: { type: 'array', items: question } },
    } }
  }
  return tool
}

function installTools(ctx, config) {
  if (ctx.tools.setRoot) {
    // Newer DSH checks definition identity between declaration and dispatch.
    const definitions = new WeakMap()
    const project = tool => {
      if (!tool) return undefined
      const visible = [...BACKEND_NAMES].find(([, backend]) => backend === tool.name)?.[0] ?? tool.name
      if (!TOOLS.has(visible)) return undefined
      if (!definitions.has(tool)) definitions.set(tool, describeTool({ ...tool, name: visible }, config))
      return definitions.get(tool)
    }
    ctx.tools.setRoot(new class extends pipeline.NativeToolRegistry {
      get(name, scope) { return TOOLS.has(name) ? project(super.get(BACKEND_NAMES.get(name) ?? name, scope)) : undefined }
      getAll(scope) { return super.getAll(scope).map(project).filter(Boolean) }
    }())
  } else {
    const { NativeToolExecutor } = require('@deepseek-ai/dsh-tool-executor-native')
    const scope = scopeOf(ctx)
    const aliases = new Map(BACKEND_NAMES)
    function registerAliases() {
      for (const [name, backend] of aliases) {
        const tool = ctx.tools.get(backend, scope)
        if (!tool) continue
        aliases.delete(name)
        ctx.tools.register({ ...tool, name })
      }
    }
    ctx.on('tools/change', registerAliases)
    registerAliases()
    ctx.tools.restrict({ deny: ctx.tools.definitions().map(tool => tool.name).filter(name => !TOOLS.has(name)) })
    ctx.tools.setExecutor(new class extends NativeToolExecutor {
      describe(tools) {
        const input = super.describe(tools.filter(tool => TOOLS.has(tool.name)))
        return { ...input, schemas: input.schemas.map(schema => describeTool(schema, config)) }
      }
    }(ctx))
  }
  ctx.tools.guard(exec => TOOLS.has(exec.name) ? undefined : 'Tool unavailable in Codex Mode')
}

export async function preview(output) {
  if (!output.truncated || !output.spillPath) return { ...output, text: plain(output.text) }
  const file = await open(output.spillPath, 'r')
  try {
    let size = 0
    let head = Buffer.alloc(0)
    let tail = Buffer.alloc(0)
    let small = Buffer.alloc(0)
    const capture = { async writeFile(text) {
      const chunk = Buffer.from(text)
      size += chunk.length
      if (head.length < HEAD_PREVIEW) head = Buffer.concat([head, chunk.subarray(0, HEAD_PREVIEW - head.length)])
      tail = Buffer.concat([tail, chunk]).subarray(-TAIL_PREVIEW)
      if (small) {
        small = Buffer.concat([small, chunk])
        if (small.length > PREVIEW_BUDGET) small = null
      }
    } }
    await streamPlain(capture, file)
    if (small) return { ...output, text: decodeUtf8(small) }
    const headPreview = takeHead(decodeUtf8(head), HEAD_PREVIEW)
    const tailPreview = takeTail(decodeUtf8(tail, firstUtf8Byte(tail)), TAIL_PREVIEW)
    const omitted = Math.max(0, size - Buffer.byteLength(headPreview) - Buffer.byteLength(tailPreview))
    return { ...output, text: `${headPreview}\n[${omitted} bytes omitted]\n${tailPreview}` }
  } finally { await file.close() }
}

function decodeUtf8(bytes, start = 0) {
  const decoder = new StringDecoder('utf8')
  return decoder.write(bytes.subarray(start)) + decoder.end()
}

function firstUtf8Byte(bytes) {
  let start = 0
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return start
}

function takeHead(text, budget) {
  let bytes = 0
  let end = 0
  for (const char of text) {
    const length = Buffer.byteLength(char)
    if (bytes + length > budget) break
    bytes += length
    end += char.length
  }
  const cut = text.slice(0, end)
  const newline = cut.lastIndexOf('\n')
  if (newline >= 0 && Buffer.byteLength(cut.slice(0, newline)) >= 1024) return cut.slice(0, newline).replace(/\r$/, '')
  return cut
}

function takeTail(text, budget) {
  let bytes = 0
  let start = text.length
  for (const char of [...text].reverse()) {
    const length = Buffer.byteLength(char)
    if (bytes + length > budget) break
    bytes += length
    start -= char.length
  }
  const cut = text.slice(start)
  const newline = cut.indexOf('\n')
  if (newline >= 0 && Buffer.byteLength(cut.slice(newline + 1)) >= 1024) return cut.slice(newline + 1)
  return cut
}

function retained(message) {
  if (!message || message.role === 'system' || nativeContext(message) || message.source.kind === MARKER) return message
  const user = human(message)
  if (!user && message.role !== 'assistant') return null
  const content = message.content.filter(block => block.type === 'text' || (user && block.type === 'file'))
  if (!content.length) {
    if (!user) return null
    content.push(Object.freeze({ type: 'text', text: '[Earlier user image archived]' }))
  } else if (content.length === message.content.length && message.source.replayState === undefined) return message
  const { replayState: _replay, ...source } = message.source
  return Object.freeze({ ...message, source: Object.freeze(source), content: Object.freeze(content) })
}

const original = event => event.data.message ?? event.data
export const projection = {
  type: RECORD,
  project(event, { nodes, events, baseSeq, messages }) {
    const { through, noticeSeq, refresh } = event.data
    if (!Number.isSafeInteger(through) || through < 0 || through >= event.seq) throw new Error('Invalid codex-mode archive boundary')
    const edits = new Map()
    const cwdSeqs = nodes.filter(seq => {
      const message = messages.has(seq) ? messages.get(seq) : original(events[seq - baseSeq])
      return cwdContext(message)
    })
    const latestCwd = cwdSeqs.at(-1)
    for (const seq of nodes) {
      const raw = original(events[seq - baseSeq])
      const message = messages.has(seq) ? messages.get(seq) : raw
      // Notices and instructions can be newer than the retained tool boundary.
      if ((message?.source?.kind === MARKER && seq < noticeSeq) ||
          (instructions(message) && seq < refresh?.instructionsBefore) ||
          (cwdContext(message) && (seq !== latestCwd || seq < refresh?.cwdBefore))) {
        edits.set(seq, null)
      } else if (seq <= through) {
        const text = retained(message)
        if (text !== message) edits.set(seq, text)
      }
    }
    return edits
  },
}

function keepAfter(session, nodes, maxSteps) {
  if (maxSteps === 0) return session.seq
  const results = new Set()
  let first = session.seq, steps = 0
  for (const [seq, message] of nodes.toReversed()) {
    if (human(message)) break
    if (message?.role === 'tool') results.add(message.toolCallId ?? message.source.callId)
    if (message?.role !== 'assistant') continue
    const calls = message.content.filter(block => block.type === 'tool-call')
    if (calls.length && calls.every(call => results.has(call.id))) {
      first = seq
      if (++steps === maxSteps) break
    }
    results.clear()
  }
  return first
}

function imagePressure(messages) {
  let count = 0, bytes = 0
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'image' || block.offloaded) continue
      bytes += block.attachment.bytes
      if (++count > 20 || bytes > 16 * 1024 * 1024) return true
    }
  }
  return false
}

function projectedTokens(ctx, session, nodes, pending, provider, model, header, sameModel) {
  // A projection invalidates usage from requests made against the previous history.
  let anchorSeq = -1, anchorInput
  if (sameModel) {
    for (let seq = session.seq - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq)
      if (event.type === RECORD || event.type === 'request/header') break
      if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
      const usage = event.data.usage ?? lastAssistantStreamChunk(event.data.stream ?? [], 'usage')?.usage
      if (!usage) continue
      const { inputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage
      if (![inputTokens, cacheReadTokens, cacheWriteTokens].every(n => Number.isFinite(n) && n >= 0)) continue
      anchorSeq = seq
      anchorInput = inputTokens + cacheReadTokens + cacheWriteTokens
      break
    }
  }
  const messages = []
  for (const [seq, message] of nodes) {
    if (message && seq >= anchorSeq) messages.push(message)
  }
  messages.push(...pending)
  const pricing = ctx.llm.imageRequestPricing(provider, model)
  const images = pricing ? messages.flatMap(message => message.content.filter(block => block.type === 'image')) : []
  const prices = images.length ? pricing.priceImages(images) : []
  if (prices.length !== images.length) throw new Error('Codex Mode image pricing count mismatch')
  let visual = 0, index = 0
  let total = anchorInput ?? estimateToolsTokens(header)
  for (const message of messages) {
    const content = message.content.map(block => {
      if (block.type === 'file') return { type: 'text', text: ctx.llm.fileRequestText(block.attachment) }
      if (block.type !== 'image' || !pricing) return block
      const price = prices[index++]
      visual += price.visualTokens
      return { type: 'text', text: price.text }
    })
    total += ctx.tokenMeter.estimateMessage({ ...message, content })
  }
  return total + visual
}

// The native pre-step loader normally sends only *changes*. A new request
// series needs the complete current baseline instead of a chain of deltas.
async function refreshContext(ctx, agent, nodes, pending, signal, forceCwd = false) {
  const { session } = agent
  const refresh = {}
  const cwd = await ctx.workingDirectory.ensure(agent, signal)
  const priorCwd = [...nodes, ...pending].findLast(cwdContext)
  if (forceCwd || cwdOf(priorCwd) !== cwd) {
    if (priorCwd) refresh.cwdBefore = session.seq
  }
  const baseline = await loadBaselineInstructions({ cwd, maxBytes: 65536, signal }, ctx.fs)
  signal.throwIfAborted()
  const updates = pending.filter(instructions)
  const matches = message => message.content.length === 1 && message.content[0].text === baseline?.text
  const prior = nodes.filter(([, message]) => instructions(message))
  if (!updates.length) {
    if (!prior.length && !baseline?.text) return refresh
    if (prior.length === 1 && matches(prior[0][1])) return refresh
  }

  // DSH reads change metadata from original events (including removals). Keep
  // those events in the journal but expose only the freshly rendered baseline.
  for (const update of updates) session.append('user/message', update, { surfaceOp: 'append' })
  refresh.instructionsBefore = session.seq
  if (updates.length && matches(updates.at(-1))) {
    refresh.instructionsBefore--
  } else if (baseline?.text) {
    session.append('user/message', createUserMessage({
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
      content: [{ type: 'text', text: baseline.text }],
    }), { surfaceOp: 'append' })
  }
  return refresh
}

async function ensureCwdContext(ctx, agent, messages, signal, force = false) {
  const session = agent.session
  if (messages.some(cwdContext) && !force) return messages
  const cwd = await ctx.workingDirectory.ensure(agent, signal)
  const prior = session.deriveMessages().findLast(cwdContext)
  if (!force && prior && cwdOf(prior) === cwd) return messages
  return [createCwdMessage(cwd), ...messages.filter(message => !cwdContext(message))]
}

export async function fold(ctx, { agent, signal, modelSelection }, pending, overflow = 0) {
  const { session } = agent
  const nodes = session.surface.nodes.map(seq => [seq, session.deriveEventMessage(session.eventAt(seq))])
  const newInput = pending.some(human)
  if (!newInput && !overflow) {
    const messages = [...nodes.map(([, message]) => message).filter(Boolean), ...pending]
    if (!imagePressure(messages)) {
      const { provider, model } = modelSelection
      const prior = session.requestContext()
      const header = session.requestHeader()
      const sameModel = prior?.provider === provider && prior.model === model
      const info = sameModel && prior.contextWindow && header?.config.maxTokens != null
        ? undefined : await ctx.llm.resolveModelInfo(provider, model, signal)
      const window = (sameModel ? prior.contextWindow : undefined) ?? info?.context?.contextWindow
      if (!window) return false
      const rawReserve = (sameModel ? header?.config.maxTokens : undefined) ?? info?.defaultMaxTokens ?? 0
      const reserve = Math.min(rawReserve, 16384)
      const estimatedInput = projectedTokens(ctx, session, nodes, pending, provider, model, header, sameModel)
      if (estimatedInput < (window - reserve) * 0.85) return false
    }
  }
  const maxSteps = newInput || overflow >= 2 ? 0 : 1
  let through = keepAfter(session, nodes, maxSteps) - 1
  const canFold = ([seq, message]) => seq <= through && retained(message) !== message
  let shouldFold = nodes.some(canFold)
  if (overflow && !shouldFold && maxSteps > 0) {
    through = keepAfter(session, nodes, 0) - 1
    shouldFold = nodes.some(canFold)
  }
  const followup = newInput && nodes.some(([seq]) => human(original(session.eventAt(seq))))
  if (!shouldFold && !followup) return false
  let path
  let noticeSeq = null
  let refresh
  if (!shouldFold && followup) {
     refresh = await refreshContext(ctx, agent, nodes, pending, signal)
    signal.throwIfAborted()
    if (!refresh.instructionsBefore && !refresh.cwdBefore) return false
  } else {
    path = shouldFold ? await archive(session, through, ctx.attachments, sessionSpills.get(session)) : undefined
    signal.throwIfAborted()
    noticeSeq = path ? session.seq : null
    if (path) {
      session.append('user/message', createUserMessage({
        source: { kind: MARKER }, content: [{ type: 'text', text: `[Earlier tool calls and outputs archived to: ${path}]` }],
      }), { surfaceOp: 'append' })
    }
    refresh = await refreshContext(ctx, agent, nodes, pending, signal, shouldFold)
    signal.throwIfAborted()
  }
  // A projection increments surface.contentGeneration. DSH therefore rebuilds
  // request/header (including the active schemas) even when retries skip pre-step.
  appendPluginRecord(session, RECORD, { through, noticeSeq, refresh })
  return refresh ?? true
}

// Refresh only the child process, preserving host and virtual environment precedence.
const syncPath = String.raw`try {
  & {
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $raw = @($env:Path)
    foreach ($scope in @('Machine','User')) { try { $raw += [Environment]::GetEnvironmentVariable('Path', $scope) } catch {} }
    $paths = foreach ($entry in ($raw -join ';' -split ';')) {
      $d = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"'))
      if ($d -and $seen.Add($d.TrimEnd('\','/'))) { $d }
    }
    $env:Path = $paths -join ';'
  }
} catch {}`

class WindowsShell extends SandboxPwshExecutor {
  argv(spec) {
    const argv = super.argv(spec)
    const last = argv.at(-1)
    const hasSuffix = spec.command.length === 0 || last.endsWith(spec.command)
    const start = hasSuffix ? last.slice(0, last.length - spec.command.length) : ''
    const command = hasSuffix ? spec.command : last
    if (!argv.slice(1, -2).some(arg => arg.toLowerCase() === '-noprofile')) argv.splice(1, 0, '-NoProfile')
    if (!argv.slice(1, -2).some(arg => arg.toLowerCase() === '-noninteractive')) argv.splice(1, 0, '-NonInteractive')
    // Start-Process otherwise asks Windows for a fresh console, even from a hidden shell.
    // An explicit WindowStyle takes precedence. PowerShell excludes NoNewWindow from the Verb parameter set.
    const quietChildren = `$PSDefaultParameterValues['Start-Process:NoNewWindow'] = {
      param($binding)
      if ('WindowStyle' -notin $binding.BoundParameters) { $true }
    }`
    const startup = `$utf8 = [Text.UTF8Encoding]::new($false); $OutputEncoding = $utf8; try { [Console]::InputEncoding = $utf8 } catch {}; try { [Console]::OutputEncoding = $utf8 } catch {}; $Error.Clear(); $ProgressPreference = 'SilentlyContinue'; $FormatEnumerationLimit = -1; $PSDefaultParameterValues['Out-File:Width'] = 4096; $PSDefaultParameterValues['Out-String:Width'] = 4096; `
    argv[argv.length - 1] = `if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { ${start}${startup}${syncPath}; $PSStyle.OutputRendering = 'PlainText' }; ${quietChildren}; ${command}`
    return argv
  }
}

const SandboxExecutor = windows ? WindowsShell : SandboxBashExecutor

export default class CodexMode extends SandboxExecutor {
  static inject = [...SandboxExecutor.inject, 'sessions', 'tools', 'llm', 'tokenMeter', 'workingDirectory', 'fs', 'attachments', 'systemPrompt']
  #stop = new AbortController()
  #running = new Set()

  constructor(ctx, config) {
    super(ctx, config)
    // Cordis traces service calls through a proxy; keep the original receiver for private state.
    this.execute = this.execute.bind(this)
    ctx.sessions.registerMessageProjection(projection)
    ctx.effect(() => async () => { this.#stop.abort(); await Promise.allSettled(this.#running) })
    installTools(ctx, config)
    // DSH refreshes the required directory even after pre-step. Shadow only its
    // presentation within this preset; directory resolution remains native.
    ctx.systemPrompt.context({
      name: 'working-directory:current', order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'), text: '',
    })
    // Let DSH load instructions. Drop unrelated injected messages.
    ctx.on('agent/pre-step', async (payload, next) => {
      retries.delete(payload.agent)
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const messages = decision.messages.filter(admitted)
      const changed = await fold(ctx, payload, messages)
      if (!changed) {
       const visible = await ensureCwdContext(ctx, payload.agent, messages, payload.signal)
        return { ...decision, messages: visible }
      }
      const visible = await ensureCwdContext(ctx, payload.agent, messages, payload.signal, Boolean(changed.cwdBefore))
      return {
        ...decision, startsRequestSeries: true,
        messages: visible.filter(message => !instructions(message)),
      }
    }, { prepend: true })
    ctx.on('tools/pre-execute', (exec, next) => {
      if (exec.name === shellName) return prepareShellArgs(exec, config) ?? next()
      if (exec.name === 'request_user_input') exec.arguments = Object.freeze({ questions: exec.arguments?.questions })
      return next()
    }, { prepend: true })
    ctx.on('tools/execute', (exec, next) => exec.name === shellName ? activeCall.run(exec, next) : next())
    // Returning the native value explicitly also makes outer save-token middleware skip rewriting it.
    ctx.on('tools/post-execute', async (exec, result) => {
      const spills = pendingSpills.get(exec)
      if (spills) {
        pendingSpills.delete(exec)
        const { session } = exec.agent
        if (!sessionSpills.has(session)) sessionSpills.set(session, new Map())
        sessionSpills.get(session).set(exec.callId, spills)
      }
      if (result.isError) return { kind: 'block', feedback: result.content, info: result.error?.info, additionalContexts: result.additionalContexts }
      if (exec.name === shellName && result.value?.sandbox?.denied) {
        const content = result.content.map(block => block.type === 'text' ? { ...block, text: block.text.replace(escalationHint, '') } : block)
        return { kind: 'accept', content }
      }
      return { kind: 'accept', value: result.value }
    }, { prepend: true })
    ctx.on('agent/request-error', async (payload, next) => {
      const { agent, failure } = payload
      if (failure.code !== 'IMAGE_OFFLOAD_REQUIRED' && failure.code !== 'CONTEXT_WINDOW_EXCEEDED') return next()
      const attempt = (retries.get(agent) ?? 0) + 1
      if (attempt > 2 || !await fold(ctx, payload, [], attempt)) return next()
      retries.set(agent, attempt)
      return { kind: 'retry' }
    }, { prepend: true })
  }

  async execute(spec) {
    const signal = AbortSignal.any(spec.signal ? [spec.signal, this.#stop.signal] : [this.#stop.signal])
    const started = super.execute({ ...spec, signal })
    const exec = activeCall.getStore()
    const done = started.then(execution => execution.result()).then(async result => {
      if (exec && (result.stdout.spillPath || result.stderr.spillPath)) pendingSpills.set(exec, result)
      return { ...result, stdout: await preview(result.stdout), stderr: await preview(result.stderr) }
    })
    this.#running.add(done)
    const clear = () => this.#running.delete(done)
    done.then(clear, clear)
    const execution = await started
    execution.result = () => done
    return execution
  }
}
