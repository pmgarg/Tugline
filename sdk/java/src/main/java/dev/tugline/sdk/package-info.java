/**
 * The Tugline Java SDK: a client for {@code tug serve} (JSON-RPC 2.0 over WebSocket) that needs
 * nothing but the JDK (17 or later).
 *
 * <p>Start with {@link dev.tugline.sdk.TuglineClient#builder(String)}. Events arrive as {@link
 * dev.tugline.sdk.AgentEvent}; approvals, questions, plans and MCP forms go to the handlers in
 * {@link dev.tugline.sdk.ClientHandlers}, and an exception, a {@code null} answer or a timeout in
 * any of them is a refusal (deny, empty answer, reject, cancel).
 *
 * <p>The protocol is described in {@code src/server/protocol.ts} of the Tugline repository; the
 * TypeScript ({@code tugline/sdk}) and Python ({@code sdk/python}) clients speak the same one and
 * are checked against this one by the cross-SDK contract test.
 */
package dev.tugline.sdk;
