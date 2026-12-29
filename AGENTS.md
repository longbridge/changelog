# AGENTS.md

This repository builds the public Longbridge changelog site (`longbridge.com/<locale>/changelog`).
Your user is usually a **product manager**: they drop a md file into `releases/` and ask you to turn it into a live page. They don't know code and shouldn't need to.

Always reply in the user's language (often Chinese). Everything committed to the repository (docs, commit messages, PR titles and descriptions, code comments) is in English, except the zh-CN / zh-HK release notes content itself.

## Repository layout

```
releases/<product>/               Source notes, one directory per product, nothing else
  <version>.md                    Handwritten by the product team (no frontmatter) ← main input
  <tag>.<locale>.md               Public source fetched by the scheduled job (frontmatter has fetchedAt)
assets/<product>/<version>/       Screenshots and recordings referenced by the pages, deployed with the site
app/                              All code; run commands here (cd app)
  src/content/releases/<locale>/<product>/<tag>.mdx   Release page section ← your output
  src/content/majors/<locale>/<product>/<major>.mdx    Major-version summary ← your output
  config/products.config.ts       Single source of truth for product IDs
  CLAUDE.md                       Code conventions; read before changing anything in app/ other than content
.claude/skills/                   Four skills with the detailed writing instructions
.github/workflows/                check (PR checks), preview* (Cloudflare Pages preview per PR, forks included), deploy (main), sync (scheduled fetch that opens a PR), release-sync (opens a release PR when a product starts or completes a rollout)
```

**md is input, mdx is output.** The md is the product manager's own words in one language; the mdx is your rewritten public copy in three locales, with components such as `<Video>` and `<Figure>`.
To change facts (add or remove items, change the version), edit the md and run again. For wording only, edit the mdx directly.

## Preview and production

| When | Result |
| --- | --- |
| A PR to `main` is opened or updated | GitHub Actions builds the site with drafts and deploys a preview to Cloudflare Pages. A bot comments the link on the PR: `https://pr-<number>.<project>.pages.dev` |
| The PR is merged into `main` | GitHub Actions deploys production, `longbridge.com/<locale>/changelog` |
| The PR is closed or merged | The preview deployments are deleted and the preview link stops working |

`<project>` is the repo variable `CLOUDFLARE_PAGES_PROJECT`, currently `longbridge-changelog`. The Cloudflare token behind the previews has an expiry date; if the `preview` job fails at "Deploy to Cloudflare Pages" with an authentication error, tell the user that a repo admin needs to set a new `CLOUDFLARE_API_TOKEN`, and use the local preview meanwhile.

One branch and one PR per release: cut `release/<product>-<version>` from `main` and open a PR to `main`. Every push updates the same preview URL.

## When the user says "publish releases/xxx/yyy.md"

Follow these steps in order. **Steps marked ⛔ are gates: stop and wait for an explicit reply from the user. Don't continue on your own.**

### 1. Read and locate

- Read the md. If the product ID isn't in `app/config/products.config.ts`, stop and ask. Don't make one up.
- If the version, release date or platforms are missing, check the same directory for a fetched source of the same version (`<tag>.<locale>.md`). If there is none, ask.
- The template uses `Product:` `Version:` `Release date:` `Platforms:` and the sections `Key message` `New` `Improved` `Fixed` `Heads-up` `Assets`. Older files may use the Chinese keys (`产品` `版本` `发布日期` `平台`, `这一版最想让用户知道的` `新增` `优化` `修复` `需要用户注意的` `素材`); treat them the same.
- Collect every item you don't understand and ask about them **all at once**, not one by one.

### 2. Compose the page

- Load the `web-release` skill (the entry point; it lists the six files to touch), then follow it to `release-page-compose` to pick a layout and write zh-CN.
- Copy rules are in `.claude/skills/release-notes-mdx/references/brand-voice.md`: no invented terms, no slogans. Titles, summaries and highlights only use wording from the source.
- Produce zh-HK and en with the same structure in all three locales.
- Assets: put the user's **local files** into the repository as described in [Assets](#assets) and reference them as `/assets/<product>/<version>/<file>`. Existing CDN links (`assets.lbkrs.com` etc.) can be used as they are. If they give Feishu links, ask them to download the files locally and treat them as local files. **No assets means a text-only page.** Never make up a path.
- Set `source` to `provider: manual`, `repo: releases/<product>/<version>.md`, `url: https://longbridge.com`.
- Every file in this step is `status: draft`.

### 3. Self-check

```bash
cd app
bun run check            # schema and types
bun run check:assets     # assets, alt text, locale parity
bun run preview:build    # build with drafts and generate the preview index
```

Fix every error until all checks pass. If you can't fix something, tell the user plainly. Don't skip it.

### 4. ⛔ Gate 1: local preview

Start `bun run dev` (it runs as a daemon; stop it with `bunx astro dev stop`) and give the user:

- The preview index: `app/dist/preview/index.html` (which versions changed, whether all three locales are present, what's missing)
- Direct links to this release, one per locale: `http://localhost:4321/<locale>/changelog/<product>/v<major>#<tag>` (e.g. `/zh-CN/changelog/longbridge-ai/v1.4#v1.4.1`)
- A short note: which layout you chose, which source wording you changed and why, and which items would be clearer with a screenshot that isn't available yet

Then **stop** and ask: "Does this look right? Once you confirm, I'll open a PR and send you the online preview." If they want changes, make them and go back to step 3.
Don't commit or push until you get an explicit "confirmed / yes / OK".

### 5. ⛔ Gate 2: PR preview

After the user confirms:

- Change `status` to `published` for the release and the major-version summary, in all three locales, then run the step 3 checks again.
  Merging the PR deploys production as is, so the PR must already contain the final state.
- From the repository root:

  ```bash
  git switch -c release/<product>-<version> origin/main
  git add app/src/content releases assets
  git commit -m "feat(<product>): release notes for <version>"
  git push -u origin HEAD
  gh pr create --base main --title "feat(<product>): release notes for <version>"
  ```

- Wait for the `check` and `preview` workflows (`gh pr checks --watch`). The preview bot comments the link on the PR. Give the user:
  - the site: `https://pr-<number>.<project>.pages.dev`
  - direct links to this release, one per locale: `https://pr-<number>.<project>.pages.dev/<locale>/changelog/<product>/v<major>#<tag>`

  Then **stop and wait for confirmation**. If they want changes, edit, re-run step 3, commit and push to the same branch; the preview URL stays the same.
- If the preview job skipped the deployment (no Cloudflare token configured), say so and fall back to the local preview. Don't treat it as passed.

### 6. ⛔ Gate 3: production

Only when the user explicitly says "go live / ship to production":

```bash
gh pr merge <number> --auto --squash --delete-branch
```

`main` requires one approving review from someone with write access, and the PR author can't approve their own PR. `--auto` merges the PR as soon as the approval arrives, and the `notify` workflow pings the approver on Slack. Tell the user it's waiting for an approval and give them the PR link. Never try to get around the review: no admin merge, no asking for the rule to be relaxed. A push after approval dismisses it, so avoid pushing once the user has said "go live".

Merging deploys production automatically. If the `production` environment requires approval, tell the user to find the approver on the Actions page. Never bypass it.
After the deploy finishes, give the production URL. The task is done.

## Automated releases

Some products publish their release notes themselves, in all three locales. For Longbridge Pro, the `release-sync` workflow follows each version's rollout (it runs when the product publishes; there is no schedule, so after a missed or failed run start it by hand: `gh workflow run release-sync.yml -f product=<product>`). Each version gets its own branch, `sync/<product>-<version>`:

| Rollout | What the workflow does | PR title |
| --- | --- | --- |
| Starts: part of the users get the version | Opens a PR with link-only pages (`unlisted: true`) | `feat(<product>): release notes for <version>, link-only during the rollout` |
| Completes, link-only pages are on `main` | Opens a PR that removes `unlisted` and adds the fetched sources. Title, summary, text and release date stay as they are | `feat(<product>): list <version> now that the rollout is complete` |
| Completes, the link-only PR is still open | Updates that PR to list the version, on top of any edits made there | `feat(<product>): release notes for <version>` |
| Completes, no pages yet | Opens a PR with listed pages | `feat(<product>): release notes for <version>` |
| Stops, or is rolled back after completing, and the PR is still open | Comments on the PR once and turns auto-merge off. Ask the user whether to close it. If the version is rolled out again, the workflow updates the PR and turns auto-merge back on | unchanged |

Claude writes the title and summary from the notes, and the summary of a new major version. When everything is ready the workflow sets the PR to auto-merge, and the `notify` workflow posts it on Slack. It goes live when someone other than the PR author approves it, or when the author merges it themselves. The author is the owner of the `CHANGELOG_BOT_TOKEN` secret. Merging is their decision to make on GitHub; never do it for them.

The PR is left without auto-merge, with what needs doing in its description, for a preview version (its notes are cumulative), a missing locale, or a title or major-version summary Claude didn't write. When the user asks you to finish such a PR, check out its branch, do what the description lists, push to the same branch, and follow the gates from step 4 as usual. The workflow never overwrites commits on the branch.

If the notes changed between the link-only page and the full rollout, the PR description lists the differences; the page itself isn't changed. A PR closed without merging isn't opened again. A version with an open PR from a hand-made `release/<product>-<version>` branch is left to that PR. An older version that is still `unlisted` is left alone: only the version everyone currently gets is listed.

## Link-only releases (staged rollout)

For Longbridge Pro the workflow above does this by itself. By hand, for other products or when the user asks:

When a version is still rolling out and the user wants a page they can share by link but that isn't shown on the site yet, add `unlisted: true` to the release frontmatter in all three locales (keep `status: published`). The page is then only reachable at `https://longbridge.com/<locale>/changelog/<product>/v<major>/<tag>`; lists, major pages, feeds and the sitemap leave it out. The desktop client's own release-notes link for that version also lands on it. This goes through the same gates and PR as any release.

When the user says the rollout is complete, remove `unlisted` in a second PR. The link shared earlier keeps working and forwards to the release's section on the major page. Tell the user that link-only is not access control: anyone with the link can read it, and the repository itself is public.

## Assets

Images and videos live in the repository and are deployed together with the site. No upload step.

1. Copy the files into `assets/<product>/<version>/`, e.g. `assets/longbridge-pro/1.1.0/watchlist-after.png`.
2. Rename them: lowercase English, digits, `-` `_` `.` only, describing the content (`watchlist-before.png`). **The filename is part of a public URL**: nothing internal, no people's names.
3. Reference them in MDX as `/assets/<product>/<version>/<file>`, e.g. `<Figure src="/assets/longbridge-pro/1.1.0/watchlist-after.png" …>`. The components add the `/changelog` prefix.
4. For images, get the size with `sips -g pixelWidth -g pixelHeight <file>` and set `<Figure width height>`. Use `<Video>` for videos.
5. Keep them small: images under 500 KB, videos under 4 MB. Check sizes before the first commit and compress oversized files yourself (commands in the `release-notes-media` skill, "Asset guidelines"); `bun run check:assets` fails on new files over these limits. Once a file is on `main` it can't be replaced.
6. **Never replace a file that is already on `main`.** Assets are cached for a year, so a changed file won't reach users. Use a new filename instead. `bun run check:assets` enforces this.

Screenshots must not contain real user data: accounts, phone numbers, real holdings and amounts must be demo data.

## Hard rules

- Don't edit fetched sources (`releases/<product>/<tag>.<locale>.md`) or files of other products or versions.
- `product` `version` `tag` `releasedAt` `source` in the frontmatter must be identical in all three locales.
- Don't invent asset paths, feature names or numbers. Don't add anything the source doesn't say.
- Gates can't be skipped or combined: even if the user says "just ship it", show the preview once and publish only after they've seen it.
- Don't push to `main` directly; everything goes through a PR.
- This is a public repository: no internal system names, internal links, people's names or unreleased features.
- If the new version doesn't show up in the preview, see the troubleshooting table in the `web-release` skill. Nine times out of ten the major-version summary is missing.
- Commit messages and PR titles follow [Conventional Commits](CONTRIBUTING.md#commit-messages) in English.

## Other tasks

| The user says | Go to |
| --- | --- |
| "There's a sync PR", "tidy up the recently fetched updates" | `release-notes-mdx` skill; input is the fetched sources in `releases/<product>/` |
| "Add screenshots / a recording / a comparison to this release" | `release-notes-media` skill |
| Change site styles, components or scripts | Read `app/CLAUDE.md` and `app/README.md` first |
