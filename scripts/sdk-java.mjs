#!/usr/bin/env node
/**
 * `npm run sdk:java`: build and test the Java SDK (sdk/java): compile with -Xlint:all -Werror, run the JUnit tests,
 * build the Javadoc with doclint (warnings fail) and package the jar. Needs a JDK 17+ and Maven.
 *
 * `npm run sdk:java -- --skip-if-missing` exits 0 with a message when there is no Maven or JDK (for machines that do
 * not build the Java SDK). Any other arguments go to Maven (for example `-o` for offline).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const argv = process.argv.slice(2);
const skipIfMissing = argv.includes('--skip-if-missing');
const extra = argv.filter((a) => a !== '--skip-if-missing');

const ok = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return !r.error && r.status === 0;
};
const candidates = [process.env.MAVEN_HOME ? path.join(process.env.MAVEN_HOME, 'bin', 'mvn') : '', 'mvn', '/opt/maven/bin/mvn'].filter(Boolean);
const mvn = candidates.find((c) => ok(c, ['-v']));

const missing = !ok('javac', ['-version']) ? 'no JDK (javac) found: install JDK 17 or later' : !mvn ? 'Maven (mvn) not found: install Maven 3.8+ or set MAVEN_HOME' : '';
if (missing) {
  console.error(`sdk:java: ${missing}`);
  process.exit(skipIfMissing ? 0 : 1);
}
const r = spawnSync(mvn, ['-B', '-ntp', '-f', path.join(ROOT, 'sdk/java/pom.xml'), 'verify', ...extra], { stdio: 'inherit' });
process.exit(r.status ?? 1);
