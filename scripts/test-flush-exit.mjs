/**
 * Loaded into every test-file process by scripts/run-tests.mjs.
 *
 * With --test-force-exit, Node's test runner calls process.exit() as soon as the file's last test finishes. Each test
 * file runs in its own process and reports its results to the parent over stdout, a pipe. When the parent is slow to
 * read (a loaded machine), the pipe fills and part of the report is still queued in this process; process.exit() then
 * drops it, and the parent sees fewer tests with exit code 0: the rest of the file is silently lost (security.test.ts
 * reported 88, 89 or 101 of its 105 tests that way). Here process.exit() first waits until stdout has been written out
 * (bounded, so an exit can never hang), then exits with the same code.
 */
const exit = process.exit.bind(process);
let exiting = false;
process.exit = (code) => {
  const out = process.stdout;
  if (exiting || !out || out.destroyed || (out.writableLength ?? 0) === 0) return exit(code ?? process.exitCode);
  exiting = true;
  const done = () => exit(code ?? process.exitCode);
  setTimeout(done, 30_000).unref();
  out.write('', done);
  return undefined;
};
