/** The PR steps against a fake GitHub API on this machine */
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { GitHub, TOKEN_CREDENTIALS } from './github'
import { ENDED_MARKER, stageOf, wrapSection } from './rollout'
import { endPr, isEndedNote, listComments, publishPr, type PrComment } from './sync-pr'

let log: string[]
let autoMerge: boolean
let body: string
let comments: PrComment[]
/** Workflow runs asked for */
let started: unknown[]
/** Fails the first request whose log line starts with this */
let failAt: string

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const input = request.method === 'GET' ? null : await request.json()
    let line = `${request.method} ${url.pathname.replace('/repos/o/r/', '')}`
    if (url.pathname === '/graphql') line = input.query.includes('disablePullRequestAutoMerge') ? 'disable' : 'query'
    if (request.method === 'PATCH') line += ` ${Object.keys(input)}`
    if (line !== 'query') log.push(line)
    if (request.headers.get('authorization') !== 'Bearer secret') return new Response('no token', { status: 401 })
    if (failAt && line.startsWith(failAt)) {
      failAt = ''
      if (url.pathname === '/graphql') return Response.json({ data: null, errors: [{ message: 'not allowed' }] })
      return new Response('broken', { status: 500 })
    }
    if (line.endsWith('/dispatches')) {
      started.push(input)
      return new Response(null, { status: 204 })
    }
    if (line === 'query') {
      const autoMergeRequest = autoMerge ? { enabledAt: 'x' } : null
      return Response.json({ data: { repository: { pullRequest: { id: 'id', autoMergeRequest } } } })
    }
    if (url.pathname === '/graphql') {
      autoMerge = false
      return Response.json({ data: {} })
    }
    if (line === 'GET issues/80/comments') {
      // One comment a page
      const page = Number(url.searchParams.get('page') ?? 1)
      const next = `<${url.origin}${url.pathname}?page=${page + 1}>; rel="next"`
      return Response.json(comments.slice(page - 1, page), { headers: page < comments.length ? { link: next } : {} })
    }
    if (line === 'POST issues/80/comments') comments.push({ id: comments.length, body: input.body, user: { type: 'Bot' } })
    if (line.startsWith('PATCH issues/comments/')) comments[Number(url.pathname.split('/').at(-1))].body = input.body
    if (line === 'PATCH pulls/80 body') body = input.body
    return Response.json({ number: 80, body })
  },
})
afterAll(() => server.stop(true))
const github = new GitHub({ repo: 'o/r', token: 'secret', apiUrl: server.url.origin })

beforeEach(() => {
  log = []
  autoMerge = false
  body = `Mine\n\n${wrapSection('gray', 'old')}`
  comments = []
  started = []
  failAt = ''
})
const update = (push: boolean, number: number | null = 80, ready = true) =>
  publishPr(github, {
    number, branch: 'b', title: 't', section: wrapSection('full', 'new'), ready,
    push: push ? () => void log.push('push') : null,
  })
const writes = () => log.filter((line) => !line.startsWith('GET'))

const CHECK = 'POST actions/workflows/check.yml/dispatches'
const PREVIEW = 'POST actions/workflows/preview.yml/dispatches'

test('opens a PR and starts its checks, and a missing label does not stop it', async () => {
  failAt = 'POST issues/80/labels'
  expect(await update(true, null)).toBe(80)
  expect(writes()).toEqual(['push', 'POST pulls', 'POST issues/80/labels', CHECK, PREVIEW])
  expect(started).toEqual([{ ref: 'b' }, { ref: 'b', inputs: { pr: '80', title: 't', state: 'ready' } }])
})

test('a new PR whose checks did not start says what to run by hand', async () => {
  failAt = PREVIEW
  await expect(update(true, null)).rejects.toThrow('#80 is open, but run "check" and "preview" on b by hand')
})

test('an update turns auto-merge off before the push and leaves it off', async () => {
  autoMerge = true
  await update(true)
  expect(writes()).toEqual(['disable', 'push', 'PATCH pulls/80 title', CHECK, PREVIEW, 'PATCH pulls/80 body'])
  expect(autoMerge).toBe(false)
  expect(body).toBe(`Mine\n\n${wrapSection('full', 'new')}`)
})

test('a PR that needs work is announced as such', async () => {
  await update(false, 80, false)
  expect(started.at(-1)).toMatchObject({ inputs: { state: 'needs-work' } })
})

test('a GraphQL error stops the run before the push', async () => {
  autoMerge = true
  failAt = 'disable'
  await expect(update(true)).rejects.toThrow('not allowed')
  expect(writes()).toEqual(['disable'])
})

test('when the checks do not start the stage stays, and the next run finishes', async () => {
  failAt = CHECK
  await expect(update(true)).rejects.toThrow('500')
  expect(stageOf(body)).toBe('gray')
  await update(false)
  expect(stageOf(body)).toBe('full')
})

test('ended is noted, cleared last on resume, and can be noted again', async () => {
  const noted = async () => (await listComments(github, 80)).filter(isEndedNote).length
  autoMerge = true
  comments = [{ id: 0, body: `quoting ${ENDED_MARKER}`, user: { type: 'User' } }]
  await endPr(github, 80, '1.4.2')
  expect([autoMerge, await noted()]).toEqual([false, 1])
  await update(false)
  expect([started.length, await noted()]).toEqual([2, 0])
  expect(log.at(-3)).toBe('PATCH issues/comments/1 body')
  expect(comments[0].body).toContain(ENDED_MARKER)
  await endPr(github, 80, '1.4.2')
  expect([autoMerge, await noted()]).toEqual([false, 1])
})

test('errors do not contain the token', async () => {
  failAt = 'GET pulls/80'
  const error = await github.request('GET', 'pulls/80').catch((e: Error) => e.message)
  expect(error).toContain('500')
  expect(error).not.toContain('secret')
})

test('git gets the token from the environment, not from its arguments', () => {
  const result = Bun.spawnSync(['git', ...TOKEN_CREDENTIALS, 'credential', 'fill'], {
    env: { ...process.env, GH_TOKEN: 'secret' },
    stdin: Buffer.from('protocol=https\nhost=example.com\n\n'),
  })
  expect(result.stdout.toString()).toContain('username=x-access-token\npassword=secret\n')
  expect(TOKEN_CREDENTIALS.join(' ')).not.toContain('secret')
})
