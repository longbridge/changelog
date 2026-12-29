/**
 * Writes the MDX files for one release: its page in every locale, and an empty summary for its major version
 * when there is none yet. Shared by transform (everything in releases/) and release-sync (one version).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { getProduct, majorOf } from '../../config/products.config'
import { LOCALES, type Locale } from '../../config/site.config'
import { adaptCurated } from './curated'
import { groupChanges, KIND_HEADING } from './markdown'
import { contentFile, majorFile } from './paths'
import { slugifyTag, type NormalizedRelease } from './release'
import { stringifyFrontmatter } from './store'

/** One version's source text, by locale */
export type ReleaseGroup = Map<Locale, NormalizedRelease>

/** 缺某个语言时从哪份原文翻译：同语系优先，其次默认语言 */
const FALLBACK: Record<Locale, Locale[]> = {
  'zh-CN': ['zh-HK', 'en'],
  'zh-HK': ['zh-CN', 'en'],
  en: ['zh-CN', 'zh-HK'],
}

function pickSource(
  group: ReleaseGroup,
  locale: Locale,
): { release: NormalizedRelease; from: Locale } | null {
  const own = group.get(locale)
  if (own) return { release: own, from: locale }
  for (const candidate of FALLBACK[locale]) {
    const release = group.get(candidate)
    if (release) return { release, from: candidate }
  }
  const first = [...group.entries()][0]
  return first ? { release: first[1], from: first[0] } : null
}

export interface WritePagesOptions {
  /** Overwrite pages that already exist */
  force?: boolean
  /** Mark new pages link-only (the version is still rolling out) */
  unlisted?: boolean
}

/** Writes the missing pages of one release and returns how many were written, skipped and left for translation */
export async function writePages(
  group: ReleaseGroup,
  options: WritePagesOptions = {},
): Promise<{ created: number; skipped: number; pending: number }> {
  let created = 0
  let skipped = 0
  let pending = 0

  for (const locale of LOCALES) {
    const picked = pickSource(group, locale)
    if (!picked) continue

    const { release, from } = picked
    const product = getProduct(release.productId)
    if (!product) continue

    // 只有已经是对外口径的原文才值得跨语言占位等翻译。
    // 内部口径的 Release 连原文都还没改写，翻译无从谈起——先只落源语言那一份。
    if (from !== locale && !release.curated) continue

    const file = contentFile(locale, release.productId, slugifyTag(release.tag))
    if (!options.force && (await exists(file))) {
      skipped++
      continue
    }

    const needsTranslation = from !== locale
    if (needsTranslation) pending++

    const curated = release.curated
      ? adaptCurated(release.body, { labelGroups: release.provider === 'release-api' })
      : null
    const changeGroups = curated ? [] : groupChanges(release.body)

    const emptyNotice = '{/* 原始 Release 说明为空，需要人工补充对外文案 */}'
    const fallbackBody = `${emptyNotice}\n\n## ${KIND_HEADING.other[locale]}\n\n- `

    const body = curated
      ? curated.body
      : changeGroups.length
        ? changeGroups
            .map(
              (item) =>
                `## ${KIND_HEADING[item.kind][locale]}\n\n` +
                item.items.map((text) => `- ${text}`).join('\n'),
            )
            .join('\n\n')
        : fallbackBody

    const frontmatter: Record<string, unknown> = {
      product: release.productId,
      version: release.version,
      tag: release.tag,
      locale,
      // 只放一个能认出是哪一版的占位；对外标题要写「这版给用户带来什么」，
      // 机械拼模块名拼不出那种话，交给 release-notes-mdx skill
      title: `${product.name[locale]} ${release.version}`,
      summary: curated?.summary ?? '',
      // 亮点留给人写，机械提取的模块标签放 topics
      highlights: [],
      topics: curated?.topics ?? [],
      releasedAt: release.publishedAt,
      platforms: release.platforms,
      // curated 的原文已经是对外口径，直接可发布；抓取的内部口径要人改写后才发
      status: release.curated && !needsTranslation ? 'published' : 'draft',
      // Link only while the version is rolling out; like prerelease, left out when false
      ...(options.unlisted ? { unlisted: true } : {}),
      source: {
        provider: release.provider,
        repo: release.repo,
        url: release.url,
      },
    }

    if (needsTranslation) {
      frontmatter.translation = { from, status: 'pending' }
    }
    // 默认 false，只在预发布版本上写出来，正式版的 frontmatter 不多这一行
    if (release.prerelease) frontmatter.prerelease = true

    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, stringifyFrontmatter(frontmatter, body), 'utf8')
    created++
  }

  return { created, skipped, pending }
}

/**
 * 列表页展示的是大版本，所以每个大版本都要有一份总结。内容得有人写，
 * 这里只把空壳补齐，免得新版本进来后列表里悄悄少一条。返回新建的份数。
 */
export async function writeMajorShells(productId: string, version: string): Promise<number> {
  const product = getProduct(productId)
  if (!product) return 0
  const major = majorOf(version)
  let created = 0
  for (const locale of LOCALES) {
    const file = majorFile(locale, productId, major)
    if (await exists(file)) continue
    const frontmatter = {
      product: productId,
      major,
      locale,
      title: `${product.name[locale]} ${major}`,
      summary: '',
      highlights: [],
      status: 'draft',
    }
    const body = `{/* 大版本总结：这一版整体带来了什么，小版本的细节不要复制过来 */}`
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, stringifyFrontmatter(frontmatter, body), 'utf8')
    created++
  }
  return created
}

/** Removes `unlisted: true` from a page's frontmatter; the rest of the file stays byte for byte */
export function removeUnlisted(page: string): string {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n(?=---(?:\r?\n|$))/.exec(page)?.[0]
  if (!frontmatter) return page
  return frontmatter.replace(/^unlisted:[ \t]*true[ \t]*(?:#.*)?\r?\n/m, '') + page.slice(frontmatter.length)
}

export async function exists(file: string) {
  return fs
    .access(file)
    .then(() => true)
    .catch(() => false)
}
