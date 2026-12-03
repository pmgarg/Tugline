package dev.tugline.sdk;

import java.util.Map;

/**
 * What {@code initialize} reports about the server.
 *
 * @param server the server name ({@code tugline})
 * @param version the server's version
 * @param protocol the protocol version
 * @param capabilities feature flags (sessions, steer, checkpoints, jobs, commands, elicitation,
 *     remote)
 */
public record ServerInfo(String server, String version, long protocol, Map<String, Object> capabilities) {

  static ServerInfo fromJson(Object o) {
    Map<String, Object> m = Json.asMap(o);
    return new ServerInfo(Json.str(m, "server"), Json.str(m, "version"), Json.lng(m, "protocol"), Json.asMap(m.get("capabilities")));
  }
}
