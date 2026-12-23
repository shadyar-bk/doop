# Integration branch

This branch is upstream `main` plus open upstream pull requests that are not merged yet. The local Doop server runs from it. It is never the source of a pull request: changes for upstream start from `main` on their own branch.

Upstream `main` through [`02201f60`](https://github.com/doop-design/doop/commit/02201f6018855a867be263b121d0ceedb0f34b69) on 24 December 2026. This refresh keeps the integration history, including the fork's performance changes and the existing pull request revisions.

The fork already applied `0089_canvas_members_by_user`. Upstream's `0089_component_refs` runs here as `0090_component_refs` with its original SQL and timestamp. Keep the applied migrations in order when bringing in the next upstream migration.

## Carried pull requests

Each one is a merge commit named `Merge upstream PR #N`. Drop a row when upstream merges or closes it.

| PR                                                   | Head       | What it changes                                                    |
| ---------------------------------------------------- | ---------- | ------------------------------------------------------------------ |
| [#984](https://github.com/doop-design/doop/pull/984) | `e0d49348` | Rejects a full-frame rewrite based on an outdated read             |
| [#988](https://github.com/doop-design/doop/pull/988) | `11d20242` | Inserts template replacement text literally                        |
| [#986](https://github.com/doop-design/doop/pull/986) | `746873a3` | Explains why a template edit found no exact match                  |
| [#989](https://github.com/doop-design/doop/pull/989) | `46cc433b` | Tells nested refreshes apart from removed instances                |
| [#997](https://github.com/doop-design/doop/pull/997) | `46e39eaf` | Keeps overlong prompts and warns before sending                    |
| [#983](https://github.com/doop-design/doop/pull/983) | `74a2e289` | Wakes local agents on queued work and sends results at once        |
| [#991](https://github.com/doop-design/doop/pull/991) | `102f55bd` | Skips webfont links for system-stack fallbacks                     |
| [#994](https://github.com/doop-design/doop/pull/994) | `75cee106` | Detects root-clipped overflow and adds layout notes to screenshots |
| [#993](https://github.com/doop-design/doop/pull/993) | `7890f17b` | Keeps boolean CSS variants and reports unbound props               |
| [#990](https://github.com/doop-design/doop/pull/990) | `3dc7c701` | Stops pasted styles overriding saved edits                         |
| [#970](https://github.com/doop-design/doop/pull/970) | `1c862f48` | Keeps the Frame shortcut while a canvas opens                      |
| [#892](https://github.com/doop-design/doop/pull/892) | `6b9dbc1c` | Preserves transparent overlay backgrounds in prototypes            |
| [#992](https://github.com/doop-design/doop/pull/992) | `1ed67c37` | Shortens the MCP tool catalog                                      |

#992 conflicted with #993 in the `create_component` description in `server/componentTools.ts`. The merge keeps the shortened text from #992 with the boolean-prop sentence from #993.

## Our own branches

Fixes for issues filed on this fork, and features of our own. Each branch starts from `main`, stays on the fork and is merged here with a merge commit, so it can become an upstream pull request unchanged.

| Branch                                  | Issue                                             | What it changes                                               |
| --------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------- |
| `fix/components-main-matches-instances` | [#2](https://github.com/shadyar-bk/doop/issues/2) | A component main looks like an instance with default props    |
| `feat/mcp-inspect-parent-overflow`      | [#5](https://github.com/shadyar-bk/doop/issues/5) | `inspect_frame` reports a child that sticks out of its parent |
| `feat/mcp-inspect-many-frames`          | [#6](https://github.com/shadyar-bk/doop/issues/6) | `inspect_frame` takes many frames; new `search_frames` tool   |
| `feat/canvas-frame-status-filter`       | –                                                 | Review panel lists frames of every page by approval status    |

`inspect_frame`'s description gets one sentence about checking many frames here, in a commit on this branch: #992 rewrites that line, so the branch for #6 leaves it alone.

## Left out

| PR                                                                                                                                                                                                                                                                                                                                 | Reason                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [#985](https://github.com/doop-design/doop/pull/985)                                                                                                                                                                                                                                                                               | Conflicts with #990 in `shared/componentCommands.ts`                     |
| [#981](https://github.com/doop-design/doop/pull/981)                                                                                                                                                                                                                                                                               | Adds migration `0089`, which can collide with a later upstream migration |
| [#995](https://github.com/doop-design/doop/pull/995)                                                                                                                                                                                                                                                                               | Lets a blank canvas skip tokens and components                           |
| [#996](https://github.com/doop-design/doop/pull/996), [#798](https://github.com/doop-design/doop/pull/798)                                                                                                                                                                                                                         | Desktop app only; this branch runs the server                            |
| [#853](https://github.com/doop-design/doop/pull/853), [#645](https://github.com/doop-design/doop/pull/645), [#850](https://github.com/doop-design/doop/pull/850), [#760](https://github.com/doop-design/doop/pull/760), [#676](https://github.com/doop-design/doop/pull/676), [#910](https://github.com/doop-design/doop/pull/910) | Do not apply to `main`                                                   |

## Refreshing

1. Fast-forward `main` to upstream.
2. Stop the server and copy `data/` somewhere safe. Database migrations run at startup and cannot be undone.
3. Recreate this branch from `main` and merge the pull requests still open, at their current heads.
4. Run `bun run typecheck`, `bun run lint` and `bun run test`, then start the server.
