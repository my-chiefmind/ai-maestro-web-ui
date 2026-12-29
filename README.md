<p align="center"><img src="https://raw.githubusercontent.com/my-chiefmind/ai-maestro-web-ui/main/ui/public/logo.png" alt="Maestro" width="160" /></p>

# Maestro

**Maestro** (`@mychiefmind/ai-maestro-web-ui`) is one place, on your own machine, to see
and edit the boards, plans, reports and token usage of all your
[AI Maestro](https://www.npmjs.com/package/@mychiefmind/ai-maestro) projects.

![Board view of one project, dark theme](https://raw.githubusercontent.com/my-chiefmind/ai-maestro-web-ui/main/assets/board.png)

## Install and run

In any empty folder:

```sh
npx @mychiefmind/ai-maestro-web-ui
```

It sets the folder up as your Maestro Hub, installs it there once, and opens
`http://maestro.localhost:3021` in your browser.

## Run again

```sh
npm start
```

## Add a project

- Click **Add board** and pick the project folder (the one that contains `./maestro`).
- Or, inside an AI Maestro project, run the same `npx @mychiefmind/ai-maestro-web-ui` command to see just that project.

## Documentation

- [How it works](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/how-it-works.md): the architecture, the address, and custom host names
- [Tour](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/tour.md): every view, with screenshots
- [Command line](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/command-line.md): every command and flag
- [Requirements](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/requirements.md)
- [Advanced / manual setup](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/advanced-setup.md): manual dashboards, `--home`, `add`, import, safety
- [HTTP API](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/http-api.md): the mutation contract and read-only data
- [Token usage](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/token-usage.md)
- [Development](https://github.com/my-chiefmind/ai-maestro-web-ui/blob/main/docs/guide/development.md)

## License

MIT

### Local Sessions (experimental; live logs read-only)

The Sessions tab lists Claude Code and Codex sessions belonging to registered
projects and their verified Git worktrees. Enable only on a trusted, single-user
loopback instance: start the server with `MAESTRO_SESSIONS=1`. By default this
feature is disabled; no public or remote access is supported. Do not expose that
instance through a remote reverse proxy. The view uses bounded local JSONL data,
displays recent visible message excerpts and generic tool activity, and deliberately
omits hidden reasoning, raw tool inputs/results and unrelated project sessions.
Credential redaction is best effort; do not use it to share transcripts. No raw transcript
is copied into board data or the package. All local history is listed, including Codex's archived sessions
(`~/.codex/archived_sessions`; compressed `.jsonl.zst` logs need Node.js 22.15 or later).
Long sessions load page by page with **Load earlier messages**. Sessions whose worktree was
deleted are listed when it was inside the project's own folder, or when Codex recorded the
same Git repository address and only one registered project has it; any others stay hidden
because their project cannot be verified. Messages a session wrote while working in another
project are left out. A deleted repository that was nested inside a project counts as part of
that project unless it was registered or Codex recorded a different address. The top log folders may be links to another disk if you own the target and
others cannot write to it. Recent/quiet reflects file modification time,
not process liveness. Arbitrary terminal windows, command execution and PTY input
are not part of this release.

An authenticated localhost HTTPS gateway may use the additional
`MAESTRO_SESSIONS_GATEWAY_TOKEN` (64 lowercase hexadecimal characters from 32
random bytes) and `MAESTRO_SESSIONS_GATEWAY_PEER` (the one exact ingress IP)
settings. Together with `MAESTRO_SESSIONS=1`, these disable anonymous direct
access to the Sessions endpoints. The backend must still bind and receive on
loopback; only the exact `maestro.localhost` HTTPS vhost is permitted. The gateway
must independently authenticate the owner, enforce the exact ingress peer,
overwrite the forwarded headers, and inject the secret only into protected
Sessions requests. Do not put the secret in source control, browser code or
logs; do not enable this mode with an unauthenticated proxy. Network changes
fail closed until the exact ingress peer is revalidated. See the deployment
guide for setup and rollback.

#### Private Saved Sessions

Only authenticated gateway mode exposes the Saved tab. The normal read-only
local preview cannot read or write saved snapshots. Saving takes the current
bounded, sanitized visible message excerpt, never the raw transcript. The
owner can annotate the copy or an individual message and delete the copy and
its comments without changing the original session log. Identical visible
message snapshots are idempotent. Personal file paths in messages are replaced
with `[hidden path]`; comments keep paths as typed. Hiding is best effort,
including for secrets in comments: do not enter passwords or other secrets.

Copies are stored under the current user's canonical home directory,
`~/.maestro-saved-sessions`, outside project/git directories, with owner-only
directories (0700) and files (0600). Each project uses a separate directory
derived from its configured id and canonical repository root. The default is
intentionally not the project spec API: private transcripts must never become
project commits, shared specs, board exports or npm artifacts. The owner can
delete a saved snapshot in the UI; it is not a secure erase of filesystem
backups. Storage is limited to 100 copies per configured project, each with
at most 80 messages and 200 comments. Changes use an atomic private file
replacement and revision check. Concurrent writes never silently overwrite
comments; a stale revision requires the owner to review and retry. A stale
private write lock fails closed until an administrator confirms no writer is
active.

When using the authenticated gateway, extend the existing protected location
to include both read-only Sessions and Saved Sessions:

```nginx
location ~ ^/api/(sessions|saved-sessions|boards/[^/]+/(sessions|saved-sessions))(/|$) {
    # Same existing local-peer allowlist, owner auth, sanitized forwarded
    # headers, private token include, no-store and loopback backend.
}
```

No new password is needed. All saved writes additionally require exact HTTPS
same-origin Origin, Sec-Fetch-Site: same-origin, and application/json; direct
or foreign-origin access is refused by the backend even if the gateway
routing is misconfigured. Do not expose the saved storage via static routes
or add it to backups shared outside the owner's private environment.

#### Experimental managed CLI prompts (T046; disabled by default)

A separately opt-in local-owner capability can launch a new prompt-only Claude
or Codex session in a registered linked ticket worktree. Existing observed
processes and history remain read-only. This is not terminal emulation or a
permission broker: no arbitrary command channel, automatic approval or
unchecked write access. Real provider sign-in/turn smoke must pass before
activation. Private lifecycle metadata is kept outside repositories; prompt
text remains in memory, not automatically saved. See docs/managed-cli-T046.md.
