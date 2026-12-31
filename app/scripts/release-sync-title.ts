/**
 * Used by the release-sync workflow after release-sync-generate: a new page starts with the placeholder title
 * "<product name> <version>" and the first item as its summary, and a new major-version summary starts empty.
 * This asks a language model for public copy in each locale, written only from that version's own notes, and writes it into
 * the frontmatter. Anything whose title is no longer the placeholder has been edited and is left alone.
 *
 *   ONE_API_URL=https://... ONE_API_TOKEN=... PRODUCT=longbridge-pro VERSION=1.4.2 bun run scripts/release-sync-title.ts
 *
 * ONE_API_URL is the origin of an OpenAI-compatible API.
 * Without both it does nothing; the report then lists the placeholder titles as work to do. A person
 * approves and merges every PR before it goes live.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { majorOf } from '../config/products.config'
import { LOCALES, type Locale } from '../config/site.config'
import { contentFile, majorFile, REPO_ROOT } from './lib/paths'
import { parseFrontmatter } from './lib/store'
import { requireProduct } from './lib/sync-env'

const product = requireProduct()
const version = process.env.VERSION ?? ''
if (!/^\d+\.\d+\.\d+(-preview\.\d+)?$/.test(version)) throw new Error('VERSION is not a version')
const major = majorOf(version)

const { ONE_API_URL, ONE_API_TOKEN } = process.env
if (!ONE_API_URL || !ONE_API_TOKEN) {
  console.log('ONE_API_URL or ONE_API_TOKEN is not set: titles are left for a person to write')
  process.exit(0)
}

interface Page {
  file: string
  source: string
  body: string
  placeholder: boolean
}
type Pages = Record<Locale, Page>

/** The file in every locale; null when one is missing, which the report lists for a person */
async function readPages(fileOf: (locale: Locale) => string, name: string): Promise<Pages | null> {
  const pages: Partial<Pages> = {}
  for (const locale of LOCALES) {
    const file = fileOf(locale)
    const source = await fs.readFile(file, 'utf8').catch(() => null)
    if (source === null) return null
    const { data, body } = parseFrontmatter<{ title: string }>(source)
    pages[locale] = { file, source, body, placeholder: data.title === `${product.name[locale]} ${name}` }
  }
  return pages as Pages
}

const releasePages = await readPages((locale) => contentFile(locale, product.id, `v${version}`), version)
const majorPages = await readPages((locale) => majorFile(locale, product.id, major), major)
const isPlaceholder = (pages: Pages | null) => pages !== null && LOCALES.every((l) => pages[l].placeholder)
if (!releasePages || (!isPlaceholder(releasePages) && !isPlaceholder(majorPages))) {
  console.log('No placeholder titles')
  process.exit(0)
}

const voice = await fs.readFile(
  path.join(REPO_ROOT, '.claude/skills/release-notes-mdx/references/brand-voice.md'),
  'utf8',
)

const rules = `Use only facts and feature names that appear in the release notes you are given. Never add a feature, number or claim they don't contain, and keep feature names exactly as the notes write them in each language.

Title: a short phrase naming the one to three changes users will care about most, joined naturally (for example "社区、消息中心与自选股导入导出" / "Community, Message Center, and watchlist import and export"). No product name, no version number, no slogans, no trailing punctuation.
Summary: one sentence, at most about 60 Chinese characters or 25 English words, saying what users can now do. Chinese ends with "。", English with ".".`

const closing = `Write each locale from that locale's own notes. zh-HK is Traditional Chinese as used in Hong Kong.

The house style guide follows; it overrides your defaults.

${voice}`

const Copy = z.object({
  title: z.string().describe('One line: what this version gives users. Not the product name or version number'),
  summary: z.string().describe('One sentence naming the two or three biggest changes'),
})
const MajorCopy = Copy.extend({
  highlights: z.array(z.string()).describe('2 to 4 short phrases, same number and order in every locale'),
})

const notes = LOCALES.map((l) => `<notes locale="${l}">\n${releasePages[l].body.trim()}\n</notes>`).join('\n\n')

const Completion = z.object({
  choices: z
    .array(z.object({ finish_reason: z.string().nullish(), message: z.object({ content: z.string().nullish() }) }))
    .min(1),
})

/** The schema only checks the shape. Empty text would no longer be the placeholder, and pass for finished copy */
const isComplete = ({ title, summary, highlights }: { title: string; summary: string; highlights?: string[] }) =>
  [title, summary, ...(highlights ?? [])].every((text) => text.trim()) &&
  (!highlights || (highlights.length >= 2 && highlights.length <= 4))

/** Asks for copy in all three locales. Any failure leaves the placeholder, so the PR still opens and says so */
async function ask<T extends typeof Copy>(copy: T, system: string, subject: string) {
  const Answer = z.object({ 'zh-CN': copy, 'zh-HK': copy, en: copy })
  const { $schema: _, ...schema } = z.toJSONSchema(Answer)
  try {
    const response = await fetch(new URL('/v1/chat/completions', ONE_API_URL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ONE_API_TOKEN}` },
      body: JSON.stringify({
        model: 'gpt-6-luna',
        messages: [
          { role: 'system', content: `${system}\n\n${closing}` },
          { role: 'user', content: `${subject}.\n\n${notes}` },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'copy', strict: true, schema } },
      }),
      signal: AbortSignal.timeout(180_000),
    })
    if (!response.ok) {
      console.log(`${subject}: HTTP ${response.status}, left for a person`)
      return null
    }
    const [choice] = Completion.parse(await response.json()).choices
    if (choice.finish_reason === 'stop' && choice.message.content) {
      const answer = Answer.parse(JSON.parse(choice.message.content)) as Record<Locale, z.infer<T>>
      if (LOCALES.every((locale) => isComplete(answer[locale]))) return answer
    }
    console.log(`${subject}: no usable answer (${choice.finish_reason}), left for a person`)
  } catch (error) {
    // The workflow's log is public: no response text or error message in it, only the kind of error
    console.log(`${subject}: ${error instanceof Error ? error.name : 'unknown error'}, left for a person`)
  }
  return null
}

const [releaseCopy, majorCopy] = await Promise.all([
  isPlaceholder(releasePages)
    ? ask(Copy, `You write the title and summary of one release on a public product changelog.\n\n${rules}`, `Release ${product.id} ${version}`)
    : null,
  isPlaceholder(majorPages)
    ? ask(
        MajorCopy,
        `You write the summary of a new major version on a public product changelog. It is the entry shown in the product's version list, and so far the major version has the one release you are given.\n\n${rules}\nHighlights: 2 to 4 short phrases (at most 20 Chinese characters or 8 English words), each naming one change worth knowing about, most important first. No trailing punctuation.`,
        `Major version ${product.id} ${major}`,
      )
    : null,
])

const setField = (source: string, field: string, value: string) => {
  const line = new RegExp(`^${field}:.*$`, 'm')
  if (!line.test(source)) throw new Error(`no ${field} line`)
  // A function, so that a "$" in the text is not read as a replacement pattern
  return source.replace(line, () => `${field}:${value.startsWith('\n') ? '' : ' '}${value}`)
}
const yamlString = (value: string) => JSON.stringify(value.trim())

for (const locale of LOCALES) {
  if (releaseCopy) {
    const { file, source } = releasePages[locale]
    const { title, summary } = releaseCopy[locale]
    await fs.writeFile(file, setField(setField(source, 'title', yamlString(title)), 'summary', yamlString(summary)))
    console.log(`${path.relative(REPO_ROOT, file)}: ${title}`)
  }
  if (majorCopy && majorPages) {
    const { file, source, body } = majorPages[locale]
    const { title, summary, highlights } = majorCopy[locale]
    let next = setField(setField(source, 'title', yamlString(title)), 'summary', yamlString(summary))
    next = setField(next, 'highlights', `\n${highlights.map((h) => `  - ${yamlString(h)}`).join('\n')}`)
    next = setField(next, 'status', 'published')
    // The empty summary's body is only a comment telling a person what to write
    await fs.writeFile(file, `${next.slice(0, next.length - body.length).trimEnd()}\n`)
    console.log(`${path.relative(REPO_ROOT, file)}: ${title}`)
  }
}
