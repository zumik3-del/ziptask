import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf-8')) as {
  version: string
}
const version = pkg.version

const proc = Bun.spawn(
  [
    process.execPath,
    'build',
    'src/index.ts',
    '--compile',
    '--minify',
    '--sourcemap',
    '--outfile',
    'dist/ziptask'
  ],
  { cwd: resolve(import.meta.dir, '..') }
)

const status = await proc.exited
if (status !== 0) process.exit(status)
console.log(`Built dist/ziptask v${version}`)
