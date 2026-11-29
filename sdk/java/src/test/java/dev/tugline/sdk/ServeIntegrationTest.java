package dev.tugline.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;

/**
 * The client against a real {@code tug serve}. Started by scripts/sdk-java-serve.mjs (through {@code npm run sdk:java}
 * or test/platform-sdk.test.ts), which runs the server with a mock LLM and {@code agent.review: "off"} (these tests
 * test the SDK's protocol; a reviewed run is ServeReviewIntegrationTest) and sets TUG_SERVER_URL, TUG_SERVER_TOKEN and
 * TUG_TEST_WORKSPACE. The mock LLM makes one bash call ({@code echo java > java-made.txt}) and then answers "JAVA-OK".
 * Without those variables the tests are skipped.
 */
class ServeIntegrationTest {
  private static String env(String k) {
    String v = System.getenv(k);
    assumeTrue(v != null && !v.isEmpty(), k + " is not set: run through npm run sdk:java or test/platform-sdk.test.ts");
    return v;
  }

  @Test
  void promptEventsAndPermission() throws Exception {
    String ws = env("TUG_TEST_WORKSPACE");
    List<String> asked = new CopyOnWriteArrayList<>();
    ClientHandlers h = ClientHandlers.none().onPermission((sid, req) -> {
      asked.add(req.tool());
      return PermissionAnswer.allow();
    });
    try (TuglineClient c = TuglineClient.connect(env("TUG_SERVER_URL"), env("TUG_SERVER_TOKEN"), h)) {
      assertEquals("tugline", c.initialize().server());
      SessionInfo s = c.createSession(ws, PermissionMode.ASK, null);
      assertEquals("ask", s.mode());
      List<String> types = new ArrayList<>();
      RunSummary r = c.prompt(s.sessionId(), "run the check", e -> types.add(e.type()));
      assertEquals("end_turn", r.stopReason());
      assertTrue(r.finalText().contains("JAVA-OK"), r.finalText());
      assertEquals(List.of("bash"), asked);
      for (String t : List.of("run_start", "tool_start", "tool_end", "run_end")) assertTrue(types.contains(t), t + " in " + types);
      assertTrue(Files.exists(Path.of(ws, "java-made.txt")));
      assertTrue(c.deleteSession(s.sessionId()));
    }
  }

  @Test
  void aWrongTokenIsRejected() {
    String url = env("TUG_SERVER_URL");
    TuglineException e = assertThrows(TuglineException.class, () -> TuglineClient.connect(url, "wrong-token"));
    assertFalse(e.getMessage().contains("wrong-token"));
  }

  @Test
  void noHandlerMeansDeny() throws Exception {
    try (TuglineClient c = TuglineClient.connect(env("TUG_SERVER_URL"), env("TUG_SERVER_TOKEN"))) {
      SessionInfo s = c.createSession(env("TUG_TEST_WORKSPACE"), PermissionMode.ASK, null);
      RunSummary r = c.prompt(s.sessionId(), "run the check again");
      assertEquals(1, r.stats().refusals());
    }
  }

  @Test
  void aHandlerThatThrowsMeansDeny() throws Exception {
    ClientHandlers h = ClientHandlers.none().onPermission((sid, req) -> {
      throw new IllegalStateException("the approval UI crashed");
    });
    try (TuglineClient c = TuglineClient.connect(env("TUG_SERVER_URL"), env("TUG_SERVER_TOKEN"), h)) {
      SessionInfo s = c.createSession(env("TUG_TEST_WORKSPACE"), PermissionMode.ASK, null);
      assertEquals(1, c.prompt(s.sessionId(), "run the check a third time").stats().refusals());
    }
  }

  @Test
  void setModeReturnsTheModeInForce() throws Exception {
    try (TuglineClient c = TuglineClient.connect(env("TUG_SERVER_URL"), env("TUG_SERVER_TOKEN"))) {
      SessionInfo s = c.createSession(env("TUG_TEST_WORKSPACE"), PermissionMode.ASK, null);
      assertEquals(PermissionMode.PLAN, c.setMode(s.sessionId(), PermissionMode.PLAN));
      assertTrue(c.listSessions(null).live().stream().anyMatch(x -> x.sessionId().equals(s.sessionId())));
    }
  }
}
