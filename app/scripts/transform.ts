/**
 * 把 releases/ 里的抓取结果转成 src/content/releases 下的 MDX。
 *
 *   bun run transform                        # 生成缺失的 MDX
 *   bun run transform --product longbridge-pro --force
 *
 * 两种原文走不同路径：
 *   curated（仓库文档、App Store 文案、产品的版本说明接口）——已是对外口径，只做格式适配
 *   非 curated（仓库 Release）——内部口径，清洗后按新增/优化/修复分组，等人改写
 *
 * 某个语言没有原文时，用最接近的语言生成一份并标记 translation.status = pending，
 * 页面不会因此空着，翻译由 release-notes-mdx skill 补完。
 *
 * 已存在的 MDX 默认不覆盖：那是人工 / skill 编辑过的对外稿。
 */
import type { Locale } from '../config/site.config'
import { readRaw } from './lib/store'
import type { NormalizedRelease } from './lib/release'
import { writeMajorShells, writePages } from './lib/pages'
import { parseArgs, c } from './lib/cli'

const { flags } = parseArgs()
const productFilter = typeof flags.product === 'string' ? flags.product : undefined
const force = Boolean(flags.force)

const releases = await readRaw(productFilter)
if (releases.length === 0) {
  console.error(c.yellow('releases/ 下没有抓取内容，先执行 bun run fetch'))
  process.exit(1)
}

/** 同一个版本的多语言原文归成一组 */
const groups = new Map<string, Map<Locale, NormalizedRelease>>()
for (const release of releases) {
  const key = `${release.productId} ${release.tag}`
  const group = groups.get(key) ?? new Map<Locale, NormalizedRelease>()
  // 抓取产物都带 locale，这里只是兜底；用原文语言而不是站点默认语言
  group.set(release.locale ?? 'zh-CN', release)
  groups.set(key, group)
}

let created = 0
let skipped = 0
let pending = 0
let majorsCreated = 0

for (const group of groups.values()) {
  const result = await writePages(group, { force })
  created += result.created
  skipped += result.skipped
  pending += result.pending
  for (const release of group.values()) {
    majorsCreated += await writeMajorShells(release.productId, release.version)
  }
}

console.log(
  `${c.bold('转换完成')} ${c.dim('→ src/content/releases')}  ` +
    `${c.green(`生成 ${created}`)} · ${c.dim(`跳过已有 ${skipped}`)}` +
    (pending ? ` · ${c.yellow(`待翻译 ${pending}`)}` : '') +
    (majorsCreated ? ` · ${c.yellow(`新建大版本空壳 ${majorsCreated}`)}` : ''),
)
if (pending > 0) {
  console.log(c.dim('待翻译的条目已用最接近的语言占位，执行 release-notes-mdx skill 补完翻译'))
}
