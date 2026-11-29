package dev.tugline.sdk;

/** The connection could not be made, was refused, or was lost. */
public class TuglineConnectionException extends TuglineException {
  private static final long serialVersionUID = 1L;

  /**
   * Creates the exception.
   *
   * @param message what happened (must not contain secrets)
   */
  public TuglineConnectionException(String message) {
    super(0, message, null);
  }

  /**
   * Creates the exception with a cause.
   *
   * @param message what happened (must not contain secrets)
   * @param cause the underlying failure
   */
  public TuglineConnectionException(String message, Throwable cause) {
    super(0, message, null, cause);
  }
}
