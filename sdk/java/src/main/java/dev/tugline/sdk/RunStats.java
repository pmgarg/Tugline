package dev.tugline.sdk;

import java.util.List;
import java.util.Map;

/**
 * Counters of one run.
 *
 * @param turns model turns
 * @param llmCalls model calls
 * @param toolCalls tool calls
 * @param toolErrors tool calls that failed
 * @param refusals tool calls the permission engine or the user refused
 * @param promptTokens prompt tokens used
 * @param completionTokens completion tokens used
 * @param costUsd estimated cost in US dollars
 * @param durationMs wall-clock time of the run
 * @param filesChanged paths the run changed
 * @param raw the complete object as received (more counters may be present)
 */
public record RunStats(
    long turns, long llmCalls, long toolCalls, long toolErrors, long refusals, long promptTokens, long completionTokens, double costUsd, long durationMs, List<String> filesChanged, Map<String, Object> raw) {

  static RunStats fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    List<String> files = Json.asList(m.get("filesChanged")).stream().filter(String.class::isInstance).map(String.class::cast).toList();
    return new RunStats(
        Json.lng(m, "turns"), Json.lng(m, "llmCalls"), Json.lng(m, "toolCalls"), Json.lng(m, "toolErrors"), Json.lng(m, "refusals"), Json.lng(m, "promptTokens"), Json.lng(m, "completionTokens"), Json.dbl(m, "costUsd"), Json.lng(m, "durationMs"), files, m);
  }
}
