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
