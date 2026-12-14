import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import manifest from '../package.json' with { type: 'json' }

const exec = promisify(execFile)
test('published verification waits for propagation and rejects corrupted downloads', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'release test '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pack = ['pack', '--ignore-scripts', '--pack-destination', dir]
  const cli = process.env.npm_execpath ?? (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined)
  if (cli) await exec(process.execPath, [cli, ...pack])
  else await exec('npm', pack)
  const { name, version } = manifest
  const file = `kannmu-dsh-codex-mode-${version}.tgz`
  const registryFile = `dsh-codex-mode-${version}.tgz`
  const bytes = await readFile(join(dir, file))
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  let requests = 0, corrupt = false
  const server = createServer((req, res) => {
    if (req.url === '/' + registryFile) return res.end(corrupt ? 'broken' : bytes)
    const dist = { integrity, tarball: `${registry}/${registryFile}` }
    res.end(JSON.stringify(++requests === 1 ? {} : { 'dist-tags': { latest: version }, versions: { [version]: { name, version, dist } } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const registry = `http://127.0.0.1:${server.address().port}`
  const verify = () => exec(process.execPath, ['scripts/verify-release.mjs', '--package-dir', dir, '--published', '--registry', registry, '--timeout-ms', '15000'])
  const result = await verify()
  assert.deepEqual(JSON.parse(result.stdout), { name, version, integrity, installed: true, registryVerified: true })
  assert.equal(requests, 2)
  corrupt = true
  await assert.rejects(verify(), { code: 1, stderr: /download integrity mismatch/ })
})
