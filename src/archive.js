import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'

const cursors = new WeakMap()
const hardened = new Set()
const run = promisify(execFile)
const MAX_PLAIN_LINE = 64 * 1024
const imageExtension = type => ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' })[type] ?? '.img'

function renderArgs(raw) {
  let args
  try { args = JSON.parse(raw) } catch { return raw }
  if (args === null || Array.isArray(args) || typeof args !== 'object') return raw
  return Object.entries(args).map(([name, value]) => typeof value === 'string'
    ? `${JSON.stringify(name)}:\n${value}`
    : `${JSON.stringify(name)}: ${JSON.stringify(value)}`).join('\n')
}

async function privateDirectory(path, root = false) {
  const created = await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path)
  const uid = process.getuid?.()
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077)))) {
    throw new Error('Codex Mode needs a private temporary directory: ' + path)
  }
  if (process.platform !== 'win32' || !root) return
  if (created) hardened.delete(path)
  if (hardened.has(path)) return
  const { stdout } = await run('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true })
  const sid = stdout.match(/"(S-1-[\d-]+)"\s*$/)?.[1]
  if (!sid) throw new Error('Cannot determine Windows user SID for archive permissions')
  await run('icacls', [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`,
    '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { windowsHide: true })
  hardened.add(path)
}

async function checkFile(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (stat && !stat.isFile()) throw new Error('Invalid archive file: ' + path)
  return Boolean(stat)
}

async function saveImage(attachments, ref, filesDir) {
  const { data } = await attachments.readImage(ref)
  const digest = createHash('sha256').update(data).digest('hex')
  const path = join(filesDir, digest + imageExtension(ref.mediaType))
  await privateDirectory(filesDir)
  if (!await checkFile(path)) await writeFile(path, data, { flag: 'wx', mode: 0o600 })
  return `[image] ${path} (${ref.mediaType}, ${ref.width}x${ref.height})`
}

function stripAnsiChunk(text, state) {
  if (state.kind === 'normal' && !/[\x1b\x90\x98\x9b-\x9f]/.test(text)) return text
  let output = ''
  for (const char of text) {
    const code = char.charCodeAt(0)
    if (state.kind === 'csi') {
      if (code >= 0x40 && code <= 0x7e) state.kind = 'normal'
      continue
    }
    if (state.kind === 'string') {
      if (code === 0x07 || code === 0x9c) state.kind = 'normal'
      else if (code === 0x1b) state.kind = 'string-escape'
      continue
    }
    if (state.kind === 'string-escape') {
      state.kind = code === 0x5c ? 'normal' : 'string'
      continue
    }
    if (state.kind === 'escape') {
      if (char === '[') state.kind = 'csi'
      else if (']PX^_'.includes(char)) state.kind = 'string'
      else state.kind = 'normal'
      continue
    }
    if (code === 0x1b) state.kind = 'escape'
    else if (code === 0x9b) state.kind = 'csi'
    else if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) state.kind = 'string'
    else output += char
  }
  return output
}

function renderPlainChunk(text, state) {
  const chunks = []
  let line = state.line
  let lineBytes = state.lineBytes
  let reset = state.reset
  let overflowed = state.overflowed
  const emit = value => { if (value) chunks.push(value) }
  const append = value => {
    line += value
    lineBytes += Buffer.byteLength(value)
    if (lineBytes >= MAX_PLAIN_LINE) {
      emit(line)
      line = ''
      lineBytes = 0
      overflowed = true
    }
  }
  for (const char of text) {
    if (char === '\r') {
      reset = true
      continue
    }
    if (char === '\n') {
      append(reset ? '\r\n' : '\n')
      emit(line)
      line = ''
      lineBytes = 0
      reset = false
      overflowed = false
      continue
    }
    if (reset) {
      line = ''
      lineBytes = 0
      overflowed = false
      reset = false
    }
    append(char)
  }
  state.line = line
  state.lineBytes = lineBytes
  state.reset = reset
  state.overflowed = overflowed
  return chunks
}

function finishPlain(state) {
  const chunks = []
  if (state.line) chunks.push(state.line)
  state.line = ''
  state.lineBytes = 0
  state.reset = false
  state.overflowed = false
  return chunks
}

function plainWithAnsiState(text, ansiState) {
  const output = []
  const state = { line: '', lineBytes: 0, reset: false, overflowed: false }
  output.push(...renderPlainChunk(stripAnsiChunk(text, ansiState), state), ...finishPlain(state))
  return output.join('')
}

export const plain = text => plainWithAnsiState(String(text), { kind: 'normal' })

export async function streamPlain(log, file) {
  const decoder = new StringDecoder('utf8')
  const ansiState = { kind: 'normal' }
  const state = { line: '', lineBytes: 0, reset: false, overflowed: false }
  for await (const chunk of file.createReadStream({ highWaterMark: 16 * 1024, autoClose: false })) {
    for (const text of renderPlainChunk(stripAnsiChunk(decoder.write(chunk), ansiState), state)) await log.writeFile(text)
  }
  for (const text of renderPlainChunk(stripAnsiChunk(decoder.end(), ansiState), state)) await log.writeFile(text)
  for (const text of finishPlain(state)) await log.writeFile(text)
}

async function writeOutput(log, { stdout, stderr, exitCode, timedOut, signal, stopped, sandbox }, fallback) {
  const files = []
  try {
    for (const stream of [stdout, stderr]) {
      if (!stream.spillPath) continue
      const file = await open(stream.spillPath, 'r').catch(() => null)
      if (!file) return await log.writeFile(fallback)
      files.push(file)
    }
    let index = 0
    for (const [label, stream] of [['[stdout]\n', stdout], ['\n[stderr]\n', stderr]]) {
      await log.writeFile(label)
      if (stream.spillPath) await streamPlain(log, files[index++])
      else await log.writeFile(plain(stream.text))
    }
    await log.writeFile(`\n[status]\n${JSON.stringify({ exitCode, timedOut, stopped, signal, sandbox })}`)
  } finally {
    await Promise.all(files.map(file => file.close()))
  }
}

async function renderRecord({ seq, type, time, data }, attachments, spills, filesDir) {
  const lines = [`=== [seq ${seq} | ${type} | ${time}] ===`]
  if (type === 'tool/call') {
    lines.push(`Tool: ${data.name}`, `Call ID: ${data.callId}`, renderArgs(data.arguments))
  } else {
    const message = data.message ?? data
    let blocks, spill
    if (type === 'tool/result') {
      lines.push(`Call ID: ${message.toolCallId}`, `Error: ${message.isError ? 'yes' : 'no'}`)
      if (data.error) lines.push(JSON.stringify(data.error))
      blocks = message.content
      spill = spills?.get(message.toolCallId)
    } else if (type === 'user/message' || type === 'assistant/message') {
      blocks = message.content.filter(block => block.type === 'image' || block.type === 'tool-call')
      if (!blocks.length) return
      lines.push(`Message ID: ${message.id}`)
    } else return
    for (const block of blocks) {
      if (block.type === 'image') lines.push(await saveImage(attachments, block.attachment, filesDir))
      else if (block.type === 'text') {
        lines.push(spill ? { spill, fallback: block.text } : block.text)
        spill = undefined
      } else if (block.type === 'tool-call') lines.push(`Tool: ${block.name}`, `Call ID: ${block.id}`, renderArgs(block.arguments))
      else lines.push(`[${block.type}] ${JSON.stringify(block)}`)
    }
  }
  return lines
}

export async function archive(session, through, attachments, spills) {
  const uid = process.getuid?.()
  const dir = join(tmpdir(), uid === undefined ? 'dsh-codex-mode-archives' : `dsh-codex-mode-archives-${uid}`)
  const hash = createHash('sha256').update(session.id).digest('hex')
  const path = join(dir, `${hash}.log`)
  const filesDir = join(dir, `${hash}-files`)
  let last = cursors.get(session)
  if (last === undefined) {
    last = session.snapshotEvents().findLast(event => event.type === 'plugin:codex-mode/archive')?.data.through ?? -1
  }
  await privateDirectory(dir, true)
  const exists = await checkFile(path)
  if (!exists) last = -1
  let log
  try {
    for (let seq = last + 1; seq <= through; seq++) {
      const event = session.eventAt(seq)
      const record = await renderRecord(event, attachments, spills, filesDir)
      if (record) {
        log ??= await open(path, 'a', 0o600)
        let text = ''
        for (const line of record) {
          if (typeof line === 'string') text += line + '\n'
          else {
            await log.writeFile(text)
            await writeOutput(log, line.spill, line.fallback)
            text = '\n'
          }
        }
        await log.writeFile(text + '\n')
        if (event.type === 'tool/result') spills?.delete(event.data.message.toolCallId)
      }
      cursors.set(session, seq)
    }
    return log ? path : undefined
  } finally { await log?.close() }
}
