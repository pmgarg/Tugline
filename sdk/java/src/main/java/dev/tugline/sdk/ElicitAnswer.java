package dev.tugline.sdk;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The answer to an {@link ElicitRequest}.
 *
 * <p>A handler that throws or returns {@code null} is treated as {@link #cancel()}; with no
 * handler at all the request is {@link #decline() declined}.
 *
 * @param action {@code accept}, {@code decline} or {@code cancel}
 * @param content for {@code accept}, the field values (strings, numbers, booleans or lists of
 *     strings), or null
 */
public record ElicitAnswer(String action, Map<String, Object> content) {
  /**
   * Accepts a form with the given values.
   *
   * @param content field name to value
   * @return an accept answer
   */
  public static ElicitAnswer accept(Map<String, Object> content) {
    return new ElicitAnswer("accept", content == null ? Map.of() : content);
  }

  /**
   * Accepts a URL request (the user opened it) or a form with no fields.
   *
   * @return an accept answer with no content
   */
  public static ElicitAnswer accept() {
    return new ElicitAnswer("accept", Map.of());
  }

  /**
   * Declines the request.
   *
   * @return a decline answer
   */
  public static ElicitAnswer decline() {
    return new ElicitAnswer("decline", null);
  }

  /**
   * Cancels the request.
   *
   * @return a cancel answer
   */
  public static ElicitAnswer cancel() {
    return new ElicitAnswer("cancel", null);
  }

  Map<String, Object> toWire() {
    String a = "accept".equals(action) || "cancel".equals(action) ? action : "decline";
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("action", a);
    if ("accept".equals(a) && content != null) m.put("content", content);
    return m;
  }
}
