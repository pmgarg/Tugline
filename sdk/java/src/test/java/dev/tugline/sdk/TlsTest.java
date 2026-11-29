package dev.tugline.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** TLS verification is on: a self-signed certificate is refused unless the caller explicitly trusts it. */
class TlsTest {
  @TempDir Path dir;

  private SSLContext[] selfSigned() throws Exception {
    Path ks = dir.resolve("server.p12");
    Path keytool = Path.of(System.getProperty("java.home"), "bin", "keytool");
    assumeTrue(Files.isExecutable(keytool), "keytool is not available");
    Process p = new ProcessBuilder(keytool.toString(), "-genkeypair", "-alias", "srv", "-keyalg", "RSA", "-keysize", "2048", "-validity", "2", "-dname", "CN=localhost", "-ext", "san=dns:localhost,ip:127.0.0.1", "-keystore", ks.toString(), "-storetype", "PKCS12", "-storepass", "changeit")
        .redirectErrorStream(true)
        .start();
    p.getInputStream().readAllBytes();
    assumeTrue(p.waitFor(60, TimeUnit.SECONDS) && p.exitValue() == 0, "keytool failed");
    KeyStore store = KeyStore.getInstance("PKCS12");
    try (InputStream in = Files.newInputStream(ks)) {
      store.load(in, "changeit".toCharArray());
    }
    KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
    kmf.init(store, "changeit".toCharArray());
    SSLContext server = SSLContext.getInstance("TLS");
    server.init(kmf.getKeyManagers(), null, null);
    // a client context that trusts exactly this certificate
    KeyStore trust = KeyStore.getInstance("PKCS12");
    trust.load(null, null);
    trust.setCertificateEntry("srv", store.getCertificate("srv"));
    TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    tmf.init(trust);
    SSLContext client = SSLContext.getInstance("TLS");
    client.init(null, tmf.getTrustManagers(), null);
    return new SSLContext[] {server, client};
  }

  @Test
  void anUntrustedCertificateIsRefusedAndTheTokenIsNeverSent() throws Exception {
    SSLContext[] ctx = selfSigned();
    try (FakeServer srv = new FakeServer(ctx[0], "tok-123456", (c, m) -> {})) {
      TuglineConnectionException e = assertThrows(TuglineConnectionException.class, () -> TuglineClient.builder(srv.url()).token("tok-123456").connectTimeout(Duration.ofSeconds(10)).connect());
      assertTrue(e.getMessage().contains("TLS"), e.getMessage());
      assertTrue(srv.received.isEmpty(), "nothing, least of all the token, reached the server");
    }
  }

  @Test
  void aCertificateTheCallerTrustsIsAccepted() throws Exception {
    SSLContext[] ctx = selfSigned();
    try (FakeServer srv = new FakeServer(ctx[0], "tok-123456", (c, m) -> c.reply(m, Map.of("server", "tugline", "version", "1", "protocol", 1, "capabilities", Map.of())))) {
      try (TuglineClient c = TuglineClient.builder(srv.url()).token("tok-123456").sslContext(ctx[1]).connect()) {
        assertEquals("tugline", c.initialize().server());
      }
    }
  }

  @Test
  void aTrustedCertificateForTheWrongHostIsRefused() throws Exception {
    SSLContext[] ctx = selfSigned();
    try (FakeServer srv = new FakeServer(ctx[0], "tok-123456", (c, m) -> {})) {
      // the same server reached under a name the certificate does not cover (the SAN lists localhost and 127.0.0.1 only)
      String other = srv.url().replace("127.0.0.1", "127.0.0.2");
      TuglineConnectionException e = assertThrows(TuglineConnectionException.class, () -> TuglineClient.builder(other).token("tok-123456").sslContext(ctx[1]).connectTimeout(Duration.ofSeconds(10)).connect());
      assertFalse(e.getMessage().contains("tok-123456"));
      assertTrue(srv.received.isEmpty());
    }
  }
}
