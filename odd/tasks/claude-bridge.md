# claude-bridge

`xsidian-claude-bridge`: a package for xsidian-shell that adds the Claude models through the Claude Code of the person, made in the way of `pi-claude-bridge`.
Phase 2 of the packages of xsidian-shell. Publishing to npm is a decision of the user. Nothing is published or pushed.

## Specs

- **S1 (user)** "esto es con el fin de crear el xsidian-claude-bridge pero que no este por defaul para todos, si no que la gente lo pueda integrar si desea."
- **S2 (user)** "quiero que hagamos algo similar a pi-claude-bridge esa es la forma que quiero trabajarlo."
- **S3 Mechanism.** A subclass of `xsidian.Model` over `query()` of `@anthropic-ai/claude-agent-sdk`, with `tools: []`. The tools of the host are served by an in-process MCP server whose handlers wait, by `_meta["claudecode/toolUseId"]`, until the host gives their result in the next `stream()`. The host runs every tool: Claude Code never runs one of its own.
- **S4 Package.** `xsidian.extensions` with the provider id `claude`; models `opus`, `sonnet`, `haiku` (ids of the package, mapped to those Claude Code takes) with their real window and longest answer. It follows `/home/ec2-user/Work/xsidian-shell/packages/xsidian-package-creator/skills/create-xsidian-package/references/guide.md`.
- **S5 The Claude Code of the person.** It runs the `claude` found in PATH (or the path in `XSIDIAN_CLAUDE_PATH`), unmodified, with the login the person made in it. Without it, the first use fails with a message that says to install Claude Code and log in. The package never asks for, reads, stores or prints credentials. The 327 MB binary of the Agent SDK should not be downloaded; if that cannot be avoided cleanly, say so.
- **S6 Isolation.** `settingSources: []`, `strictMcpConfig`, claude.ai MCP servers and auto-compact off, `persistSession: false`: no hook, setting or MCP server of the person or of the project runs, and no session is saved in `~/.claude/projects`.
- **S7 History.** The host sends all the messages each time. What Claude Code already has is not sent again: results of the calls of its last turn are delivered, and a new message of the person is pushed to the live query. The host closes a turn with its answer tool and may add a note of the assistant before the next prompt: that is not a rewrite. When the messages before are not the ones Claude Code has seen (after `/compact`, a change of model, a cut answer), or the tools or the system prompt changed, a new query starts with the earlier conversation written into its first prompt, calls and results included.
- **S8 Forced answer.** With `toolChoice` on one tool, a turn that ends without calling it is asked again inside the bridge, up to 2 times, and its tokens are added up.
- **S9 Results of a turn** are matched by the ids of that turn: Claude Code may start its calls one at a time.
- **S10 Ending.** `cancelSignal` and `close()` leave no process and no waiting promise. Several models at once do not share anything. No rejection is left unhandled.
- **S11 Errors.** Not logged in, limit of use reached, unknown model, and Claude Code ending on its own each fail the turn with one clear line.
- **S12 Tokens** of each turn: input with cache read and cache written, output.
- **S13 Tests** with a fake `query`, no tokens. Types checked against `@strands-agents/sdk` 1.29.0.
- **S14 README** for a person who knows nothing: what it is, how to install and use it, what it runs and where it sends data, its limits, and that the policy of Anthropic about subscriptions in other programs (https://code.claude.com/docs/en/legal-and-compliance.md) is for each person to read. MIT license, with the notice of `pi-claude-bridge` (MIT, Eli Dickinson), as its mechanism comes from there.

## Tasks

- [x] T1 The package, with its tests and README (S3-S14). Route: worker. Risk: item 4 (concurrency).
- [x] T2 Trials with real models: question, small change, large change with review, `/compact`, `/model` midway, `/new`, Esc. Route: parent.
- [x] T3 Independent verification, native review and `npm pack --dry-run`. Route: verify.

## Log

- L1 (user): "si apruebo pero quiero que hagamos algo similar a pi-claude-bridge esa es la forma que quiero trabajarlo. y ese paquete lo voy a encontrar en npm?"
- L2 (user, on phase 2 in this folder): "si y tengo otra duda si alguien mas quiere construir un paquete debe haber una guia de como se construye un paquete que entienda nuestro xsidian-shell?"
- L3 The spike is in `spike/` (ignored by Git): `bridge.ts` worked with Claude Haiku on 2026-12-29 for two tools in a turn, structured answer, memory across two messages, the limit of turns (6 of 6) and abort.
- L4 Difference with `pi-claude-bridge`, decided by the agent: it writes and resumes sessions of Claude Code, as Pi keeps sessions between runs. xsidian-shell does not, so a live query is enough and nothing is written; only a rewritten history is sent again as text.
- L5 Trials with real models (2026-12-29, subscription of the user, toy project), all as expected: a question and `/compact` (Haiku), a change of permissions with its review and commit (Sonnet), three functions as a small change and a large change of three tasks with its final review, 35 tests (Opus), change of model midway, Esc and going on, `/new`, and the limit of use, said in one line.
- L6 The verifier found that an answer sent without its stream left the turn waiting for ever. Fixed test first, with: Claude Code going on by itself, a cut answer told first as an error, a path that is not a program, and tags of the record written another way. The change and the screen were tried again with real models. Kept as it is: the tokens of a forced turn asked again are added up, so the size of the conversation looks larger until the next turn (README).
- L7 Native review approved. Of its four notes, two were fixed apart: a Claude Code that ended between two messages, and a stream that starts again. Left: what Claude Code writes to stderr is not shown when it fails to start. The note on `overrides` does not apply to `xsidian-shell add`, where this package is the root.
