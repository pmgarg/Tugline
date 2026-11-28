/**
 * Follow a background job's log file for its terminal (T299). No `vscode` import (unit-tested).
 * Each `pump()` copies everything written since the last one (in chunks, until caught up) and, once the job has
 * ended and the whole log is out, writes the end line exactly once and reports `finished`.
 */
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export interface JobLogOptions {
  logFile: string;
  /** the job's state now: 'running' until it ends */
  state(): { status: string; id: string; exitCode?: number };
  write(text: string): void;
  /** called once, when the end line has been written */
  finished?(): void;
  chunkBytes?: number;
}

export function createJobLogPump(o: JobLogOptions): { pump(): void; readonly done: boolean } {
  let pos = 0;
  let done = false;
  const decoder = new StringDecoder('utf8');
  const chunk = o.chunkBytes ?? 256 * 1024;
  const copy = (): void => {
    let fd: number | undefined;
    try {
      const size = fs.statSync(o.logFile).size;
      if (size <= pos) return;
      fd = fs.openSync(o.logFile, 'r');
      while (pos < size) {
        const buf = Buffer.alloc(Math.min(size - pos, chunk));
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        pos += n;
        o.write(decoder.write(buf.subarray(0, n)).replace(/\r?\n/g, '\r\n'));
      }
    } catch {
      /* log not there yet */
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  return {
    pump() {
      if (done) return;
      // read the status first: output written between the read and the check is still copied below
      const st = o.state();
      copy();
      if (st.status !== 'running') {
        copy();
        const rest = decoder.end();
        if (rest) o.write(rest);
        done = true;
        o.write(`\r\n[job ${st.id} ${st.status}${st.exitCode !== undefined ? `, exit code ${st.exitCode}` : ''}]\r\n`);
        o.finished?.();
      }
    },
    get done() {
      return done;
    },
  };
}
