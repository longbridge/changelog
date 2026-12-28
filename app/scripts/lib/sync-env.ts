/** What the release-sync scripts share: the action they were started for, git and gh. */
import fs from 'node:fs/promises'
import { getProduct, type ProductConfig, type ReleaseNotesJsonSource } from '../../config/products.config'
import { REPO_ROOT } from './paths'
import { ACTION_KINDS, versionOfBranch, type ActionKind, type SyncAction } from './rollout'

/** Runs a command in the repository root and returns its output. Arguments are passed as is, without a shell */
export function run(command: string[], options: { input?: string; allow?: number[] } = {}): string {
  const result = Bun.spawnSync(command, {
    cwd: REPO_ROOT,
    stdin: options.input === undefined ? 'ignore' : Buffer.from(options.input),
  })
  if (result.exitCode !== 0 && !options.allow?.includes(result.exitCode)) {
    throw new Error(`${command.slice(0, 3).join(' ')} failed (${result.exitCode}): ${result.stderr.toString().trim()}`)
  }
  return result.stdout.toString()
}

export const git = (...args: string[]) => run(['git', ...args])

export function requireProduct(): ProductConfig {
  const product = getProduct(process.env.PRODUCT ?? '')
  if (!product) throw new Error('PRODUCT is not an ID in config/products.config.ts')
  return product
}

/** The action from the plan, passed by the workflow as environment variables and checked again here */
export function requireAction(product: ProductConfig): SyncAction {
  const { KIND = '', VERSION = '', BRANCH = '', SHA = '', PR = '' } = process.env
  if (!ACTION_KINDS.includes(KIND as ActionKind)) throw new Error('KIND is not a known action')
  if (!VERSION || versionOfBranch(product.id, BRANCH) !== VERSION) throw new Error('BRANCH and VERSION do not match')
  if (!/^([0-9a-f]{40})?$/.test(SHA)) throw new Error('SHA is not a commit')
  if (!/^\d*$/.test(PR)) throw new Error('PR is not a number')
  return { kind: KIND as ActionKind, version: VERSION, branch: BRANCH, sha: SHA, pr: PR }
}

export const stableSource = (product: ProductConfig) =>
  product.sources.find((s): s is ReleaseNotesJsonSource => s.provider === 'release-notes-json' && !s.prerelease)

export async function setOutput(values: Record<string, string | boolean>): Promise<void> {
  for (const [key, value] of Object.entries(values)) console.log(`${key}=${value}`)
  if (!process.env.GITHUB_OUTPUT) return
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value).replace(/\s+/g, ' ')}\n`)
  await fs.appendFile(process.env.GITHUB_OUTPUT, lines.join(''))
}
