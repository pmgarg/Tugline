#!/usr/bin/env node
/**
 * `npm run sdk:java`: build and test the Java SDK (sdk/java): compile with -Xlint:all -Werror, run the JUnit tests,
 * build the Javadoc with doclint (warnings fail) and package the jar. Needs a JDK 17+ and Maven.
 *
 * The integration tests (ServeIntegrationTest, ServeReviewIntegrationTest) run against real `tug serve` processes and
 * a mock LLM that this script starts (scripts/sdk-java-serve.mjs). They run whenever the CLI can be started (tsx from
 * `npm install`, or a build in dist/); when it cannot, the script says so and why before Maven runs, and Maven reports
 * them as skipped. When the servers did start, an integration test that was skipped anyway fails the build: they are
 * never skipped silently.
 *
 * `npm run sdk:java -- --skip-if-missing` exits 0 with a message when there is no Maven or JDK (for machines that do
 * not build the Java SDK). Any other arguments go to Maven (for example `-o` for offline).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCli, INTEGRATION_CLASSES, startJavaServers } from './sdk-java-serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

const reports = path.join(ROOT, 'sdk/java/target/surefire-reports');
const reportOf = (cls) => path.join(reports, `TEST-dev.tugline.sdk.${cls}.xml`);
for (const c of INTEGRATION_CLASSES) fs.rmSync(reportOf(c), { force: true });

const cli = findCli(ROOT);
let servers;
if (cli.missing) {
  console.error(`sdk:java: the integration tests (${INTEGRATION_CLASSES.join(', ')}) will be SKIPPED: ${cli.missing}.`);
} else {
  servers = await startJavaServers({ root: ROOT });
  console.error(`sdk:java: integration tests run against tug serve from the ${servers.cli} (one server with agent.review "off", one with the reviewer on)`);
}

// async spawn: the mock LLM runs in this process, so its event loop must stay free while Maven runs
const status = await new Promise((resolve) => {
  const c = spawn(mvn, ['-B', '-ntp', '-f', path.join(ROOT, 'sdk/java/pom.xml'), 'verify', ...extra], { stdio: 'inherit', env: { ...process.env, ...(servers?.env ?? {}) } });
  c.on('error', () => resolve(1));
  c.on('close', (code) => resolve(code ?? 1));
});
if (servers) await servers.close();
if (status !== 0) process.exit(status);

if (servers) {
  // the servers were there, so every integration test must have run
  const bad = [];
  for (const c of INTEGRATION_CLASSES) {
    const xml = fs.existsSync(reportOf(c)) ? fs.readFileSync(reportOf(c), 'utf8') : '';
    const m = xml.match(/<testsuite\b[^>]*>/)?.[0] ?? '';
    const attr = (k) => Number(m.match(new RegExp(`\\b${k}="(\\d+)"`))?.[1] ?? NaN);
    if (!m) bad.push(`${c}: no surefire report (did Maven run it?)`);
    else if (!(attr('tests') > 0) || attr('skipped') !== 0) bad.push(`${c}: ${attr('tests')} test(s), ${attr('skipped')} skipped`);
    else console.error(`sdk:java: ${c}: ${attr('tests')} test(s) ran against tug serve, none skipped`);
  }
  if (bad.length) {
    console.error(`sdk:java: integration tests were skipped although the servers were running:\n  ${bad.join('\n  ')}`);
    process.exit(1);
  }
}
