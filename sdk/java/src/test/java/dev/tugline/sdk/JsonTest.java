package dev.tugline.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import org.junit.jupiter.api.Test;

class JsonTest {
  @Test
  void parsesEveryValueType() {
    Map<String, Object> m = Json.asMap(Json.parse("{\"s\":\"a\",\"i\":-12,\"d\":1.5,\"e\":1e3,\"t\":true,\"f\":false,\"n\":null,\"a\":[1,[2],{}],\"o\":{\"k\":\"v\"}}"));
    assertEquals("a", m.get("s"));
    assertEquals(-12L, m.get("i"));
    assertEquals(1.5, m.get("d"));
    assertEquals(1000.0, m.get("e"));
    assertEquals(Boolean.TRUE, m.get("t"));
    assertEquals(Boolean.FALSE, m.get("f"));
    assertTrue(m.containsKey("n"));
    assertNull(m.get("n"));
    assertEquals(List.of(1L, List.of(2L), Map.of()), m.get("a"));
    assertEquals(Map.of("k", "v"), m.get("o"));
    assertEquals(List.of("s", "i", "d", "e", "t", "f", "n", "a", "o"), new ArrayList<>(m.keySet()), "member order is kept");
  }

  @Test
  void parsedStructuresAreUnmodifiable() {
    Map<String, Object> m = Json.asMap(Json.parse("{\"a\":[1]}"));
    assertThrows(UnsupportedOperationException.class, () -> m.put("x", 1));
    assertThrows(UnsupportedOperationException.class, () -> Json.asList(m.get("a")).add(2));
  }

  @Test
  void numbers() {
    assertEquals(0L, Json.parse("0"));
    assertEquals(9223372036854775807L, Json.parse("9223372036854775807"));
    assertEquals(9.223372036854775808E18, Json.parse("9223372036854775808"), "beyond a long it is a double, like JSON.parse");
    assertEquals(-0.5, Json.parse("-0.5"));
    assertEquals(0.01, Json.parse("1E-2"));
    assertEquals(1.0, Json.parse("1e+0"));
    for (String bad : new String[] {"01", "-", "+1", "1.", ".5", "1e", "1e+", "0x10", "NaN", "Infinity", "-Infinity", "1e999", "- 1", "00"}) {
      assertThrows(Json.JsonException.class, () -> Json.parse(bad), bad);
    }
  }

  @Test
  void stringsAndEscapes() {
    assertEquals("a\"b\\c/d\b\f\n\r\t", Json.parse("\"a\\\"b\\\\c\\/d\\b\\f\\n\\r\\t\""));
    assertEquals("A\u00e9\u20ac", Json.parse("\"\\u0041\\u00E9\\u20ac\""));
    assertEquals("\uD83D\uDE00", Json.parse("\"\\uD83D\\uDE00\""), "a surrogate pair");
    assertEquals("\uD83D\uDE00", Json.parse("\"\uD83D\uDE00\""), "an astral character written raw");
    assertEquals("\uD83D", Json.parse("\"\\uD83D\""), "a lone surrogate is kept, as JSON.parse does");
    for (String bad : new String[] {"\"abc", "\"a\nb\"", "\"a\tb\"", "\"\\x\"", "\"\\u12\"", "\"\\u12G4\"", "\"\\uFF10FF\\u\"", "\"\\", "'a'", "\"\\u\uFF11\uFF11\uFF11\""}) {
      assertThrows(Json.JsonException.class, () -> Json.parse(bad), bad);
    }
  }

  @Test
  void structureErrors() {
    for (String bad : new String[] {"", "  ", "{", "[", "{\"a\"}", "{\"a\":}", "{\"a\":1,}", "[1,]", "[1 2]", "{1:2}", "{\"a\":1 \"b\":2}", "tru", "nul", "truee", "[1]x", "{} {}", "// c\n1", "/* c */ 1", "\uFEFF1", "[1,,2]", "{,}", "]"}) {
      assertThrows(Json.JsonException.class, () -> Json.parse(bad), "[" + bad + "]");
    }
    assertThrows(Json.JsonException.class, () -> Json.parse(null));
  }

  @Test
  void duplicateKeysKeepTheLastValue() {
    assertEquals(2L, Json.asMap(Json.parse("{\"a\":1,\"a\":2}")).get("a"));
  }

  @Test
  void whitespaceIsAllowedAroundValues() {
    assertEquals(List.of(1L, 2L), Json.parse(" \t\r\n[ 1 ,\n2 ]\n "));
  }

  @Test
  void deepNestingIsRefusedNotAStackOverflow() {
    String deep = "[".repeat(100_000) + "]".repeat(100_000);
    Json.JsonException e = assertThrows(Json.JsonException.class, () -> Json.parse(deep));
    assertTrue(e.getMessage().contains("deeper"));
    String ok = "[".repeat(Json.DEFAULT_MAX_DEPTH) + "]".repeat(Json.DEFAULT_MAX_DEPTH);
    assertInstanceOf(List.class, Json.parse(ok));
    assertThrows(Json.JsonException.class, () -> Json.parse("[".repeat(Json.DEFAULT_MAX_DEPTH + 1) + "]".repeat(Json.DEFAULT_MAX_DEPTH + 1)));
    assertThrows(Json.JsonException.class, () -> Json.parse("{\"a\":".repeat(100_000)));
    assertEquals(List.of(List.of()), Json.parse("[[]]", 2));
    assertThrows(Json.JsonException.class, () -> Json.parse("[[]]", 1));
  }

  @Test
  void errorsNameTheOffsetButNeverEchoTheInput() {
    Json.JsonException e = assertThrows(Json.JsonException.class, () -> Json.parse("{\"secret-token-xyz\": oops}"));
    assertTrue(e.getMessage().contains("offset"));
    assertFalse(e.getMessage().contains("secret-token-xyz"));
    assertTrue(e.offset() > 0);
  }

  @Test
  void writesCompactJson() {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("a", 1);
    m.put("b", List.of("x", true, false));
    m.put("c", null);
    m.put("d", 1.5);
    m.put("e", 2.0);
    m.put("f", new String[] {"p", "q"});
    m.put("g", PermissionMode.ACCEPT_EDITS);
    m.put("h", Map.of());
    assertEquals("{\"a\":1,\"b\":[\"x\",true,false],\"c\":null,\"d\":1.5,\"e\":2,\"f\":[\"p\",\"q\"],\"g\":\"ACCEPT_EDITS\",\"h\":{}}", Json.write(m));
    assertEquals("123456789012", Json.write(123456789012L));
  }

  @Test
  void writerEscapesControlsQuotesAndSurrogates() {
    assertEquals("\"a\\\"b\\\\c\\n\\r\\t\\b\\f\\u0001\\u007f\\u2028\"", Json.write("a\"b\\c\n\r\t\b\f\u0001\u007f\u2028"));
    assertEquals("\"\uD83D\uDE00\"", Json.write("\uD83D\uDE00"), "a valid pair is written as is");
    assertEquals("\"\\ud83d\"", Json.write("\uD83D"), "a lone high surrogate is escaped");
    assertEquals("\"\\ude00x\"", Json.write("\uDE00x"), "a lone low surrogate is escaped");
    assertEquals("\"\\ud83dx\"", Json.write("\uD83Dx"));
    assertEquals("\uD83D", Json.parse(Json.write("\uD83D")), "and it reads back");
  }

  @Test
  void writerRefusesWhatIsNotJson() {
    assertThrows(Json.JsonException.class, () -> Json.write(Double.NaN));
    assertThrows(Json.JsonException.class, () -> Json.write(Double.POSITIVE_INFINITY));
    assertThrows(Json.JsonException.class, () -> Json.write(Map.of(1, 2)));
    assertThrows(Json.JsonException.class, () -> Json.write(new Object()));
    List<Object> cyclic = new ArrayList<>();
    cyclic.add(cyclic);
    assertThrows(Json.JsonException.class, () -> Json.write(cyclic));
  }

  @Test
  void roundTripsRandomDocuments() {
    Random r = new Random(42);
    for (int i = 0; i < 300; i++) {
      Object v = random(r, 0);
      String text = Json.write(v);
      assertEquals(v, Json.parse(text), text);
      assertEquals(text, Json.write(Json.parse(text)));
    }
  }

  private static Object random(Random r, int depth) {
    int k = r.nextInt(depth > 3 ? 5 : 7);
    switch (k) {
      case 0:
        return null;
      case 1:
        return r.nextBoolean();
      case 2:
        return (long) r.nextInt() * (r.nextBoolean() ? 1 : 100000);
      case 3:
        return r.nextInt(1000) / 8.0 + 0.0625;
      case 4:
        return randomString(r);
      case 5: {
        List<Object> l = new ArrayList<>();
        for (int i = r.nextInt(4); i > 0; i--) l.add(random(r, depth + 1));
        return l;
      }
      default: {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = r.nextInt(4); i > 0; i--) m.put(randomString(r), random(r, depth + 1));
        return m;
      }
    }
  }

  private static String randomString(Random r) {
    StringBuilder sb = new StringBuilder();
    String pool = "abc \"\\/\n\t\u0001\u00e9\u20ac\uD83D\uDE00\uD83D\uDE00";
    for (int i = r.nextInt(8); i > 0; i--) {
      int cp = pool.codePointAt(pool.offsetByCodePoints(0, r.nextInt(pool.codePointCount(0, pool.length()))));
      sb.appendCodePoint(cp);
    }
    return sb.toString();
  }

  @Test
  void mutatedDocumentsNeverFailWithAnythingButJsonException() {
    String seed = "{\"jsonrpc\":\"2.0\",\"method\":\"session/event\",\"params\":{\"sessionId\":\"s1\",\"event\":{\"type\":\"text_delta\",\"text\":\"h\\u00e9llo \\ud83d\\ude00\",\"n\":[1,2.5e3,-4,true,null]}}}";
    Random r = new Random(7);
    for (int i = 0; i < 5000; i++) {
      StringBuilder sb = new StringBuilder(seed);
      for (int j = r.nextInt(4) + 1; j > 0; j--) {
        int at = r.nextInt(sb.length());
        switch (r.nextInt(3)) {
          case 0:
            sb.setCharAt(at, (char) r.nextInt(128));
            break;
          case 1:
            sb.deleteCharAt(at);
            break;
          default:
            sb.insert(at, "{}[],:\"\\".charAt(r.nextInt(8)));
        }
      }
      try {
        Json.parse(sb.toString());
      } catch (Json.JsonException expected) {
        // fine: it is not valid JSON
      }
    }
  }

  @Test
  void typedAccessorsAreLenient() {
    Map<String, Object> m = Json.asMap(Json.parse("{\"s\":\"x\",\"n\":3,\"d\":2.5,\"b\":true,\"o\":{}}"));
    assertEquals("x", Json.str(m, "s"));
    assertEquals("", Json.str(m, "n"));
    assertEquals("", Json.str(m, "missing"));
    assertNull(Json.strOrNull(m, "n"));
    assertEquals(3L, Json.lng(m, "n"));
    assertEquals(0L, Json.lng(m, "s"));
    assertEquals(2.5, Json.dbl(m, "d"));
    assertTrue(Json.bool(m, "b"));
    assertFalse(Json.bool(m, "s"));
    assertEquals(Map.of(), Json.asMap("not a map"));
    assertEquals(List.of(), Json.asList(null));
  }
}
