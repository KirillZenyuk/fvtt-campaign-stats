import { copyFile, cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [repository, output] = process.argv.slice(2)
if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !output) {
  throw new Error('Usage: node tools/stage-release.mjs OWNER/REPO OUTPUT_DIR')
}

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'module.json'), 'utf8'))
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('package.json version must be major.minor.patch')
}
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
