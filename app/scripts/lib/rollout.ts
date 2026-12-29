/**
 * Decides what the release-sync workflow does for a product, from the published manifests, the pages on main and
 * the sync PRs that already exist. Pure: no network, no git, no files. See rollout.test.ts for the cases.
 *
 * A stable version goes through up to two stages:
 *   gray  only part of the users get it → a PR with link-only pages (`unlisted: true`)
 *   full  everyone gets it              → a PR that lists it; the gray PR is reused when it is still open
 */

export const STABLE_VERSION = /^\d+\.\d+\.\d+$/
export const PREVIEW_VERSION = /^\d+\.\d+\.\d+-preview\.\d+$/

export type PageState = 'listed' | 'unlisted'

/**
 * gray     link-only pages
 * publish  listed pages; also turns a gray PR that is still open into this
 * list     remove `unlisted` from pages that are on main
 * preview  pages for a preview-channel version, never merged automatically
 * ended    the rollout behind an open PR stopped, or was rolled back after it completed: comment and turn
 *          auto-merge off. When it resumes, gray, publish or list runs again for that PR
 */
export const ACTION_KINDS = ['gray', 'publish', 'list', 'preview', 'ended'] as const
export type ActionKind = (typeof ACTION_KINDS)[number]

export interface SyncAction {
  kind: ActionKind
  version: string
  branch: string
  /** Commit the branch is at now; empty when the branch doesn't exist and starts from main */
  sha: string
  /** Open PR to update; empty when one has to be opened */
  pr: string
}

export interface SyncPr {
  number: number
  branch: string
  state: 'open' | 'closed' | 'merged'
  /** What the PR was last generated for, from the marker in its description; null when the marker is gone */
  stage: 'gray' | 'full' | null
  /** The "rollout ended" comment is there, and the PR hasn't been updated since */
  endedNoted?: boolean
}

export interface SyncBranch {
  sha: string
  /** The version's page on that branch */
  page: PageState | null
  /** The version's fetched sources are on that branch */
  hasSources: boolean
}

export interface SyncState {
  product: string
  /** The version everyone gets */
  latest: string | null
  /** The version being rolled out */
  gray: string | null
  /** Versions in the stable release notes file */
  stable: string[]
  /** Versions in the preview channel's release notes file */
  previews: string[]
  /** Pages on main, by version */
  pages: Map<string, PageState>
  /** Existing sync branches, by name */
  branches: Map<string, SyncBranch>
  prs: SyncPr[]
  /** Versions somebody has an open PR of their own for (see versionOfManualBranch): left to them */
  manual: Set<string>
}

export interface Rollout {
  latest: string
  gray: string | null
}

/**
 * Reads a product's latest.json. Throws when it doesn't look right: a broken file must never be taken for
 * "no rollout in progress", which would report a rollout as ended.
 */
export function parseLatest(payload: unknown): Rollout {
  const { version, gray } = (payload ?? {}) as { version?: unknown; gray?: { version?: unknown } | null }
  const clean = (value: unknown, field: string) => {
    const text = typeof value === 'string' ? value.trim().replace(/^v/i, '') : ''
    if (!/^\d+\.\d+\.\d+(?:-[a-z]+(?:\.\d+)?)?$/.test(text)) throw new Error(`latest.json: unexpected ${field}`)
    return text
  }
  return { latest: clean(version, 'version'), gray: gray ? clean(gray.version, 'gray.version') : null }
}

const branchName = (product: string, version: string) => `sync/${product}-${version}`
/** Used when the first branch is taken by a PR that is already closed or merged, so it is never rewritten */
const secondBranchName = (product: string, version: string) => `${branchName(product, version)}-listed`

/** The version a sync branch is for; null for any other branch */
export const versionOfBranch = (product: string, branch: string) => versionAfter(`sync/${product}-`, branch)

/** The version a hand-made release branch is for: `release/<product>-<version>`, or with `-listed` after it */
export const versionOfManualBranch = (product: string, branch: string) =>
  versionAfter(`release/${product}-`, branch)

function versionAfter(prefix: string, branch: string): string | null {
  if (!branch.startsWith(prefix)) return null
  const version = branch.slice(prefix.length).replace(/-listed$/, '')
  return STABLE_VERSION.test(version) || PREVIEW_VERSION.test(version) ? version : null
}

export function planSync(state: SyncState): SyncAction[] {
  const { product, latest, gray, pages, branches } = state
  const actions: SyncAction[] = []
  const prsOf = (version: string) =>
    state.prs.filter((pr) => versionOfBranch(product, pr.branch) === version)

  const add = (kind: ActionKind, version: string) => {
    const past = prsOf(version)
    const names = [branchName(product, version), secondBranchName(product, version)]
    // A branch without any PR is left over from a run that failed between push and opening the PR: carry on with it
    const branch = names.find((name) => !branches.has(name) || !past.some((pr) => pr.branch === name))
    if (!branch) return
    actions.push({ kind, version, branch, sha: branches.get(branch)?.sha ?? '', pr: '' })
  }

  /** New pages: only when nobody has made or turned down any for this version */
  const addNew = (kind: 'gray' | 'preview', version: string) => {
    if (!pages.has(version) && prsOf(version).length === 0) add(kind, version)
  }

  /** Continues on the branch of an open PR */
  const update = (kind: ActionKind, version: string, pr: SyncPr, branch: SyncBranch) =>
    actions.push({ kind, version, branch: pr.branch, sha: branch.sha, pr: String(pr.number) })

  if (gray && STABLE_VERSION.test(gray)) {
    addNew('gray', gray)
    // The rollout had stopped and is on again
    const stopped = prsOf(gray).find((pr) => pr.state === 'open' && pr.endedNoted)
    const branch = stopped && branches.get(stopped.branch)
    if (stopped && branch?.page === 'unlisted' && gray !== latest) update('gray', gray, stopped, branch)
  }

  // Only the current version: an older unlisted page is unlisted on purpose
  if (latest && STABLE_VERSION.test(latest) && latest !== gray && state.stable.includes(latest)) {
    const page = pages.get(latest)
    const past = prsOf(latest)
    const open = past.find((pr) => pr.state === 'open')
    if (page === 'listed') {
      // Done
    } else if (open) {
      const branch = branches.get(open.branch)
      // The stage is for a run that updated the branch and then failed before it updated the description,
      // the note for a version that was rolled back and is out again
      if (branch && (!branch.hasSources || open.stage === 'gray' || open.endedNoted)) {
        update(page ? 'list' : 'publish', latest, open, branch)
      }
    } else {
      // Turning down the link-only page says nothing about the full release, so that still gets its PR
      const settled = past.some((pr) => (pr.state === 'merged' ? pr.stage === 'full' : pr.stage !== 'gray'))
      if (!settled) add(page ? 'list' : 'publish', latest)
    }
  }

  for (const version of state.previews) if (PREVIEW_VERSION.test(version)) addNew('preview', version)

  if (latest) {
    for (const pr of state.prs) {
      const version = versionOfBranch(product, pr.branch)
      if (pr.state !== 'open' || pr.endedNoted || !version || !STABLE_VERSION.test(version)) continue
      const branch = branches.get(pr.branch)
      if (!branch || version === latest) continue
      // Listed pages are for a version everyone has. Newer than that means it was rolled back, even if it is being
      // rolled out again; older means it was superseded, and its page can still go live
      const ended = branch.page === 'listed' ? Bun.semver.order(version, latest) > 0 : version !== gray
      if (branch.page && ended) update('ended', version, pr, branch)
    }
  }

  // Turning auto-merge off is always safe, so a hand-made PR doesn't hold that back
  return actions.filter((action) => action.kind === 'ended' || !state.manual.has(action.version))
}

// ---------- The part of a PR description the workflow owns ----------

const SECTION = /<!-- release-sync:start stage=(gray|full) -->[\s\S]*?<!-- release-sync:end -->/

export const ENDED_MARKER = '<!-- release-sync:rollout-ended -->'
export const RESUMED_MARKER = '<!-- release-sync:rollout-resumed -->'

export const stageOf = (body: string | null): SyncPr['stage'] =>
  (SECTION.exec(body ?? '')?.[1] as 'gray' | 'full' | undefined) ?? null

export const wrapSection = (stage: 'gray' | 'full', text: string): string =>
  `<!-- release-sync:start stage=${stage} -->\n${text}\n<!-- release-sync:end -->`

/** Replaces the workflow's section and keeps whatever people wrote around it */
export function mergeBody(current: string | null, section: string): string {
  const body = current ?? ''
  if (SECTION.test(body)) return body.replace(SECTION, () => section)
  return body.trim() ? `${section}\n\n${body}` : section
}
