# Tugline Java SDK

A Java client for [`tug serve`](../../docs/USER_GUIDE.md#11-editors-server-sdk-mcp-and-plugins): connect with a base
URL and a token, run a prompt, stream typed events, answer permission / question / plan / MCP-form requests, abort,
close. It mirrors the TypeScript SDK (`connect()` from `tugline/sdk`) and the Python client (`sdk/python`), speaks the
same protocol (`src/server/protocol.ts`) and is checked against both by the cross-SDK contract test.

- Java 17 or later, built with Maven.
- **No runtime dependencies** beyond the JDK: `java.net.http` for the WebSocket and a small, strict JSON reader and
  writer (`dev.tugline.sdk.Json`). JUnit 5 is a test-scope dependency only.

## Build and test

```bash
npm run sdk:java                     # from the repository root: compile (-Xlint:all -Werror), test, Javadoc, jar
mvn -f sdk/java/pom.xml verify       # Maven directly (the integration tests are skipped: no server)
```

The unit tests run against a small in-process WebSocket server (no Node, no network). `ServeIntegrationTest` and
`ServeReviewIntegrationTest` run against real `tug serve` processes that `npm run sdk:java` (and
`test/platform-sdk.test.ts`) start with a mock LLM (`scripts/sdk-java-serve.mjs`): one with `agent.review: "off"` (the
SDK's protocol), one with the default config, the in-product reviewer on (review events in the stream, the reviewer's
own tool calls never reach the client's permission handler). `npm run sdk:java` says before Maven runs when it cannot
start `tug serve` (no `npm install`, no build) and why, and fails when the servers ran but an integration test was
skipped anyway.

To use it from another project, `mvn -f sdk/java/pom.xml install` and depend on `dev.tugline:tugline-sdk:1.0.0`.

## Use

Start the server (it prints its URL and token; the token is also in `TUG_SERVER_TOKEN` when you set it):

```bash
TUG_SERVER_TOKEN=$(openssl rand -hex 24) tug serve --port 7878
```

```java
import dev.tugline.sdk.*;

ClientHandlers handlers = ClientHandlers.none()
    // stream everything the agent does
    .onEvent((sessionId, e) -> {
      if (e instanceof AgentEvent.TextDelta t) System.out.print(t.text());
      else if (e instanceof AgentEvent.ToolEnd t && !t.ok()) System.err.println(t.name() + " failed");
    })
    // you are the approver: anything but a clear "allow" is a denial
    .onPermission((sessionId, req) ->
        req.kind().equals("read") ? PermissionAnswer.allow() : PermissionAnswer.deny("ask me in the IDE"));

try (TuglineClient client = TuglineClient.builder("ws://127.0.0.1:7878")
        .token(System.getenv("TUG_SERVER_TOKEN"))
        .handlers(handlers)
        .connect()) {
  System.out.println(client.initialize().version());
  SessionInfo session = client.createSession("/path/to/repo", PermissionMode.ASK, null);
  RunSummary result = client.prompt(session.sessionId(), "Fix the failing test");
  System.out.println("\n" + result.stopReason() + ": " + result.finalText());
}
```

### Running and cancelling

| Call | What it does |
|---|---|
| `prompt(sessionId, text)` / `prompt(sessionId, text, onEvent)` | Run to completion; `onEvent` gets this session's events. |
| `promptAsync(sessionId, text, onEvent)` | Returns a `CompletableFuture<RunSummary>`. **Cancelling the future aborts the run.** |
| `abort(sessionId)` | Aborts the run; the waiting `prompt` returns with stop reason `aborted`. |
| `steer(sessionId, text)` | Adds a message the run picks up before its next model call. |
| `run(workspace, mode, prompt, onEvent)` | One shot: create a session, prompt, delete the session. |
| `setMode`, `listSessions`, `loadSession`, `deleteSession`, `checkpoints`, `jobs` | As in the Python client. |
| `request(method, params)` | Any other protocol method (for example `config/get`). |

Events are `AgentEvent` records: `RunStart`, `TurnStart`, `TextDelta`, `ReasoningDelta`, `ToolStart`, `ToolEnd`,
`PermissionDecision`, `Refusal`, `Notice`, `RunEnd`, and `Other` for every other type (and any a newer server adds).
Each carries the complete object in `raw()`.

### Callbacks fail closed

The client never approves anything by itself. For each kind of request the server sends:

| Request | No handler | Handler throws, returns `null`, or exceeds `interactionTimeout` |
|---|---|---|
| permission | deny | deny |
| ask (a question) | `""` | `""` |
| plan | not approved | not approved |
| MCP elicitation | decline | cancel |

A request that does not parse (for example a permission request without a `request` object) is denied without calling
your handler. Interaction handlers run on their own threads, so one that waits for a person does not hold up the
event stream; event listeners run in order on one thread and must not call blocking client methods (that is
detected and refused rather than left to deadlock). An exception in a listener is ignored and never reaches the run.

## Security

- **The token is never logged.** It is sent once, in the `auth` message, and is not part of any `toString()`, exception
  message or log line (the SDK logs nothing). A wrong token gives `TuglineException` with code `-32001` and a message
  that does not repeat it. URLs are shown without credentials, query or fragment, and a URL with credentials in it is
  refused (pass the token with `token(...)` or `TUG_SERVER_TOKEN`).
- **TLS verification is on** for `wss://`: certificate chain and host name are checked by the JDK. There is no switch to
  turn it off; for a private CA pass an `SSLContext` that trusts it (`sslContext(...)`). Plain `ws://` is accepted only
  for loopback hosts (`tug serve` binds 127.0.0.1); for a remote server use `wss://` behind a TLS reverse proxy or an
  SSH tunnel. `allowInsecureRemote(true)` overrides that and is off by default.
- **Timeouts everywhere:** `connectTimeout` (15 s, also covers authentication), `requestTimeout` (30 s),
  `promptTimeout` (30 min; the run is aborted when it passes), `interactionTimeout` (5 min, the server's own limit).
- **Bounded buffers:** one message is limited to `maxMessageBytes` (32 MiB, both directions; a larger inbound message
  closes the connection), the inbound queue holds at most 1024 messages and 64 MiB (a slow listener slows the socket
  down instead of filling memory), at most 1024 requests are in flight, JSON nests at most 64 levels, and at most 72
  interaction handlers run or wait at once (more are denied).
- Server text (tool titles, details, MCP form messages) is untrusted: show it to the user, do not decide from it.

## Differences from the other clients

The Java client uses the WebSocket transport only (like `connect()` in the TypeScript SDK). It has no stdio transport
(the Python client's `spawn`) and does not start `tug` itself.

## Layout

```
sdk/java/pom.xml
sdk/java/src/main/java/dev/tugline/sdk/   TuglineClient, ClientHandlers, AgentEvent, Json, ...
sdk/java/src/test/java/dev/tugline/sdk/   JUnit tests and a scripted in-process WebSocket server (FakeServer)
test/conformance/SdkJavaDriver.java       the contract runner the Node tests invoke
test/conformance/drivers/sdk-java.ts      the conformance driver (all 10 hostile scenarios) used by test/parity
```
