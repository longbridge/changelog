import { expect, test } from 'bun:test'
import { removeUnlisted } from './pages'

const BODY = '\nText\n\nunlisted: true\n\n---\n\nunlisted: true\n'
const page = (lines: string[]) => `---\n${lines.join('\n')}\n---\n${BODY}`

test('removes unlisted wherever it is in the frontmatter, and nothing from the text', () => {
  const rest = ['title: "unlisted: true"', 'status: published']
  for (const at of [0, 1, 2]) {
    const lines = rest.toSpliced(at, 0, 'unlisted: true')
    expect(removeUnlisted(page(lines))).toBe(page(rest))
    expect(removeUnlisted(page(lines).replaceAll('\n', '\r\n'))).toBe(page(rest).replaceAll('\n', '\r\n'))
  }
})

test('leaves other pages as they are', () => {
  for (const same of [page(['title: x']), page(['unlisted: false']), page(['a:', '  unlisted: true']), 'unlisted: true\n']) {
    expect(removeUnlisted(same)).toBe(same)
  }
})
