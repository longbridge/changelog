/**
 * Used by the release-sync workflow after fetch + transform: looks at what changed and decides whether the PR
 * can be set to auto-merge.
 *
 *   bun run scripts/release-sync-report.ts
 *
 * Ready means every new page can go live as generated: stable versions only, published in all three locales
 * from each locale's own source, with a real title (release-sync-title.ts), and no new major-version summary
 * (those start empty and need writing).
 *
 * Writes `changed`, `ready`, `title` and `body` (a file path) to $GITHUB_OUTPUT when it is set, and prints the
 * PR body either way.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { getProduct } from '../config/products.config'
import type { Locale } from '../config/site.config'
import { REPO_ROOT } from './lib/paths'
import { parseFrontmatter } from './lib/store'

interface ReleaseFrontmatter {
  product: string
  version: string
  tag: string
  locale: Locale
  title: string
  status: string
  prerelease?: boolean
  translation?: { from: string; status: string }
}

const status = Bun.spawnSync(
  ['git', 'status', '--porcelain', '--untracked-files=all', '--', 'releases', 'app/src/content'],
  { cwd: REPO_ROOT },
)
if (status.exitCode !== 0) throw new Error(status.stderr.toString())

const changes = status.stdout
  .toString()
  .split('\n')
  .filter(Boolean)
  .map((line) => ({ code: line.slice(0, 2).trim(), file: line.slice(3) }))

const added = (prefix: string) =>
  changes.filter((c) => (c.code === '??' || c.code === 'A') && c.file.startsWith(prefix)).map((c) => c.file)

const newReleases: { file: string; data: ReleaseFrontmatter }[] = []
for (const file of added('app/src/content/releases/')) {
  const source = await fs.readFile(path.join(REPO_ROOT, file), 'utf8')
  newReleases.push({ file, data: parseFrontmatter<ReleaseFrontmatter>(source).data })
}
const newMajors = added('app/src/content/majors/')
const newSources = added('releases/')
const updatedSources = changes.filter((c) => c.code === 'M' && c.file.startsWith('releases/')).map((c) => c.file)

const problems: string[] = []
for (const { file, data } of newReleases) {
  if (data.prerelease) problems.push(`\`${file}\`: preview version. Its notes are cumulative; cut them down to what changed since the previous preview`)
  else if (data.translation) problems.push(`\`${file}\`: no ${data.locale} source, the text is ${data.translation.from} and needs translating`)
  else if (data.status !== 'published') problems.push(`\`${file}\`: still a draft, needs rewriting into public wording`)
  else if (data.title === `${getProduct(data.product)?.name[data.locale]} ${data.version}`)
    problems.push(`\`${file}\`: the title is still the placeholder, write the public title and summary`)
}
for (const file of newMajors) problems.push(`\`${file}\`: new major version, write its summary and highlights`)
if (newReleases.length === 0) {
  problems.push(
    updatedSources.length > 0
      ? 'Only fetched sources changed. Published pages are never overwritten: check whether they need the same edit'
      : 'No new pages: these versions already have pages, so only their fetched sources are added',
  )
}

const changed = changes.length > 0
const ready = newReleases.length > 0 && problems.length === 0
const products = [...new Set(newReleases.map((r) => r.data.product))]
const versions = [...new Set(newReleases.map((r) => r.data.version))]
const product = products[0] ?? process.env.PRODUCT ?? 'content'

const title =
  versions.length > 0
    ? `feat(${product}): release notes for ${versions.join(', ')}`
    : `chore(${product}): sync upstream release notes`

const list = (files: string[]) => (files.length ? files.map((f) => `- \`${f}\``).join('\n') : '- none')
const body = [
  'Opened by the release-sync workflow after the product published a new version.',
  '',
  ready
    ? '**Ready to publish.** Auto-merge is on: approving this PR merges it and deploys production. Review the Cloudflare Pages preview first. To change the wording, push to this branch before approving.'
    : '**Needs work before publishing.** Auto-merge is off:\n\n' + problems.map((p) => `- ${p}`).join('\n'),
  '',
  '### New pages',
  list(newReleases.map((r) => r.file)),
  '',
  '### New major-version summaries',
  list(newMajors),
  '',
  '### Fetched sources',
  list([...newSources, ...updatedSources]),
  '',
  'Titles and summaries are written by Claude from the notes alone; check them against the notes before approving. Screenshots and videos are not included; add them in this PR or a later one.',
].join('\n')

const bodyFile = path.join(process.env.RUNNER_TEMP ?? REPO_ROOT, 'release-sync-body.md')
await fs.writeFile(bodyFile, body, 'utf8')

if (process.env.GITHUB_OUTPUT) {
  await fs.appendFile(
    process.env.GITHUB_OUTPUT,
    `changed=${changed}\nready=${ready}\ntitle=${title}\nbody=${bodyFile}\n`,
  )
}
console.log(`changed=${changed} ready=${ready}\n${title}\n\n${body}`)
