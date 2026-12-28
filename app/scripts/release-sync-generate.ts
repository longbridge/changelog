/**
 * Second step of the release-sync workflow: checks out the branch of one action from the plan and writes that
 * version's files, leaving them uncommitted. Nothing that already exists is rewritten, so wording people edited
 * on an open PR stays.
 *
 *   PRODUCT=... KIND=... VERSION=... BRANCH=... SHA=... bun run scripts/release-sync-generate.ts
 *
 * It switches branches: outside CI, run it in a separate clone.
 */
import fs from 'node:fs/promises'
import { LOCALES } from '../config/site.config'
import { contentFile } from './lib/paths'
import { exists, writeMajorShells, writePages, type ReleaseGroup } from './lib/pages'
import { fetchReleases, fromReleaseNotesEntry, type ReleaseNotesJsonEntry } from './lib/provider'
import { normalize, type NormalizedRelease } from './lib/release'
import { writeRaw } from './lib/store'
import { git, requireAction, requireProduct, stableSource } from './lib/sync-env'

const product = requireProduct()
const action = requireAction(product)
const { kind, version } = action

if (git('status', '--porcelain').trim()) throw new Error('The working tree is not clean')

// Not `switch -C <branch>`: a detached checkout can't disturb a local branch of the same name
git('switch', '--quiet', '--detach', action.sha || 'origin/main')
if (action.sha) {
  try {
    git('merge', '--quiet', '--no-edit', 'origin/main')
  } catch {
    git('merge', '--abort')
    throw new Error(`${action.branch} conflicts with main: merge main into it by hand, the next run then continues`)
  }
}

/** The version as it is in the manifest published for the rollout */
async function fromManifest(): Promise<NormalizedRelease[]> {
  const source = stableSource(product)
  if (!source?.rollout) throw new Error(`${product.id} has no rollout configuration`)
  const response = await fetch(source.rollout.manifest.replace('{version}', version))
  if (!response.ok) throw new Error(`Manifest of ${version}: ${response.status}`)
  return normalize(product, source, fromReleaseNotesEntry((await response.json()) as ReleaseNotesJsonEntry, source))
}

async function fromFeeds(): Promise<NormalizedRelease[]> {
  const found: NormalizedRelease[] = []
  for (const source of product.sources) found.push(...normalize(product, source, await fetchReleases(source)))
  return found
}

const releases = (kind === 'gray' ? await fromManifest() : await fromFeeds()).filter((r) => r.version === version)
if (releases.length === 0) throw new Error(`No release notes for ${version}`)
const group: ReleaseGroup = new Map(releases.map((release) => [release.locale, release]))

// The curated source file only appears once everyone has the version, so a gray PR has none to add
if (kind !== 'gray') for (const release of releases) await writeRaw(release)

if (kind === 'list' || kind === 'publish') {
  for (const locale of LOCALES) {
    const file = contentFile(locale, product.id, `v${version}`)
    if (!(await exists(file))) continue
    const page = await fs.readFile(file, 'utf8')
    const end = page.indexOf('\n---', 3)
    await fs.writeFile(file, page.slice(0, end).replace(/^unlisted: *true *\r?\n/m, '') + page.slice(end))
  }
}

const { created } = await writePages(group, { unlisted: kind === 'gray' })
const majors = await writeMajorShells(product.id, version)
console.log(`${kind} ${version}: ${created} pages and ${majors} major summaries written`)
