import dev.tugline.sdk.ClientHandlers;
import dev.tugline.sdk.Json;
import dev.tugline.sdk.PermissionAnswer;
import dev.tugline.sdk.RunSummary;
import dev.tugline.sdk.SessionInfo;
import dev.tugline.sdk.TuglineClient;
import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;

/**
 * Contract runner for the Java SDK (the counterpart of sdk_python_driver.py): drives `tug serve` through
 * sdk/java the way a Java program would.
 *
 * <p>Args: server URL, workspace, prompt. The token comes in TUG_SERVER_TOKEN. Approval prompts are relayed to
 * the TypeScript test (which plays the human): one line "PERMISSION {json}" on stdout, the answer ("allow" or
 * "deny") on one stdin line. Every event is printed as "EVENT {json}", the result as "RESULT {json}".
 *
 * <p>Compiled by test/conformance/drivers/sdk-java.ts together with sdk/java/src/main (javac only, no Maven).
 */
public final class SdkJavaDriver {
  private SdkJavaDriver() {}

  public static void main(String[] args) throws Exception {
    String url = args[0];
    String workspace = args[1];
    String prompt = args[2];
    PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    Object lock = new Object();

    ClientHandlers handlers =
        ClientHandlers.none()
            .onPermission(
                (sid, req) -> {
                  synchronized (lock) {
                    out.println("PERMISSION " + Json.write(req.raw()));
                    String answer = in.readLine();
                    return "allow".equals(answer == null ? "" : answer.trim()) ? PermissionAnswer.allow() : PermissionAnswer.deny();
                  }
                });

    // the token is read from TUG_SERVER_TOKEN
    try (TuglineClient c = TuglineClient.builder(url).handlers(handlers).connect()) {
      c.initialize();
      SessionInfo s = c.createSession(workspace, null, null);
      RunSummary r =
          c.prompt(
              s.sessionId(),
              prompt,
              e -> {
                synchronized (lock) {
                  out.println("EVENT " + Json.write(e.raw()));
                }
              });
      synchronized (lock) {
        out.println("RESULT " + Json.write(r.raw()));
      }
    }
  }
}
