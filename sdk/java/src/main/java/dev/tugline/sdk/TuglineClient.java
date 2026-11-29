package dev.tugline.sdk;

import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.ThreadPoolExecutor.DiscardPolicy;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.Function;
import javax.net.ssl.SSLContext;

/**
 * A client for {@code tug serve}: JSON-RPC 2.0 over a WebSocket, using only the JDK.
 *
 * <pre>{@code
 * try (TuglineClient c = TuglineClient.builder("ws://127.0.0.1:7878")
 *         .token(System.getenv("TUG_SERVER_TOKEN"))
 *         .handlers(ClientHandlers.none()
 *             .onPermission((sid, req) -> req.kind().equals("read") ? PermissionAnswer.allow() : PermissionAnswer.deny()))
 *         .connect()) {
 *   SessionInfo s = c.createSession("/path/to/repo", PermissionMode.ASK, null);
 *   RunSummary r = c.prompt(s.sessionId(), "Fix the failing test", e -> {
 *     if (e instanceof AgentEvent.TextDelta t) System.out.print(t.text());
 *   });
 *   System.out.println(r.stopReason());
 * }
 * }</pre>
 *
 * <p><b>Safety.</b> The client never approves anything by itself: a permission request with no
 * handler, a handler that throws, returns {@code null} or is too slow is denied (see {@link
 * ClientHandlers}). The token is sent once, in the {@code auth} message, and is never logged or put
 * in an exception message or {@link #toString()}. Certificates and host names of {@code wss://}
 * servers are verified by the JDK; plain {@code ws://} is accepted only for loopback addresses
 * unless {@link Builder#allowInsecureRemote(boolean)} is set. Every wait has a time limit, every
 * message a size limit, and the inbound queue is bounded (a slow event listener slows the socket
 * down instead of filling memory).
 *
 * <p>The client is thread safe. Do not call blocking methods from an event listener (that thread
 * delivers the answers): use {@link #promptAsync} or another thread. Interaction handlers may block.
 */
public final class TuglineClient implements AutoCloseable {
  /** The client name sent with {@code initialize}. */
  public static final String CLIENT_NAME = "tugline-java/1.0.0";

  private static final int MAX_PENDING = 1024;
  private static final int INBOX_CAPACITY = 1024;
  private static final String CLOSED = new String("<closed>"); // identity sentinel, never equal to a real message

  /** Total size of the messages waiting in the inbox (in characters) before the socket is slowed down. */
  private static final long INBOX_BUDGET = 64L * 1024 * 1024;

  private static final ScheduledExecutorService TIMER = newTimer();

  private static ScheduledExecutorService newTimer() {
    ScheduledThreadPoolExecutor t =
        new ScheduledThreadPoolExecutor(
            1,
            r -> {
              Thread th = new Thread(r, "tugline-timer");
              th.setDaemon(true);
              return th;
            });
    t.setRemoveOnCancelPolicy(true);
    return t;
  }

  // ------------------------------------------------------------------ builder

  /** Configures and opens a {@link TuglineClient}. */
  public static final class Builder {
    private final String url;
    private String token;
    private ClientHandlers handlers = ClientHandlers.none();
    private Duration connectTimeout = Duration.ofSeconds(15);
    private Duration requestTimeout = Duration.ofSeconds(30);
    private Duration promptTimeout = Duration.ofMinutes(30);
    private Duration interactionTimeout = Duration.ofMinutes(5);
    private int maxMessageBytes = 32 * 1024 * 1024;
    private SSLContext sslContext;
    private ProxySelector proxy;
    private boolean allowInsecureRemote;

    private Builder(String url) {
      this.url = url;
    }

    private static Duration positive(Duration d, String what) {
      if (d == null || d.isZero() || d.isNegative()) throw new IllegalArgumentException(what + " must be a positive duration");
      return d;
    }

    /**
     * Sets the server token (as printed by {@code tug serve}). Without it the environment variable
     * {@code TUG_SERVER_TOKEN} is used.
     *
     * @param token the token
     * @return this builder
     */
    public Builder token(String token) {
      this.token = token;
      return this;
    }

    /**
     * Sets the event and interaction handlers.
     *
     * @param handlers the handlers
     * @return this builder
     */
    public Builder handlers(ClientHandlers handlers) {
      this.handlers = handlers == null ? ClientHandlers.none() : handlers;
      return this;
    }

    /**
     * Limits the time to open the connection and to authenticate (default 15 s).
     *
     * @param d a positive duration
     * @return this builder
     */
    public Builder connectTimeout(Duration d) {
      this.connectTimeout = positive(d, "connectTimeout");
      return this;
    }

    /**
     * Limits the time to wait for the answer to an ordinary request (default 30 s).
     *
     * @param d a positive duration
     * @return this builder
     */
    public Builder requestTimeout(Duration d) {
      this.requestTimeout = positive(d, "requestTimeout");
      return this;
    }

    /**
     * Limits the time one prompt may run (default 30 minutes). When it passes, the run is aborted
     * and the prompt fails with a {@link TuglineTimeoutException}.
     *
     * @param d a positive duration
     * @return this builder
     */
    public Builder promptTimeout(Duration d) {
      this.promptTimeout = positive(d, "promptTimeout");
      return this;
    }

    /**
     * Limits the time an interaction handler may take (default 5 minutes, the server's own limit).
     * After that the interaction fails closed (deny, empty answer, reject, cancel).
     *
     * @param d a positive duration
     * @return this builder
     */
    public Builder interactionTimeout(Duration d) {
      this.interactionTimeout = positive(d, "interactionTimeout");
      return this;
    }

    /**
     * Limits the size of one message in either direction (default 32 MiB). A larger inbound message
     * closes the connection.
     *
     * @param bytes the limit, at least 1024
     * @return this builder
     */
    public Builder maxMessageBytes(int bytes) {
      if (bytes < 1024) throw new IllegalArgumentException("maxMessageBytes must be at least 1024");
      this.maxMessageBytes = bytes;
      return this;
    }

    /**
     * Uses a specific TLS configuration (for a private CA). Certificate and host name checks stay
     * on: there is no option to turn them off.
     *
     * @param ctx the context
     * @return this builder
     */
    public Builder sslContext(SSLContext ctx) {
      this.sslContext = ctx;
      return this;
    }

    /**
     * Uses a specific proxy selector instead of the JVM default.
     *
     * @param p the selector
     * @return this builder
     */
    public Builder proxy(ProxySelector p) {
      this.proxy = p;
      return this;
    }

    /**
     * Allows {@code ws://} to a non-loopback host. The token then crosses the network in clear
     * text; prefer {@code wss://}, an SSH tunnel or a TLS reverse proxy. Off by default.
     *
     * @param allow true to allow it
     * @return this builder
     */
    public Builder allowInsecureRemote(boolean allow) {
      this.allowInsecureRemote = allow;
      return this;
    }

    /**
     * Connects and authenticates.
     *
     * @return the connected client
     * @throws IllegalArgumentException for an unusable URL or no token
     * @throws TuglineConnectionException if the server cannot be reached or refuses the connection
     * @throws TuglineException if the token is rejected
     */
    public TuglineClient connect() {
      return TuglineClient.open(this);
    }

    @Override
    public String toString() {
      return "TuglineClient.Builder[" + redact(url) + ", token=" + (token == null ? "unset" : "<redacted>") + "]";
    }
  }

  /**
   * Starts configuring a connection.
   *
   * @param url the server URL, {@code ws://} or {@code wss://} (no credentials in it)
   * @return a builder
   */
  public static Builder builder(String url) {
    return new Builder(url);
  }

  /**
   * Connects with defaults.
   *
   * @param url the server URL
   * @param token the server token, or null to read {@code TUG_SERVER_TOKEN}
   * @return the connected client
   */
  public static TuglineClient connect(String url, String token) {
    return builder(url).token(token).connect();
  }

  /**
   * Connects with defaults and handlers.
   *
   * @param url the server URL
   * @param token the server token, or null to read {@code TUG_SERVER_TOKEN}
   * @param handlers the event and interaction handlers
   * @return the connected client
   */
  public static TuglineClient connect(String url, String token, ClientHandlers handlers) {
    return builder(url).token(token).handlers(handlers).connect();
  }

  // ------------------------------------------------------------------ state

  private final String displayUrl;
  private final ClientHandlers handlers;
  private final Duration requestTimeout;
  private final Duration promptTimeout;
  private final Duration interactionTimeout;
  private final int maxMessageBytes;

  private volatile WebSocket ws;
  private final Object sendLock = new Object();
  private final AtomicLong nextId = new AtomicLong(1);
  private final ConcurrentHashMap<Long, CompletableFuture<Object>> pending = new ConcurrentHashMap<>();
  private final BlockingQueue<String> inbox = new ArrayBlockingQueue<>(INBOX_CAPACITY);
  private final ConcurrentHashMap<String, CopyOnWriteArrayList<Consumer<AgentEvent>>> promptListeners = new ConcurrentHashMap<>();
  private final AtomicBoolean closed = new AtomicBoolean();
  private volatile String closeReason = "the client is closed";
  private final Thread dispatcher;
  private final ThreadPoolExecutor interactions;
  private final ThreadPoolExecutor replies;
  private final AtomicLong queuedChars = new AtomicLong();

  private TuglineClient(Builder b, String displayUrl) {
    this.displayUrl = displayUrl;
    this.handlers = b.handlers;
    this.requestTimeout = b.requestTimeout;
    this.promptTimeout = b.promptTimeout;
    this.interactionTimeout = b.interactionTimeout;
    this.maxMessageBytes = b.maxMessageBytes;
    this.dispatcher = new Thread(this::dispatchLoop, "tugline-dispatch");
    this.dispatcher.setDaemon(true);
    this.interactions =
        new ThreadPoolExecutor(
            8,
            8,
            30,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(64),
            r -> {
              Thread t = new Thread(r, "tugline-interaction");
              t.setDaemon(true);
              return t;
            });
    this.interactions.allowCoreThreadTimeOut(true);
    // replies the server is waiting for; when this is full the reply is dropped and the server's own timeout denies
    this.replies =
        new ThreadPoolExecutor(
            2,
            2,
            30,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(256),
            r -> {
              Thread t = new Thread(r, "tugline-reply");
              t.setDaemon(true);
              return t;
            },
            new DiscardPolicy());
    this.replies.allowCoreThreadTimeOut(true);
  }

  private static TuglineClient open(Builder b) {
    URI uri = validateUrl(b.url, b.allowInsecureRemote);
    String token = b.token != null ? b.token : System.getenv("TUG_SERVER_TOKEN");
    if (token == null || token.isBlank()) {
      throw new IllegalArgumentException("no server token: pass token(...) or set TUG_SERVER_TOKEN");
    }
    String shown = redact(b.url);
    TuglineClient c = new TuglineClient(b, shown);
    HttpClient.Builder hb = HttpClient.newBuilder().connectTimeout(b.connectTimeout).version(HttpClient.Version.HTTP_1_1);
    if (b.sslContext != null) hb.sslContext(b.sslContext);
    if (b.proxy != null) hb.proxy(b.proxy);
    c.dispatcher.start();
    try {
      c.ws = hb.build().newWebSocketBuilder().connectTimeout(b.connectTimeout).buildAsync(uri, c.new Listener()).get(b.connectTimeout.toMillis() + 1000, TimeUnit.MILLISECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      c.shutdown("interrupted while connecting");
      throw new TuglineConnectionException("interrupted while connecting to " + shown, e);
    } catch (ExecutionException | TimeoutException e) {
      Throwable cause = e instanceof ExecutionException && e.getCause() != null ? e.getCause() : e;
      c.shutdown("could not connect");
      throw new TuglineConnectionException("could not connect to " + shown + " (" + describe(cause) + ")", cause);
    }
    try {
      Map<String, Object> p = new LinkedHashMap<>();
      p.put("token", token);
      c.await(c.requestAsync("auth", p, b.connectTimeout));
    } catch (TuglineException e) {
      c.shutdown("authentication failed");
      if (e.code() == TuglineException.UNAUTHORIZED) throw new TuglineException(e.code(), "authentication failed: the server refused the token", null);
      throw new TuglineConnectionException("authentication failed: " + e.getMessage(), e);
    }
    return c;
  }

  /** A short description of a failure that never includes a URL (it might carry a secret). */
  private static String describe(Throwable t) {
    if (t instanceof java.net.http.WebSocketHandshakeException) {
      java.net.http.WebSocketHandshakeException h = (java.net.http.WebSocketHandshakeException) t;
      return "the server refused the WebSocket upgrade, HTTP " + h.getResponse().statusCode();
    }
    if (t instanceof javax.net.ssl.SSLException) return "TLS error: " + t.getClass().getSimpleName();
    if (t instanceof java.net.ConnectException) return "connection refused or unreachable";
    if (t instanceof java.net.http.HttpTimeoutException || t instanceof TimeoutException) return "timed out";
    return t.getClass().getSimpleName();
  }

  static URI validateUrl(String url, boolean allowInsecureRemote) {
    if (url == null || url.isBlank()) throw new IllegalArgumentException("server URL is required");
    URI u;
    try {
      u = new URI(url.trim());
    } catch (java.net.URISyntaxException e) {
      throw new IllegalArgumentException("server URL is not a valid URI");
    }
    String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
    if (!scheme.equals("ws") && !scheme.equals("wss")) throw new IllegalArgumentException("server URL must start with ws:// or wss://");
    if (u.getHost() == null) throw new IllegalArgumentException("server URL has no host");
    if (u.getUserInfo() != null) throw new IllegalArgumentException("server URL must not contain credentials: pass the token with token(...)");
    if (scheme.equals("ws") && !allowInsecureRemote && !isLoopback(u.getHost())) {
      throw new IllegalArgumentException("refusing ws:// to a non-loopback host (the token would cross the network in clear text): use wss:// or an SSH tunnel, or allowInsecureRemote(true)");
    }
    return u;
  }

  static boolean isLoopback(String host) {
    String h = host.toLowerCase(Locale.ROOT);
    if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
    if (h.equals("localhost") || h.equals("::1") || h.equals("0:0:0:0:0:0:0:1")) return true;
    String[] parts = h.split("\\.", -1);
    if (parts.length == 4 && parts[0].equals("127")) {
      for (String p : parts) {
        if (p.isEmpty() || p.length() > 3 || !p.chars().allMatch(Character::isDigit) || Integer.parseInt(p) > 255) return false;
      }
      return true;
    }
    return false;
  }

  /** The URL without credentials, query or fragment: safe to show. */
  static String redact(String url) {
    if (url == null) return "<none>";
    try {
      URI u = new URI(url.trim());
      if (u.getHost() == null) return "<invalid URL>";
      return u.getScheme() + "://" + (u.getHost().contains(":") && !u.getHost().startsWith("[") ? "[" + u.getHost() + "]" : u.getHost()) + (u.getPort() >= 0 ? ":" + u.getPort() : "") + (u.getRawPath() == null ? "" : u.getRawPath());
    } catch (java.net.URISyntaxException e) {
      return "<invalid URL>";
    }
  }

  // ------------------------------------------------------------------ inbound

  private final class Listener implements WebSocket.Listener {
    private StringBuilder partial = new StringBuilder();

    @Override
    public void onOpen(WebSocket w) {
      w.request(1);
    }

    @Override
    public CompletionStage<?> onText(WebSocket w, CharSequence data, boolean last) {
      if (partial == null) return null;
      if (partial.length() + (long) data.length() > maxMessageBytes) {
        partial = null;
        fail("the server sent a message larger than " + maxMessageBytes + " bytes");
        w.sendClose(1009, "message too large");
        return null;
      }
      partial.append(data);
      if (last) {
        String m = partial.toString();
        partial.setLength(0);
        enqueue(m);
      }
      w.request(1);
      return null;
    }

    @Override
    public CompletionStage<?> onBinary(WebSocket w, java.nio.ByteBuffer data, boolean last) {
      fail("the server sent a binary frame");
      w.sendClose(1003, "text only");
      return null;
    }

    @Override
    public CompletionStage<?> onClose(WebSocket w, int statusCode, String reason) {
      enqueueClosed("the server closed the connection (" + statusCode + ")");
      return null;
    }

    @Override
    public void onError(WebSocket w, Throwable error) {
      enqueueClosed("connection error (" + error.getClass().getSimpleName() + ")");
    }
  }

  /** Blocks (back-pressure on the socket) until there is room; gives up when the client closes. */
  private void enqueue(String m) {
    try {
      while (!closed.get()) {
        boolean room = queuedChars.get() + m.length() <= INBOX_BUDGET || inbox.isEmpty();
        if (room && inbox.offer(m)) {
          queuedChars.addAndGet(m.length());
          return;
        }
        Thread.sleep(10);
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  private void enqueueClosed(String why) {
    closeReason = why;
    try {
      if (!inbox.offer(CLOSED, 2, TimeUnit.SECONDS)) fail(why);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      fail(why);
    }
  }

  private void dispatchLoop() {
    try {
      while (!closed.get()) {
        String m = inbox.poll(250, TimeUnit.MILLISECONDS);
        if (m == null) continue;
        queuedChars.addAndGet(-m.length());
        if (m == CLOSED) {
          fail(closeReason);
          return;
        }
        try {
          handle(m);
        } catch (RuntimeException e) {
          // a malformed message never breaks the connection
        }
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  private void handle(String text) {
    Object v;
    try {
      v = Json.parse(text);
    } catch (Json.JsonException e) {
      return;
    }
    Map<String, Object> m = Json.asMap(v);
    Object method = m.get("method");
    if (method == null) {
      Object id = m.get("id");
      if (!(id instanceof Number)) return;
      CompletableFuture<Object> f = pending.remove(((Number) id).longValue());
      if (f == null) return;
      Object err = m.get("error");
      if (err instanceof Map<?, ?>) f.completeExceptionally(TuglineException.fromError(Json.asMap(err)));
      else f.complete(m.get("result"));
      return;
    }
    if (!(method instanceof String)) return;
    Map<String, Object> p = Json.asMap(m.get("params"));
    String sid = Json.str(p, "sessionId");
    switch ((String) method) {
      case "session/event":
        deliver(sid, AgentEvent.fromJson(p.get("event")));
        break;
      case "session/permission":
        onPermission(sid, p);
        break;
      case "session/ask":
        onAsk(sid, p);
        break;
      case "session/plan":
        onPlan(sid, p);
        break;
      case "session/elicit":
        onElicit(sid, p);
        break;
      default:
        break;
    }
  }

  private void deliver(String sid, AgentEvent e) {
    List<Consumer<AgentEvent>> l = promptListeners.get(sid);
    if (l != null) {
      for (Consumer<AgentEvent> c : l) {
        try {
          c.accept(e);
        } catch (RuntimeException ignored) {
          // a listener's failure never reaches the run
        }
      }
    }
    ClientHandlers.EventListener g = handlers.event();
    if (g != null) {
      try {
        g.onEvent(sid, e);
      } catch (RuntimeException ignored) {
        // see above
      }
    }
  }

  // ------------------------------------------------------------------ interactions (fail closed)

  private void onPermission(String sid, Map<String, Object> p) {
    ClientHandlers.PermissionHandler h = handlers.permission();
    boolean wellFormed = p.get("request") instanceof Map<?, ?>;
    PermissionAnswer noHandler = PermissionAnswer.deny("the Java client has no approval handler");
    PermissionAnswer failed = PermissionAnswer.deny("the approval handler failed");
    interact(
        "session/permissionReply",
        sid,
        p,
        h == null || !wellFormed ? noHandler : failed,
        h == null || !wellFormed ? null : () -> h.onPermission(sid, PermissionRequest.fromJson(p.get("request"))),
        noHandler,
        PermissionAnswer::toWire);
  }

  private void onAsk(String sid, Map<String, Object> p) {
    ClientHandlers.AskHandler h = handlers.ask();
    List<String> options = Json.asList(p.get("options")).stream().filter(String.class::isInstance).map(String.class::cast).toList();
    Function<String, Map<String, Object>> wire = a -> Map.of("answer", a);
    interact("session/askReply", sid, p, "", h == null ? null : () -> h.onAsk(sid, Json.str(p, "question"), options), "", wire);
  }

  private void onPlan(String sid, Map<String, Object> p) {
    ClientHandlers.PlanHandler h = handlers.plan();
    Function<Boolean, Map<String, Object>> wire = a -> Map.of("approved", a);
    interact("session/planReply", sid, p, Boolean.FALSE, h == null ? null : () -> h.onPlan(sid, Json.str(p, "plan")), Boolean.FALSE, wire);
  }

  private void onElicit(String sid, Map<String, Object> p) {
    ClientHandlers.ElicitHandler h = handlers.elicit();
    boolean wellFormed = p.get("request") instanceof Map<?, ?>;
    interact(
        "session/elicitReply",
        sid,
        p,
        wellFormed ? ElicitAnswer.cancel() : ElicitAnswer.decline(),
        h == null || !wellFormed ? null : () -> h.onElicit(sid, ElicitRequest.fromJson(p.get("request"))),
        ElicitAnswer.decline(),
        ElicitAnswer::toWire);
  }

  /**
   * Runs {@code handler} (if any) off the dispatcher thread with a time limit and sends the reply.
   *
   * @param onFailure the answer when the handler throws, returns null or runs out of time
   * @param whenAbsent the answer when there is no handler
   */
  private <T> void interact(String replyMethod, String sid, Map<String, Object> p, T onFailure, Callable<T> handler, T whenAbsent, Function<T, Map<String, Object>> wire) {
    String requestId = Json.str(p, "requestId");
    if (requestId.isEmpty()) return; // cannot be answered; the server times it out into a denial
    CompletableFuture<T> answer = new CompletableFuture<>();
    Future<?> running = null;
    if (handler == null) {
      answer.complete(whenAbsent);
    } else {
      try {
        running =
            interactions.submit(
                () -> {
                  try {
                    T a = handler.call();
                    answer.complete(a == null ? onFailure : a);
                  } catch (Exception | LinkageError e) {
                    answer.complete(onFailure);
                  }
                });
      } catch (RejectedExecutionException busy) {
        answer.complete(onFailure);
      }
    }
    final Future<?> job = running;
    ScheduledFuture<?> limit = TIMER.schedule(() -> {
      if (answer.complete(onFailure) && job != null) job.cancel(true);
    }, interactionTimeout.toMillis(), TimeUnit.MILLISECONDS);
    answer.whenCompleteAsync(
        (a, ex) -> {
          limit.cancel(false);
          Map<String, Object> params = new LinkedHashMap<>();
          params.put("sessionId", sid);
          params.put("requestId", requestId);
          params.putAll(wire.apply(a == null || ex != null ? onFailure : a));
          try {
            requestAsync(replyMethod, params, requestTimeout).exceptionally(t -> null);
          } catch (RuntimeException gone) {
            // the connection is gone: the server settles the request itself (a denial)
          }
        },
        replies);
  }

  // ------------------------------------------------------------------ outbound

  private void send(String text) {
    if (closed.get()) throw new TuglineConnectionException("the connection is closed (" + closeReason + ")");
    if (text.length() > maxMessageBytes) throw new IllegalArgumentException("message larger than maxMessageBytes (" + maxMessageBytes + ")");
    WebSocket w = ws;
    if (w == null) throw new TuglineConnectionException("not connected");
    synchronized (sendLock) {
      try {
        w.sendText(text, true).get(requestTimeout.toMillis(), TimeUnit.MILLISECONDS);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        fail("interrupted while sending");
        throw new TuglineConnectionException("interrupted while sending", e);
      } catch (ExecutionException | TimeoutException e) {
        fail("sending failed");
        throw new TuglineConnectionException("the connection failed while sending (" + describe(e.getCause() != null ? e.getCause() : e) + ")", e);
      }
    }
  }

  /**
   * Sends a request without waiting for the answer.
   *
   * @param method the JSON-RPC method
   * @param params the parameters (a map), or null
   * @param timeout how long to wait for the answer, or null for no limit
   * @return the {@code result} member as parsed JSON; fails with {@link TuglineException}
   */
  CompletableFuture<Object> requestAsync(String method, Map<String, Object> params, Duration timeout) {
    if (closed.get()) throw new TuglineConnectionException("the connection is closed (" + closeReason + ")");
    if (pending.size() >= MAX_PENDING) throw new TuglineException(0, "too many requests in flight", null);
    long id = nextId.getAndIncrement();
    CompletableFuture<Object> f = new CompletableFuture<>();
    pending.put(id, f);
    ScheduledFuture<?> timer = null;
    if (timeout != null) {
      timer = TIMER.schedule(() -> f.completeExceptionally(new TuglineTimeoutException(method + " timed out after " + timeout.toMillis() + " ms")), timeout.toMillis(), TimeUnit.MILLISECONDS);
    }
    final ScheduledFuture<?> t = timer;
    f.whenComplete(
        (r, e) -> {
          pending.remove(id);
          if (t != null) t.cancel(false);
        });
    Map<String, Object> msg = new LinkedHashMap<>();
    msg.put("jsonrpc", "2.0");
    msg.put("id", id);
    msg.put("method", method);
    msg.put("params", params == null ? Map.of() : params);
    try {
      send(Json.write(msg));
    } catch (RuntimeException e) {
      f.completeExceptionally(e);
      throw e;
    }
    return f;
  }

  private Object await(CompletableFuture<Object> f) {
    if (Thread.currentThread() == dispatcher) {
      throw new IllegalStateException("blocking client calls must not be made from an event listener (use promptAsync or another thread)");
    }
    try {
      return f.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      f.cancel(false);
      throw new TuglineException(0, "interrupted while waiting for the server", null);
    } catch (ExecutionException e) {
      Throwable c = e.getCause();
      if (c instanceof TuglineException) throw (TuglineException) c;
      if (c instanceof RuntimeException) throw (RuntimeException) c;
      throw new TuglineConnectionException("request failed", c);
    } catch (java.util.concurrent.CancellationException e) {
      throw new TuglineException(0, "request cancelled", null);
    }
  }

  /**
   * Sends any request and waits for the result. For methods this class has no helper for.
   *
   * @param method the JSON-RPC method, for example {@code config/get}
   * @param params the parameters, or null
   * @return the result member (an empty map when it is null or not an object)
   * @throws TuglineException for a server error
   * @throws TuglineTimeoutException if there is no answer in time
   * @throws TuglineConnectionException if the connection fails
   */
  public Map<String, Object> request(String method, Map<String, Object> params) {
    return Json.asMap(await(requestAsync(method, params, requestTimeout)));
  }

  // ------------------------------------------------------------------ API

  /**
   * Asks the server about itself.
   *
   * @return name, version, protocol version and capabilities
   */
  public ServerInfo initialize() {
    return ServerInfo.fromJson(request("initialize", Map.of("client", CLIENT_NAME)));
  }

  /**
   * Creates a session; this connection is subscribed to its events.
   *
   * @param workspace the workspace directory on the server, or null for the server's default
   * @param mode the permission mode, or null for the configured one
   * @param profile the model profile, or null
   * @return the new session
   */
  public SessionInfo createSession(String workspace, PermissionMode mode, String profile) {
    Map<String, Object> p = new LinkedHashMap<>();
    if (workspace != null && !workspace.isEmpty()) p.put("workspace", workspace);
    if (mode != null) p.put("mode", mode.wire());
    if (profile != null && !profile.isEmpty()) p.put("profile", profile);
    return SessionInfo.fromJson(request("session/create", p));
  }

  /**
   * Runs a prompt to completion. Events reach the client's {@link ClientHandlers.EventListener} and
   * {@code onEvent}; approvals reach its permission handler.
   *
   * @param sessionId the session
   * @param text the prompt
   * @param onEvent receives this session's events while the prompt runs (may be null); runs on the
   *     dispatch thread, so it must not call blocking client methods
   * @return the run summary
   * @throws TuglineTimeoutException if the prompt outlasts the prompt timeout (the run is aborted)
   */
  public RunSummary prompt(String sessionId, String text, Consumer<AgentEvent> onEvent) {
    if (Thread.currentThread() == dispatcher) throw new IllegalStateException("blocking client calls must not be made from an event listener");
    CompletableFuture<RunSummary> f = promptAsync(sessionId, text, onEvent);
    try {
      return f.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      abortQuietly(sessionId);
      throw new TuglineException(0, "interrupted while waiting for the run (it was aborted)", null);
    } catch (ExecutionException e) {
      Throwable c = e.getCause();
      if (c instanceof RuntimeException) throw (RuntimeException) c;
      throw new TuglineConnectionException("prompt failed", c);
    }
  }

  /**
   * Runs a prompt to completion without streaming events to a per-call listener.
   *
   * @param sessionId the session
   * @param text the prompt
   * @return the run summary
   */
  public RunSummary prompt(String sessionId, String text) {
    return prompt(sessionId, text, null);
  }

  /**
   * Starts a prompt and returns at once. Cancelling the returned future aborts the run.
   *
   * @param sessionId the session
   * @param text the prompt
   * @param onEvent receives this session's events while the prompt runs (may be null)
   * @return a future of the run summary; it fails with {@link TuglineException} subclasses
   */
  public CompletableFuture<RunSummary> promptAsync(String sessionId, String text, Consumer<AgentEvent> onEvent) {
    if (sessionId == null || sessionId.isEmpty()) throw new IllegalArgumentException("sessionId is required");
    if (text == null) throw new IllegalArgumentException("text is required");
    if (onEvent != null) promptListeners.computeIfAbsent(sessionId, k -> new CopyOnWriteArrayList<>()).add(onEvent);
    CompletableFuture<Object> raw;
    try {
      Map<String, Object> p = new LinkedHashMap<>();
      p.put("sessionId", sessionId);
      p.put("text", text);
      raw = requestAsync("session/prompt", p, promptTimeout);
    } catch (RuntimeException e) {
      unlisten(sessionId, onEvent);
      throw e;
    }
    CompletableFuture<RunSummary> out = new CompletableFuture<>();
    raw.whenComplete(
        (r, e) -> {
          unlisten(sessionId, onEvent);
          if (e == null) {
            out.complete(RunSummary.fromJson(r));
          } else {
            if (e instanceof TuglineTimeoutException) abortQuietly(sessionId);
            out.completeExceptionally(e);
          }
        });
    out.whenComplete(
        (r, e) -> {
          if (out.isCancelled()) {
            abortQuietly(sessionId);
            raw.cancel(false);
          }
        });
    return out;
  }

  private void unlisten(String sessionId, Consumer<AgentEvent> onEvent) {
    if (onEvent == null) return;
    CopyOnWriteArrayList<Consumer<AgentEvent>> l = promptListeners.get(sessionId);
    if (l != null) {
      l.remove(onEvent);
      if (l.isEmpty()) promptListeners.remove(sessionId, l);
    }
  }

  private void abortQuietly(String sessionId) {
    try {
      requestAsync("session/abort", Map.of("sessionId", sessionId), requestTimeout).exceptionally(t -> null);
    } catch (RuntimeException ignored) {
      // closed already
    }
  }

  /**
   * One-shot: creates a session, runs one prompt and deletes the session again.
   *
   * @param workspace the workspace directory on the server, or null
   * @param mode the permission mode, or null
   * @param prompt the prompt
   * @param onEvent receives the run's events (may be null)
   * @return the run summary
   */
  public RunSummary run(String workspace, PermissionMode mode, String prompt, Consumer<AgentEvent> onEvent) {
    SessionInfo s = createSession(workspace, mode, null);
    try {
      return prompt(s.sessionId(), prompt, onEvent);
    } finally {
      try {
        deleteSession(s.sessionId());
      } catch (TuglineException ignored) {
        // the run's result matters more than the clean-up
      }
    }
  }

  /**
   * Switches a session's permission mode. Managed policy may refuse {@code auto} or {@code yolo}.
   *
   * @param sessionId the session
   * @param mode the new mode
   * @return the mode now in effect
   */
  public PermissionMode setMode(String sessionId, PermissionMode mode) {
    Map<String, Object> p = new LinkedHashMap<>();
    p.put("sessionId", sessionId);
    p.put("key", "permissionMode");
    p.put("value", mode.wire());
    return PermissionMode.fromWire(Json.str(request("config/set", p), "value"));
  }

  /**
   * Queues a message that the run picks up before its next model call.
   *
   * @param sessionId the session
   * @param text the message
   * @return true when it was queued for the next run (no run was active), false when it steers the
   *     current one
   */
  public boolean steer(String sessionId, String text) {
    return Json.bool(request("session/steer", Map.of("sessionId", sessionId, "text", text)), "queued");
  }

  /**
   * Aborts the run in progress. The pending {@link #prompt} then returns with stop reason {@code
   * aborted}.
   *
   * @param sessionId the session
   * @return true when the abort was accepted
   */
  public boolean abort(String sessionId) {
    return Json.bool(request("session/abort", Map.of("sessionId", sessionId)), "aborted");
  }

  /**
   * Lists the sessions this connection may see.
   *
   * @param workspace limit saved sessions to this workspace, or null
   * @return live and saved sessions
   */
  public SessionList listSessions(String workspace) {
    Map<String, Object> r = request("session/list", workspace == null ? Map.of() : Map.of("workspace", workspace));
    List<SessionInfo> live = new ArrayList<>();
    for (Object o : Json.asList(r.get("live"))) live.add(SessionInfo.fromJson(o));
    List<Map<String, Object>> saved = Json.asList(r.get("saved")).stream().map(Json::asMap).toList();
    return new SessionList(List.copyOf(live), saved);
  }

  /**
   * Resumes a saved session and subscribes to it.
   *
   * @param sessionId the saved session's id
   * @param workspace its workspace, or null
   * @return the session
   */
  public SessionInfo loadSession(String sessionId, String workspace) {
    Map<String, Object> p = new LinkedHashMap<>();
    p.put("sessionId", sessionId);
    if (workspace != null) p.put("workspace", workspace);
    return SessionInfo.fromJson(request("session/load", p));
  }

  /**
   * Ends a session.
   *
   * @param sessionId the session
   * @return true when it existed
   */
  public boolean deleteSession(String sessionId) {
    return Json.bool(request("session/delete", Map.of("sessionId", sessionId)), "deleted");
  }

  /**
   * Lists a session's checkpoints.
   *
   * @param sessionId the session
   * @return one parsed object per checkpoint
   */
  public List<Map<String, Object>> checkpoints(String sessionId) {
    return Json.asList(request("checkpoints/list", Map.of("sessionId", sessionId)).get("checkpoints")).stream().map(Json::asMap).toList();
  }

  /**
   * Lists a session's background jobs.
   *
   * @param sessionId the session
   * @return one parsed object per job
   */
  public List<Map<String, Object>> jobs(String sessionId) {
    return Json.asList(request("jobs/list", Map.of("sessionId", sessionId)).get("jobs")).stream().map(Json::asMap).toList();
  }

  /**
   * The result of {@link #listSessions}.
   *
   * @param live sessions running on the server
   * @param saved saved sessions that can be loaded (sessionId, mtime, firstPrompt)
   */
  public record SessionList(List<SessionInfo> live, List<Map<String, Object>> saved) {}

  // ------------------------------------------------------------------ lifecycle

  /**
   * Whether the connection is still open.
   *
   * @return false after {@link #close()} or when the server went away
   */
  public boolean isOpen() {
    return !closed.get();
  }

  /** Closes the connection. Requests still waiting fail; open approvals are denied by the server. Idempotent. */
  @Override
  public void close() {
    WebSocket w = ws;
    if (w != null && !closed.get()) {
      try {
        w.sendClose(1000, "bye");
        TIMER.schedule(w::abort, 2, TimeUnit.SECONDS); // do not wait for a server that never answers the close
      } catch (RuntimeException ignored) {
        // already closing
      }
    }
    shutdown("the client is closed");
  }

  private void fail(String why) {
    shutdown(why);
    WebSocket w = ws;
    if (w != null) w.abort();
  }

  private void shutdown(String why) {
    if (!closed.compareAndSet(false, true)) return;
    closeReason = why;
    TuglineConnectionException e = new TuglineConnectionException("the connection is closed (" + why + ")");
    for (CompletableFuture<Object> f : pending.values()) f.completeExceptionally(e);
    pending.clear();
    promptListeners.clear();
    interactions.shutdownNow();
    replies.shutdownNow();
    if (Thread.currentThread() != dispatcher) dispatcher.interrupt();
    inbox.clear();
  }

  @Override
  public String toString() {
    return "TuglineClient[" + displayUrl + ", " + (closed.get() ? "closed" : "open") + "]";
  }
}
