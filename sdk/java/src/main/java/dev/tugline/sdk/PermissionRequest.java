package dev.tugline.sdk;

import java.util.Map;

/**
 * A tool call that needs the user's approval (the {@code request} of a {@code session/permission}
 * notification).
 *
 * <p>The text fields come from the model and the tools: show them to the user as such and never
 * decide from them automatically.
 *
 * @param id the request id
 * @param tool the tool name, for example {@code bash}
 * @param kind the tool kind: read, edit, execute, network, meta or mcp
 * @param title a one-line description, for example {@code Run: npm test}
 * @param detail the full command or a diff, or null
 * @param reason why the harness is asking, or null
 * @param suggestedRule the rule "always allow" would add, or null
 * @param noAlways true when no "always allow" may be offered for this request
 * @param raw the complete request as received
 */
public record PermissionRequest(
    String id, String tool, String kind, String title, String detail, String reason, String suggestedRule, boolean noAlways, Map<String, Object> raw) {

  static PermissionRequest fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    return new PermissionRequest(
        Json.str(m, "id"), Json.str(m, "tool"), Json.str(m, "kind"), Json.str(m, "title"), Json.strOrNull(m, "detail"), Json.strOrNull(m, "reason"), Json.strOrNull(m, "suggestedRule"), Json.bool(m, "noAlways"), m);
  }
}
