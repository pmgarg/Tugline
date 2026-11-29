package dev.tugline.sdk;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The answer to a {@link PermissionRequest}.
 *
 * <p>A handler that throws or returns {@code null} is treated as {@link #deny(String)}: the client
 * never approves anything by default.
 *
 * @param allowed true to let the call run
 * @param always true to also remember the decision as a rule (only meaningful when allowed)
 * @param feedback for a denial, a note the model sees, or null
 */
public record PermissionAnswer(boolean allowed, boolean always, String feedback) {
  /**
   * Allows this call.
   *
   * @return an allow answer
   */
  public static PermissionAnswer allow() {
    return new PermissionAnswer(true, false, null);
  }

  /**
   * Allows this call and remembers the decision.
   *
   * @return an allow-always answer (the server ignores it where {@code noAlways} is set)
   */
  public static PermissionAnswer allowAlways() {
    return new PermissionAnswer(true, true, null);
  }

  /**
   * Denies this call.
   *
   * @return a deny answer
   */
  public static PermissionAnswer deny() {
    return new PermissionAnswer(false, false, null);
  }

  /**
   * Denies this call and tells the model why.
   *
   * @param feedback a note for the model
   * @return a deny answer
   */
  public static PermissionAnswer deny(String feedback) {
    return new PermissionAnswer(false, false, feedback);
  }

  Map<String, Object> toWire() {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("decision", allowed ? "allow" : "deny");
    if (allowed && always) m.put("always", Boolean.TRUE);
    if (!allowed && feedback != null) m.put("feedback", feedback);
    return m;
  }
}
