package dev.tugline.sdk;

import java.util.Map;

/**
 * The result of a prompt.
 *
 * @param runId the run id
 * @param stopReason why the run ended: {@code end_turn}, {@code max_turns}, {@code aborted},
 *     {@code budget}, {@code blocked}, ...
 * @param finalText the model's last text
 * @param stats the run's counters
 * @param raw the complete object as received
 */
public record RunSummary(String runId, String stopReason, String finalText, RunStats stats, Map<String, Object> raw) {

  static RunSummary fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    return new RunSummary(Json.str(m, "runId"), Json.str(m, "stopReason"), Json.str(m, "finalText"), RunStats.fromJson(m.get("stats")), m);
  }
}
