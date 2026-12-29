/** bun test scripts/lib/rollout.test.ts */
import { describe, expect, test } from 'bun:test'
import {
  mergeBody,
  parseLatest,
  planSync,
  stageOf,
  wrapSection,
  type SyncBranch,
  type SyncPr,
  type SyncState,
  versionOfBranch,
  versionOfManualBranch,
} from './rollout'

const SHA = 'a'.repeat(40)
const BRANCH = 'sync/longbridge-pro-1.4.2'

/** main as it was when this was written: 1.4.1 is out, 1.3.0 is unlisted on purpose */
const state = (changes: Partial<SyncState> = {}): SyncState => ({
  product: 'longbridge-pro',
  latest: '1.4.1',
  gray: null,
  stable: ['1.4.1', '1.3.2', '1.3.1', '1.2.0'],
  previews: ['1.4.0-preview.0'],
  pages: new Map([
    ['1.4.1', 'listed'],
    ['1.4.0-preview.0', 'listed'],
    ['1.3.2', 'listed'],
    ['1.3.1', 'listed'],
    ['1.3.0', 'unlisted'],
  ]),
  branches: new Map(),
  prs: [],
  manual: new Set(),
  ...changes,
})
const withPage = (version: string, page: 'listed' | 'unlisted') => new Map([...state().pages, [version, page]] as const)
const branch = (changes: Partial<SyncBranch> = {}, name = BRANCH) =>
  new Map([[name, { sha: SHA, page: 'unlisted', hasSources: false, ...changes } as SyncBranch]])
const pr = (changes: Partial<SyncPr> = {}): SyncPr => ({ number: 80, branch: BRANCH, state: 'open', stage: 'gray', ...changes })
const full = { latest: '1.4.2', stable: ['1.4.2', ...state().stable] }

const fresh = (kind: string, version = '1.4.2', name = `sync/longbridge-pro-${version}`) => ({
  kind, version, branch: name, sha: '', pr: '',
})

describe('gray rollout', () => {
  test('new: opens a PR', () => {
    expect(planSync(state({ gray: '1.4.2' }))).toEqual([fresh('gray') as never])
  })
  test('again, with the PR open, merged or closed: nothing', () => {
    expect(planSync(state({ gray: '1.4.2', branches: branch(), prs: [pr()] }))).toEqual([])
    expect(planSync(state({ gray: '1.4.2', pages: withPage('1.4.2', 'unlisted'), prs: [pr({ state: 'merged' })] }))).toEqual([])
    expect(planSync(state({ gray: '1.4.2', prs: [pr({ state: 'closed' })] }))).toEqual([])
  })
  test('page made by hand: nothing', () => {
    expect(planSync(state({ gray: '1.4.2', pages: withPage('1.4.2', 'unlisted') }))).toEqual([])
  })
  test('branch pushed but no PR: carries on with the branch', () => {
    expect(planSync(state({ gray: '1.4.2', branches: branch() }))).toEqual([{ ...fresh('gray'), sha: SHA } as never])
  })
  test('not a plain x.y.z: nothing', () => {
    expect(planSync(state({ gray: '1.4.2-beta.1' }))).toEqual([])
  })
  test('aborted: comments once', () => {
    const aborted = { branches: branch(), prs: [pr()] }
    expect(planSync(state(aborted))).toEqual([{ kind: 'ended', version: '1.4.2', branch: BRANCH, sha: SHA, pr: '80' }])
    expect(planSync(state({ ...aborted, prs: [pr({ endedNoted: true })] }))).toEqual([])
  })
})

describe('rollout that stops and resumes', () => {
  const noted = [pr({ endedNoted: true })]
  const update = (kind: string) => [{ kind, version: '1.4.2', branch: BRANCH, sha: SHA, pr: '80' } as never]

  test('gray again: refreshes the PR until the note is gone, and a second stop is noted again', () => {
    expect(planSync(state({ gray: '1.4.2', branches: branch(), prs: noted }))).toEqual(update('gray'))
    expect(planSync(state({ gray: '1.4.2', branches: branch(), prs: [pr()] }))).toEqual([])
    expect(planSync(state({ branches: branch(), prs: [pr()] }))).toEqual(update('ended'))
  })
  test('goes straight to everyone: publishes', () => {
    expect(planSync(state({ ...full, branches: branch(), prs: noted }))).toEqual(update('publish'))
  })

  const listed = branch({ page: 'listed', hasSources: true })
  const fullPr = pr({ stage: 'full' })
  test('full release rolled back: ended, once', () => {
    expect(planSync(state({ branches: listed, prs: [fullPr] }))).toEqual(update('ended'))
    expect(planSync(state({ branches: listed, prs: [{ ...fullPr, endedNoted: true }] }))).toEqual([])
  })
  test('rolled back to a new gray rollout: the listed pages are still ended, once', () => {
    expect(planSync(state({ gray: '1.4.2', branches: listed, prs: [fullPr] }))).toEqual(update('ended'))
    expect(planSync(state({ gray: '1.4.2', branches: listed, prs: [{ ...fullPr, endedNoted: true }] }))).toEqual([])
  })
  test('full again: updates the PR until the note is gone', () => {
    const again = { ...full, branches: listed }
    expect(planSync(state({ ...again, prs: [{ ...fullPr, endedNoted: true }] }))).toEqual(update('publish'))
    expect(planSync(state({ ...again, prs: [fullPr] }))).toEqual([])
    const pages = withPage('1.4.2', 'unlisted')
    expect(planSync(state({ ...again, pages, prs: [{ ...fullPr, endedNoted: true }] }))).toEqual(update('list'))
  })
  test('listed pages of a superseded version stay as they are', () => {
    const latest = { latest: '1.4.10', stable: ['1.4.10', '1.4.2'], pages: withPage('1.4.10', 'listed') }
    expect(planSync(state({ ...latest, branches: listed, prs: [fullPr] }))).toEqual([])
  })
})

test('a version with a hand-made PR is left alone, others are not', () => {
  const manual = new Set(['1.4.2'])
  expect(planSync(state({ gray: '1.4.2', manual }))).toEqual([])
  expect(planSync(state({ ...full, manual }))).toEqual([])
  expect(planSync(state({ ...full, manual, pages: withPage('1.4.2', 'unlisted') }))).toEqual([])
  expect(planSync(state({ gray: '1.4.3', manual }))).toEqual([fresh('gray', '1.4.3') as never])
  // Its sync PR still loses auto-merge when the rollout stops
  expect(planSync(state({ manual, branches: branch(), prs: [pr()] })).map((action) => action.kind)).toEqual(['ended'])
})

test('branch names', () => {
  const manual = (name: string) => versionOfManualBranch('longbridge-pro', name)
  expect(manual('release/longbridge-pro-1.4.2')).toBe('1.4.2')
  expect(manual('release/longbridge-pro-1.4.2-listed')).toBe('1.4.2')
  expect(manual('release/longbridge-pro-1.5.0-preview.0')).toBe('1.5.0-preview.0')
  for (const other of [BRANCH, 'release/longbridge-ai-1.4.2', 'release/longbridge-pro-1.3-listed', 'x/release/longbridge-pro-1.4.2']) {
    expect(manual(other)).toBe(null)
  }
  expect(versionOfBranch('longbridge-pro', BRANCH)).toBe('1.4.2')
  expect(versionOfBranch('longbridge-pro', 'release/longbridge-pro-1.4.2')).toBe(null)
})

describe('full rollout', () => {
  test('page on main is unlisted: lists it', () => {
    const merged = { ...full, pages: withPage('1.4.2', 'unlisted') }
    expect(planSync(state({ ...merged, prs: [pr({ state: 'merged' })] }))).toEqual([fresh('list') as never])
    expect(planSync(state(merged))).toEqual([fresh('list') as never])
  })
  test('merged gray branch still there: uses a second branch', () => {
    const plan = planSync(
      state({ ...full, pages: withPage('1.4.2', 'unlisted'), branches: branch(), prs: [pr({ state: 'merged' })] }),
    )
    expect(plan).toEqual([fresh('list', '1.4.2', `${BRANCH}-listed`) as never])
  })
  test('gray PR still open: updates it, once', () => {
    const update = { kind: 'publish', version: '1.4.2', branch: BRANCH, sha: SHA, pr: '80' }
    expect(planSync(state({ ...full, branches: branch(), prs: [pr()] }))).toEqual([update as never])
    // Pushed, but the description wasn't updated
    const pushed = branch({ page: 'listed', hasSources: true })
    expect(planSync(state({ ...full, branches: pushed, prs: [pr()] }))).toEqual([update as never])
    expect(planSync(state({ ...full, branches: pushed, prs: [pr({ stage: 'full' })] }))).toEqual([])
    expect(planSync(state({ ...full, branches: pushed, prs: [pr({ stage: null })] }))).toEqual([])
  })
  test('no page: publishes it', () => {
    expect(planSync(state(full))).toEqual([fresh('publish') as never])
  })
  test('PR closed by a person: not reopened, but a closed gray PR does not count', () => {
    expect(planSync(state({ ...full, prs: [pr({ state: 'closed', stage: 'full' })] }))).toEqual([])
    expect(planSync(state({ ...full, prs: [pr({ state: 'closed', stage: 'gray' })] }))).toEqual([fresh('publish') as never])
  })
  test('waits for the release notes file, and for the rollout entry to go', () => {
    expect(planSync(state({ latest: '1.4.2' }))).toEqual([])
    expect(planSync(state({ ...full, gray: '1.4.2', pages: withPage('1.4.2', 'unlisted') }))).toEqual([])
  })
})

test('nothing new: nothing, and 1.3.0 stays unlisted', () => {
  expect(planSync(state())).toEqual([])
  expect(planSync(state({ stable: ['1.4.1', '1.3.0'] }))).toEqual([])
  expect(planSync(state(full)).some((action) => action.version === '1.3.0')).toBe(false)
})

test('preview: opens a PR once', () => {
  const previews = ['1.5.0-preview.0']
  expect(planSync(state({ previews }))).toEqual([fresh('preview', '1.5.0-preview.0') as never])
  const past = pr({ branch: 'sync/longbridge-pro-1.5.0-preview.0', stage: 'full', state: 'closed' })
  expect(planSync(state({ previews, prs: [past] }))).toEqual([])
})

test('branches of other products and workflows are ignored', () => {
  const prs = [pr({ branch: 'sync/releases' }), pr({ branch: 'sync/longbridge-ai-1.4.2' }), pr({ branch: 'sync/longbridge-pro-x' })]
  expect(planSync(state({ prs }))).toEqual([])
})

test('parseLatest', () => {
  expect(parseLatest({ version: '1.4.1' })).toEqual({ latest: '1.4.1', gray: null })
  expect(parseLatest({ version: '1.4.1', gray: { version: 'v1.4.2', target: '9.9.9' } })).toEqual({ latest: '1.4.1', gray: '1.4.2' })
  for (const bad of [null, {}, { version: '1.4.1; rm -rf /' }, { version: '1.4.1', gray: {} }]) {
    expect(() => parseLatest(bad)).toThrow()
  }
})

test('description: only the workflow section is replaced', () => {
  const body = `Note above\n\n${wrapSection('gray', 'old')}\n\nNote below`
  expect(stageOf(body)).toBe('gray')
  const next = mergeBody(body, wrapSection('full', 'costs $1'))
  expect(stageOf(next)).toBe('full')
  expect(next).toBe(`Note above\n\n${wrapSection('full', 'costs $1')}\n\nNote below`)
  expect(stageOf(null)).toBe(null)
})
