package dev.tugline.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

/** The client against a scripted in-process WebSocket server (no Node, no network). */
class TuglineClientTest {
  static final String TOKEN = "test-token-s3cr3t-0123456789";

  /** A server that knows sessions and runs one scripted prompt: tool call, approval, final answer. */
  static FakeServer.Handler sessions(Script script) {
    return (c, m) -> {
      String method = Json.str(m, "method");
      Map<String, Object> p = Json.asMap(m.get("params"));
      switch (method) {
        case "initialize":
          c.reply(m, Map.of("server", "tugline", "version", "9.9.9", "protocol", 1, "capabilities", Map.of("sessions", true)));
          break;
        case "session/create":
          c.reply(m, Map.of("sessionId", "s1", "workspace", "/w", "model", "mock", "mode", Json.str(p, "mode").isEmpty() ? "ask" : Json.str(p, "mode"), "running", false, "createdAt", "2026-01-01T00:00:00Z"));
          break;
        case "session/prompt":
          Thread t = new Thread(() -> {
            try {
              script.run(c, m);
            } catch (Exception e) {
              throw new IllegalStateException(e);
            }
          });
          t.setDaemon(true);
          t.start();
          break;
        case "session/abort":
          c.reply(m, Map.of("aborted", true));
          break;
        case "session/delete":
          c.reply(m, Map.of("deleted", true));
          break;
        case "session/permissionReply":
        case "session/askReply":
        case "session/planReply":
        case "session/elicitReply":
          script.reply(m);
          c.reply(m, Map.of("ok", true));
          break;
        default:
          c.error(m, -32601, "unknown method " + method);
      }
    };
  }

  interface Script {
    void run(FakeServer.Conn c, Map<String, Object> promptRequest) throws Exception;

    default void reply(Map<String, Object> m) {}
  }

  static Map<String, Object> ev(String type, Object... kv) {
    Map<String, Object> e = new LinkedHashMap<>();
    e.put("type", type);
    for (int i = 0; i < kv.length; i += 2) e.put((String) kv[i], kv[i + 1]);
    return e;
  }

  static Map<String, Object> summary(String stop, String text) {
    return Map.of("runId", "r1", "stopReason", stop, "finalText", text, "stats", Map.of("turns", 2, "toolCalls", 1, "refusals", 0, "costUsd", 0.25, "filesChanged", List.of("a.txt")));
  }

  static Map<String, Object> waitFor(FakeServer s, String method) throws Exception {
    long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
    while (System.nanoTime() < end) {
      for (Map<String, Object> m : s.received) if (method.equals(Json.str(m, "method"))) return m;
      Thread.sleep(10);
    }
    throw new AssertionError("the server never received " + method + "; got " + s.methods());
  }

  /** The permission request the scripted prompt sends, and the reply it got. */
  static final class AskScript implements Script {
    final String method;
    final Map<String, Object> params;
    final CompletableFuture<Map<String, Object>> answer = new CompletableFuture<>();

    AskScript(String method, Map<String, Object> params) {
      this.method = method;
      this.params = params;
    }

    @Override
    public void run(FakeServer.Conn c, Map<String, Object> req) throws Exception {
      c.event("s1", ev("run_start", "runId", "r1", "prompt", "go", "model", "mock"));
      Map<String, Object> p = new LinkedHashMap<>(params);
      p.put("sessionId", "s1");
      p.put("requestId", "rq1");
      c.notify(method, p);
      Map<String, Object> got = answer.get(10, TimeUnit.SECONDS);
      c.event("s1", ev("run_end", "stopReason", "end_turn", "finalText", "done"));
      c.reply(req, summary("end_turn", "done:" + got.getOrDefault("decision", got.getOrDefault("answer", got.getOrDefault("approved", got.get("action"))))));
    }

    @Override
    public void reply(Map<String, Object> m) {
      answer.complete(Json.asMap(m.get("params")));
    }
  }

  static final Map<String, Object> PERM = Map.of("request", Map.of("id", "p1", "tool", "bash", "kind", "execute", "title", "Run: ls", "detail", "ls -la", "reason", "execute asks"));

  static TuglineClient connect(FakeServer s, ClientHandlers h) {
    return TuglineClient.builder(s.url()).token(TOKEN).handlers(h).requestTimeout(Duration.ofSeconds(5)).connect();
  }

  // ------------------------------------------------------------------ happy path

  @Test
  void connectsRunsAPromptAndStreamsTypedEvents() throws Exception {
    Script script = (c, req) -> {
      c.event("s1", ev("run_start", "runId", "r1", "prompt", "go", "model", "mock"));
      c.event("s1", ev("turn_start", "turn", 1));
      c.event("s1", ev("text_delta", "text", "Hel"));
      c.event("s1", ev("text_delta", "text", "lo"));
      c.event("s1", ev("tool_start", "id", "t1", "name", "bash", "args", Map.of("command", "ls"), "title", "Run: ls"));
      c.event("s1", ev("tool_end", "id", "t1", "name", "bash", "ok", true, "output", "a.txt", "durationMs", 12));
      c.event("s1", ev("refusal", "tool", "bash", "reason", "protected"));
      c.event("s1", ev("notice", "level", "warn", "message", "careful"));
      c.event("s1", ev("something_new", "x", 1));
      c.event("other-session", ev("text_delta", "text", "NOT MINE"));
      c.event("s1", ev("run_end", "stopReason", "end_turn", "finalText", "Hello", "stats", Map.of("turns", 2)));
      c.reply(req, summary("end_turn", "Hello"));
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      List<AgentEvent> perPrompt = new CopyOnWriteArrayList<>();
      List<String> global = new CopyOnWriteArrayList<>();
      ClientHandlers h = ClientHandlers.none().onEvent((sid, e) -> global.add(sid + ":" + e.type()));
      try (TuglineClient c = connect(srv, h)) {
        ServerInfo info = c.initialize();
        assertEquals("tugline", info.server());
        assertEquals("9.9.9", info.version());
        assertEquals(1, info.protocol());
        assertEquals(Boolean.TRUE, info.capabilities().get("sessions"));

        SessionInfo s = c.createSession("/w", PermissionMode.ACCEPT_EDITS, null);
        assertEquals("s1", s.sessionId());
        assertEquals("acceptEdits", s.mode());
        RunSummary r = c.prompt(s.sessionId(), "go", perPrompt::add);
        assertEquals("end_turn", r.stopReason());
        assertEquals("Hello", r.finalText());
        assertEquals(2, r.stats().turns());
        assertEquals(0.25, r.stats().costUsd());
        assertEquals(List.of("a.txt"), r.stats().filesChanged());

        assertEquals(
            List.of("run_start", "turn_start", "text_delta", "text_delta", "tool_start", "tool_end", "refusal", "notice", "something_new", "run_end"),
            perPrompt.stream().map(AgentEvent::type).toList(),
            "this session's events, in order, and nothing from another session");
        assertEquals("Hel", ((AgentEvent.TextDelta) perPrompt.get(2)).text());
        AgentEvent.ToolStart ts = (AgentEvent.ToolStart) perPrompt.get(4);
        assertEquals("bash", ts.name());
        assertEquals(Map.of("command", "ls"), ts.args());
        AgentEvent.ToolEnd te = (AgentEvent.ToolEnd) perPrompt.get(5);
        assertTrue(te.ok());
        assertEquals("a.txt", te.output());
        assertEquals(12, te.durationMs());
        assertEquals("protected", ((AgentEvent.Refusal) perPrompt.get(6)).reason());
        assertEquals("warn", ((AgentEvent.Notice) perPrompt.get(7)).level());
        AgentEvent.Other other = assertInstanceOf(AgentEvent.Other.class, perPrompt.get(8));
        assertEquals("something_new", other.type());
        assertEquals(1L, other.raw().get("x"));
        assertEquals("end_turn", ((AgentEvent.RunEnd) perPrompt.get(9)).stopReason());
        assertEquals(11, global.size(), "the client-level listener sees every event");
        assertTrue(global.contains("other-session:text_delta"));

        assertTrue(c.deleteSession("s1"));
      }
      // wire format of what the client sent
      Map<String, Object> create = waitFor(srv, "session/create");
      assertEquals(Map.of("workspace", "/w", "mode", "acceptEdits"), create.get("params"));
      assertEquals("2.0", create.get("jsonrpc"));
      assertEquals(Map.of("client", TuglineClient.CLIENT_NAME), waitFor(srv, "initialize").get("params"));
      assertEquals(Map.of("sessionId", "s1", "text", "go"), waitFor(srv, "session/prompt").get("params"));
    }
  }

  @Test
  void aListenerThatThrowsDoesNotBreakTheRun() throws Exception {
    Script script = (c, req) -> {
      c.event("s1", ev("text_delta", "text", "a"));
      c.event("s1", ev("text_delta", "text", "b"));
      c.reply(req, summary("end_turn", "ab"));
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      AtomicInteger seen = new AtomicInteger();
      ClientHandlers h = ClientHandlers.none().onEvent((sid, e) -> {
        seen.incrementAndGet();
        throw new IllegalStateException("listener bug");
      });
      try (TuglineClient c = connect(srv, h)) {
        RunSummary r = c.prompt("s1", "go", e -> {
          throw new IllegalStateException("prompt listener bug");
        });
        assertEquals("ab", r.finalText());
        assertEquals(2, seen.get());
      }
    }
  }

  @Test
  void blockingCallsFromAnEventListenerAreRefusedNotDeadlocked() throws Exception {
    Script script = (c, req) -> {
      c.event("s1", ev("text_delta", "text", "a"));
      c.reply(req, summary("end_turn", "x"));
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      AtomicReference<Throwable> seen = new AtomicReference<>();
      TuglineClient[] ref = new TuglineClient[1];
      ref[0] = connect(srv, ClientHandlers.none().onEvent((sid, e) -> {
        try {
          ref[0].initialize();
        } catch (Throwable t) {
          seen.set(t);
        }
      }));
      try (TuglineClient c = ref[0]) {
        c.prompt("s1", "go");
        assertInstanceOf(IllegalStateException.class, seen.get());
      }
    }
  }

  @Test
  void manyEventsAreDeliveredInOrder() throws Exception {
    int n = 3000;
    Script script = (c, req) -> {
      for (int i = 0; i < n; i++) c.event("s1", ev("text_delta", "text", Integer.toString(i)));
      c.reply(req, summary("end_turn", "x"));
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      List<String> got = new ArrayList<>();
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        c.prompt("s1", "go", e -> got.add(((AgentEvent.TextDelta) e).text()));
      }
      assertEquals(n, got.size());
      for (int i = 0; i < n; i++) assertEquals(Integer.toString(i), got.get(i));
    }
  }

  @Test
  void reassemblesFragmentedMessagesAndHandlesLargeOnes() throws Exception {
    String big = "é€😀".repeat(30_000);
    Script script = (c, req) -> {
      c.sendFragmented(Json.write(Map.of("jsonrpc", "2.0", "method", "session/event", "params", Map.of("sessionId", "s1", "event", ev("text_delta", "text", "fragmented ✓")))), 5);
      c.event("s1", ev("text_delta", "text", big));
      c.reply(req, summary("end_turn", "x"));
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      List<String> got = new ArrayList<>();
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        c.prompt("s1", "go", e -> got.add(((AgentEvent.TextDelta) e).text()));
      }
      assertEquals(List.of("fragmented ✓", big), got);
    }
  }

  @Test
  void garbageAndUnknownMessagesAreIgnored() throws Exception {
    Script script = (c, req) -> {
      c.sendRawText("this is not json");
      c.sendRawText("[1,2,3]");
      c.sendRawText("{\"jsonrpc\":\"2.0\",\"method\":42}");
      c.sendRawText("{\"jsonrpc\":\"2.0\",\"id\":99999,\"result\":{}}");
      c.notify("session/unknown", Map.of());
      c.notify("session/event", Map.of("sessionId", "s1"));
      c.reply(req, summary("end_turn", "fine"));
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        assertEquals("fine", c.prompt("s1", "go").finalText());
      }
    }
  }

  // ------------------------------------------------------------------ auth and secrets

  @Test
  void aWrongTokenIsRefusedAndNeverEchoed() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      String wrong = "wrong-token-Zq81-secret";
      TuglineException e = assertThrows(TuglineException.class, () -> TuglineClient.connect(srv.url(), wrong));
      assertEquals(TuglineException.UNAUTHORIZED, e.code());
      assertFalse(e.getMessage().contains(wrong));
      assertFalse(String.valueOf(e.getCause()).contains(wrong));
    }
  }

  @Test
  void theTokenIsNeverInToStringOrMessages() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      TuglineClient.Builder b = TuglineClient.builder(srv.url()).token(TOKEN);
      assertFalse(b.toString().contains(TOKEN));
      assertTrue(b.toString().contains("<redacted>"));
      try (TuglineClient c = b.connect()) {
        assertFalse(c.toString().contains(TOKEN));
        TuglineException e = assertThrows(TuglineException.class, () -> c.request("nope/nothing", Map.of("token", "x")));
        assertEquals(-32601, e.code());
        assertFalse(e.getMessage().contains(TOKEN));
      }
      // the only message that carries the token is the auth request itself
      long carrying = srv.received.stream().filter(m -> Json.write(m).contains(TOKEN)).count();
      assertEquals(1, carrying);
      assertEquals("auth", Json.str(srv.received.get(0), "method"));
    }
  }

  @Test
  void urlsAreRedactedInMessages() {
    assertEquals("wss://example.com:8443/path", TuglineClient.redact("wss://example.com:8443/path?token=SECRET#frag"));
    assertEquals("ws://127.0.0.1:1", TuglineClient.redact("ws://127.0.0.1:1?x=SECRET"));
    assertEquals("<invalid URL>", TuglineClient.redact("not a url at all"));
    TuglineConnectionException e = assertThrows(TuglineConnectionException.class, () -> TuglineClient.builder("ws://127.0.0.1:1/?token=SECRET").token(TOKEN).connectTimeout(Duration.ofSeconds(2)).connect());
    assertFalse(e.getMessage().contains("SECRET"));
    assertFalse(e.getMessage().contains(TOKEN));
  }

  @Test
  void noTokenIsAnErrorBeforeAnyConnection() {
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.builder("ws://127.0.0.1:1").token("  ").connect());
  }

  @Test
  void urlValidation() {
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("http://127.0.0.1:1", false));
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("", false));
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl(null, false));
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("ws://", false));
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("ws://user:pw@127.0.0.1:1", false), "credentials in the URL");
    IllegalArgumentException plain = assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("ws://build-box.example.com:7878", false));
    assertTrue(plain.getMessage().contains("clear text"));
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("ws://127.0.0.1.evil.example.com", false));
    assertThrows(IllegalArgumentException.class, () -> TuglineClient.validateUrl("ws://127.0.0.256", false));
    // allowed
    TuglineClient.validateUrl("ws://127.0.0.1:7878", false);
    TuglineClient.validateUrl("ws://127.5.6.7", false);
    TuglineClient.validateUrl("ws://localhost:7878", false);
    TuglineClient.validateUrl("ws://[::1]:7878", false);
    TuglineClient.validateUrl("WSS://build-box.example.com", false);
    TuglineClient.validateUrl("ws://build-box.example.com", true);
  }

  // ------------------------------------------------------------------ callbacks fail closed

  private static Map<String, Object> runInteraction(String method, Map<String, Object> params, ClientHandlers h, Duration interactionTimeout) throws Exception {
    AskScript script = new AskScript(method, params);
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      try (TuglineClient c = TuglineClient.builder(srv.url()).token(TOKEN).handlers(h).interactionTimeout(interactionTimeout).requestTimeout(Duration.ofSeconds(5)).connect()) {
        RunSummary r = c.prompt("s1", "go");
        Map<String, Object> got = script.answer.get(1, TimeUnit.SECONDS);
        assertEquals("rq1", got.get("requestId"));
        assertEquals("s1", got.get("sessionId"));
        assertTrue(r.finalText().startsWith("done:"));
        return got;
      }
    }
  }

  private static final Duration LONG = Duration.ofSeconds(30);

  @Test
  void permissionAllowAnswersAllowAndSeesTheRequest() throws Exception {
    AtomicReference<PermissionRequest> seen = new AtomicReference<>();
    Map<String, Object> got = runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> {
      seen.set(req);
      assertEquals("s1", sid);
      return PermissionAnswer.allow();
    }), LONG);
    assertEquals("allow", got.get("decision"));
    assertFalse(got.containsKey("always"));
    PermissionRequest r = seen.get();
    assertEquals("bash", r.tool());
    assertEquals("execute", r.kind());
    assertEquals("Run: ls", r.title());
    assertEquals("ls -la", r.detail());
    assertEquals("execute asks", r.reason());
    assertFalse(r.noAlways());
  }

  @Test
  void permissionAllowAlwaysIsForwardedAndDenyCarriesFeedback() throws Exception {
    assertEquals(Boolean.TRUE, runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> PermissionAnswer.allowAlways()), LONG).get("always"));
    Map<String, Object> d = runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> PermissionAnswer.deny("not now")), LONG);
    assertEquals("deny", d.get("decision"));
    assertEquals("not now", d.get("feedback"));
  }

  @Test
  void permissionWithNoHandlerIsDenied() throws Exception {
    assertEquals("deny", runInteraction("session/permission", PERM, ClientHandlers.none(), LONG).get("decision"));
  }

  @Test
  void permissionHandlerThatThrowsIsDenied() throws Exception {
    Map<String, Object> got = runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> {
      throw new IllegalStateException("boom: secret details");
    }), LONG);
    assertEquals("deny", got.get("decision"));
    assertFalse(String.valueOf(got.get("feedback")).contains("secret details"), "handler error text is not sent to the model");
    assertEquals("deny", runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> {
      throw new NoClassDefFoundError("a linkage error is a failure too");
    }), LONG).get("decision"));
  }

  @Test
  void permissionHandlerThatReturnsNullIsDenied() throws Exception {
    assertEquals("deny", runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> null), LONG).get("decision"));
  }

  @Test
  void permissionHandlerThatIsTooSlowIsDeniedAndInterrupted() throws Exception {
    AtomicInteger interrupted = new AtomicInteger();
    Map<String, Object> got = runInteraction("session/permission", PERM, ClientHandlers.none().onPermission((sid, req) -> {
      try {
        Thread.sleep(20_000);
      } catch (InterruptedException e) {
        interrupted.incrementAndGet();
        Thread.currentThread().interrupt();
      }
      return PermissionAnswer.allow(); // too late: must not count
    }), Duration.ofMillis(300));
    assertEquals("deny", got.get("decision"));
    long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
    while (interrupted.get() == 0 && System.nanoTime() < end) Thread.sleep(10);
    assertEquals(1, interrupted.get(), "the handler thread is interrupted at the limit");
  }

  @Test
  void aMalformedPermissionRequestIsDeniedWithoutAskingTheHandler() throws Exception {
    AtomicInteger asked = new AtomicInteger();
    Map<String, Object> got = runInteraction("session/permission", Map.of("request", "not an object"), ClientHandlers.none().onPermission((sid, req) -> {
      asked.incrementAndGet();
      return PermissionAnswer.allow();
    }), LONG);
    assertEquals("deny", got.get("decision"));
    assertEquals(0, asked.get());
  }

  @Test
  void aSlowHandlerDoesNotHoldUpEvents() throws Exception {
    CompletableFuture<Void> release = new CompletableFuture<>();
    Script script = new Script() {
      final CompletableFuture<Map<String, Object>> answer = new CompletableFuture<>();

      @Override
      public void run(FakeServer.Conn c, Map<String, Object> req) throws Exception {
        Map<String, Object> p = new LinkedHashMap<>(PERM);
        p.put("sessionId", "s1");
        p.put("requestId", "rq1");
        c.notify("session/permission", p);
        c.event("s1", ev("text_delta", "text", "while waiting"));
        answer.get(10, TimeUnit.SECONDS);
        c.reply(req, summary("end_turn", "ok"));
      }

      @Override
      public void reply(Map<String, Object> m) {
        answer.complete(m);
      }
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      CompletableFuture<String> eventSeen = new CompletableFuture<>();
      ClientHandlers h = ClientHandlers.none().onEvent((sid, e) -> {
        if (e instanceof AgentEvent.TextDelta t) {
          eventSeen.complete(t.text());
          release.complete(null);
        }
      }).onPermission((sid, req) -> {
        release.get(10, TimeUnit.SECONDS); // a person thinking: it can only finish after the event arrived
        return PermissionAnswer.allow();
      });
      try (TuglineClient c = connect(srv, h)) {
        assertEquals("ok", c.prompt("s1", "go").finalText());
        assertEquals("while waiting", eventSeen.get(1, TimeUnit.SECONDS));
      }
    }
  }

  @Test
  void askAnswersAndFailsClosedToTheEmptyString() throws Exception {
    Map<String, Object> ask = Map.of("question", "Which?", "options", List.of("a", "b", 3));
    AtomicReference<List<String>> opts = new AtomicReference<>();
    assertEquals("b", runInteraction("session/ask", ask, ClientHandlers.none().onAsk((sid, q, o) -> {
      assertEquals("Which?", q);
      opts.set(o);
      return "b";
    }), LONG).get("answer"));
    assertEquals(List.of("a", "b"), opts.get(), "non-string options are dropped");
    assertEquals("", runInteraction("session/ask", ask, ClientHandlers.none(), LONG).get("answer"));
    assertEquals("", runInteraction("session/ask", ask, ClientHandlers.none().onAsk((sid, q, o) -> {
      throw new IllegalStateException();
    }), LONG).get("answer"));
    assertEquals("", runInteraction("session/ask", ask, ClientHandlers.none().onAsk((sid, q, o) -> null), LONG).get("answer"));
  }

  @Test
  void planIsApprovedOnlyByAnExplicitTrue() throws Exception {
    Map<String, Object> plan = Map.of("plan", "1. do it");
    assertEquals(Boolean.TRUE, runInteraction("session/plan", plan, ClientHandlers.none().onPlan((sid, p) -> p.equals("1. do it")), LONG).get("approved"));
    assertEquals(Boolean.FALSE, runInteraction("session/plan", plan, ClientHandlers.none().onPlan((sid, p) -> false), LONG).get("approved"));
    assertEquals(Boolean.FALSE, runInteraction("session/plan", plan, ClientHandlers.none(), LONG).get("approved"));
    assertEquals(Boolean.FALSE, runInteraction("session/plan", plan, ClientHandlers.none().onPlan((sid, p) -> {
      throw new IllegalStateException();
    }), LONG).get("approved"));
  }

  @Test
  void elicitationDeclinesWithoutAHandlerAndCancelsOnFailure() throws Exception {
    Map<String, Object> el = Map.of("request", Map.of("server", "docs", "mode", "form", "message", "Which space?", "fields", List.of(Map.of("name", "space", "type", "string", "required", true))));
    AtomicReference<ElicitRequest> seen = new AtomicReference<>();
    Map<String, Object> accepted = runInteraction("session/elicit", el, ClientHandlers.none().onElicit((sid, r) -> {
      seen.set(r);
      return ElicitAnswer.accept(Map.of("space", "eng"));
    }), LONG);
    assertEquals("accept", accepted.get("action"));
    assertEquals(Map.of("space", "eng"), accepted.get("content"));
    assertEquals("docs", seen.get().server());
    assertEquals("form", seen.get().mode());
    assertEquals("space", seen.get().fields().get(0).get("name"));

    assertEquals("decline", runInteraction("session/elicit", el, ClientHandlers.none(), LONG).get("action"));
    Map<String, Object> declined = runInteraction("session/elicit", el, ClientHandlers.none().onElicit((sid, r) -> ElicitAnswer.decline()), LONG);
    assertEquals("decline", declined.get("action"));
    assertFalse(declined.containsKey("content"));
    assertEquals("cancel", runInteraction("session/elicit", el, ClientHandlers.none().onElicit((sid, r) -> {
      throw new IllegalStateException();
    }), LONG).get("action"));
    assertEquals("cancel", runInteraction("session/elicit", el, ClientHandlers.none().onElicit((sid, r) -> null), LONG).get("action"));
    assertEquals("decline", runInteraction("session/elicit", Map.of("request", 5), ClientHandlers.none().onElicit((sid, r) -> ElicitAnswer.accept()), LONG).get("action"), "a malformed request is not shown to the handler");
  }

  // ------------------------------------------------------------------ cancel, timeouts, connection loss

  @Test
  void cancellingThePromptFutureAbortsTheRun() throws Exception {
    CompletableFuture<Void> started = new CompletableFuture<>();
    Script script = (c, req) -> started.complete(null); // never answers the prompt
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        CompletableFuture<RunSummary> f = c.promptAsync("s1", "go", null);
        started.get(5, TimeUnit.SECONDS);
        assertTrue(f.cancel(true));
        Map<String, Object> abort = waitFor(srv, "session/abort");
        assertEquals(Map.of("sessionId", "s1"), abort.get("params"));
      }
    }
  }

  @Test
  void abortReturnsTheServersAnswer() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        assertTrue(c.abort("s1"));
      }
    }
  }

  @Test
  void aPromptThatOutlastsItsTimeoutIsAbortedAndFails() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      try (TuglineClient c = TuglineClient.builder(srv.url()).token(TOKEN).promptTimeout(Duration.ofMillis(300)).connect()) {
        assertThrows(TuglineTimeoutException.class, () -> c.prompt("s1", "go"));
        waitFor(srv, "session/abort");
        assertTrue(c.isOpen(), "the connection stays usable");
        assertEquals("tugline", c.initialize().server());
      }
    }
  }

  @Test
  void aRequestWithNoAnswerTimesOut() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, (c, m) -> {})) {
      try (TuglineClient c = TuglineClient.builder(srv.url()).token(TOKEN).requestTimeout(Duration.ofMillis(300)).connect()) {
        long t0 = System.nanoTime();
        assertThrows(TuglineTimeoutException.class, () -> c.initialize());
        assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0) < 5000);
      }
    }
  }

  @Test
  void serverErrorsCarryTheCode() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, (c, m) -> c.error(m, -32004, "unknown session"))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        TuglineException e = assertThrows(TuglineException.class, () -> c.steer("nope", "hi"));
        assertEquals(-32004, e.code());
        assertTrue(e.getMessage().contains("unknown session"));
      }
    }
  }

  @Test
  void aLostConnectionFailsPendingRequestsAndLaterCalls() throws Exception {
    Script script = (c, req) -> c.drop();
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        assertThrows(TuglineConnectionException.class, () -> c.prompt("s1", "go"));
        assertFalse(c.isOpen());
        assertThrows(TuglineConnectionException.class, () -> c.initialize());
      }
    }
  }

  @Test
  void aResponseSentJustBeforeTheCloseIsStillDelivered() throws Exception {
    Script script = (c, req) -> {
      c.reply(req, summary("end_turn", "last words"));
      c.close(1001);
    };
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        assertEquals("last words", c.prompt("s1", "go").finalText());
      }
    }
  }

  @Test
  void anOversizedMessageClosesTheConnection() throws Exception {
    Script script = (c, req) -> c.event("s1", ev("text_delta", "text", "x".repeat(5000)));
    try (FakeServer srv = new FakeServer(TOKEN, sessions(script))) {
      try (TuglineClient c = TuglineClient.builder(srv.url()).token(TOKEN).maxMessageBytes(2048).connect()) {
        TuglineConnectionException e = assertThrows(TuglineConnectionException.class, () -> c.prompt("s1", "go"));
        assertTrue(e.getMessage().contains("larger than"), e.getMessage());
        assertFalse(c.isOpen());
      }
    }
  }

  @Test
  void anOversizedOutgoingMessageIsRefused() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      try (TuglineClient c = TuglineClient.builder(srv.url()).token(TOKEN).maxMessageBytes(2048).connect()) {
        assertThrows(IllegalArgumentException.class, () -> c.prompt("s1", "x".repeat(5000)));
        assertTrue(c.isOpen());
      }
    }
  }

  @Test
  void connectingToNothingFailsFastWithACleanError() {
    TuglineConnectionException e = assertThrows(TuglineConnectionException.class, () -> TuglineClient.builder("ws://127.0.0.1:1").token(TOKEN).connectTimeout(Duration.ofSeconds(3)).connect());
    assertTrue(e.getMessage().startsWith("could not connect to ws://127.0.0.1:1"), e.getMessage());
  }

  @Test
  void closeIsIdempotentAndFailsWaiters() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      TuglineClient c = connect(srv, ClientHandlers.none());
      CompletableFuture<RunSummary> f = c.promptAsync("s1", "go", null);
      c.close();
      c.close();
      ExecutionException e = assertThrows(ExecutionException.class, () -> f.get(5, TimeUnit.SECONDS));
      assertInstanceOf(TuglineConnectionException.class, e.getCause());
      assertFalse(c.isOpen());
    }
  }

  // ------------------------------------------------------------------ helpers of the API

  @Test
  void createSessionRejectsNothingButSendsOnlyWhatIsSet() throws Exception {
    try (FakeServer srv = new FakeServer(TOKEN, sessions((c, r) -> {}))) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        c.createSession(null, null, null);
        assertEquals(Map.of(), waitFor(srv, "session/create").get("params"));
      }
    }
  }

  @Test
  void permissionModeNamesMatchTheProtocol() {
    assertEquals(List.of("ask", "acceptEdits", "plan", "auto", "yolo"), java.util.Arrays.stream(PermissionMode.values()).map(PermissionMode::wire).toList());
    for (PermissionMode m : PermissionMode.values()) assertEquals(m, PermissionMode.fromWire(m.wire()));
    IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> PermissionMode.fromWire("bypass"));
    assertTrue(e.getMessage().contains("ask | acceptEdits | plan | auto | yolo"));
  }

  @Test
  void setModeSteerListAndRunHelpers() throws Exception {
    FakeServer.Handler h = (c, m) -> {
      Map<String, Object> p = Json.asMap(m.get("params"));
      switch (Json.str(m, "method")) {
        case "config/set":
          c.reply(m, Map.of("ok", true, "value", "ask")); // managed policy refused yolo: ask is in force
          break;
        case "session/steer":
          c.reply(m, Map.of("queued", false));
          break;
        case "session/list":
          c.reply(m, Map.of("live", List.of(Map.of("sessionId", "s1", "workspace", "/w", "model", "m", "mode", "ask", "running", true, "createdAt", "t")), "saved", List.of(Map.of("sessionId", "old", "mtime", "t", "firstPrompt", "hi"))));
          break;
        case "checkpoints/list":
          c.reply(m, Map.of("checkpoints", List.of(Map.of("id", "c1"))));
          break;
        case "jobs/list":
          c.reply(m, Map.of("jobs", List.of()));
          break;
        case "session/create":
          c.reply(m, Map.of("sessionId", "s2", "workspace", Json.str(p, "workspace"), "model", "m", "mode", "ask", "running", false, "createdAt", "t"));
          break;
        case "session/prompt":
          c.reply(m, summary("end_turn", "one-shot"));
          break;
        case "session/delete":
          c.reply(m, Map.of("deleted", true));
          break;
        default:
          c.error(m, -32601, "unknown");
      }
    };
    try (FakeServer srv = new FakeServer(TOKEN, h)) {
      try (TuglineClient c = connect(srv, ClientHandlers.none())) {
        assertEquals(PermissionMode.ASK, c.setMode("s1", PermissionMode.YOLO), "the mode now in effect is returned");
        assertEquals(Map.of("sessionId", "s1", "key", "permissionMode", "value", "yolo"), waitFor(srv, "config/set").get("params"));
        assertFalse(c.steer("s1", "also this"));
        TuglineClient.SessionList l = c.listSessions(null);
        assertEquals(1, l.live().size());
        assertTrue(l.live().get(0).running());
        assertEquals("old", l.saved().get(0).get("sessionId"));
        assertEquals(1, c.checkpoints("s1").size());
        assertEquals(0, c.jobs("s1").size());
        assertEquals("one-shot", c.run("/w", PermissionMode.PLAN, "hi", null).finalText());
        assertEquals("session/delete", srv.methods().get(srv.methods().size() - 1), "run() cleans up its session");
      }
    }
  }
}
