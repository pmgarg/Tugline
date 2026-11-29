package dev.tugline.sdk;

import java.util.Arrays;

/** The permission modes of every Tugline surface. */
public enum PermissionMode {
  /** Ask before anything that changes state. */
  ASK("ask"),
  /** File edits are allowed; commands ask. */
  ACCEPT_EDITS("acceptEdits"),
  /** Read-only planning. */
  PLAN("plan"),
  /** A safety classifier decides. */
  AUTO("auto"),
  /** No classifier and no prompts (managed policy may refuse it). */
  YOLO("yolo");

  private final String wire;

  PermissionMode(String wire) {
    this.wire = wire;
  }

  /**
   * The name used in the protocol.
   *
   * @return for example {@code "acceptEdits"}
   */
  public String wire() {
    return wire;
  }

  /**
   * Parses a protocol name.
   *
   * @param s a mode name as used by {@code tug serve}
   * @return the mode
   * @throws IllegalArgumentException for an unknown name
   */
  public static PermissionMode fromWire(String s) {
    for (PermissionMode m : values()) if (m.wire.equals(s)) return m;
    throw new IllegalArgumentException(
        "unknown permission mode \"" + s + "\": use " + String.join(" | ", Arrays.stream(values()).map(PermissionMode::wire).toArray(String[]::new)));
  }
}
