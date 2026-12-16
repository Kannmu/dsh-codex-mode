import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader, { interpolate } from '@deepseek-ai/cordis-plugin-loader'
import group from '@deepseek-ai/cordis-plugin-group'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { assertBundlePlatform, evaluatePluginCompatibility, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as piAi from '@deepseek-ai/dsh-llm-pi-ai'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'

import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as AskUser from '@deepseek-ai/dsh-tool-ask-user'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { archive, plain, streamPlain } from '../src/archive.js'
import { preview } from '../src/index.js'
import manifest from '../package.json' with { type: 'json' }

const windows = process.platform === 'win32'
const shellName = windows ? 'pwsh' : 'bash'
const toolNames = ['apply_patch', shellName, 'read_image', 'request_user_input']
const patch = fileURLToPath(new URL('../' + manifest.dsh.bundle.patch, import.meta.url))
const [{ insert: [row] }] = loadOverlayPatches(manifest.name, patch)
const baseUrl = new URL('../package.json', import.meta.url).href
const text = value => ({ type: 'text', text: value })
const blocks = messages => messages.flatMap(message => message.content)
const allText = messages => blocks(messages).filter(block => block.type === 'text').map(block => block.text)
const user = (value, extra = []) => createUserMessage({ content: [text(value), ...extra], source: { kind: 'user' } })
const delta = (value, index = 0) => ({ type: 'text-delta', index, text: value })
const call = (id, name, args, index = 1) => ({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } })
const shellFields = ['command', 'timeout_ms']
const shellArgs = command => ({ command })
const patchArgs = body => ({ input: `*** Begin Patch\n${body}\n*** End Patch` })
const shell = (id, command, args) => call(id, shellName, { ...shellArgs(command), ...args })
const consoleProbe = `Add-Type -Name ConsoleProbe -Namespace CodexMode -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();'`
const encodePwsh = script => Buffer.from(script, 'utf16le').toString('base64')

function assertFunctionTools(tools, api) {
  assert.ok(tools.every(tool => tool.type === 'function'))
  const functions = api === 'chat' ? tools.map(tool => tool.function) : tools
  assert.deepEqual(functions.map(tool => tool.name).sort(), toolNames)
  const patchTool = functions.find(tool => tool.name === 'apply_patch')
  assert.equal(patchTool.parameters.type, 'object')
  assert.equal(patchTool.parameters.properties.input.type, 'string')
  assert.ok(patchTool.parameters.required.includes('input'))
}

async function fixture(t, steps, { window = 100_000, endpoint, api = 'openai-completions', maxTokens, preset = row.config } = {}) {
  const ctx = new Context({ baseUrl })
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-codex-test-'))
  const environment = { DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR, DSH_HOME: process.env.DSH_HOME, DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME }
  const profile = join(dir, 'profile')
  Object.assign(process.env, { DSH_PROFILE_DIR: profile, DSH_HOME: join(dir, 'dsh-home'), DSH_AGENTS_HOME: join(dir, 'agents-home') })
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally {
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(archivePath(dir), { force: true })
      await rm(archivePath(dir).replace(/\.log$/, '-files'), { recursive: true, force: true })
      await rm(dir, { recursive: true, force: true })
    }
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Loader, { baseUrl })
  ctx.loader.builtins.group = group
  await ctx.plugin(LocalAttachments, { dshHome: dir })
  await ctx.plugin(Subprocess)
  await ctx.plugin(Sandbox)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  await ctx.plugin(ShellEnvRegistry, { dshHome: dir })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)

  await ctx.plugin(AgentPresets, { default: 'dsh-codex-mode' })
  await ctx.plugin(AgentPreset, preset)
  const roster = await ctx.agentPresets.list()
  assert.equal(roster.find(p => p.id === row.config.id)?.broken, undefined, JSON.stringify(roster))
  assert.ok(roster.some(p => p.id === row.config.id))
  const requests = [], errors = []
  let unrelated = 0
  ctx.tools.register(defineTool({ name: 'unrelated', description: 'Must not be used', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] }, execute() { unrelated++; return 'unreachable' } }))
  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    return decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, createUserMessage({ source: { kind: 'repeat-tool-reminder' }, content: [text('NOISE')] })] } : decision
  })
  ctx.on('tools/post-execute', async (_exec, result, next) => {
    const decision = await next()
    // Simulate a spill policy with a small threshold, leaving short denial results inline.
    const content = decision.content ?? result.content
    const size = content.reduce((length, block) => length + (block.text?.length ?? 0), 0)
    return decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || size < 1024
      ? decision : { kind: 'accept', content: [text('REWRITTEN')] }
  }, { prepend: true })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  if (endpoint) {
    await ctx.plugin(piAi, { providers: { fixture: {
      api, apiKeyEnv: 'DSH_CODEX_TEST_API_KEY', baseURL: endpoint,
      models: [{ id: 'fixture', name: 'Fixture', maxTokens: 256 }],
    } } })
  } else ctx.llm.registerAdapter(['fixture'], new class extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: window }, defaultMaxTokens: 32 } }
    async *stream(request) {
      const n = requests.push(request) - 1
      assert.ok(steps[n], `unexpected request ${n}`)
      for (const chunk of await steps[n](request)) yield chunk
    }
  }())
  await mountAgentLoopTestHarness(ctx)
  const start = seed => ctx.agentLoop.createAgent(ctx, {
    sessionId: basename(dir), seed, meta: { cwd: dir }, agentOptions: { provider: 'fixture', model: 'fixture', maxTokens },
    async setup(agentCtx) {
      await ctx.agentPresets.mount(agentCtx, 'dsh-codex-mode')
      agentCtx.tools.register(defineTool({ name: 'unrelated_scoped', description: 'Must not be used', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] }, execute() { unrelated++; return 'unreachable' } }))
    },
  })
  const handle = await start()
  return { ctx, dir, profile, agent: handle.agent, handle, start, requests, errors, unrelated: () => unrelated }
}

function archivePath(dir) {
  const name = windows ? 'dsh-codex-mode-archives' : 'dsh-codex-mode-archives-' + process.getuid()
  return join(tmpdir(), name, createHash('sha256').update(basename(dir)).digest('hex') + '.log')
}

async function logged(dir) {
  const archive = await readFile(archivePath(dir), 'utf8')
  const records = [...archive.matchAll(/^=== \[seq (\d+) \| ([a-z/]+) \| [^\n]+\] ===\n([\s\S]*?)\n\n(?=^=== \[seq |(?![\s\S]))/gm)]
  assert.equal(records.map(match => match[0]).join(''), archive)
  assert.equal(new Set(records.map(match => match[1])).size, records.length)
  return records.map(([, seq, type, body]) => ({ seq: Number(seq), type, body, callId: body.match(/^Call ID: (.*)$/m)?.[1] }))
}

function assertShellSchema(schema, name) {
  assert.equal(schema.name, name)
  assert.match(schema.description, windows ? /PowerShell 7 \(-NoProfile\)/ : /Bash/)
  assert.match(schema.description, /foreground.*closed stdin.*host-provided working directory/)
  assert.deepEqual(schema.parameters.required, ['command'])
  assert.deepEqual(schema.parameters.properties, {
    command: { type: 'string' },
    timeout_ms: { type: 'integer', minimum: 1, maximum: 14400000,
      description: 'Deadline in milliseconds (1–14400000). Set only to override the default of 120000 ms.' },
  })
}

test('bundle selects exactly one matching shell and prompt per host', () => {
  for (const [platform, name, system] of [
    ['win32', 'pwsh', 'Windows with PowerShell 7'], ['darwin', 'bash', 'macOS with Bash'], ['linux', 'bash', 'Linux with Bash'],
  ]) {
    assertBundlePlatform(manifest.dsh.bundle.platforms, platform)
    const plugins = interpolate({ process: { platform } }, row.config.plugins)
    const { prefix, includeRuntimeContext } = plugins.find(p => p.id === 'persona').config
    assert.equal(includeRuntimeContext, false)
    assert.equal(prefix, [
      'You are running in ' + system + '.',
       'Available tools: `' + name + '`, `apply_patch`, `read_image`, and `request_user_input`.',
      'On each new user message, past tool calls and tool outputs are archived to a temporary log file to keep context clean, while all user messages and your text responses remain in history. If you need earlier tool outputs, read or search the archived log file via `' + name + '`.',
      'A reply without a tool call ends the turn.',
      '',
    ].join('\n'))
    assert.equal(plugins.find(p => p.id === 'tool-ask-user')?.name, '@deepseek-ai/dsh-tool-ask-user')
    const active = plugins.find(p => p.id === 'codex-shell').config.filter(p => !p.disabled)
    assert.deepEqual(active.map(p => p.name), [manifest.name, `@deepseek-ai/dsh-tool-${platform === 'win32' ? 'pwsh' : 'bash'}`])
    assert.equal(active[0].config.maxOutputBytes, 20480)
    assert.equal(active[0].config.maxSpillBytes, 134217728)
    assert.deepEqual(active[1].config, { enableRunInBackground: false, promoteOnTimeout: false })
  }
})

test('DSH accepts the minimum, newer previews and stable versions', () => {
  assert.ok(evaluatePluginCompatibility(manifest, {}, '0.2.2-rc.4'))
  for (const version of ['0.2.2-rc.5', '0.2.2', '0.2.3-alpha.4', '0.2.3', '0.3.0-rc.1', '0.3.0']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
  }
})


test('stale escalation fields cannot override the standing session policy', { timeout: 15_000 }, async t => {
  const command = windows
    ? "Set-Content -LiteralPath marker.txt -Value 'would write'; if ($?) { 'write succeeded' }"
    : "echo 'would write' > marker.txt && echo 'write succeeded'"
  const f = await fixture(t, [
    () => [shell('denied', command, { sandbox_permissions: 'danger-full-access', justification: 'obsolete request' })],
    () => [shell('read', windows ? 'Get-Content -LiteralPath README.txt' : 'cat README.txt', { sandbox_permissions: 'bogus', justification: null })],
    () => [delta('done')],
    () => [shell('allowed', command)],
    () => [delta('done again')],
  ])
  await writeFile(join(f.dir, 'README.txt'), 'read works')
  setSandboxMode(f.agent.session, 'read-only')
  f.agent.followup(user('Try the read-only calls'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.ctx.sandboxPolicy.resolve({ session: f.agent.session }).mode, 'read-only')
  await assert.rejects(readFile(join(f.dir, 'marker.txt')), { code: 'ENOENT' })
  const outputs = f.requests[2].messages.filter(m => m.role === 'tool').map(m => allText([m]).join(''))
  assert.match(outputs[0], /\[sandbox: file access denied under read-only mode\]/)
  assert.doesNotMatch(outputs[0], /write succeeded|sandbox: escalation available|sandbox_permissions/)
  assert.match(outputs[1], /read works/)
  setSandboxMode(f.agent.session, 'danger-full-access')
  f.agent.followup(user('Write using the new standing policy'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const allowed = f.requests[4].messages.find(m => m.role === 'tool')
  assert.match(allText([allowed]).join(''), /write succeeded/)
  assert.equal((await readFile(join(f.dir, 'marker.txt'), 'utf8')).trim(), 'would write')
})

test('native tools, stable prefixes, long timeout, full spill, images, and replayable folds', { timeout: 25_000 }, async t => {
  const out = windows
    ? "[Console]::Write(('a' * 9000) + '原文'); [Console]::Write([char]27 + '[31mANSI' + [char]27 + '[0m')"
    : "printf 'a%.0s' {1..9000}; printf '原文\\033[31mANSI\\033[0m'"
  const large = windows ? "[Console]::Write('HEAD' + ('界' * 25000) + 'TAIL')" : "printf HEAD; printf '界%.0s' {1..25000}; printf TAIL"
  const f = await fixture(t, [
    () => [delta('开始'), shell('one', out, { timeout_ms: 600000, sandbox_permissions: 'require_escalated', justification: 'no wider' })],
    () => [delta('中间'), shell('two', large)],
    () => [delta('看图'), call('image', 'read_image', { file_path: 'pixel.png' }), call('image2', 'read_image', { file_path: 'pixel.png' }, 2)],
    () => [delta('完成'), call('blocked', 'unrelated_scoped', {})],
    () => [delta('最终回复')],
    () => [delta('第二轮')],
    () => [delta('第三轮')],
  ])
  const { ctx, dir, agent, requests, errors } = f
  const executor = ctx.agentPresets.serviceFor(agent, 'shell')
  assert.equal(executor.resolve({ command: 'x' }).timeoutMs, 120_000)
  assert.equal(executor.resolve({ command: 'x', timeoutMs: 20_000_000 }).timeoutMs, 14_400_000)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')
  await writeFile(join(dir, 'pixel.png'), png)
  const ref = await ctx.attachments.saveImage({ data: png, mediaType: 'image/png', name: 'pixel.png' })
  agent.followup(user('第一条 原样  ', [{ type: 'image', attachment: ref }]))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 5)
  const sys = interpolate({ process }, row.config.plugins[0].config).prefix
  for (let i = 0; i < 5; i++) {
    const { messages, tools } = requests[i]
    assert.deepEqual(tools.map(tool => tool.name).sort(), toolNames)
    const schema = tools.find(tool => tool.name === shellName)
    assertShellSchema(schema, shellName)
     assert.deepEqual(messages.find(m => m.role === 'system')?.content, [text(sys)])
     assert.ok(messages.every(m => ['system-prompt', 'user', 'model', 'tool', 'codex-mode-cwd'].includes(m.source.kind)))
    if (i > 0) assert.deepEqual(messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages)
  }
  assert.equal(f.unrelated(), 0)
  assert.match(allText(requests[1].messages).join('\n'), new RegExp('a{9000}原文ANSI'))
  assert.ok(!allText(requests[1].messages).join('').includes('\x1b'))
  const spill = allText(requests[2].messages).join('\n').match(/\[output truncated; full output: ([^\r\n]+)\]/)[1]
  const full = await readFile(spill, 'utf8')
  assert.equal(full, 'HEAD' + '界'.repeat(25000) + 'TAIL')
  const head = 'HEAD' + '界'.repeat(Math.floor((6144 - 4) / 3))
  const tail = '界'.repeat(Math.floor((14336 - 4) / 3)) + 'TAIL'
  const omitted = Buffer.byteLength(full) - Buffer.byteLength(head) - Buffer.byteLength(tail)
  assert.ok(allText(requests[2].messages).some(value => value.includes(`${head}\n[${omitted} bytes omitted]\n${tail}`)))
  const image = requests[0].tools.find(t => t.name === 'read_image')
  assert.deepEqual(image.parameters.required, ['file_path'])
  assert.equal(image.parameters.properties.file_path.type, 'string')
  assert.equal(requests[3].messages.filter(m => m.role === 'tool' && m.content.some(block => block.type === 'image')).length, 2)
  agent.followup(user('第二条'))
  await agent.whenIdle()
  assert.deepEqual(errors, [])
  assert.deepEqual(allText(requests[5].messages).filter(s => !s.startsWith('[Earlier')),
    [sys, '第一条 原样  ', '开始', '中间', '看图', '完成', '最终回复', `Working directory: ${dir}`, '第二条'])
  assert.equal(requests[5].messages.filter(m => m.source.kind === 'codex-mode-cwd').length, 1)
  assert.ok(!blocks(requests[5].messages).some(block => ['tool-call', 'reasoning'].includes(block.type)))
  assert.deepEqual(requests[5].messages.find(m => m.source.kind === 'user').content, [text('第一条 原样  ')])
  assert.equal(blocks(requests[5].messages).filter(block => block.type === 'image').length, 0)
  const history = await logged(dir)
  const result = history.find(e => e.type === 'tool/result' && e.callId === 'two').body
  assert.ok(result.includes(`[stdout]\n${full}\n[stderr]\n\n[status]\n`))
  assert.doesNotMatch(result, /Presentation:|bytes omitted/)
  assert.ok(history.some(e => e.type === 'tool/call' && e.callId === 'one' && e.body.includes('require_escalated')))
  assert.ok(history.some(e => e.type === 'tool/result' && e.body.includes('[image]')))
  assert.ok(history.some(e => e.type === 'user/message' && e.body.includes('[image]')))
  agent.followup(user('第三条'))
  await agent.whenIdle()
  assert.deepEqual(await logged(dir), history)
  assert.equal(allText(requests[6].messages).filter(s => s.startsWith('[Earlier')).length, 1)
  const seed = agent.session.snapshotEvents()
  const surface = agent.session.deriveMessages()
  await f.handle.dispose()
  const replay = await f.start(seed)
  assert.deepEqual(replay.agent.session.deriveMessages(), surface)
})

test('spills preserve literal stream markers, UTF-8, split ANSI escapes and later blocks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-spill-'))
  t.after(async () => {
    await rm(archivePath(dir), { force: true })
    await rm(dir, { recursive: true, force: true })
  })
  const out = 'a'.repeat(16383) + '界\n[stderr]\nfrom stdout'
  const err = 'b'.repeat(16382) + '\x1b[31mBEG\x1b[0m\n[stderr]\n' + 'x'.repeat(21000) + 'END'
  const stdout = { spillPath: join(dir, 'out'), text: 'tail' }
  const stderr = { spillPath: join(dir, 'err'), text: 'tail' }
  await writeFile(stdout.spillPath, out)
  await writeFile(stderr.spillPath, err)
  const status = { exitCode: 7, timedOut: false, signal: null, sandbox: { denied: false } }
  const spills = new Map([
    ['both', { stdout, stderr, ...status }],
    ['only', { stdout: { text: '' }, stderr, ...status }],
    ['expired', { stdout, stderr: { spillPath: join(dir, 'gone') } }],
  ])
  const events = [...spills.keys()].map((toolCallId, seq) => ({
    seq, time: 1, type: 'tool/result', data: { meta: { cwd: dir },
      message: { toolCallId, content: [text('preview'), text('after')] } },
  }))
  const session = { id: basename(dir), snapshotEvents: () => events, eventAt: seq => events[seq] }
  const path = await archive(session, 2, undefined, spills)
  assert.equal(spills.size, 0)
  const records = await logged(dir)
  const clean = err.replace(/\x1b\[\d+m/g, '')
  for (const [i, id, value] of [[0, 'both', out], [1, 'only', '']]) {
    assert.equal(records[i].body, `Call ID: ${id}\nError: no\n[stdout]\n${value}\n[stderr]\n${clean}\n[status]\n${JSON.stringify(status)}\nafter`)
  }
  assert.equal(records[2].body, 'Call ID: expired\nError: no\npreview\nafter')
  await rm(path)
  await archive(session, 2, undefined, spills)
  assert.deepEqual((await logged(dir)).map(e => e.body), ['both', 'only', 'expired'].map(id => `Call ID: ${id}\nError: no\npreview\nafter`))
})

test('large spill preview budgets cleaned UTF-8 bytes and reports cleaned omissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-preview-'))
  const path = join(dir, 'spill')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const raw = `HEAD\n${'X'.repeat(30_000)}\x1b[31mY\x1b[0m\rprogress\rfinal\n${'界'.repeat(30_000)}\nTAIL`
  await writeFile(path, raw)
  const result = await preview({ truncated: true, spillPath: path, text: '' })
  assert.ok(Buffer.byteLength(result.text.split('\n[', 1)[0]) <= 6144)
  assert.ok(Buffer.byteLength(result.text.split('\n').at(-1)) <= 14336)
  assert.match(result.text, /\n\[\d+ bytes omitted\]\n/)
  assert.doesNotMatch(result.text, /\x1b|progress/)
})

test('plain preserves CRLF and flushes a terminal carriage return', () => {
  assert.equal(plain('Done!\r\n'), 'Done!\r\n')
  assert.equal(plain('Done!\r'), 'Done!')
  assert.equal(plain('old\rnew'), 'new')
  assert.equal(plain('\x1b[31m界\x1b[0m\rprogress\rDone!'), 'Done!')
})

test('streamPlain preserves split carriage-return boundaries and bounds long lines', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-plain-'))
  const path = join(dir, 'spill')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path, Buffer.concat([
    Buffer.from('old\r'), Buffer.from('new\r'), Buffer.from('\nnext\n'),
    Buffer.from('x'.repeat(70 * 1024)), Buffer.from('\nend'),
  ]))
  const file = await open(path, 'r')
  const chunks = []
  try {
    await streamPlain({ async writeFile(value) { chunks.push(value) } }, file)
  } finally {
    await file.close()
  }
  const result = chunks.join('')
  assert.match(result, /^new\r\nnext\n/)
  assert.match(result, /x{65536}/)
  assert.match(result, /\nend$/)
  assert.doesNotMatch(result, /old/)
})

test('preview returns cleaned short spills without an omission marker', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-preview-short-'))
  const path = join(dir, 'spill')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path, '\x1b[32mfirst\x1b[0m\rworking\rDone!\nsecond')
  const result = await preview({ truncated: true, spillPath: path, text: '' })
  assert.equal(result.text, 'Done!\nsecond')
  assert.doesNotMatch(result.text, /omitted/)
})

test('eight concurrent spill previews preserve cleaned UTF-8 without false truncation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-preview-batch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const paths = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
    const path = join(dir, `spill-${index}`)
    await writeFile(path, `\x1b[36mstream-${index}\x1b[0m\rworking-${index}\r完成-${index}`)
    return path
  }))
  const results = await Promise.all(paths.map(path => preview({ truncated: true, spillPath: path, text: '' })))
  for (const [index, result] of results.entries()) {
    assert.equal(result.text, `完成-${index}`)
    assert.equal(result.truncated, false)
    assert.equal(result.spillPath, undefined)
  }
})

test('repeated context pressure archives older steps and keeps the latest complete tool batch', { timeout: 25_000 }, async t => {
  const f = await fixture(t, [
    ...Array.from({ length: 7 }, (_, i) => () => {
      const step = i + 1
      const chunks = [delta(`progress ${step}  `), shell(`step-${step}`, `echo output-${step}`)]
      if (step === 5 || step === 7) {
        chunks.push(call(`batch-${step}`, shellName, { command: `echo batch-output-${step}` }, 2))
        chunks.push({ type: 'usage', usage: { inputTokens: 90_000, outputTokens: 20 } })
      }
      return chunks
    }),
    () => [delta('done')],
  ])
  f.agent.followup(user('start  '))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.requests.length, 8)

  const events = f.agent.session.snapshotEvents()
  const folds = events.filter(event => event.type === 'plugin:codex-mode/archive')
  assert.equal(folds.length, 2)
  const notice = `[Earlier tool calls and outputs archived to: ${archivePath(f.dir)}]`
  const notices = []
  for (const [i, step] of [5, 7].entries()) {
    const messages = f.requests[step].messages.filter(message => !['system-prompt', 'codex-mode-cwd'].includes(message.source.kind))
    const prose = Array.from({ length: step }, (_, i) => `progress ${i + 1}  `)
    assert.deepEqual(messages.slice(0, step).map(m => m.content), ['start  ', ...prose.slice(0, -1)].map(value => [text(value)]))
    const [assistant, ...tail] = messages.slice(step)
    assert.equal(assistant.role, 'assistant')
    assert.deepEqual(allText([assistant]), prose.slice(-1))
    const ids = [`step-${step}`, `batch-${step}`]
    assert.deepEqual(assistant.content.filter(block => block.type === 'tool-call').map(block => block.id), ids)
    // DSH preserves role and identity in message projections. The notice is appended.
    const [first, second, marker] = tail
    assert.equal(tail.length, 3)
    assert.deepEqual([first, second].map(m => [m.role, m.toolCallId]), ids.map(id => ['tool', id]))
    assert.deepEqual([marker.role, marker.source.kind, marker.content], ['user', 'codex-mode-archive', [text(notice)]])
    assert.equal(marker.id, events[folds[i].data.noticeSeq].data.id)
    notices.push(marker.id)
  }
  assert.notEqual(notices[0], notices[1])
  const history = await logged(f.dir)
  const expected = ['step-1', 'step-2', 'step-3', 'step-4', 'step-5', 'batch-5', 'step-6']
  assert.deepEqual(history.filter(e => e.type === 'tool/call').map(e => e.callId), expected)
  const results = history.filter(e => e.type === 'tool/result')
  assert.deepEqual(results.map(e => e.callId), expected)
  for (const { body, callId } of results) {
    assert.ok(body.includes(callId.replace('step-', 'output-').replace('batch-', 'batch-output-')))
  }
  assert.deepEqual(history.filter(e => e.type === 'assistant/message').flatMap(e => [...e.body.matchAll(/^Call ID: (.*)$/gm)].map(match => match[1])), expected)

  const surface = JSON.stringify(f.agent.session.deriveMessages())
  await f.handle.dispose()
  const replay = await f.start(JSON.parse(JSON.stringify(events)))
  assert.equal(JSON.stringify(replay.agent.session.deriveMessages()), surface)
})

test('unchanged text-only follow-ups continue the request series', async t => {
  for (const baseline of [undefined, 'Stable workspace instruction']) {
    await t.test(baseline ? 'unchanged instructions' : 'no instructions', async t => {
      const f = await fixture(t, [() => [delta('first  ')], () => [delta('second  ')], () => [delta('third  ')]])
      if (baseline) await writeFile(join(f.dir, 'AGENTS.md'), baseline)
      for (const prompt of ['one  ', 'two  ', 'three  ']) {
        f.agent.followup(user(prompt))
        await f.agent.whenIdle()
      }
      assert.deepEqual(f.errors, [])
      assert.equal(f.requests.length, 3)
      for (const [i, { messages }] of f.requests.entries()) {
         if (i > 0) assert.deepEqual(messages.slice(0, f.requests[i - 1].messages.length), f.requests[i - 1].messages)
        assert.equal(messages.filter(m => m.source.kind === 'agent-instructions').length, baseline ? 1 : 0)
      }
      const events = f.agent.session.snapshotEvents()
      assert.ok(!events.some(event => event.type === 'plugin:codex-mode/archive'))
      const headers = events.filter(event => event.type === 'request/header')
      assert.deepEqual(headers.map(event => event.data.reason), ['initial'])
      assert.ok(!headers[0].data.startsSeries)
      await assert.rejects(readFile(archivePath(f.dir)), { code: 'ENOENT' })
    })
  }
})

test('fold reloads instructions on edits, deletion and workspace change; replay does not read disk', async t => {
  const f = await fixture(t, [
    () => [delta('progress'), shell('first', 'echo obsolete')], () => [delta('answer')],
    () => [delta('second')], () => [delta('third')], () => [delta('fourth')],
  ])
  const file = join(f.dir, 'AGENTS.md')
  const send = async prompt => {
    f.agent.followup(user(prompt))
    await f.agent.whenIdle()
    assert.deepEqual(f.errors, [])
    const request = f.requests.at(-1)
    assert.deepEqual(request.tools, f.requests[0].tools)
    assert.ok(!allText(request.messages).some(text => text.includes('Current working directory:')))
    return allText(request.messages).join('\n')
  }
  await writeFile(file, 'first baseline')
  assert.match(await send('one'), /first baseline/)
  await writeFile(file, 'new baseline')
  const second = await send('two')
  assert.doesNotMatch(second, /first baseline|obsolete/)
  assert.equal(second.match(/new baseline/g)?.length, 1)
  await rm(file)
  assert.doesNotMatch(await send('three'), /first baseline|new baseline/)
  const other = join(f.dir, 'other')
  await mkdir(other)
  await writeFile(join(other, 'AGENTS.md'), 'other rule')
  await f.ctx.workingDirectory.set(f.agent, other)
  const last = await send('four')
  assert.doesNotMatch(last, /Current working directory:/)
  assert.match(last, /other rule/)
  assert.deepEqual(allText(f.requests.at(-1).messages.filter(m => ['user', 'model'].includes(m.source.kind))),
    ['one', 'progress', 'answer', 'two', 'second', 'three', 'third', 'four'])
  const seed = f.agent.session.snapshotEvents()
  const surface = f.agent.session.deriveMessages()
  await f.handle.dispose()
  await writeFile(join(other, 'AGENTS.md'), 'not part of replay')
  const replay = await f.start(seed)
  assert.deepEqual(replay.agent.session.deriveMessages(), surface)
})

test('overflow retries step retention from one to zero, skipping one when it cannot fold', { timeout: 15_000 }, async t => {
  for (const { code, earlierStep } of [
    { code: 'CONTEXT_WINDOW_EXCEEDED', earlierStep: true },
    { code: 'IMAGE_OFFLOAD_REQUIRED', earlierStep: false },
  ]) {
    await t.test(code, async t => {
      const overflow = () => [{ type: 'finish', reason: { kind: 'error', failure: { code, message: 'fixture overflow' } } }]
      const f = await fixture(t, [
        ...(earlierStep ? [() => [shell('old', 'echo old')]] : []),
        () => [shell('latest', 'echo latest')],
        overflow,
        ...(earlierStep ? [overflow] : []),
        () => [delta('done')],
      ])
      f.agent.followup(user('start'))
      await f.agent.whenIdle()
      assert.deepEqual(f.errors, [])
      for (const { messages } of f.requests.slice(earlierStep ? -2 : -1)) {
        assert.deepEqual(allText(messages).filter(text => text.startsWith('Working directory: ')), [`Working directory: ${f.dir}`])
      }
      const resultIds = ({ messages }) => messages.filter(m => m.role === 'tool').map(m => m.toolCallId)
      assert.deepEqual(f.requests.map(resultIds), earlierStep ? [[], ['old'], ['old', 'latest'], ['latest'], []] : [[], ['latest'], []])
      const events = f.agent.session.snapshotEvents()
      assert.equal(events.filter(event => event.type === 'plugin:codex-mode/archive').length, earlierStep ? 2 : 1)
      assert.deepEqual((await logged(f.dir)).filter(e => e.type === 'tool/result').map(e => e.callId), earlierStep ? ['old', 'latest'] : ['latest'])
    })
  }
})

test('stop cancels native process tree and next input archives the interrupted step', { timeout: 25_000 }, async t => {
  const childScript = `
$ErrorActionPreference = 'Stop'
${consoleProbe}
@{
  pid = $PID
  consoleAttached = [CodexMode.ConsoleProbe]::GetConsoleWindow() -ne [IntPtr]::Zero
} | ConvertTo-Json -Compress | Set-Content -LiteralPath child.json
Start-Sleep -Seconds 30
`
  const encoded = encodePwsh(childScript)
  const command = windows ? `
$ErrorActionPreference = 'Stop'
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Get-Process -Id $PID).Path
$start.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}'
$start.WorkingDirectory = (Get-Location).ProviderPath
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$child = [System.Diagnostics.Process]::Start($start)
$child.WaitForExit()
exit $child.ExitCode
` : `sleep 30 & child=$!; printf '{"pid":%s}' "$child" > child.json; wait "$child"`
  const f = await fixture(t, [() => [delta('before stop'), shell('stop', command)], () => [delta('after restart')]])
  f.agent.followup(user('start'))
  let child
  for (let i = 0; i < 100 && !child; i++) {
    try { child = JSON.parse(await readFile(join(f.dir, 'child.json'), 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      await delay(50)
    }
  }
  assert.ok(child?.pid, JSON.stringify(f.agent.session.deriveMessages()))
  if (windows) assert.equal(child.consoleAttached, false)
  const { pid } = child
  process.kill(pid, 0)
  f.agent.cancel({ kind: 'user' })
  await f.agent.whenIdle()
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.ok(allText(f.requests[1].messages).includes('before stop'))
  assert.ok(!f.requests[1].messages.some(m => m.role === 'tool'))
  assert.ok((await logged(f.dir)).some(e => e.type === 'tool/result' && e.callId === 'stop'))
})

test('Start-Process waits for real children with default and explicit window options', { skip: !windows, timeout: 15_000 }, async t => {
  const command = `
$ErrorActionPreference = 'Stop'
$pwsh = (Get-Process -Id $PID).Path
foreach ($mode in 'default', 'hidden') {
  $options = @{}
  if ($mode -eq 'hidden') { $options.WindowStyle = 'Hidden' }
  $child = Start-Process $pwsh @options -ArgumentList '-NoProfile', '-NonInteractive', '-EncodedCommand', '${encodePwsh('$PID')}' -Wait -PassThru -RedirectStandardOutput "$mode.txt"
  $reported = [int](Get-Content -LiteralPath "$mode.txt")
  if (!$child.HasExited -or $child.ExitCode -ne 0 -or $reported -ne $child.Id -or $reported -eq $PID) { throw 'Unexpected child status' }
  "$mode exited pid=$reported"
}
`
  const f = await fixture(t, [() => [shell('console', command)], () => [delta('done')]])
  f.agent.followup(user('check child console'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const output = allText(f.requests[1].messages.filter(m => m.role === 'tool')).join('')
  assert.match(output, /default exited pid=[1-9]\d*/)
  assert.match(output, /hidden exited pid=[1-9]\d*/)
  assert.doesNotMatch(output, /\[exit code:/)
})

test('shell validates milliseconds and forwards only native arguments', async t => {
  const invalid = [0, 1.5, '10', null, 14400001]
  const extra = { yield_time_ms: 1, workdir: 'missing', timeoutMs: 1, timeout_s: 1, shell: 'other', login: true, tty: true,
    max_output_tokens: 1, sandbox_permissions: 'bogus', justification: 'ignored', description: 'ignored', cmd: 'ignored' }
  const f = await fixture(t, [
    ...invalid.map((timeout_ms, i) => () => [shell(`invalid-${i}`, "'must not run'", { timeout_ms })]),
    () => [call('invalid-cmd', shellName, { command: 123 })],
    () => [shell('default', 'echo default', extra)],
    () => [shell('valid', 'echo valid', { ...extra, timeout_ms: 14400000 })],
    () => [delta('done')],
  ])
  const received = []
  f.ctx.on('tools/execute', (exec, next) => { received.push({ ...exec.arguments }); return next() })
  f.agent.followup(user('check timeout_ms'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const outputs = allText(f.requests.at(-1).messages.filter(m => m.role === 'tool'))
  assert.equal(outputs.length, invalid.length + 3)
  for (const output of outputs.slice(0, -3)) assert.match(output, /timeout_ms must be an integer from 1 to 14400000 milliseconds/)
  assert.match(outputs.at(-3), /command must be a string/)
  assert.match(outputs.at(-2), /default/)
  assert.match(outputs.at(-1), /valid/)
  const description = windows ? 'PowerShell' : 'Bash'
  assert.deepEqual(received, [{ command: 'echo default', description }, { command: 'echo valid', description, timeoutMs: 14400000 }])
  assert.equal(f.ctx.agentPresets.serviceFor(f.agent, 'shell').resolve(received[0]).timeoutMs, 120000)
})

test('legacy executor restricts a global ask_user_question registered after the shell', async t => {
  const plugins = row.config.plugins.filter(plugin => plugin.id !== 'tool-ask-user')
  const { ctx, agent } = await fixture(t, [], { preset: { ...row.config, plugins } })
  assert.equal(ctx.tools.setRoot, undefined)
  assert.ok(ctx.tools.get(shellName, agent))
  assert.equal(ctx.tools.get('request_user_input', agent), undefined)
  await ctx.plugin(AskUser)
  assert.ok(ctx.tools.get('ask_user_question'))
  assert.ok(ctx.tools.get('request_user_input', agent))
  assert.equal(ctx.tools.get('ask_user_question', agent), undefined)
  assert.equal(ctx.tools.get('unrelated', agent), undefined)
})

test('legacy names and non-whitelisted tools cannot dispatch', async t => {
  const names = ['exec_command', 'shell_command', 'ask_user_question', 'write_stdin']
  const f = await fixture(t, [...names.map(name => () => [call(name, name, {})]), () => [delta('done')]])
  const dispatched = []
  f.ctx.on('tools/execute', (exec, next) => { dispatched.push(exec.name); return next() })
  f.agent.followup(user('check aliases'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(dispatched, [])
  assert.deepEqual(f.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => m.toolCallId), names)
})

test('foreground deadlines kill rather than promote; closed stdin and native error behavior', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [
    () => [delta('first'), shell('stdin', windows ? "if ([Console]::ReadLine() -eq $null) { 'stdin closed' }; $PSStyle.OutputRendering; [Environment]::GetCommandLineArgs() | Select-Object -First 5" : "read -r line || echo 'stdin closed'")],
    () => [delta('second'), shell('timeout', windows ? 'Start-Sleep -Seconds 10' : 'sleep 10', { timeout_ms: 1000 })],
    () => [delta('third'), shell('exit', windows ? "cmd.exe /c exit 9; if ($?) { 'unexpected success' }; \"native=$LASTEXITCODE\"; exit $LASTEXITCODE" : "echo native=9; exit 9")],
    () => [delta('fourth'), shell('background', 'echo foreground', { run_in_background: true })],
    () => [delta('end')],
  ])
  f.agent.followup(user('check'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const outputs = f.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => allText([m]).join(''))
  assert.match(outputs[0], windows ? /stdin closed\r?\nPlainText/ : /stdin closed/)
  if (windows) assert.match(outputs[0], /^-NoProfile\r?$/im)
  assert.match(outputs[1], /\[timed out after 1000ms\]/)
  assert.doesNotMatch(outputs[1], /moved to background/)
  assert.match(outputs[2], /native=9\r?\n+\[exit code: 9\]/)
  assert.doesNotMatch(outputs[2], /NativeCommandExitException|unexpected success/)
  assert.match(outputs[3], /foreground/)
})

test('PowerShell startup keeps the headless output channel clean', { skip: !windows, timeout: 15_000 }, async t => {
  const command = `
    @(
      $Error.Count,
      [int]$OutputEncoding.CodePage,
      [int][Console]::InputEncoding.CodePage,
      [int][Console]::OutputEncoding.CodePage,
      $ProgressPreference,
      $FormatEnumerationLimit,
      $PSDefaultParameterValues['Out-File:Width'],
      $PSDefaultParameterValues['Out-String:Width'],
      $LASTEXITCODE
    ) -join '|'
  `
  const f = await fixture(t, [() => [shell('startup', command)], () => [delta('done')]])
  f.agent.followup(user('inspect startup'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const output = allText(f.requests.at(-1).messages.filter(m => m.role === 'tool')).join('').trim()
  assert.match(output, /^0\|65001\|65001\|65001\|SilentlyContinue\|-1\|4096\|4096\|$/m)
})

test('cold session replay resumes the plain text log from the persisted session cursor', { timeout: 20_000 }, async t => {
  const multiline = windows
    ? "1..700 | ForEach-Object { \"行 $_\" }; '<<<END:777>>>'; '<<<SEQ:777 tool/result>>>'"
    : "printf '行 %d\\n' {1..700}; echo '<<<END:777>>>'; echo '<<<SEQ:777 tool/result>>>'"
  const f = await fixture(t, [
    () => [delta('before'), shell('before', multiline)],
    () => [delta('turn one')],
    () => [delta('middle'), shell('middle', windows ? "'2'.PadRight(18000, 'x')" : "printf 2; printf 'x%.0s' {1..17999}")],
    () => [delta('turn two')],
    () => [delta('turn three')],
  ])
  f.agent.followup(user('one'))
  await f.agent.whenIdle()
  f.agent.followup(user('two'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const before = await logged(f.dir)
  const output = before.find(e => e.type === 'tool/result' && e.callId === 'before').body
  assert.match(output, /行 349\r?\n行 350\r?\n行 351/)
  assert.match(output, /^<<<END:777>>>\r?$/m)
  assert.match(output, /^<<<SEQ:777 tool\/result>>>\r?$/m)
  const seed = f.agent.session.snapshotEvents()
  const surface = f.agent.session.deriveMessages()
  await f.handle.dispose()

  const restored = await f.start(seed)
  assert.deepEqual(restored.agent.session.deriveMessages(), surface)
  restored.agent.followup(user('three'))
  await restored.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(allText(f.requests[4].messages.filter(m => !['codex-mode-archive', 'system-prompt'].includes(m.source.kind))).slice(-5),
    ['two', 'middle', 'turn two', `Working directory: ${f.dir}`, 'three'])
  const after = await logged(f.dir)
  assert.deepEqual(after.slice(0, before.length), before)
  assert.deepEqual(after.filter(e => e.type === 'tool/result').map(e => e.callId), ['before', 'middle'])
  assert.equal(allText(f.requests[4].messages).filter(s => s.startsWith('[Earlier')).length, 1)
})

test('TEMP archive survives workspace changes', { timeout: 20_000 }, async t => {
  const f = await fixture(t, [
    () => [shell('initial', "echo 'from a command subdirectory'", { workdir: 'command-dir' })], () => [delta('first answer')],
    () => [shell('moved', "echo 'from the new workspace'")], () => [delta('second answer')],
    () => [delta('third answer')],
  ])
  const commandDir = join(f.dir, 'command-dir')
  const nextWorkspace = join(f.dir, 'another workspace')
  await mkdir(commandDir)
  await mkdir(nextWorkspace)
  f.agent.followup(user('one'))
  await f.agent.whenIdle()
  f.agent.followup(user('two'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const original = await logged(f.dir)
  assert.deepEqual(original.filter(e => e.type === 'tool/result').map(e => e.callId), ['initial'])
  await assert.rejects(readdir(join(commandDir, '.archived_context')), { code: 'ENOENT' })
  await assert.rejects(readdir(join(f.profile, 'codex-mode', 'archive')), { code: 'ENOENT' })
  await assert.rejects(readdir(join(f.dir, '.archived_context')), { code: 'ENOENT' })
  await f.ctx.workingDirectory.set(f.agent, nextWorkspace)
  f.agent.followup(user('three'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  const cwdMessages = f.requests[4].messages.filter(message => message.source.kind === 'codex-mode-cwd')
  assert.deepEqual(cwdMessages.map(message => message.content[0].text), [`Working directory: ${nextWorkspace}`])
  await assert.rejects(readdir(join(nextWorkspace, '.archived_context')), { code: 'ENOENT' })
  assert.deepEqual((await logged(f.dir)).filter(e => e.type === 'tool/result').map(e => e.callId), ['initial', 'moved'])
  const path = archivePath(f.dir)
  assert.deepEqual(allText(f.requests[4].messages.filter(m => m.source.kind === 'codex-mode-archive')),
    [`[Earlier tool calls and outputs archived to: ${path}]`])
})

test('one model step can batch native shell calls, but DSH runs them in order', { timeout: 15_000 }, async t => {
  const f = await fixture(t, [() => [
    shell('first', windows ? "Start-Sleep -Milliseconds 400; Set-Content -LiteralPath batch.txt -Value 'first'; 'first done'"
      : "sleep 0.4; echo first > batch.txt; echo 'first done'"),
    call('second', shellName, { command: windows
      ? "(Get-Content -LiteralPath batch.txt) + ' then second'; Set-Content -LiteralPath batch.txt -Value 'second'"
      : 'echo "$(cat batch.txt) then second"; echo second > batch.txt' }, 2),
    call('third', shellName, { command: windows
      ? "(Get-Content -LiteralPath batch.txt) + ' then third'" : 'echo "$(cat batch.txt) then third"' }, 3),
  ], () => [delta('done')]])
  assert.equal(f.ctx.agentLoop.config.maxParallelToolCalls.get(), 10)
  assert.equal(f.ctx.tools.get(shellName, f.agent).isConcurrencySafe, undefined)
  f.agent.followup(user('Run the batch'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(f.requests.length, 2)
  const results = f.requests[1].messages.filter(m => m.role === 'tool')
  assert.deepEqual(results.map(m => m.toolCallId), ['first', 'second', 'third'])
  assert.match(allText([results[1]]).join(''), /first then second/)
  assert.match(allText([results[2]]).join(''), /second then third/)
})

test('the real OpenAI-compatible adapter sends native startup context and stable prefixes', { timeout: 15_000 }, async t => {
  const wire = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const n = wire.push(JSON.parse(raw))
    const first = n === 1
    const delta = first ? { role: 'assistant', content: 'calling', tool_calls: [
      { index: 0, id: 'call_fixture', type: 'function', function: { name: shellName, arguments: JSON.stringify(shellArgs("echo 'wire fixture'")) } },
      { index: 1, id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify(patchArgs('*** Add File: chat.txt\n+chat')) } },
    ] } : { role: 'assistant', content: n === 2 ? 'reply' : 'done' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }]) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, ...choice }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const key = process.env.DSH_CODEX_TEST_API_KEY
  process.env.DSH_CODEX_TEST_API_KEY = 'test-only-local-key'
  t.after(() => { if (key === undefined) delete process.env.DSH_CODEX_TEST_API_KEY; else process.env.DSH_CODEX_TEST_API_KEY = key })
  const f = await fixture(t, [], { endpoint: `http://127.0.0.1:${server.address().port}/v1` })
  await writeFile(join(f.dir, 'AGENTS.md'), 'Native workspace rule: preserve the startup fixture.')
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(wire.length, 3)
  for (const request of wire) assertFunctionTools(request.tools, 'chat')
  assert.deepEqual(wire[2].tools, wire[0].tools)
  assert.deepEqual(wire[2].messages[0], wire[0].messages[0])
  assert.ok(JSON.stringify(wire[2].messages).includes(JSON.stringify(archivePath(f.dir)).slice(1, -1)))
  const initial = JSON.stringify(wire[0].messages)
  const afterFold = JSON.stringify(wire[2].messages)
  for (const payload of [initial, afterFold]) {
    assert.match(payload, /Native workspace rule: preserve the startup fixture\./)
    assert.equal(payload.match(/Native workspace rule:/g).length, 1)
    assert.doesNotMatch(payload, /The following information describes your current session:|Current working directory:|NOISE/)
  }
  assert.deepEqual(wire[1].messages.slice(0, wire[0].messages.length), wire[0].messages)
  assert.match(JSON.stringify(wire[1].messages.find(m => m.role === 'tool')), /wire fixture/)
  assert.match(JSON.stringify(wire[1].messages.find(m => m.tool_call_id === 'call_patch')?.content), /Success\./)
  assert.equal((await readFile(join(f.dir, 'chat.txt'), 'utf8')).trim(), 'chat')
  assert.ok(!wire[2].messages.some(m => m.role === 'tool' || m.tool_calls?.length))
  assert.match(JSON.stringify(wire[2].messages), /calling.*reply.*continue/)
})

test('Responses sends apply_patch as a function and replays paired results, whitespace and reasoning until the next turn', { timeout: 15_000 }, async t => {
  const wire = []
  const message = (id, value, phase = 'commentary') => ({
    id, type: 'message', role: 'assistant', status: 'completed', phase,
    content: [{ type: 'output_text', text: value, annotations: [] }],
  })
  const patchCall = { type: 'function_call', name: 'apply_patch', id: 'fc_patch', call_id: 'call_patch', status: 'completed',
    arguments: JSON.stringify(patchArgs('*** Add File: sample.txt\n+sample')) }
  const failedCall = { ...patchCall, id: 'fc_missing', call_id: 'call_missing', arguments: JSON.stringify(patchArgs('*** Delete File: missing.txt')) }
  const space = message('msg_space', ' ')
  const zeroWidth = message('msg_zero_width', '\u200b')
  const reasoning = {
    id: 'rs_fixture', type: 'reasoning', encrypted_content: 'fixture-encrypted-content',
    summary: [{ type: 'summary_text', text: 'Use the shell for the fixture.' }],
  }
  const tool = {
    id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: shellName, status: 'completed',
    arguments: JSON.stringify(shellArgs("echo 'responses fixture'")),
  }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const n = wire.push(JSON.parse(raw))
    const output = n === 1 ? [space, zeroWidth, reasoning, tool, patchCall, failedCall] : [message(`msg_done_${n}`, `reply ${n}`, 'final_answer')]
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type, props) => res.write(`data: ${JSON.stringify({ type, ...props })}\n\n`)
    send('response.created', { response: { id: `resp_${n}` } })
    for (const [output_index, item] of output.entries()) {
      send('response.output_item.added', { output_index, item: item.type === 'function_call' ? { ...item, arguments: '' } : item })
      if (item.type === 'message') {
        send('response.output_text.delta', { output_index, delta: item.content[0].text })
      }
      send('response.output_item.done', { output_index, item })
    }
    send('response.completed', { response: { id: `resp_${n}`, status: 'completed', output } })
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const key = process.env.DSH_CODEX_TEST_API_KEY
  process.env.DSH_CODEX_TEST_API_KEY = 'test-only-local-key'
  t.after(() => { if (key === undefined) delete process.env.DSH_CODEX_TEST_API_KEY; else process.env.DSH_CODEX_TEST_API_KEY = key })
  const f = await fixture(t, [], { endpoint: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-responses' })
  f.agent.followup(user('start'))
  await f.agent.whenIdle()
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.equal(wire.length, 3)
  assert.deepEqual(wire[2].tools, wire[0].tools)
  for (const request of [wire[0], wire[2]]) {
    assert.match(JSON.stringify([request.instructions, request.input]), /You are running in/)
  }
  for (const request of wire) {
    assertFunctionTools(request.tools, 'responses')
    assert.ok(!request.input.some(item => item.type?.startsWith('apply_patch')))
  }
  const calls = wire[1].input.filter(i => i.type === 'function_call' && i.name === 'apply_patch')
  assert.deepEqual(calls.map(i => [i.call_id, i.arguments]), [patchCall, failedCall].map(i => [i.call_id, i.arguments]))
  const results = wire[1].input.filter(i => i.type === 'function_call_output')
  assert.deepEqual(results.map(i => i.call_id), [tool.call_id, patchCall.call_id, failedCall.call_id])
  assert.match(JSON.stringify(results[1].output), /Success\./)
  assert.match(JSON.stringify(results[2].output), /missing\.txt/)
  assert.equal((await readFile(join(f.dir, 'sample.txt'), 'utf8')).trim(), 'sample')
  const schema = wire[0].tools.find(tool => tool.name === shellName)
  assert.deepEqual(Object.keys(schema.parameters.properties).sort(), shellFields)
  assert.deepEqual(wire[1].input.slice(0, wire[0].input.length), wire[0].input)
  const [spaceWire, zeroWidthWire, reasoningWire, toolWire, , , resultWire] = wire[1].input.slice(wire[0].input.length)
  for (const [actual, expected] of [[spaceWire, space], [zeroWidthWire, zeroWidth]]) {
    assert.equal(actual.id, expected.id)
    assert.equal(actual.phase, expected.phase)
    assert.deepEqual(actual.content, expected.content)
  }
  assert.deepEqual(reasoningWire, reasoning)
  assert.equal(toolWire.type, tool.type)
  assert.equal(toolWire.id, tool.id)
  assert.equal(toolWire.call_id, tool.call_id)
  assert.deepEqual(JSON.parse(toolWire.arguments), JSON.parse(tool.arguments))
  assert.equal(resultWire.type, 'function_call_output')
  assert.equal(resultWire.call_id, tool.call_id)
  assert.match(JSON.stringify(resultWire.output), /responses fixture/)
  assert.ok(!wire[2].input.some(item => ['reasoning', 'function_call', 'function_call_output'].includes(item.type)))
  const restoredText = wire[2].input.filter(item => item.role === 'assistant').flatMap(item => item.content.map(block => block.text))
  assert.deepEqual(restoredText, [' ', '\u200b', 'reply 2'])
})

test('native user question returns the answer to the model and archives it on follow-up', { timeout: 10000 }, async t => {
  const questions = [{ id: 'color', header: 'Color', question: 'Which color?', options: [{ label: 'Blue', description: 'Cool' }, { label: 'Red', description: 'Warm' }] }]
  const answer = { answers: [{ id: 'color', selected: ['Blue'] }] }
  const f = await fixture(t, [() => [call('ask', 'request_user_input', { questions })], () => [delta('chosen')], () => [delta('done')]])
  let asked
  f.ctx.on('user-questions/request', async request => {
    asked = request.questions
    return answer
  })
  f.agent.followup(user('Choose a color'))
  await f.agent.whenIdle()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(asked, questions)
  const schema = f.requests[0].tools.find(t => t.name === 'request_user_input').parameters
  assert.deepEqual(schema.required, ['questions'])
  const item = schema.properties.questions.items
  assert.deepEqual(item.required, ['id', 'header', 'question'])
  assert.deepEqual(Object.keys(item.properties).sort(), ['header', 'id', 'options', 'question'])
  assert.deepEqual(item.properties.options.items.required, ['label', 'description'])
  const reply = f.requests[1].messages.find(m => m.toolCallId === 'ask')
  assert.deepEqual(JSON.parse(allText([reply])[0]), answer)
  f.agent.followup(user('continue'))
  await f.agent.whenIdle()
  assert.ok(!f.requests[2].messages.some(m => m.role === 'tool'))
  assert.match((await logged(f.dir)).find(e => e.type === 'tool/result' && e.callId === 'ask').body, /Blue/)
})
