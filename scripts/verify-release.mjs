import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import manifest from '../package.json' with { type: 'json' }

const exec = promisify(execFile)
const { name, version } = manifest
const filename = `kannmu-dsh-codex-mode-${version}.tgz`
const files = ['README.md', 'src/archive.js', 'config/cordis.patch.yml', 'assets/icon.svg', 'src/index.js', 'locale/en.json', 'locale/zh.json', 'package.json']
const sri = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64')

async function verifyRegistry(registry, integrity, timeout) {
  const deadline = Date.now() + timeout
  while (true) {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - Date.now())))
    let pending
    try {
      const response = await fetch(new URL('/@kannmu%2fdsh-codex-mode', registry), { signal, cache: 'no-store' })
      if (!response.ok) pending = `metadata HTTP ${response.status}`
      else {
        const metadata = await response.json()
        const entry = metadata.versions?.[version]
        if (!entry || metadata['dist-tags']?.latest !== version) pending = `waiting for latest ${version}`
        else {
          if (entry.name !== name || entry.version !== version || entry.dist?.integrity !== integrity) throw new Error('registry identity or integrity mismatch')
          const url = new URL(entry.dist.tarball)
          if (url.origin !== registry.origin || !url.pathname.endsWith(`/dsh-codex-mode-${version}.tgz`)) throw new Error('unexpected tarball URL')
          const download = await fetch(url, { signal, cache: 'no-store' })
          if (!download.ok) pending = `tarball HTTP ${download.status}`
          else {
            if (sri(Buffer.from(await download.arrayBuffer())) !== integrity) throw new Error('download integrity mismatch')
            return
          }
        }
      }
    } catch (error) {
      if (error.name !== 'TimeoutError' && !error.cause?.code?.match(/^(EAI_AGAIN|ECONN|ETIMEDOUT|UND_ERR)/)) throw error
      pending = error.message
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0 || /HTTP 4(?!04|29)/.test(pending)) throw new Error(`registry verification failed: ${pending}`)
    console.error(pending)
    await delay(Math.min(5000, remaining))
  }
}

async function verify() {
  const string = { type: 'string' }
  const { values: options } = parseArgs({ options: {
    'package-dir': string, version: string, published: { type: 'boolean' }, registry: string, 'timeout-ms': string,
  } })
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'))
  if (name !== '@kannmu/dsh-codex-mode' || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) ||
      (options.version ?? version) !== version || [lock, lock.packages['']].some(pkg => pkg.version !== version || pkg.name !== name)) {
    throw new Error('expected matching package name and stable version in manifest, lockfile and arguments')
  }
  const timeout = Number(options['timeout-ms'] ?? 300000)
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error('invalid timeout')
  const temp = await mkdtemp(join(tmpdir(), 'dsh-release-'))
  const npm = (cwd, ...args) => {
    const cli = process.env.npm_execpath ?? (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined)
    if (cli) return exec(process.execPath, [cli, ...args, '--ignore-scripts'], { cwd, timeout: 90000 })
    return exec('npm', [...args, '--ignore-scripts'], { cwd, timeout: 90000 })
  }
  try {
    const dir = options['package-dir'] ? resolve(options['package-dir']) : temp
    if (!options['package-dir']) await npm(process.cwd(), 'pack', '--pack-destination', temp)
    const archives = (await readdir(dir)).filter(file => file.endsWith('.tgz'))
    if (archives.length !== 1 || archives[0] !== filename) throw new Error(`expected exactly ${filename} in ${dir}`)
    const path = join(dir, filename)
    const integrity = sri(await readFile(path))
    const { stdout } = await exec('tar', ['-tzf', path])
    if (stdout.trimEnd().split(/\r?\n/).sort().join('\n') !== files.map(file => `package/${file}`).sort().join('\n')) throw new Error(`unexpected package contents: ${stdout}`)
    await writeFile(join(temp, 'package.json'), '{"private":true}')
    await npm(temp, 'install', path, '--offline', '--legacy-peer-deps', '--no-audit', '--no-fund', '--no-save', '--cache', join(temp, 'cache'))
    for (const file of files) {
      const installed = await readFile(join(temp, 'node_modules', name, file), 'utf8')
      const source = await readFile(file, 'utf8')
      if (installed.replaceAll('\r\n', '\n') !== source.replaceAll('\r\n', '\n')) throw new Error(`installed content differs: ${file}`)
    }
    if (options.published) await verifyRegistry(new URL(options.registry ?? manifest.publishConfig.registry), integrity, timeout)
    console.log(JSON.stringify({ name, version, integrity, installed: true, registryVerified: !!options.published }))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

verify().catch(error => {
  console.error(`release verification failed: ${error.message}`)
  process.exitCode = 1
})
