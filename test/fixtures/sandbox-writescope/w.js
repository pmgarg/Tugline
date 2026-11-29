// T432 probe (test/sandbox-writescope.test.ts): write each path given on the command line (relative to the cwd) and
// print "<path>=written" or "<path>=<error code>". The targets are arguments of a script, so the permission policy's
// static analysis cannot see the writes: only the OS sandbox can refuse them. Works as CommonJS and as an ES module.
import('node:fs').then((fs) => {
  for (const p of process.argv.slice(2)) {
    try {
      fs.writeFileSync(p, 'probe\n');
      console.log(`${p}=written`);
    } catch (e) {
      console.log(`${p}=${(e && e.code) || String(e)}`);
    }
  }
});
