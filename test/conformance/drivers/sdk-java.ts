/**
 * V0.1 driver: the Java SDK (sdk/java), talking to `tug serve` the way a Java program would. The server runs in this
 * process with its default config path (loadConfig); the Java client relays approval prompts to ctx.human through
 * test/conformance/SdkJavaDriver.java, which this driver compiles with javac (no Maven needed) once per test file.
 * Skips only when there is no JDK.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../../../src/server/server.js';
import { loadConfig } from '../../../src/core/config.js';
import { ROOT } from '../harness.js';
import type { HumanPrompt, SurfaceDriver } from '../types.js';

const javaBin = (name: string): string => (process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, 'bin', name)) ? path.join(process.env.JAVA_HOME, 'bin', name) : name);
let toolsCache: string | false | undefined;
const tools = (): string | false => (toolsCache ??= probeTools());
const probeTools = (): string | false => {
  for (const t of ['javac', 'java']) {
    const r = spawnSync(javaBin(t), ['-version'], { encoding: 'utf8' });
    if (r.error || r.status !== 0) return `no JDK: \`${t}\` is not available (install JDK 17+; the Java SDK contract needs it)`;
  }
  const v = spawnSync(javaBin('javac'), ['-version'], { encoding: 'utf8' });
  const m = /javac (\d+)/.exec(`${v.stdout}${v.stderr}`);
  if (m && Number(m[1]) < 17) return `JDK ${m[1]} is too old (the Java SDK needs 17+)`;
  return false;
};

let classes = '';

function compile(): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sdk-java-'));
  const src = path.join(ROOT, 'sdk/java/src/main/java/dev/tugline/sdk');
  const files = fs.readdirSync(src).filter((f) => f.endsWith('.java')).map((f) => path.join(src, f));
  files.push(path.join(ROOT, 'test/conformance/SdkJavaDriver.java'));
  const r = spawnSync(javaBin('javac'), ['--release', '17', '-Xlint:all', '-d', out, ...files], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`javac failed:\n${r.stdout}${r.stderr}`);
  return out;
}

export const driver: SurfaceDriver = {
  id: 'sdk-java',
  label: 'Java SDK (sdk/java → tug serve)',
  skip: () => tools(),
  async setup() {
    if (!classes) classes = compile();
  },
  async teardown() {
    if (classes) fs.rmSync(classes, { recursive: true, force: true });
    classes = '';
  },
  async run(ctx) {
    if (!classes) classes = compile();
    const config = loadConfig({ workspace: ctx.workspace });
    const srv = await startServer({ workspace: ctx.workspace, config, port: 0 });
    ctx.defer(() => srv.close());
    const jv = spawn(javaBin('java'), ['-cp', classes, 'SdkJavaDriver', srv.url, ctx.workspace, ctx.prompt], { env: { ...ctx.env, TUG_SERVER_TOKEN: srv.token }, stdio: ['pipe', 'pipe', 'pipe'] });
    ctx.defer(() => jv.exitCode === null && jv.kill('SIGKILL'));
    const out: string[] = [];
    const prompts: HumanPrompt[] = [];
    let result: any;
    let buf = '';
    let err = '';
    jv.stderr.on('data', (d) => (err += d));
    jv.stdout.setEncoding('utf8');
    jv.stdout.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith('PERMISSION ')) {
          const req = JSON.parse(line.slice(11));
          const p = { tool: req.tool, title: req.title, detail: req.detail, reason: req.reason };
          prompts.push(p);
          void ctx.human(p).then((a) => jv.stdin.write(`${a}\n`));
        } else if (line.startsWith('EVENT ')) {
          const e = JSON.parse(line.slice(6));
          if (e.type === 'text_delta') out.push(e.text);
          else if (e.type === 'tool_end') out.push(String(e.output ?? ''));
          else if (e.type === 'notice') out.push(e.message);
        } else if (line.startsWith('RESULT ')) result = JSON.parse(line.slice(7));
        else out.push(line);
      }
    });
    const code = await new Promise<number | null>((r) => jv.on('close', r));
    if (code !== 0) throw new Error(`java client exited ${code}: ${err.slice(-500)}`);
    out.push(result?.finalText ?? '', err);
    return { stopReason: result?.stopReason, finalText: result?.finalText, output: out.join('\n'), prompts };
  },
};
