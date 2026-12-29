/** The few GitHub API calls release-sync needs, over fetch: the self-hosted runners may not have the gh CLI. */

export interface GitHubOptions {
  /** owner/name */
  repo: string
  /** Optional for reading a public repository */
  token?: string
  apiUrl?: string
  graphqlUrl?: string
}

export class GitHub {
  readonly repo: string
  readonly #token: string
  readonly #apiUrl: string
  readonly #graphqlUrl: string

  constructor(options: GitHubOptions) {
    this.repo = options.repo
    this.#token = options.token ?? ''
    this.#apiUrl = (options.apiUrl || 'https://api.github.com').replace(/\/$/, '')
    this.#graphqlUrl = options.graphqlUrl || `${this.#apiUrl}/graphql`
  }

  static fromEnv(): GitHub {
    const { GITHUB_REPOSITORY, GH_TOKEN, GITHUB_API_URL, GITHUB_GRAPHQL_URL } = process.env
    return new GitHub({
      repo: GITHUB_REPOSITORY || 'longbridge/changelog',
      token: GH_TOKEN,
      apiUrl: GITHUB_API_URL,
      graphqlUrl: GITHUB_GRAPHQL_URL,
    })
  }

  async #send(method: string, url: string, input?: unknown): Promise<Response> {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'release-sync',
        ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {}),
        ...(input === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500)
      throw new Error(`GitHub: ${method} ${new URL(url).pathname} failed (${response.status}): ${text}`)
    }
    return response
  }

  /** `path` is relative to the repository, e.g. `pulls/12` */
  async request<T = unknown>(method: string, path: string, input?: unknown): Promise<T> {
    const response = await this.#send(method, `${this.#apiUrl}/repos/${this.repo}/${path}`, input)
    return (await response.json()) as T
  }

  /** Every page of a list */
  async list<T>(path: string): Promise<T[]> {
    const items: T[] = []
    let url: string | undefined = `${this.#apiUrl}/repos/${this.repo}/${path}`
    while (url) {
      const response: Response = await this.#send('GET', url)
      items.push(...((await response.json()) as T[]))
      url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1]
      // The token goes with every request, so never follow a link to another server
      if (url && new URL(url).origin !== new URL(this.#apiUrl).origin) throw new Error('GitHub: unexpected next page')
    }
    return items
  }

  /** GraphQL answers 200 even when it fails; the failure is in `errors` */
  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await this.#send('POST', this.#graphqlUrl, { query, variables })
    const { data, errors } = (await response.json()) as { data?: T; errors?: { message: string }[] }
    if (errors?.length) throw new Error(`GitHub GraphQL: ${errors.map((error) => error.message).join('; ')}`)
    if (!data) throw new Error('GitHub GraphQL: no data')
    return data
  }

  /** Turns auto-merge on (squash) or off. Does nothing when it already is */
  async setAutoMerge(number: number, on: boolean): Promise<void> {
    const [owner, name] = this.repo.split('/')
    const { repository } = await this.graphql<{
      repository: { pullRequest: { id: string; autoMergeRequest: { enabledAt: string } | null } }
    }>(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { pullRequest(number: $number) { id autoMergeRequest { enabledAt } } }
      }`,
      { owner, name, number },
    )
    const { id, autoMergeRequest } = repository.pullRequest
    if (Boolean(autoMergeRequest) === on) return
    await this.graphql(
      on
        ? `mutation($id: ID!) {
            enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { clientMutationId }
          }`
        : `mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }`,
      { id },
    )
  }
}

/**
 * git options that authenticate with GH_TOKEN. The shell git starts for the helper reads the variable, so the token
 * is never in an argument, a URL or a config file. The empty first helper turns off the ones configured on the machine.
 */
export const TOKEN_CREDENTIALS = [
  '-c',
  'credential.helper=',
  '-c',
  `credential.helper=!f() { if test "$1" = get; then printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"; fi; }; f`,
]
