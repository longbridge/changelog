/** The PR steps against a fake GitHub API on this machine */
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { GitHub, TOKEN_CREDENTIALS } from './github'
import { ENDED_MARKER, stageOf, wrapSection } from './rollout'
import { endPr, isEndedNote, listComments, publishPr, type PrComment } from './sync-pr'

let log: string[]
let autoMerge: boolean
let body: string
let comments: PrComment[]
/** Fails the first request whose log line starts with this */
let failAt: string

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const input = request.method === 'GET' ? null : await request.json()
    let line = `${request.method} ${url.pathname.replace('/repos/o/r/', '')}`
    if (url.pathname === '/graphql') line = /(enable|disable)PullRequestAutoMerge/.exec(input.query)?.[1] ?? 'query'
    if (request.method === 'PATCH') line += ` ${Object.keys(input)}`
    if (line !== 'query') log.push(line)
    if (request.headers.get('authorization') !== 'Bearer secret') return new Response('no token', { status: 401 })
    if (failAt && line.startsWith(failAt)) {
      failAt = ''
      if (url.pathname === '/graphql') return Response.json({ data: null, errors: [{ message: 'not allowed' }] })
      return new Response('broken', { status: 500 })
    }
    if (line === 'query') {
      const autoMergeRequest = autoMerge ? { enabledAt: 'x' } : null
      return Response.json({ data: { repository: { pullRequest: { id: 'id', autoMergeRequest } } } })
    }
    if (url.pathname === '/graphql') {
      autoMerge = line === 'enable'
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
  failAt = ''
})
const update = (push: boolean, number: number | null = 80, ready = true) =>
  publishPr(github, {
    number, branch: 'b', title: 't', section: wrapSection('full', 'new'), ready,
    push: push ? () => void log.push('push') : null,
  })
const writes = () => log.filter((line) => !line.startsWith('GET'))

test('opens a PR, and a missing label does not stop it', async () => {
  failAt = 'POST issues/80/labels'
  expect(await update(true, null)).toBe(80)
  expect(writes()).toEqual(['push', 'POST pulls', 'POST issues/80/labels', 'enable'])
})

test('a push while auto-merge is on turns it off and on again', async () => {
  autoMerge = true
  await update(true)
  expect(writes()).toEqual(['disable', 'push', 'PATCH pulls/80 title', 'enable', 'PATCH pulls/80 body'])
  expect(body).toBe(`Mine\n\n${wrapSection('full', 'new')}`)
})

test('auto-merge stays as it is without a push, and goes off when not ready', async () => {
  autoMerge = true
  await update(false)
  expect(writes()).toEqual(['PATCH pulls/80 title', 'PATCH pulls/80 body'])
  await update(false, 80, false)
  expect(autoMerge).toBe(false)
})

test('a GraphQL error fails the run before the stage changes, and the next run finishes', async () => {
  autoMerge = true
  failAt = 'enable'
  await expect(update(true)).rejects.toThrow('not allowed')
  expect(stageOf(body)).toBe('gray')
  await update(false)
  expect([autoMerge, stageOf(body)]).toEqual([true, 'full'])
})

test('ended is noted, cleared last on resume, and can be noted again', async () => {
  const noted = async () => (await listComments(github, 80)).filter(isEndedNote).length
  autoMerge = true
  comments = [{ id: 0, body: `quoting ${ENDED_MARKER}`, user: { type: 'User' } }]
  await endPr(github, 80, '1.4.2')
  expect([autoMerge, await noted()]).toEqual([false, 1])
  await update(false)
  expect([autoMerge, await noted()]).toEqual([true, 0])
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
