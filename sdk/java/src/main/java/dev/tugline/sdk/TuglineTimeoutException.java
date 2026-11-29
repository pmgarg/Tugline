package dev.tugline.sdk;

/** A request got no answer within its time limit. */
public class TuglineTimeoutException extends TuglineException {
  private static final long serialVersionUID = 1L;

  /**
   * Creates the exception.
   *
   * @param message what timed out
   */
  public TuglineTimeoutException(String message) {
    super(0, message, null);
  }
}
