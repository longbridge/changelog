/**
 * Used by the release-sync workflow between transform and the report: transform leaves new releases with the
 * placeholder title "<product name> <version>" and the first item as the summary. This asks Claude for a
 * public title and summary in each locale, written only from that release's own notes, and writes them into
 * the frontmatter. Everything else in the file is left as transform wrote it.
 *
 *   ANTHROPIC_API_KEY=... bun run scripts/release-sync-title.ts
 *
 * Without ANTHROPIC_API_KEY it does nothing; the report then lists the placeholder titles and the PR is not
 * set to auto-merge. A person still approves every PR before it goes live.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import { getProduct } from '../config/products.config'
import type { Locale } from '../config/site.config'
import { REPO_ROOT } from './lib/paths'
import { parseFrontmatter } from './lib/store'

const LOCALES = ['zh-CN', 'zh-HK', 'en'] as const

interface ReleaseFrontmatter {
  product: string
  version: string
  tag: string
  locale: Locale
  title: string
}

if (!process.env.ANTHROPIC_API_KEY) {
  console.log('ANTHROPIC_API_KEY is not set: titles are left for a person to write')
  process.exit(0)
}

// New release files only: published pages that already exist are never rewritten.
const status = Bun.spawnSync(
  ['git', 'status', '--porcelain', '--untracked-files=all', '--', 'app/src/content/releases'],
  { cwd: REPO_ROOT },
)
if (status.exitCode !== 0) throw new Error(status.stderr.toString())
const newFiles = status.stdout
  .toString()
  .split('\n')
  .filter((line) => line.startsWith('?? ') || line.startsWith('A  '))
  .map((line) => path.join(REPO_ROOT, line.slice(3)))
  .filter((file) => file.endsWith('.mdx'))

interface Page {
  file: string
  source: string
  data: ReleaseFrontmatter
  body: string
}
const groups = new Map<string, Page[]>()
for (const file of newFiles) {
  const source = await fs.readFile(file, 'utf8')
  const { data, body } = parseFrontmatter<ReleaseFrontmatter>(source)
  const placeholder = `${getProduct(data.product)?.name[data.locale]} ${data.version}`
  if (data.title !== placeholder) continue
  const key = `${data.product}/${data.tag}`
  groups.set(key, [...(groups.get(key) ?? []), { file, source, data, body }])
}
if (groups.size === 0) {
  console.log('No placeholder titles')
  process.exit(0)
}

const voice = await fs.readFile(
  path.join(REPO_ROOT, '.claude/skills/release-notes-mdx/references/brand-voice.md'),
  'utf8',
)

const Copy = z.object({
  title: z.string().describe('One line: what this version gives users. Not the product name or version number'),
  summary: z.string().describe('One sentence naming the two or three biggest changes'),
})
const Result = z.object({ 'zh-CN': Copy, 'zh-HK': Copy, en: Copy })

const system = `You write the title and summary of one release on a public product changelog.

Use only facts and feature names that appear in the release notes you are given. Never add a feature, number or claim they don't contain, and keep feature names exactly as the notes write them in each language.

Title: a short phrase naming the one to three changes users will care about most, joined naturally (for example "社区、消息中心与自选股导入导出" / "Community, Message Center, and watchlist import and export"). No product name, no version number, no slogans, no trailing punctuation.
Summary: one sentence, at most about 60 Chinese characters or 25 English words, saying what users can now do. Chinese ends with "。", English with ".".

Write each locale from that locale's own notes. zh-HK is Traditional Chinese as used in Hong Kong.

The house style guide follows; it overrides your defaults.

${voice}`

const client = new Anthropic()

const yamlString = (value: string) => JSON.stringify(value)
const setField = (source: string, field: string, value: string) => {
  const line = new RegExp(`^${field}:.*$`, 'm')
  if (!line.test(source)) throw new Error(`no ${field} line`)
  return source.replace(line, `${field}: ${yamlString(value)}`)
}

for (const [key, pages] of groups) {
  const byLocale = new Map(pages.map((p) => [p.data.locale, p]))
  const missing = LOCALES.filter((l) => !byLocale.has(l))
  if (missing.length > 0) {
    console.log(`${key}: missing ${missing.join(', ')}, left for a person`)
    continue
  }

  const notes = LOCALES.map((l) => `<notes locale="${l}">\n${byLocale.get(l)!.body.trim()}\n</notes>`).join('\n\n')
  const response = await client.messages.parse({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    output_config: { effort: 'medium', format: zodOutputFormat(Result) },
    system,
    messages: [{ role: 'user', content: `Release ${key}.\n\n${notes}` }],
  })
  if (response.stop_reason !== 'end_turn' || !response.parsed_output) {
    console.log(`${key}: no usable answer (${response.stop_reason}), left for a person`)
    continue
  }

  for (const locale of LOCALES) {
    const page = byLocale.get(locale)!
    const copy = response.parsed_output[locale]
    let source = setField(page.source, 'title', copy.title.trim())
    source = setField(source, 'summary', copy.summary.trim())
    await fs.writeFile(page.file, source)
    console.log(`${path.relative(REPO_ROOT, page.file)}: ${copy.title}`)
  }
}
