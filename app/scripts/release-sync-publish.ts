/**
 * Last step of the release-sync workflow, and the only one that changes anything on GitHub: commits the generated
 * files, pushes them on top of the version's branch, opens or updates its PR, and turns auto-merge on or off.
 * For a rollout that ended it only comments and turns auto-merge off.
 *
 *   GH_TOKEN=... PRODUCT=... KIND=... VERSION=... BRANCH=... SHA=... PR=... READY=... TITLE=... BODY=... \
 *     bun run scripts/release-sync-publish.ts
 */
import fs from 'node:fs/promises'
import { ENDED_MARKER, mergeBody } from './lib/rollout'
import { git, requireAction, requireProduct, run } from './lib/sync-env'

const product = requireProduct()
const { kind, version, branch, sha, pr } = requireAction(product)
const repo = process.env.GITHUB_REPOSITORY
if (!repo) throw new Error('GITHUB_REPOSITORY is not set')

/** Values go in as JSON on stdin, never on a command line */
const api = (method: string, path: string, input?: unknown) =>
  run(['gh', 'api', '--method', method, `repos/${repo}/${path}`, ...(input ? ['--input', '-'] : [])], {
    input: input ? JSON.stringify(input) : undefined,
  })

function setAutoMerge(number: string, on: boolean) {
  const view = JSON.parse(run(['gh', 'pr', 'view', number, '--repo', repo!, '--json', 'autoMergeRequest']))
  if (Boolean(view.autoMergeRequest) === on) return
  const flags = on ? ['--auto', '--squash', '--delete-branch'] : ['--disable-auto']
  run(['gh', 'pr', 'merge', number, '--repo', repo!, ...flags])
}

if (kind === 'ended') {
  setAutoMerge(pr, false)
  api('POST', `issues/${pr}/comments`, {
    body: `${ENDED_MARKER}\n${version} is no longer being rolled out, and it isn't the version everyone gets. Auto-merge is off so that its page doesn't go live by accident. Close this PR if the version was dropped. If its rollout resumes and reaches everyone, the workflow updates this PR.`,
  })
  console.log(`#${pr}: rollout ended, commented`)
  process.exit(0)
}

const { READY, TITLE = '', BODY = '' } = process.env
if (!TITLE || !BODY) throw new Error('TITLE and BODY are required')

git('add', '--', 'releases', 'app/src/content')
if (git('diff', '--cached', '--name-only').trim()) git('commit', '--quiet', '-m', TITLE)
const head = git('rev-parse', 'HEAD').trim()
if (sha) git('merge-base', '--is-ancestor', sha, head)

if (head !== sha) {
  // The lease makes the push fail when the branch is no longer where the plan saw it (or exists after all), so
  // commits pushed in the meantime are never lost; the next run starts from them. HEAD always contains the old
  // commit (checked above), so this never rewrites the branch
  git(
    '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    'push', `--force-with-lease=refs/heads/${branch}:${sha}`, 'origin', `HEAD:refs/heads/${branch}`,
  )
}

const section = await fs.readFile(BODY, 'utf8')
let number = pr
if (number) {
  const current = JSON.parse(api('GET', `pulls/${number}`)) as { body: string | null }
  api('PATCH', `pulls/${number}`, { title: TITLE, body: mergeBody(current.body, section) })
} else {
  const created = JSON.parse(api('POST', 'pulls', { base: 'main', head: branch, title: TITLE, body: section }))
  number = String((created as { number: number }).number)
  try {
    api('POST', `issues/${number}/labels`, { labels: ['release-sync'] })
  } catch (error) {
    console.log(`No label: ${error instanceof Error ? error.message : error}`)
  }
}
setAutoMerge(number, READY === 'true')
console.log(`#${number}: ${TITLE} (auto-merge ${READY === 'true' ? 'on' : 'off'})`)
