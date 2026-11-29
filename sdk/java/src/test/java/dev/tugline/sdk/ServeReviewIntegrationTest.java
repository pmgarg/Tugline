package dev.tugline.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.stream.Collectors;
import org.junit.jupiter.api.Test;

/**
 * The client against a real {@code tug serve} with the in-product reviewer on (the default, {@code agent.review:
 * "auto"}). Started by scripts/sdk-java-serve.mjs (through {@code npm run sdk:java} or test/platform-sdk.test.ts),
 * which sets TUG_REVIEW_SERVER_URL, TUG_REVIEW_SERVER_TOKEN and TUG_REVIEW_TEST_WORKSPACE. The mock LLM: the agent runs
 * one bash call and answers; the reviewer reads the workspace's .env (an "ask", never put to the client), asks for one
 * fix, the agent answers again, and the second review passes. Without those variables the test is skipped.
 */
class ServeReviewIntegrationTest {
  private static String env(String k) {
    String v = System.getenv(k);
    assumeTrue(v != null && !v.isEmpty(), k + " is not set: run through npm run sdk:java or test/platform-sdk.test.ts");
    return v;
  }

  @Test
  void aReviewedRunStreamsTheReviewAndAsksOnlyForTheAgentsOwnCalls() throws Exception {
    String ws = env("TUG_REVIEW_TEST_WORKSPACE");
    List<String> asked = new CopyOnWriteArrayList<>();
    ClientHandlers h = ClientHandlers.none().onPermission((sid, req) -> {
      asked.add(req.tool());
      return PermissionAnswer.allow();
    });
    try (TuglineClient c = TuglineClient.connect(env("TUG_REVIEW_SERVER_URL"), env("TUG_REVIEW_SERVER_TOKEN"), h)) {
      SessionInfo s = c.createSession(ws, PermissionMode.ASK, null);
      List<AgentEvent> events = new CopyOnWriteArrayList<>();
      RunSummary r = c.prompt(s.sessionId(), "run the check", events::add);
      assertEquals("end_turn", r.stopReason());
      assertTrue(r.finalText().contains("JAVA-FIXED"), r.finalText());
      assertTrue(r.finalText().contains("Reviewed: passed"), r.finalText());
      // the agent's bash call is the only approval the client sees: the reviewer's read of .env (an "ask") is denied
      // inside the server (the reviewer may never ask a person), not forwarded to this handler
      assertEquals(List.of("bash"), asked);
      assertTrue(Files.exists(Path.of(ws, "java-made.txt")));

      // review events arrive as generic events (AgentEvent.Other) with their members in raw()
      List<AgentEvent> reviews = events.stream().filter(e -> e.type().equals("review")).collect(Collectors.toList());
      for (AgentEvent e : reviews) assertTrue(e instanceof AgentEvent.Other, e.getClass().getName());
      List<String> phases = reviews.stream().map(e -> Json.str(e.raw(), "phase")).collect(Collectors.toList());
      assertEquals(List.of("start", "verdict", "start", "verdict", "end"), phases);
      List<String> verdicts = reviews.stream().filter(e -> "verdict".equals(Json.str(e.raw(), "phase"))).map(e -> Json.str(e.raw(), "verdict")).collect(Collectors.toList());
      assertEquals(List.of("needs_work", "pass"), verdicts);
      Map<String, Object> firstVerdict = reviews.get(1).raw();
      assertTrue(String.valueOf(firstVerdict.get("issues")).contains("JAVA-REVIEW-ISSUE"), String.valueOf(firstVerdict));
      Map<String, Object> outcome = Json.asMap(reviews.get(4).raw().get("outcome"));
      assertEquals("passed", Json.str(outcome, "status"));
      assertEquals(2L, Json.lng(outcome, "rounds"));

      // the run's own events still frame the run, and it ends after the last review
      List<String> types = events.stream().map(AgentEvent::type).collect(Collectors.toList());
      for (String t : List.of("run_start", "tool_start", "tool_end", "run_end")) assertTrue(types.contains(t), t + " in " + types);
      assertTrue(types.lastIndexOf("review") < types.lastIndexOf("run_end"), String.valueOf(types));
      assertTrue(c.deleteSession(s.sessionId()));
    }
  }
}
