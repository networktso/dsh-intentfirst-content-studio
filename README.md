# IntentFirst Content Studio

A project-based AI content studio for **DeepSeek Harness (DSH)**. Plan, write, review, and export social posts, website pages, and blog articles from one workspace — without handing your brief off to a separate chat.

![IntentFirst Content Studio overview](docs/screenshots/overview.webp)

## What it adds

IntentFirst Content Studio adds an **IntentFirst Content Studio** entry to the DSH sidebar and a full multi-page studio to the main area.

- **Project workspaces** — keep each brand or client's brief, writing style, approved memory, CTAs, author/audience voices, and accounts together.
- **Multi-platform composer** — write one brief for LinkedIn, X, Instagram, Facebook, TikTok, and Threads, then get a native draft for each selected platform.
- **Long-form editors** — generate structured website pages and blog articles with headings, sections, FAQs, SEO fields, references, and editable content blocks.
- **Research Agent** — turn a brand website and industry into sourced findings, then explicitly choose which proposals become project memory.
- **Documents and approval** — keep revisions, run editorial checks against project context, mark drafts in review or approved, and export as Markdown, HTML, or JSON.
- **Calendar and publishing** — turn ideas into a calendar, schedule approved social documents, and send them only through a channel you configure and verify.
- **Style and feedback** — capture voice samples, approved preferences, CTAs, campaigns, and reusable audience details so drafts become more specific over time.

## Install

The source is installable directly from GitHub's release tarball. There is no build step and the package declares no npm dependencies.

```sh
dsh plugin --profile web add https://github.com/networktso/dsh-intentfirst-content-studio/archive/refs/heads/main.tar.gz
```

Restart DSH if needed, confirm **IntentFirst Content Studio** under Plugins, then open it from the sidebar.

> An npm release is not published yet, so use the GitHub install command above for now.

## Compatibility

- **DSH:** verified on `0.3.0-rc.4`; `engines.dsh` is set to `^0.3.0-rc.4`.
- **Client:** DSH Web client, including the DSH Desktop app; registers the `main` and `sidebar.panellist` slots. No separate React install or bundler is required.
- **AI:** uses the DSH account's configured default model route. The screenshot uses `deepseek-account / deepseek-flash`. If no route is available, the studio reports that AI is unavailable and template/agent fallbacks remain usable.
- **Language:** English UI.
- **Optional capabilities:** web search/fetch come from DSH when configured. Publishing uses user-configured per-channel HTTPS webhooks; direct OAuth posting is not included.

## How to use it

1. Open **IntentFirst Content Studio** from the DSH sidebar.
2. Pick a project or create one, choosing a project type and adding its brief and website/industry details.
3. Use **Overview → Open Research Agent** to research the brand and add selected findings to memory.
4. Open **Composer**, choose one or more platforms or a website/blog target, write the brief, and generate drafts with AI.
5. Edit and save the drafts you keep. Use **Library** to review, approve, version, and export them.
6. Optionally plan or schedule approved social documents in **Calendar**, then publish through a configured account from **Library**.

The top-bar pills are readiness indicators: **AI ready · provider / model** reports the configured model route, and **Backup saved · HH:MM** reports the last successful Studio backup to the DSH Host.

## Permissions, storage, and external services

- Registers one client page, one sidebar entry, and Host routes under `/api/social-writer.*`, using DSH's authenticated connection channel.
- Project content is kept in the browser's local storage and synchronised to the DSH Host's Studio state backup. It is not an off-device cloud backup.
- AI generation, research, validation, and planning run through the DSH Host. Model requests go to the model provider selected in DSH; research may use the web-search/fetch services configured in DSH.
- Publishing is opt-in. The app may call an HTTPS webhook only for an account you configured and verified, and only for an approved social document.
- No analytics or telemetry is included. Credential-looking fields are excluded from Studio backups.

## Notes and current limitations

- DSH is in developer preview; changing DSH versions can require plugin updates.
- AI features depend on a configured model, quota, and connectivity. Generated facts and claims should still be reviewed before publishing.
- The installed source package is named `dsh-intentfirst-content-studio`. Internal legacy identifiers such as `social-writer` routes and stored keys are retained for data compatibility.
- npm publishing is pending; GitHub installation is supported now.
- The plugin is community software and is not affiliated with DeepSeek AI.

## License

[MIT](LICENSE) © 2026 networktso

## Listing statement

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
