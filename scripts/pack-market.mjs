import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Stage the standard lib/ package with independently rebuildable source.
const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const stage = resolve(root, 'artifacts/market', `${manifest.name}-${manifest.version}`)
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' })
const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }))
assert.ok(pack.files.some(({ path }) => path === 'lib/index.js'), 'Missing lib/ build output')
assert.ok(!pack.files.some(({ path }) => path.startsWith('dist/')), 'Unexpected legacy dist/ output')
await rm(stage, { recursive: true, force: true })
await mkdir(stage, { recursive: true })
for (const { path } of pack.files) {
  if (path === 'package.json') continue
  const target = resolve(stage, path)
  await mkdir(resolve(target, '..'), { recursive: true })
  await cp(resolve(root, path), target)
}
await writeFile(resolve(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
for (const path of ['src', 'scripts', 'package-lock.json', 'tsconfig.json', 'tsconfig.client.json']) {
  await cp(resolve(root, path), resolve(stage, path), { recursive: true, filter: source => !source.includes('__pycache__') })
}
for (const { path } of pack.files.filter(({ path }) => path.startsWith('lib/'))) {
  assert.deepEqual(await readFile(resolve(stage, path)), await readFile(resolve(root, path)), `${path} changed during staging`)
}
const [artifact] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json'], { cwd: stage, encoding: 'utf8' }))
assert.ok(artifact.files.some(({ path }) => path === manifest.main))
assert.ok(!(await readdir(stage)).includes('node_modules'))
console.log(JSON.stringify({ directory: stage, package: resolve(stage, artifact.filename), files: artifact.files.length }))
