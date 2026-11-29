package dev.tugline.sdk;

import java.util.List;

/**
 * What a client does when the server streams an event or needs an answer from the user. Immutable;
 * each {@code on...} method returns a copy with that handler set.
 *
 * <p>Interaction handlers (permission, ask, plan, elicit) fail closed:
 *
 * <ul>
 *   <li>no handler: permission is denied, an ask is answered with {@code ""}, a plan is not
 *       approved, an elicitation is declined;
 *   <li>a handler that throws, returns {@code null} or does not answer within the client's
 *       interaction timeout: permission is denied, the ask answer is {@code ""}, the plan is not
 *       approved, the elicitation is cancelled.
 * </ul>
 *
 * <p>Event listeners run in order on one thread; an exception from a listener is ignored and does
 * not affect the run. Interaction handlers run on separate threads, so a handler that waits for a
 * person does not hold up the event stream.
 */
public final class ClientHandlers {
  /** Receives every event of every session this connection is subscribed to. */
  @FunctionalInterface
  public interface EventListener {
    /**
     * Called for each event, in the order the server sent them.
     *
     * @param sessionId the session the event belongs to
     * @param event the event
     */
    void onEvent(String sessionId, AgentEvent event);
  }

  /** Decides whether a tool call may run. */
  @FunctionalInterface
  public interface PermissionHandler {
    /**
     * Decides one request. Throwing or returning null denies it.
     *
     * @param sessionId the session
     * @param request what the agent wants to do
     * @return the answer
     * @throws Exception to deny
     */
    PermissionAnswer onPermission(String sessionId, PermissionRequest request) throws Exception;
  }

  /** Answers a question the agent asks the user. */
  @FunctionalInterface
  public interface AskHandler {
    /**
     * Answers one question. Throwing or returning null answers with the empty string.
     *
     * @param sessionId the session
     * @param question the question
     * @param options suggested answers (may be empty)
     * @return the answer text
     * @throws Exception to give the empty answer
     */
    String onAsk(String sessionId, String question, List<String> options) throws Exception;
  }

  /** Approves or rejects a plan. */
  @FunctionalInterface
  public interface PlanHandler {
    /**
     * Decides on one plan. Throwing rejects it.
     *
     * @param sessionId the session
     * @param plan the plan text
     * @return true to approve it
     * @throws Exception to reject the plan
     */
    boolean onPlan(String sessionId, String plan) throws Exception;
  }

  /** Answers a form or URL request from an MCP server. */
  @FunctionalInterface
  public interface ElicitHandler {
    /**
     * Answers one request. Throwing or returning null cancels it.
     *
     * @param sessionId the session
     * @param request the request
     * @return the answer
     * @throws Exception to cancel the request
     */
    ElicitAnswer onElicit(String sessionId, ElicitRequest request) throws Exception;
  }

  private final EventListener event;
  private final PermissionHandler permission;
  private final AskHandler ask;
  private final PlanHandler plan;
  private final ElicitHandler elicit;

  private ClientHandlers(EventListener event, PermissionHandler permission, AskHandler ask, PlanHandler plan, ElicitHandler elicit) {
    this.event = event;
    this.permission = permission;
    this.ask = ask;
    this.plan = plan;
    this.elicit = elicit;
  }

  /**
   * No handlers: events are dropped and every interaction is declined.
   *
   * @return the empty set of handlers
   */
  public static ClientHandlers none() {
    return new ClientHandlers(null, null, null, null, null);
  }

  /**
   * Sets the event listener.
   *
   * @param h the listener
   * @return a copy with the listener set
   */
  public ClientHandlers onEvent(EventListener h) {
    return new ClientHandlers(h, permission, ask, plan, elicit);
  }

  /**
   * Sets the permission handler.
   *
   * @param h the handler
   * @return a copy with the handler set
   */
  public ClientHandlers onPermission(PermissionHandler h) {
    return new ClientHandlers(event, h, ask, plan, elicit);
  }

  /**
   * Sets the question handler.
   *
   * @param h the handler
   * @return a copy with the handler set
   */
  public ClientHandlers onAsk(AskHandler h) {
    return new ClientHandlers(event, permission, h, plan, elicit);
  }

  /**
   * Sets the plan handler.
   *
   * @param h the handler
   * @return a copy with the handler set
   */
  public ClientHandlers onPlan(PlanHandler h) {
    return new ClientHandlers(event, permission, ask, h, elicit);
  }

  /**
   * Sets the elicitation handler.
   *
   * @param h the handler
   * @return a copy with the handler set
   */
  public ClientHandlers onElicit(ElicitHandler h) {
    return new ClientHandlers(event, permission, ask, plan, h);
  }

  EventListener event() {
    return event;
  }

  PermissionHandler permission() {
    return permission;
  }

  AskHandler ask() {
    return ask;
  }

  PlanHandler plan() {
    return plan;
  }

  ElicitHandler elicit() {
    return elicit;
  }
}
