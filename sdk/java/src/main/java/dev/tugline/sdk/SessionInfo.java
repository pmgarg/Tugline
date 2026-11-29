package dev.tugline.sdk;

import java.util.Map;

/**
 * A live session on the server.
 *
 * @param sessionId the session id
 * @param workspace the workspace directory on the server
 * @param model the model name
 * @param mode the permission mode in force (a protocol name, see {@link PermissionMode#fromWire})
 * @param running whether a run is in progress
 * @param createdAt creation time (ISO 8601)
 * @param journal the journal path, or null
 * @param raw the complete object as received
 */
public record SessionInfo(String sessionId, String workspace, String model, String mode, boolean running, String createdAt, String journal, Map<String, Object> raw) {

  static SessionInfo fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    return new SessionInfo(Json.str(m, "sessionId"), Json.str(m, "workspace"), Json.str(m, "model"), Json.str(m, "mode"), Json.bool(m, "running"), Json.str(m, "createdAt"), Json.strOrNull(m, "journal"), m);
  }
}
