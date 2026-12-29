/**
 * Used by the release-sync workflow after release-sync-generate and release-sync-title: looks at the version's
 * files, decides whether the PR can be set to auto-merge, and writes its title and description.
 *
 *   PRODUCT=... KIND=... VERSION=... BRANCH=... bun run scripts/release-sync-report.ts
 *
 * Ready means the version can go live as it is: a stable version, published in all three locales from each
 * locale's own source, with a real title, and a published summary for its major version.
 *
 * Writes `ready`, `title` and `body` (a file path) to $GITHUB_OUTPUT when it is set, and prints the description.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { majorOf } from '../config/products.config'
import { LOCALES } from '../config/site.config'
import { adaptCurated } from './lib/curated'
import { contentFile, majorFile, rawFile, REPO_ROOT } from './lib/paths'
import { wrapSection } from './lib/rollout'
import { parseFrontmatter } from './lib/store'
import { requireAction, requireProduct, setOutput } from './lib/sync-env'

interface PageFrontmatter {
  title: string
  status: string
  releasedAt?: string | Date
  prerelease?: boolean
  unlisted?: boolean
  translation?: { from: string }
}

const product = requireProduct()
const { kind, version } = requireAction(product)
const major = majorOf(version)
const read = async (file: string) => {
  const source = await fs.readFile(file, 'utf8').catch(() => null)
  return source === null ? null : parseFrontmatter<PageFrontmatter>(source)
}
const name = (file: string) => `\`${path.relative(REPO_ROOT, file)}\``

const problems: string[] = []
const pages: string[] = []
const majors: string[] = []
const sources: string[] = []
/** Pages whose text is not what the fetched source says, with the source lines they don't have */
const differences: string[] = []
let releasedAt = ''

for (const locale of LOCALES) {
  const file = contentFile(locale, product.id, `v${version}`)
  const page = await read(file)
  if (!page) {
    problems.push(`${name(file)}: missing`)
  } else {
    pages.push(name(file))
    const { data } = page
    if (data.releasedAt) releasedAt = new Date(data.releasedAt).toISOString().slice(0, 10)
    if ((kind === 'list' || kind === 'publish') && data.unlisted)
      problems.push(`${name(file)}: still has \`unlisted: true\`, remove it so that the site lists the page`)
    if (data.prerelease) problems.push(`${name(file)}: preview version. Its notes are cumulative; cut them down to what changed since the previous preview`)
    else if (data.translation) problems.push(`${name(file)}: no ${locale} source, the text is ${data.translation.from} and needs translating`)
    else if (data.status !== 'published') problems.push(`${name(file)}: still a draft, needs rewriting into public wording`)
    else if (data.title === `${product.name[locale]} ${version}`)
      problems.push(`${name(file)}: the title is still the placeholder, write the public title and summary`)
  }

  const rawPath = rawFile(product.id, `v${version}.${locale}`)
  const raw = kind === 'gray' ? null : await read(rawPath)
  if (raw) {
    sources.push(name(rawPath))
    const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean)
    const wanted = lines(adaptCurated(raw.body).body)
    const actual = lines(page?.body ?? '')
    if (page && !page.data.translation && wanted.join('\n') !== actual.join('\n')) {
      const missing = wanted.filter((line) => !actual.includes(line))
      const shown = missing.slice(0, 10).map((line) => `  ${line}`)
      if (missing.length > shown.length) shown.push(`  … and ${missing.length - shown.length} more`)
      differences.push(
        `- ${name(file)}` +
          (missing.length ? `; in the source but not on the page:\n\n  ~~~~text\n${shown.join('\n')}\n  ~~~~` : ''),
      )
    }
  }

  const majorPath = majorFile(locale, product.id, major)
  const summary = await read(majorPath)
  if (!summary || summary.data.status !== 'published' || summary.data.title === `${product.name[locale]} ${major}`) {
    problems.push(`${name(majorPath)}: new major version, write its title, summary and highlights and set it to published`)
  }
  const added = Bun.spawnSync(['git', 'cat-file', '-e', `origin/main:${path.relative(REPO_ROOT, majorPath)}`], {
    cwd: REPO_ROOT,
    stderr: 'ignore',
  })
  if (summary && added.exitCode !== 0) majors.push(name(majorPath))
}

const ready = kind !== 'preview' && problems.length === 0
const scope = `feat(${product.id})`
const title = {
  gray: `${scope}: release notes for ${version}, link-only during the rollout`,
  list: `${scope}: list ${version} now that the rollout is complete`,
  publish: `${scope}: release notes for ${version}`,
  preview: `${scope}: release notes for ${version}`,
  ended: '',
}[kind]

const url = (locale: string) => `https://longbridge.com/${locale}/changelog/${product.id}/v${major}/v${version}`
const intro = {
  gray: [
    `**Link-only pages for ${version}.** Rollout: in progress, only part of the users have this version. The site doesn't list it; the pages open only by link once this is merged:`,
    '',
    ...LOCALES.map((locale) => `- ${url(locale)}`),
    '',
    'When everyone has the version, the workflow lists it: in this PR if it is still open, otherwise in a new one.',
  ],
  list: [
    `**Lists ${version}, which has been link-only so far.** Rollout: complete, everyone has this version. This removes \`unlisted\` from its pages and adds the fetched sources. The pages keep their title, summary, text and release date (${releasedAt}).`,
  ],
  publish: [
    `**Release notes for ${version}.** Rollout: complete, everyone has this version. The pages are listed on the site once this is merged.`,
  ],
  preview: [`**Release notes for the preview version ${version}.**`],
  ended: [],
}[kind]

const section = (heading: string, items: string[]) => (items.length ? ['', `### ${heading}`, ...items] : [])
const bullets = (items: string[]) => items.map((item) => `- ${item}`)
const body = [
  'Opened by the release-sync workflow.',
  '',
  ...intro,
  '',
  ready
    ? '**Ready to publish.** Review the Cloudflare Pages preview, then merge this PR, or approve it if you are not its author: auto-merge is on. Merging deploys production. To change the wording, push to this branch first.'
    : '**Needs work before publishing.** Auto-merge is off:',
  ...(ready ? [] : ['', ...bullets(problems)]),
  ...section('Text that differs from the source', differences.length ? ['The pages were not changed. Check whether they need the same edit.', '', ...differences] : []),
  ...section('Pages', bullets(pages)),
  ...section('New major-version summaries', bullets(majors)),
  ...section('Fetched sources', bullets(sources)),
  '',
  'New titles and summaries are written by Claude from the notes alone; check them against the notes before merging. Screenshots and videos are not included; add them in this PR or a later one.',
  '',
  'Text outside this section is kept when the workflow updates the description.',
].join('\n')

const bodyFile = path.join(process.env.RUNNER_TEMP ?? REPO_ROOT, 'release-sync-body.md')
await fs.writeFile(bodyFile, wrapSection(kind === 'gray' ? 'gray' : 'full', body), 'utf8')
await setOutput({ ready, title, body: bodyFile })
console.log(`\n${body}`)
