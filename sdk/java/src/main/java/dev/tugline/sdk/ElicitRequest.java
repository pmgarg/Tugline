package dev.tugline.sdk;

import java.util.List;
import java.util.Map;

/**
 * A form or URL request from an MCP server (the {@code request} of a {@code session/elicit}
 * notification).
 *
 * <p>The message and the fields are written by the server: show them as coming from the server.
 *
 * @param server the MCP server's name
 * @param mode {@code form} or {@code url}
 * @param message the server's text (untrusted)
 * @param url for {@code url} mode, the address to open, or null
 * @param fields for {@code form} mode, one parsed object per field (name, type, title, description,
 *     enum, required)
 * @param raw the complete request as received
 */
public record ElicitRequest(String server, String mode, String message, String url, List<Map<String, Object>> fields, Map<String, Object> raw) {

  static ElicitRequest fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    List<Map<String, Object>> fields = Json.asList(m.get("fields")).stream().map(Json::asMap).toList();
    return new ElicitRequest(Json.str(m, "server"), Json.str(m, "mode"), Json.str(m, "message"), Json.strOrNull(m, "url"), fields, m);
  }
}
