# codex-exec-gateway

A small HTTP server that answers OpenAI Responses and Images requests by running `codex exec`.

## Rules

- Requests to OpenAI come only from the unmodified Codex CLI, under the name it gives itself. Don't call OpenAI from this code, and don't switch to `codex app-server` with a `clientInfo.name` that belongs to one of OpenAI's clients: that field says who the integration is.
- Codex's behaviour is changed only through its documented flags and a per-run profile (`src/codex.ts`).
- `GATEWAY_KEY` never reaches Codex's environment; `PASSED_ENV` is an allow-list.
- A held tool call costs a model request each time Codex stops waiting to look, so the instruction in `src/prompt.ts` that makes it wait long matters.
- `developer_instructions` aren't applied again when a thread is resumed, so they are part of the thread's fingerprint. Usage on a resumed thread is cumulative.
- Simplest thing that works, few dependencies, no comments that repeat the code.

## Checks

`npm run check` and `npm test`. The tests run a stand-in, `test/fake-codex.mjs`, and need no network. CI also builds the image and checks that the real Codex's sandbox starts in it.

After a Codex update, look at `codex exec --json`'s item types: `src/codex.ts` depends on `agent_message`, `reasoning`, and `tool_call` with `tool: "image_generation"`.

Commits follow Conventional Commits.
