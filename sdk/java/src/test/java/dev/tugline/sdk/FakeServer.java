package dev.tugline.sdk;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import javax.net.ssl.SSLContext;

/** A tiny RFC 6455 server for the tests: scripted JSON-RPC peers with no dependencies. */
final class FakeServer implements AutoCloseable {
  interface Handler {
    void onMessage(Conn c, Map<String, Object> msg) throws Exception;
  }

  static final String GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

  private final ServerSocket ss;
  private final String token;
  private final Handler handler;
  private final boolean tls;
  final List<Map<String, Object>> received = new CopyOnWriteArrayList<>();
  final List<Conn> conns = new CopyOnWriteArrayList<>();
  private volatile boolean closed;

  FakeServer(String token, Handler handler) throws IOException {
    this(null, token, handler);
  }

  FakeServer(SSLContext tlsContext, String token, Handler handler) throws IOException {
    this.token = token;
    this.handler = handler;
    this.tls = tlsContext != null;
    this.ss = tls ? tlsContext.getServerSocketFactory().createServerSocket(0, 20, InetAddress.getByName("127.0.0.1")) : new ServerSocket(0, 20, InetAddress.getByName("127.0.0.1"));
    Thread t = new Thread(this::acceptLoop, "fake-server-accept");
    t.setDaemon(true);
    t.start();
  }

  String url() {
    return (tls ? "wss://127.0.0.1:" : "ws://127.0.0.1:") + ss.getLocalPort();
  }

  private void acceptLoop() {
    while (!closed) {
      try {
        Socket s = ss.accept();
        Conn c = new Conn(s);
        conns.add(c);
        Thread t = new Thread(c::run, "fake-server-conn");
        t.setDaemon(true);
        t.start();
      } catch (IOException e) {
        return;
      }
    }
  }

  @Override
  public void close() {
    closed = true;
    try {
      ss.close();
    } catch (IOException ignored) {
      // closing
    }
    for (Conn c : conns) c.drop();
  }

  /** Methods the client sent, in order. */
  List<String> methods() {
    return received.stream().map(m -> Json.str(m, "method")).toList();
  }

  final class Conn {
    final Socket sock;
    InputStream in;
    OutputStream out;
    volatile boolean authed;

    Conn(Socket s) {
      this.sock = s;
    }

    void run() {
      try {
        in = sock.getInputStream();
        out = sock.getOutputStream();
        handshake();
        StringBuilder partial = new StringBuilder();
        while (true) {
          int b0 = in.read();
          if (b0 < 0) return;
          int b1 = in.read();
          boolean fin = (b0 & 0x80) != 0;
          int op = b0 & 0x0f;
          long len = b1 & 0x7f;
          if (len == 126) len = (in.read() << 8) | in.read();
          else if (len == 127) {
            len = 0;
            for (int i = 0; i < 8; i++) len = (len << 8) | in.read();
          }
          byte[] mask = new byte[4];
          if ((b1 & 0x80) != 0) in.readNBytes(mask, 0, 4);
          byte[] data = in.readNBytes((int) len);
          for (int i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
          if (op == 8) {
            frame(8, data, true);
            sock.close();
            return;
          }
          if (op == 9) {
            frame(10, data, true);
            continue;
          }
          partial.append(new String(data, StandardCharsets.UTF_8));
          if (!fin) continue;
          String text = partial.toString();
          partial.setLength(0);
          Map<String, Object> msg = Json.asMap(Json.parse(text));
          received.add(msg);
          dispatch(msg);
        }
      } catch (Exception e) {
        // connection ended
      }
    }

    private void handshake() throws Exception {
      ByteArrayOutputStream head = new ByteArrayOutputStream();
      int state = 0;
      while (state < 4) {
        int c = in.read();
        if (c < 0) throw new IOException("closed in handshake");
        head.write(c);
        if ((c == '\r' && (state == 0 || state == 2)) || (c == '\n' && (state == 1 || state == 3))) state++;
        else state = c == '\r' ? 1 : 0;
      }
      String req = head.toString(StandardCharsets.ISO_8859_1);
      String key = null;
      for (String line : req.split("\r\n")) if (line.toLowerCase().startsWith("sec-websocket-key:")) key = line.substring(18).trim();
      if (key == null) throw new IOException("no key");
      String accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest((key + GUID).getBytes(StandardCharsets.ISO_8859_1)));
      out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
      out.flush();
    }

    private void dispatch(Map<String, Object> msg) throws Exception {
      if ("auth".equals(Json.str(msg, "method"))) {
        String given = Json.str(Json.asMap(msg.get("params")), "token");
        if (given.equals(token)) {
          authed = true;
          reply(msg, Map.of("ok", true, "principal", "owner"));
        } else {
          error(msg, -32001, "invalid token");
          Thread.sleep(20);
          close(4401);
        }
        return;
      }
      if (!authed) {
        error(msg, -32001, "unauthorized: the first message must be auth {token}");
        return;
      }
      handler.onMessage(this, msg);
    }

    synchronized void frame(int op, byte[] payload, boolean fin) throws IOException {
      ByteArrayOutputStream f = new ByteArrayOutputStream();
      f.write((fin ? 0x80 : 0) | op);
      if (payload.length < 126) f.write(payload.length);
      else if (payload.length < 65536) {
        f.write(126);
        f.write(payload.length >> 8);
        f.write(payload.length & 0xff);
      } else {
        f.write(127);
        long n = payload.length;
        for (int i = 7; i >= 0; i--) f.write((int) (n >> (8 * i)) & 0xff);
      }
      f.write(payload);
      out.write(f.toByteArray());
      out.flush();
    }

    /** Sends a JSON value as one text frame. */
    void send(Object json) throws IOException {
      frame(1, Json.write(json).getBytes(StandardCharsets.UTF_8), true);
    }

    /** Sends text in several fragments (continuation frames). */
    void sendFragmented(String text, int parts) throws IOException {
      byte[] all = text.getBytes(StandardCharsets.UTF_8);
      int step = Math.max(1, all.length / parts);
      for (int i = 0, n = 0; i < all.length; i += step, n++) {
        int end = Math.min(all.length, i + step);
        byte[] piece = java.util.Arrays.copyOfRange(all, i, end);
        frame(n == 0 ? 1 : 0, piece, end == all.length);
      }
    }

    void sendRawText(String text) throws IOException {
      frame(1, text.getBytes(StandardCharsets.UTF_8), true);
    }

    void reply(Map<String, Object> req, Object result) throws IOException {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("jsonrpc", "2.0");
      m.put("id", req.get("id"));
      m.put("result", result);
      send(m);
    }

    void error(Map<String, Object> req, int code, String message) throws IOException {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("jsonrpc", "2.0");
      m.put("id", req.get("id"));
      m.put("error", Map.of("code", code, "message", message));
      send(m);
    }

    void notify(String method, Map<String, Object> params) throws IOException {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("jsonrpc", "2.0");
      m.put("method", method);
      m.put("params", params);
      send(m);
    }

    void event(String sessionId, Map<String, Object> event) throws IOException {
      notify("session/event", Map.of("sessionId", sessionId, "event", event));
    }

    void close(int code) throws IOException {
      frame(8, new byte[] {(byte) (code >> 8), (byte) code}, true);
    }

    void drop() {
      try {
        sock.close();
      } catch (IOException ignored) {
        // gone
      }
    }
  }
}
