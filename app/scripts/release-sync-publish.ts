/**
 * Last step of the release-sync workflow, and the only one that changes anything on GitHub: commits the generated
 * files, pushes them on top of the version's branch, opens or updates its PR, and starts its check and preview.
 * For a rollout that stopped or was rolled back it only turns auto-merge off and comments.
 *
 *   GH_TOKEN=... PRODUCT=... KIND=... VERSION=... BRANCH=... SHA=... PR=... READY=... TITLE=... BODY=... \
 *     bun run scripts/release-sync-publish.ts
 */
import fs from 'node:fs/promises'
import { GitHub, TOKEN_CREDENTIALS } from './lib/github'
import { git, requireAction, requireProduct } from './lib/sync-env'
import { endPr, publishPr } from './lib/sync-pr'

const product = requireProduct()
const { kind, version, branch, sha, pr } = requireAction(product)
if (!process.env.GITHUB_REPOSITORY || !process.env.GH_TOKEN) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are required')
const github = GitHub.fromEnv()

if (kind === 'ended') {
  await endPr(github, Number(pr), version)
  console.log(`#${pr}: rollout ended, commented`)
  process.exit(0)
}

const { READY, TITLE = '', BODY = '' } = process.env
if (!TITLE || !BODY) throw new Error('TITLE and BODY are required')

git('add', '--', 'releases', 'app/src/content')
if (git('diff', '--cached', '--name-only').trim()) git('commit', '--quiet', '-m', TITLE)
const head = git('rev-parse', 'HEAD').trim()
if (sha) git('merge-base', '--is-ancestor', sha, head)

// The lease makes the push fail when the branch is no longer where the plan saw it (or exists after all), so
// commits pushed in the meantime are never lost; the next run starts from them. HEAD always contains the old
// commit (checked above), so this never rewrites the branch
const push = () =>
  void git(
    ...TOKEN_CREDENTIALS,
    'push', `--force-with-lease=refs/heads/${branch}:${sha}`, 'origin', `HEAD:refs/heads/${branch}`,
  )

const ready = READY === 'true'
const number = await publishPr(github, {
  number: pr ? Number(pr) : null,
  branch,
  title: TITLE,
  section: await fs.readFile(BODY, 'utf8'),
  ready,
  push: head === sha ? null : push,
})
console.log(`#${number}: ${TITLE} (${ready ? 'ready' : 'needs work'})`)
