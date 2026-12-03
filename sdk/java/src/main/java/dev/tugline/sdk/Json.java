package dev.tugline.sdk;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * A small, strict JSON reader and writer (RFC 8259) with no dependencies.
 *
 * <p>Parsed values are plain Java objects: {@link Map} (insertion ordered, unmodifiable),
 * {@link List} (unmodifiable), {@link String}, {@link Long} for integers that fit in a long,
 * {@link Double} for every other number, {@link Boolean} and {@code null}.
 *
 * <p>The reader is strict: no comments, no trailing commas, no leading zeros, no control
 * characters inside strings, no content after the value. Nesting is limited ({@link
 * #DEFAULT_MAX_DEPTH}) so a hostile peer cannot overflow the stack. Duplicate object keys keep
 * the last value, as {@code JSON.parse} does.
 *
 * <p>The writer accepts {@link Map} (string keys), {@link Iterable}, arrays of objects, {@link
 * CharSequence}, {@link Number} (finite only), {@link Boolean}, {@link Enum} (its {@code name()})
 * and {@code null}. It always emits valid UTF-16: lone surrogates are written as {@code \\uXXXX}
 * escapes.
 */
public final class Json {
  /** The default maximum nesting depth of arrays and objects accepted by {@link #parse(String)}. */
  public static final int DEFAULT_MAX_DEPTH = 64;

  private Json() {}

  /** Thrown for malformed JSON or a value the writer cannot represent. */
  public static final class JsonException extends IllegalArgumentException {
    private static final long serialVersionUID = 1L;
    /** Character offset of the problem, or -1. */
    private final int offset;

    /**
     * Creates the exception.
     *
     * @param message what is wrong (never contains the input text)
     * @param offset the character offset of the problem, or -1
     */
    public JsonException(String message, int offset) {
      super(offset >= 0 ? message + " at offset " + offset : message);
      this.offset = offset;
    }

    /**
     * Where in the input the problem is.
     *
     * @return the character offset, or -1 when not applicable
     */
    public int offset() {
      return offset;
    }
  }

  // ------------------------------------------------------------------ reading

  /**
   * Parses one JSON value.
   *
   * @param text the JSON text
   * @return the value (see the class comment for the types)
   * @throws JsonException if the text is not valid JSON
   */
  public static Object parse(String text) {
    return parse(text, DEFAULT_MAX_DEPTH);
  }

  /**
   * Parses one JSON value with a nesting limit.
   *
   * @param text the JSON text
   * @param maxDepth the deepest nesting of arrays and objects accepted
   * @return the value (see the class comment for the types)
   * @throws JsonException if the text is not valid JSON or nests deeper than {@code maxDepth}
   */
  public static Object parse(String text, int maxDepth) {
    if (text == null) throw new JsonException("no JSON text", -1);
    Reader r = new Reader(text, maxDepth);
    r.skipWs();
    Object v = r.value(0);
    r.skipWs();
    if (r.pos != text.length()) throw new JsonException("unexpected content after the JSON value", r.pos);
    return v;
  }

  private static final class Reader {
    final String s;
    final int maxDepth;
    int pos;

    Reader(String s, int maxDepth) {
      this.s = s;
      this.maxDepth = maxDepth;
    }

    JsonException err(String m) {
      return new JsonException(m, pos);
    }

    void skipWs() {
      while (pos < s.length()) {
        char c = s.charAt(pos);
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++;
        else break;
      }
    }

    Object value(int depth) {
      if (pos >= s.length()) throw err("unexpected end of JSON");
      char c = s.charAt(pos);
      switch (c) {
        case '{':
          return object(depth + 1);
        case '[':
          return array(depth + 1);
        case '"':
          return string();
        case 't':
          literal("true");
          return Boolean.TRUE;
        case 'f':
          literal("false");
          return Boolean.FALSE;
        case 'n':
          literal("null");
          return null;
        default:
          if (c == '-' || (c >= '0' && c <= '9')) return number();
          throw err("unexpected character");
      }
    }

    void literal(String word) {
      if (!s.startsWith(word, pos)) throw err("invalid literal");
      pos += word.length();
    }

    Map<String, Object> object(int depth) {
      if (depth > maxDepth) throw err("JSON nests deeper than " + maxDepth);
      pos++; // {
      Map<String, Object> m = new LinkedHashMap<>();
      skipWs();
      if (peek() == '}') {
        pos++;
        return Collections.unmodifiableMap(m);
      }
      while (true) {
        skipWs();
        if (peek() != '"') throw err("expected a string key");
        String k = string();
        skipWs();
        if (peek() != ':') throw err("expected ':'");
        pos++;
        skipWs();
        m.put(k, value(depth));
        skipWs();
        char c = peek();
        pos++;
        if (c == ',') continue;
        if (c == '}') return Collections.unmodifiableMap(m);
        pos--;
        throw err("expected ',' or '}'");
      }
    }

    List<Object> array(int depth) {
      if (depth > maxDepth) throw err("JSON nests deeper than " + maxDepth);
      pos++; // [
      List<Object> l = new ArrayList<>();
      skipWs();
      if (peek() == ']') {
        pos++;
        return Collections.unmodifiableList(l);
      }
      while (true) {
        skipWs();
        l.add(value(depth));
        skipWs();
        char c = peek();
        pos++;
        if (c == ',') continue;
        if (c == ']') return Collections.unmodifiableList(l);
        pos--;
        throw err("expected ',' or ']'");
      }
    }

    /** The current character, or NUL at the end (NUL is never valid here, so callers reject it). */
    char peek() {
      return pos < s.length() ? s.charAt(pos) : '\0';
    }

    String string() {
      pos++; // opening quote
      StringBuilder sb = null;
      int start = pos;
      while (true) {
        if (pos >= s.length()) throw err("unterminated string");
        char c = s.charAt(pos);
        if (c == '"') {
          String out = sb == null ? s.substring(start, pos) : sb.append(s, start, pos).toString();
          pos++;
          return out;
        }
        if (c < 0x20) throw err("control character in string");
        if (c == '\\') {
          if (sb == null) sb = new StringBuilder();
          sb.append(s, start, pos);
          pos++;
          if (pos >= s.length()) throw err("unterminated string");
          char e = s.charAt(pos);
          switch (e) {
            case '"':
              sb.append('"');
              break;
            case '\\':
              sb.append('\\');
              break;
            case '/':
              sb.append('/');
              break;
            case 'b':
              sb.append('\b');
              break;
            case 'f':
              sb.append('\f');
              break;
            case 'n':
              sb.append('\n');
              break;
            case 'r':
              sb.append('\r');
              break;
            case 't':
              sb.append('\t');
              break;
            case 'u':
              if (pos + 4 >= s.length()) throw err("truncated \\u escape");
              int cp = 0;
              for (int i = 1; i <= 4; i++) {
                int d = Character.digit(s.charAt(pos + i), 16);
                // Character.digit also accepts non-ASCII digits: require ASCII hex
                char h = s.charAt(pos + i);
                if (d < 0 || h > 'f') throw err("invalid \\u escape");
                cp = cp * 16 + d;
              }
              sb.append((char) cp);
              pos += 4;
              break;
            default:
              throw err("invalid escape");
          }
          pos++;
          start = pos;
          continue;
        }
        pos++;
      }
    }

    Object number() {
      int start = pos;
      if (peek() == '-') pos++;
      if (peek() == '0') {
        pos++;
        if (peek() >= '0' && peek() <= '9') throw err("leading zero in number");
      } else if (peek() >= '1' && peek() <= '9') {
        while (peek() >= '0' && peek() <= '9') pos++;
      } else {
        throw err("invalid number");
      }
      boolean integral = true;
      if (peek() == '.') {
        integral = false;
        pos++;
        if (!(peek() >= '0' && peek() <= '9')) throw err("digits expected after '.'");
        while (peek() >= '0' && peek() <= '9') pos++;
      }
      if (peek() == 'e' || peek() == 'E') {
        integral = false;
        pos++;
        if (peek() == '+' || peek() == '-') pos++;
        if (!(peek() >= '0' && peek() <= '9')) throw err("digits expected in exponent");
        while (peek() >= '0' && peek() <= '9') pos++;
      }
      String t = s.substring(start, pos);
      if (integral) {
        try {
          return Long.valueOf(t);
        } catch (NumberFormatException tooBig) {
          // falls through: beyond a long, a double like JSON.parse
        }
      }
      double d = Double.parseDouble(t);
      if (Double.isInfinite(d)) throw err("number out of range");
      return d;
    }
  }

  // ------------------------------------------------------------------ writing

  /**
   * Serialises a value to compact JSON.
   *
   * @param value a {@link Map}, {@link Iterable}, array, string, number, boolean, enum or null
   * @return the JSON text
   * @throws JsonException for a non-finite number, a non-string map key, a cycle (nesting beyond
   *     {@link #DEFAULT_MAX_DEPTH}) or an unsupported type
   */
  public static String write(Object value) {
    StringBuilder sb = new StringBuilder();
    write(sb, value, 0);
    return sb.toString();
  }

  private static void write(StringBuilder sb, Object v, int depth) {
    if (depth > DEFAULT_MAX_DEPTH) throw new JsonException("value nests deeper than " + DEFAULT_MAX_DEPTH + " (a cycle?)", -1);
    if (v == null) {
      sb.append("null");
    } else if (v instanceof CharSequence) {
      quote(sb, v.toString());
    } else if (v instanceof Boolean) {
      sb.append(((Boolean) v).booleanValue() ? "true" : "false");
    } else if (v instanceof Double || v instanceof Float) {
      double d = ((Number) v).doubleValue();
      if (Double.isNaN(d) || Double.isInfinite(d)) throw new JsonException("NaN and Infinity are not JSON", -1);
      if (d == Math.rint(d) && Math.abs(d) < 1e15) sb.append((long) d);
      else sb.append(d);
    } else if (v instanceof Number) {
      sb.append(v);
    } else if (v instanceof Enum<?>) {
      quote(sb, ((Enum<?>) v).name());
    } else if (v instanceof Map<?, ?>) {
      sb.append('{');
      boolean first = true;
      for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
        if (!(e.getKey() instanceof String)) throw new JsonException("object keys must be strings", -1);
        if (!first) sb.append(',');
        first = false;
        quote(sb, (String) e.getKey());
        sb.append(':');
        write(sb, e.getValue(), depth + 1);
      }
      sb.append('}');
    } else if (v instanceof Iterable<?>) {
      sb.append('[');
      boolean first = true;
      for (Object o : (Iterable<?>) v) {
        if (!first) sb.append(',');
        first = false;
        write(sb, o, depth + 1);
      }
      sb.append(']');
    } else if (v instanceof Object[]) {
      write(sb, java.util.Arrays.asList((Object[]) v), depth);
    } else {
      throw new JsonException("cannot write a " + v.getClass().getName() + " as JSON", -1);
    }
  }

  private static void quote(StringBuilder sb, String s) {
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"':
          sb.append("\\\"");
          break;
        case '\\':
          sb.append("\\\\");
          break;
        case '\n':
          sb.append("\\n");
          break;
        case '\r':
          sb.append("\\r");
          break;
        case '\t':
          sb.append("\\t");
          break;
        case '\b':
          sb.append("\\b");
          break;
        case '\f':
          sb.append("\\f");
          break;
        default:
          if (c < 0x20 || c == 0x7f || c == ' ' || c == ' ') {
            hex(sb, c);
          } else if (Character.isHighSurrogate(c)) {
            if (i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))) {
              sb.append(c).append(s.charAt(++i));
            } else {
              hex(sb, c); // lone surrogate: never emit invalid UTF-16
            }
          } else if (Character.isLowSurrogate(c)) {
            hex(sb, c);
          } else {
            sb.append(c);
          }
      }
    }
    sb.append('"');
  }

  private static void hex(StringBuilder sb, char c) {
    sb.append("\\u");
    String h = Integer.toHexString(c);
    for (int i = h.length(); i < 4; i++) sb.append('0');
    sb.append(h);
  }

  // ------------------------------------------------------------------ typed access

  /**
   * Casts a parsed value to an object.
   *
   * @param v any parsed value
   * @return the map, or an empty map when {@code v} is not a JSON object
   */
  @SuppressWarnings("unchecked")
  public static Map<String, Object> asMap(Object v) {
    return v instanceof Map<?, ?> ? (Map<String, Object>) v : Map.of();
  }

  /**
   * Casts a parsed value to an array.
   *
   * @param v any parsed value
   * @return the list, or an empty list when {@code v} is not a JSON array
   */
  @SuppressWarnings("unchecked")
  public static List<Object> asList(Object v) {
    return v instanceof List<?> ? (List<Object>) v : List.of();
  }

  /**
   * Reads a string member.
   *
   * @param m a parsed object
   * @param key the member name
   * @return the string, or {@code ""} when absent or not a string
   */
  public static String str(Map<String, Object> m, String key) {
    Object v = m.get(key);
    return v instanceof String ? (String) v : "";
  }

  /**
   * Reads an optional string member.
   *
   * @param m a parsed object
   * @param key the member name
   * @return the string, or {@code null} when absent or not a string
   */
  public static String strOrNull(Map<String, Object> m, String key) {
    Object v = m.get(key);
    return v instanceof String ? (String) v : null;
  }

  /**
   * Reads an integer member.
   *
   * @param m a parsed object
   * @param key the member name
   * @return the number as a long (doubles are truncated), or 0 when absent or not a number
   */
  public static long lng(Map<String, Object> m, String key) {
    Object v = m.get(key);
    return v instanceof Number ? ((Number) v).longValue() : 0L;
  }

  /**
   * Reads a decimal member.
   *
   * @param m a parsed object
   * @param key the member name
   * @return the number, or 0 when absent or not a number
   */
  public static double dbl(Map<String, Object> m, String key) {
    Object v = m.get(key);
    return v instanceof Number ? ((Number) v).doubleValue() : 0.0;
  }

  /**
   * Reads a boolean member.
   *
   * @param m a parsed object
   * @param key the member name
   * @return true only when the member is the boolean {@code true}
   */
  public static boolean bool(Map<String, Object> m, String key) {
    return Boolean.TRUE.equals(m.get(key));
  }
}
