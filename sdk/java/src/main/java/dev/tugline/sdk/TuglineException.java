package dev.tugline.sdk;

import java.util.Map;

/**
 * An error from the Tugline server or the connection to it. Unchecked.
 *
 * <p>Server errors carry the JSON-RPC {@link #code()} (for example {@code -32001} unauthorized,
 * {@code -32004} unknown session). Connection problems use {@link TuglineConnectionException} and
 * {@link TuglineTimeoutException}, whose code is 0. Messages never contain the token.
 */
public class TuglineException extends RuntimeException {
  private static final long serialVersionUID = 1L;

  /** JSON-RPC code: the request was not authorised. */
  public static final int UNAUTHORIZED = -32001;

  /** The JSON-RPC error code, or 0 for a local error. */
  private final int code;
  /** The server's error data (not serialised). */
  private final transient Object data;

  /**
   * Creates the exception.
   *
   * @param code the JSON-RPC error code, or 0 when the error did not come from the server
   * @param message a description (must not contain secrets)
   * @param data the optional {@code data} member of the JSON-RPC error
   */
  public TuglineException(int code, String message, Object data) {
    this(code, message, data, null);
  }

  /**
   * Creates the exception with a cause.
   *
   * @param code the JSON-RPC error code, or 0 when the error did not come from the server
   * @param message a description (must not contain secrets)
   * @param data the optional {@code data} member of the JSON-RPC error
   * @param cause the underlying failure, or null
   */
  public TuglineException(int code, String message, Object data, Throwable cause) {
    super(code != 0 ? message + " (code " + code + ")" : message, cause);
    this.code = code;
    this.data = data;
  }

  /**
   * The JSON-RPC error code.
   *
   * @return the code, or 0 for a local (connection, timeout) error
   */
  public int code() {
    return code;
  }

  /**
   * The server's extra error data, if any.
   *
   * @return the parsed {@code data} member, or null
   */
  public Object data() {
    return data;
  }

  static TuglineException fromError(Map<String, Object> error) {
    long c = Json.lng(error, "code");
    String m = Json.str(error, "message");
    return new TuglineException((int) (c == 0 ? -1 : c), m.isEmpty() ? "error" : m, error.get("data"));
  }
}
