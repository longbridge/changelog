/**
 * What release-sync does to a version's PR. The order of the steps matters: the plan repeats an action until the
 * stage in the description and the "rollout ended" marker say it is done, so those are written last and a run that
 * fails halfway is finished by the next one.
 */
import type { GitHub } from './github'
import { ENDED_MARKER, mergeBody, RESUMED_MARKER } from './rollout'

export interface PrComment {
  id: number
  body: string
  user: { type: string } | null
}

export const isEndedNote = (comment: PrComment) =>
  comment.user?.type === 'Bot' && comment.body.includes(ENDED_MARKER)

export const listComments = (github: GitHub, number: number) =>
  github.list<PrComment>(`issues/${number}/comments?per_page=100`)

/** Turns auto-merge off and says why, once: the plan doesn't ask again while the comment has its marker */
export async function endPr(github: GitHub, number: number, version: string): Promise<void> {
  await github.setAutoMerge(number, false)
  await github.request('POST', `issues/${number}/comments`, {
    body: `${ENDED_MARKER}\nThe rollout of ${version} stopped or was rolled back, so this PR no longer matches who has the version. Auto-merge is off so that its page doesn't go live by accident. Close this PR if the version was dropped. If the rollout resumes, the workflow updates this PR and turns auto-merge back on when it is ready.`,
  })
}

export interface PrUpdate {
  /** The PR to update; null opens one */
  number: number | null
  branch: string
  title: string
  /** The workflow's section of the description */
  section: string
  ready: boolean
  /** Pushes the new commits; null when there are none */
  push: (() => void) | null
}

/** Pushes the branch and opens or updates its PR. Returns the PR's number */
export async function publishPr(github: GitHub, update: PrUpdate): Promise<number> {
  const { branch, title, section, ready, push } = update

  if (update.number === null) {
    push?.()
    const { number } = await github.request<{ number: number }>('POST', 'pulls', {
      base: 'main',
      head: branch,
      title,
      body: section,
    })
    try {
      await github.request('POST', `issues/${number}/labels`, { labels: ['release-sync'] })
    } catch (error) {
      console.log(`No label: ${error instanceof Error ? error.message : error}`)
    }
    await github.setAutoMerge(number, ready)
    return number
  }

  const { number } = update
  if (push) {
    // A push dismisses the approval, and the notify workflow only asks for a new one when auto-merge is turned on.
    // Off before the push, so that a run that fails after it still turns it on next time
    await github.setAutoMerge(number, false)
    push()
  }
  // The title goes first because the notification shows it
  await github.request('PATCH', `pulls/${number}`, { title })
  await github.setAutoMerge(number, ready)
  const { body } = await github.request<{ body: string | null }>('GET', `pulls/${number}`)
  await github.request('PATCH', `pulls/${number}`, { body: mergeBody(body, section) })

  // Without the marker, a rollout that stops again gets a new comment
  for (const comment of (await listComments(github, number)).filter(isEndedNote)) {
    await github.request('PATCH', `issues/comments/${comment.id}`, {
      body: comment.body.replace(ENDED_MARKER, `${RESUMED_MARKER}\n**Outdated: the rollout has resumed.**\n`),
    })
  }
  return number
}
