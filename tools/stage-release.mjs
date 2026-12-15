import { copyFile, cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [repository, runNumber, output] = process.argv.slice(2)
if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^[1-9]\d*$/.test(runNumber ?? '') || !output) {
  throw new Error('Usage: node tools/stage-release.mjs OWNER/REPO RUN_NUMBER OUTPUT_DIR')
}

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'module.json'), 'utf8'))
const base = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(manifest.version)
if (!base) throw new Error('module.json version must be major.minor.patch')

const [, major, minor, patch] = base
const version = `${major}.${minor}.${BigInt(patch) + BigInt(runNumber)}`
const url = `https://github.com/${repository}`
const releaseManifest = {
  ...manifest,
  version,
  url,
  manifest: `${url}/releases/latest/download/module.json`,
  download: `${url}/releases/download/v${version}/module.zip`,
}

const destination = resolve(output)
await mkdir(destination, { recursive: true })
const moduleDir = join(destination, 'package')
await mkdir(moduleDir)
await Promise.all([
  ...['scripts', 'styles', 'templates', 'lang'].map(dir => cp(join(root, dir), join(moduleDir, dir), { recursive: true })),
  ...['LICENSE', 'README.md'].map(file => copyFile(join(root, file), join(moduleDir, file))),
])

const entryPoints = [
  ...(manifest.esmodules ?? []),
  ...(manifest.styles ?? []),
  ...(manifest.languages ?? []).map(language => language.path),
]
for (const path of entryPoints) {
  if (!(await stat(join(moduleDir, path))).isFile()) throw new Error(`Invalid packaged entry point: ${path}`)
}

const packagedManifest = join(moduleDir, 'module.json')
await writeFile(packagedManifest, `${JSON.stringify(releaseManifest, null, 2)}\n`)
await copyFile(packagedManifest, join(destination, 'module.json'))
console.log(version)
