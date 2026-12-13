# Codex Mode for DeepSeek Harness

`dsh-codex-mode` is a minimal DSH preset exposing four native tools: `shell_command`, `apply_patch`, `view_image`, and `ask_user_question`. Runtime context is disabled in the persona; the stable prefix stays unchanged across folds.

## Install

Install `@kannmu/dsh-codex-mode` from `https://registry.npmjs.org/`, then choose **Codex Mode** in a new DSH session. The bundle requires DSH 0.2.2-rc.5 or newer.

## Tools and compatibility

- `ask_user_question` uses the native DSH question UI and waits for the answer. Answers are tool results and move into the temporary archive on the next user turn.
- `view_image` uses the native DSH `read_image` schema and executor.
- `apply_patch` requires a Responses model with native patch support. Select `openai-responses` for all four tools. The adapter forwards create, update and delete operations to DSH `tool-fs` and replays paired `apply_patch_call` and `apply_patch_call_output` items. Ordinary Chat Completions patch inputs are rejected.
- Tested against DSH 0.2.2-rc.5 with a local Responses endpoint. The bridge uses the internal pi-ai adapter `streamWithSnapshot` method to pass per-request callbacks. Changes to DSH internals can affect compatibility.

## Behavior

- `shell_command` runs PowerShell 7 on Windows and Bash on macOS/Linux. It exposes only `command` and optional integer `timeout_s`. The default is 120 seconds and the maximum is four hours. `timeout_s` is converted to the native deadline internally; obsolete model-side fields are discarded.
- Windows PowerShell starts with closed stdin and synchronizes the current, persisted Machine, and User `Path` values at process launch. Existing entries retain priority, environment variables are expanded, and strict sandbox failures degrade silently.
- Standard output and standard error are budgeted independently. Each stream over 20 KiB spills to disk and returns a 6 KiB head and 14 KiB tail preview (aligned to UTF-8 boundaries) plus the spill path. Above 128 MiB per stream, or if spilling fails, DSH discards the spill file and retains only the bounded tail.
- During folding, Codex Mode streams readable spills into the log as separate `[stdout]`, `[stderr]`, and `[status]` sections, without interpreting markers in command output. If the spill has expired or the session was restarted before folding, the journaled preview is used instead.
- Context pressure uses a pure input estimate, caps reserved output at 16,384 tokens, and folds at 85% of the remaining window. Ordinary pressure keeps the latest complete tool step. A new user message archives old tool steps. A text-only follow-up continues the request series when there is nothing to fold and workspace instructions are unchanged. Context or image overflow retries with one step, then zero steps, with at most two retries per agent step.
- More than 20 inline images or 16 MiB of inline image bytes triggers folding. Archived images are content-addressed under a private `<sessionHash>-files` directory and the log records a local path that `view_image` can reopen. User images are replaced in retained history by an explanatory text block.
- Archives are private, plain-text append-only logs under the system temporary directory. Windows sets inheritable permissions on the archive root for the current user, SYSTEM, and Administrators. Each fold keeps only the latest archive location in context.
- The session's persisted archive record supplies the cursor. If the log disappears, the next archive write rebuilds it from available session events and attachments, not from previously expanded spill files. Log appends and session cursor updates are not atomic: a forced shutdown between them can leave a partial or repeated record.

## Tests

Run `npm ci --ignore-scripts` and `npm test` with Node.js 24. The suite mounts the DSH agent loop and native shell tools, checks the generated schemas and stable prompt, and exercises tool execution, archive replay, spill previews, image handling, and workspace instruction refresh.
