package dev.tugline.sdk;

import java.util.Map;

/**
 * An event of a run, as streamed by the server ({@code session/event}).
 *
 * <p>The common events have their own record; every other type (and any type a newer server adds)
 * arrives as {@link Other}, so a client never breaks on an unknown event. Every event keeps the
 * complete object as received in {@link #raw()}.
 *
 * <pre>{@code
 * client.prompt(id, "fix it", e -> {
 *   if (e instanceof AgentEvent.TextDelta t) System.out.print(t.text());
 *   else if (e instanceof AgentEvent.ToolEnd t && !t.ok()) System.err.println(t.name() + " failed");
 * });
 * }</pre>
 */
public sealed interface AgentEvent {
  /**
   * The event type as sent by the server, for example {@code text_delta}.
   *
   * @return the type
   */
  String type();

  /**
   * The complete event object as received.
   *
   * @return an unmodifiable map
   */
  Map<String, Object> raw();

  /**
   * A run started.
   *
   * @param runId the run id
   * @param prompt the prompt
   * @param model the model name
   * @param raw the complete event
   */
  record RunStart(String runId, String prompt, String model, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "run_start";
    }
  }

  /**
   * A model turn started.
   *
   * @param turn the turn number
   * @param raw the complete event
   */
  record TurnStart(long turn, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "turn_start";
    }
  }

  /**
   * A piece of the model's reply text.
   *
   * @param text the text
   * @param raw the complete event
   */
  record TextDelta(String text, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "text_delta";
    }
  }

  /**
   * A piece of the model's reasoning text.
   *
   * @param text the text
   * @param raw the complete event
   */
  record ReasoningDelta(String text, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "reasoning_delta";
    }
  }

  /**
   * A tool call started.
   *
   * @param id the tool call id
   * @param name the tool name
   * @param args the arguments as parsed JSON
   * @param title a one-line description
   * @param raw the complete event
   */
  record ToolStart(String id, String name, Object args, String title, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "tool_start";
    }
  }

  /**
   * A tool call finished.
   *
   * @param id the tool call id
   * @param name the tool name
   * @param ok whether it succeeded
   * @param output what the tool returned to the model
   * @param durationMs how long it took
   * @param raw the complete event
   */
  record ToolEnd(String id, String name, boolean ok, String output, long durationMs, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "tool_end";
    }
  }

  /**
   * An approval was decided (by a client, a rule or the classifier).
   *
   * @param tool the tool name
   * @param allowed whether the call was allowed
   * @param auto whether it was decided without a person
   * @param raw the complete event
   */
  record PermissionDecision(String tool, boolean allowed, boolean auto, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "permission";
    }
  }

  /**
   * A tool call was refused before it ran.
   *
   * @param tool the tool name
   * @param reason why it was refused
   * @param raw the complete event
   */
  record Refusal(String tool, String reason, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "refusal";
    }
  }

  /**
   * A message from the harness.
   *
   * @param level {@code info}, {@code warn} or {@code error}
   * @param message the text
   * @param raw the complete event
   */
  record Notice(String level, String message, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "notice";
    }
  }

  /**
   * The run ended.
   *
   * @param stopReason why: {@code end_turn}, {@code aborted}, {@code budget}, ...
   * @param finalText the model's last text
   * @param stats the run's counters
   * @param raw the complete event
   */
  record RunEnd(String stopReason, String finalText, RunStats stats, Map<String, Object> raw) implements AgentEvent {
    @Override
    public String type() {
      return "run_end";
    }
  }

  /**
   * Any other event type; read its members from {@link #raw()}.
   *
   * @param type the event type as sent by the server
   * @param raw the complete event
   */
  record Other(String type, Map<String, Object> raw) implements AgentEvent {}

  /**
   * Builds the typed event for a parsed {@code event} object.
   *
   * @param o the parsed JSON object (anything else yields an {@link Other} with type {@code ""})
   * @return the event
   */
  static AgentEvent fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    String t = Json.str(m, "type");
    switch (t) {
      case "run_start":
        return new RunStart(Json.str(m, "runId"), Json.str(m, "prompt"), Json.str(m, "model"), m);
      case "turn_start":
        return new TurnStart(Json.lng(m, "turn"), m);
      case "text_delta":
        return new TextDelta(Json.str(m, "text"), m);
      case "reasoning_delta":
        return new ReasoningDelta(Json.str(m, "text"), m);
      case "tool_start":
        return new ToolStart(Json.str(m, "id"), Json.str(m, "name"), m.get("args"), Json.str(m, "title"), m);
      case "tool_end":
        return new ToolEnd(Json.str(m, "id"), Json.str(m, "name"), Json.bool(m, "ok"), Json.str(m, "output"), Json.lng(m, "durationMs"), m);
      case "permission":
        return new PermissionDecision(Json.str(Json.asMap(m.get("request")), "tool"), "allow".equals(Json.str(Json.asMap(m.get("answer")), "decision")), Json.bool(m, "auto"), m);
      case "refusal":
        return new Refusal(Json.str(m, "tool"), Json.str(m, "reason"), m);
      case "notice":
        return new Notice(Json.str(m, "level"), Json.str(m, "message"), m);
      case "run_end":
        return new RunEnd(Json.str(m, "stopReason"), Json.str(m, "finalText"), RunStats.fromJson(m.get("stats")), m);
      default:
        return new Other(t, m);
    }
  }
}
