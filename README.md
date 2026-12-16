# Codex Mode for DeepSeek Harness

`dsh-codex-mode` is a single-threaded DSH preset with four tools. Runtime context is disabled and the persona prefix stays unchanged across folds.

## Install

Install `@kannmu/dsh-codex-mode` from `https://registry.npmjs.org/`, then choose **Codex Mode** in a new DSH session. The bundle requires DSH 0.2.2-rc.5 or newer.

## Tools and compatibility

- `pwsh` on Windows and `bash` on macOS/Linux run `command` synchronously in the host working directory with closed stdin. Windows uses PowerShell 7 with `-NoProfile` and `-NonInteractive`, UTF-8 output, quiet progress, and wide formatting defaults. Optional `timeout_ms` is an integer from 1 to 14400000 milliseconds, defaulting to 120000. Other fields are ignored, including `workdir` and `yield_time_ms`. There are no background sessions or `write_stdin` calls.
- `request_user_input` accepts a `questions` array. Each question has `id`, `header`, `question` and optional `options` with `label` and `description`. The native DSH UI waits for answers and returns `answers` with `id`, `selected` and optional `custom`. Results move into the archive on the next user turn.
- `read_image` is the native DSH image tool. It accepts `file_path`; DSH handles downscaling and opens the image location in the client.
- `apply_patch` is a standard function tool on both Responses and Chat Completions. DSH `tool-fs` accepts patch text in the `input` field and handles file creation, updates, moves and deletion. Providers only need to support function calling.
- Tested against DSH 0.2.2-rc.5 with local Responses and Chat Completions endpoints.

## Behavior

- Windows PowerShell starts with closed stdin and synchronizes the current, persisted Machine, and User `Path` values at process launch. Existing entries retain priority, environment variables are expanded, and strict sandbox failures degrade silently.
- Standard output and standard error are budgeted independently. Each stream over 20 KiB spills to disk and returns a cleaned 6 KiB head and 14 KiB tail preview, with ANSI sequences and isolated carriage-return progress updates removed before the preview is cut, plus the spill path. Above 128 MiB per stream, or if spilling fails, DSH discards the spill file and retains only the bounded tail.
- During folding, Codex Mode streams readable spills into the log as separate `[stdout]`, `[stderr]`, and `[status]` sections, without interpreting markers in command output. If the spill has expired or the session was restarted before folding, the journaled preview is used instead.
- Context pressure uses a pure input estimate, caps reserved output at 16,384 tokens, and folds at 85% of the remaining window. Ordinary pressure keeps the latest complete tool step. A new user message archives old tool steps. A text-only follow-up continues the request series when there is nothing to fold and both the working directory and workspace instructions are unchanged. Context or image overflow retries with one step, then zero steps, with at most two retries per agent step.
- More than 20 inline images or 16 MiB of inline image bytes triggers folding. Archived images are content-addressed under a private `<sessionHash>-files` directory and the log records a local path that `read_image` can reopen. User images are replaced in retained history by an explanatory text block.
- The current working directory is provided as one objective `Working directory: <cwd>` context message. It is added on the first visible request and refreshed on directory changes and folds (including overflow retries), with older directory messages projected away.
- Archives are private, plain-text append-only logs under the system temporary directory. Windows sets inheritable permissions on the archive root for the current user, SYSTEM, and Administrators. Each fold keeps only the latest archive location in context.
- The session's persisted archive record supplies the cursor. If the log disappears, the next archive write rebuilds it from available session events and attachments, not from previously expanded spill files. Log appends and session cursor updates are not atomic: a forced shutdown between them can leave a partial or repeated record.

## Repository layout

- `src/` contains the preset and archive implementation. `config/cordis.patch.yml` defines the DSH bundle.
- `assets/` and `locale/` contain the icon and translations. The public package exports remain `./icon` and `./locale/*.json`.
- `test/` contains the native integration and release tests. `scripts/verify-release.mjs` checks the packed artifact; see [publishing instructions](https://github.com/Kannmu/dsh-codex-mode/blob/main/.github/PUBLISHING.md).

## Tests

Run `npm ci --ignore-scripts` and `npm test` with Node.js 24. The suite mounts the DSH agent loop and native shell tools, checks the generated schemas and stable prompt, and exercises tool execution, archive replay, spill previews, image handling, and workspace instruction refresh.
