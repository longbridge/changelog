/**
 * First step of the release-sync workflow: reads the product's published manifests, the pages on main and the
 * existing sync PRs, and prints what there is to do. Changes nothing.
 *
 *   PRODUCT=longbridge-pro bun run scripts/release-sync-plan.ts
 *
 * Writes `actions` (a JSON array, see lib/rollout.ts) to $GITHUB_OUTPUT. Needs `gh` with read access.
 */
import type { RepoSource } from '../config/products.config'
import { fetchReleases } from './lib/provider'
import { normalize } from './lib/release'
import { git, requireProduct, run, setOutput, stableSource } from './lib/sync-env'
import {
  ENDED_MARKER,
  parseLatest,
  planSync,
  stageOf,
  STABLE_VERSION,
  versionOfBranch,
  type PageState,
  type SyncBranch,
  type SyncPr,
} from './lib/rollout'

const product = requireProduct()
const repo = process.env.GITHUB_REPOSITORY ?? 'longbridge/changelog'

/** Versions a source has, newest first, after the filters in the product's config */
const versionsIn = async (source: RepoSource) => [
  ...new Set(normalize(product, source, await fetchReleases(source)).map((release) => release.version)),
]

const prerelease = (source: RepoSource) => 'prerelease' in source && source.prerelease === true
const stable: string[] = []
const previews: string[] = []
for (const source of product.sources) {
  ;(prerelease(source) ? previews : stable).push(...(await versionsIn(source)))
}

const rollout = stableSource(product)?.rollout
let latest: string | null = stable[0] ?? null
let gray: string | null = null
if (rollout) {
  const response = await fetch(rollout.latest, { cache: 'no-store' })
  if (!response.ok) throw new Error(`latest.json: ${response.status}`)
  ;({ latest, gray } = parseLatest(await response.json()))
}

// ---------- Pages on main and on the sync branches ----------

git(
  'fetch', '--quiet', '--prune', 'origin',
  '+refs/heads/main:refs/remotes/origin/main',
  '+refs/heads/sync/*:refs/remotes/origin/sync/*',
)

const PAGE = new RegExp(`^app/src/content/releases/[^/]+/${product.id}/v(.+)\\.mdx$`)
function pagesAt(ref: string): Map<string, PageState> {
  const paths = ['--', 'app/src/content/releases']
  const files = git('ls-tree', '-r', '--name-only', ref, ...paths).split('\n')
  const unlisted = new Set(
    // Exit code 1 means no match
    run(['git', 'grep', '-l', '-E', '^unlisted: *true *$', ref, ...paths], { allow: [1] })
      .split('\n')
      .map((line) => line.slice(ref.length + 1)),
  )
  const pages = new Map<string, PageState>()
  for (const file of files) {
    const version = PAGE.exec(file)?.[1]
    if (!version) continue
    if (unlisted.has(file) || !pages.has(version)) pages.set(version, unlisted.has(file) ? 'unlisted' : 'listed')
  }
  return pages
}

const pages = pagesAt('origin/main')
const branches = new Map<string, SyncBranch>()
const refs = git('for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/origin/sync/')
for (const line of refs.split('\n').filter(Boolean)) {
  const [sha, branch] = line.split(' ')
  const version = versionOfBranch(product.id, branch)
  if (!version) continue
  const sources = git('ls-tree', '--name-only', sha, '--', `releases/${product.id}/`).split('\n')
  branches.set(branch, {
    sha,
    page: pagesAt(sha).get(version) ?? null,
    hasSources: sources.some((file) => file.startsWith(`releases/${product.id}/v${version}.`)),
  })
}

// ---------- Sync PRs ----------

interface ApiPull {
  number: number
  state: 'open' | 'closed'
  merged_at: string | null
  body: string | null
  head: { ref: string; repo: { full_name: string } | null }
}
const api = <T>(path: string): T[] =>
  (JSON.parse(run(['gh', 'api', '--paginate', '--slurp', path])) as T[][]).flat()

// Open PRs, plus every past PR of the versions that could get a new one
const owner = repo.split('/')[0]
const candidates = [gray, latest, ...previews].filter((v): v is string => v !== null && pages.get(v) !== 'listed')
const pulls = new Map<number, ApiPull>()
for (const path of [
  `repos/${repo}/pulls?state=open&per_page=100`,
  ...candidates.flatMap((version) =>
    ['', '-listed'].map((suffix) => {
      const head = encodeURIComponent(`${owner}:sync/${product.id}-${version}${suffix}`)
      return `repos/${repo}/pulls?state=all&head=${head}&per_page=100`
    }),
  ),
]) {
  for (const pull of api<ApiPull>(path)) pulls.set(pull.number, pull)
}

const prs: SyncPr[] = []
for (const pull of pulls.values()) {
  // A fork can use the same branch name; only branches of this repository count
  if (pull.head.repo?.full_name !== repo) continue
  const version = versionOfBranch(product.id, pull.head.ref)
  if (!version) continue
  const pr: SyncPr = {
    number: pull.number,
    branch: pull.head.ref,
    state: pull.merged_at ? 'merged' : pull.state,
    stage: stageOf(pull.body),
  }
  if (pr.state === 'open' && STABLE_VERSION.test(version) && version !== gray && version !== latest) {
    const comments = api<{ body: string; user: { type: string } | null }>(
      `repos/${repo}/issues/${pull.number}/comments?per_page=100`,
    )
    pr.endedNoted = comments.some((c) => c.user?.type === 'Bot' && c.body.includes(ENDED_MARKER))
  }
  prs.push(pr)
}

const actions = planSync({ product: product.id, latest, gray, stable, previews, pages, branches, prs })
console.log(`latest ${latest ?? '-'}, rolling out ${gray ?? '-'}, ${prs.length} sync PRs`)
await setOutput({ actions: JSON.stringify(actions) })
