# codex-exec-gateway

An OpenAI-compatible endpoint for your own use. Every request is a run of the official [Codex CLI](https://github.com/openai/codex) (`codex exec`), signed in with your ChatGPT account, so you can use Codex's models and its image generation from any client that speaks the Responses API, or through a gateway such as [Magpie](https://github.com/yetone/magpie).

It doesn't imitate Codex. The CLI itself talks to OpenAI, with its own name, system prompt and tools; this program only starts it and reads its output.

## Run it

```sh
curl -O https://raw.githubusercontent.com/soffits/codex-exec-gateway/main/compose.yaml
echo "GATEWAY_KEY=$(openssl rand -hex 32)" > .env
docker compose up -d
docker compose exec codex-exec-gateway codex login --device-auth
```

The last command prints a link and a one-time code to sign in with. After that, point a client at `http://127.0.0.1:8080/v1` with the key from `.env`. In Magpie:

```sh
magpie provider add "Codex CLI" responses=http://127.0.0.1:8080/v1 key=<key>
```

| Endpoint | |
|---|---|
| `GET /v1/models` | the models Codex offers your account, and `gpt-image-2` |
| `POST /v1/responses` | JSON or streamed |
| `POST /v1/images/generations`, `/v1/images/edits` | a short Codex turn that draws with Codex's image tool |
| `GET /healthz` | no key needed: whether Codex is signed in, and whether its shell can run |

## How a request reaches Codex

- **The conversation.** The newest message becomes Codex's prompt. If the history before it is a conversation this gateway has already had, that Codex thread is resumed; otherwise the history is written out in the prompt.
- **The system prompt** is added as `developer_instructions`, next to Codex's own. It doesn't replace Codex's.
- **The client's tools** are given to Codex as an MCP server. When Codex calls one, the call goes back to the client and Codex waits for the result, up to `TOOL_WAIT_MINUTES`.
- **Codex's own shell** works in an empty folder per conversation, inside Codex's sandbox. It is off while the client brings tools of its own, and when the sandbox can't start.
- **Pictures** in messages go in as attachments. Ones Codex draws in a conversation come back as `image_generation_call` items. Clients that reach this through a Chat Completions or Anthropic translation usually don't get those, and should use the image endpoints.

What `codex exec` doesn't offer isn't there: a reply arrives a whole message at a time, not word by word, and `temperature`, `max_output_tokens` and a forced `tool_choice` are ignored. A reply that ends in a tool call reports no token use; the reply that finishes the turn reports all of it.

## Settings

| Variable | Default | |
|---|---|---|
| `GATEWAY_KEY` | required | the key clients send |
| `MAX_RUNS` | 4 | how many turns run at once |
| `TOOL_WAIT_MINUTES` | 10 | how long Codex waits for a client's tool |
| `KEEP_DAYS` | 14 | when an unused conversation is deleted |
| `IMAGE_DRIVER_MODEL` | first model | the model that runs an image request |
| `HTTPS_PROXY` | | a proxy for Codex |

## The container

Codex's sandbox needs user namespaces, which Docker's default profile blocks. That is why `compose.yaml` lifts the seccomp, AppArmor and `/proc` masks, while dropping every capability and making the root read-only. Without those `security_opt` lines everything still works except Codex's shell.

Codex's shell can read what the container can, its own sign-in in `/data` included, so keep other things out of this container.

## Your account

This is for one person using their own subscription. Don't share the endpoint or sell access to it. It isn't affiliated with OpenAI.

MIT licensed.
