/**
 * v1.8 T560 (confirming review): the bwrap socket guard. A read-only bind does not stop connect(2) on a pathname
 * unix socket (the kernel checks write permission on the socket inode, not the mount), and hiding directories
 * (/run, /var/run, $XDG_RUNTIME_DIR, /tmp) is a list: a host socket anywhere else (/var/tmp, ~/.docker/desktop,
 * another sandbox's proxy under $TMPDIR) stayed reachable. For the STRICT sandbox the guard closes it by mechanism
 * instead of by list: a seccomp filter refuses socket(AF_UNIX) (and io_uring, whose IORING_OP_SOCKET bypasses a
 * socket() filter), so no process in the sandbox can open ANY unix socket, pathname or abstract, wherever it lives.
 * socketpair(2) and pipes are different syscalls and keep working. The cost is that nothing in the run can use a unix
 * socket of its own either: headless Chrome aborts ("process_singleton_posix: socket() failed"), so the NORMAL sandbox
 * does not refuse socket(AF_UNIX) and covers the host's sockets instead (hostUnixSockets). With an isolated network
 * namespace, socket families other than unix, inet, inet6 and netlink are refused in both (AF_VSOCK reaches the
 * hypervisor or the WSL2 host, which no namespace isolates).
 *
 * How the filter is applied: the in-sandbox network bridge (BRIDGE_JS) must itself connect to the proxy's unix
 * socket, so the filter cannot be bwrap's own `--seccomp` (it would cover the bridge). Instead the last step before
 * the command is a second, nested bwrap that only installs the filter (`--dev-bind / /`: the outer sandbox's mounts
 * as they are, every one of them locked by the new user namespace) and execs the command. The filter program is
 * written into a pipe by the guard's /bin/sh and read by bwrap from fd 9; the command keeps the original stdin.
 * Both binaries are absolute paths resolved by the harness, never through the command's PATH (a project could
 * otherwise put a fake `bwrap` first on it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** What the filter refuses. */
export interface SocketGuardOptions {
  /** refuse socket(AF_UNIX) (unixSockets "deny") */
  unix: boolean;
  /** refuse every family but unix, inet, inet6 and netlink (the network is a private namespace) */
  otherFamilies: boolean;
}

/** audit arch, socket(2) and io_uring_setup(2) numbers per Node arch (seccomp needs the native numbers) */
const ARCH: Partial<Record<string, { audit: number; socket: number; uring: number; x32?: boolean }>> = {
  x64: { audit: 0xc000003e, socket: 41, uring: 425, x32: true },
  arm64: { audit: 0xc00000b7, socket: 198, uring: 425 },
  riscv64: { audit: 0xc00000f3, socket: 198, uring: 425 },
};

const RET_ALLOW = 0x7fff0000;
const RET_ERRNO = 0x00050000;
const EACCES = 13;
const ENOSYS = 38;
const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;

/**
 * The classic-BPF seccomp program (struct sock_filter[], little endian) for this machine, or undefined when the
 * architecture is not supported (the caller then cannot guard). Same shape as the Landlock helper's filter
 * (landlockHelper.ts): foreign-arch and x32 syscalls refused, io_uring refused, socket() by family.
 */
export function socketGuardFilter(o: SocketGuardOptions, arch: string = process.arch): Buffer | undefined {
  const a = ARCH[arch];
  if (!a) return undefined;
  const LD = 0x20; // BPF_LD | BPF_W | BPF_ABS
  const JEQ = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
  const JGE = 0x35; // BPF_JMP | BPF_JGE | BPF_K
  const RET = 0x06; // BPF_RET | BPF_K
  const prog: Array<[number, number, number, number]> = [];
  const i = (code: number, jt: number, jf: number, k: number) => prog.push([code, jt, jf, k >>> 0]);
  const deny = RET_ERRNO | EACCES;
  i(LD, 0, 0, 4); // seccomp_data.arch
  i(JEQ, 1, 0, a.audit);
  i(RET, 0, 0, deny); // a foreign-arch syscall (i386 or arm32 compat): its numbers differ
  i(LD, 0, 0, 0); // seccomp_data.nr
  if (a.x32) {
    i(JGE, 0, 1, 0x40000000);
    i(RET, 0, 0, deny); // the x32 ABI
  }
  i(JEQ, 0, 1, a.uring);
  i(RET, 0, 0, RET_ERRNO | ENOSYS); // io_uring: callers fall back to plain syscalls
  i(JEQ, 1, 0, a.socket);
  i(RET, 0, 0, RET_ALLOW); // every other syscall
  i(LD, 0, 0, 16); // args[0] (low 32 bits): the family
  i(JEQ, 0, 1, AF_UNIX);
  i(RET, 0, 0, o.unix ? deny : RET_ALLOW);
  i(JEQ, 2, 0, AF_INET);
  i(JEQ, 1, 0, AF_INET6);
  i(JEQ, 0, 1, AF_NETLINK);
  i(RET, 0, 0, RET_ALLOW); // inet, inet6 (the namespace decides where they reach), netlink (kernel-local)
  i(RET, 0, 0, o.otherFamilies ? deny : RET_ALLOW); // AF_VSOCK, AF_PACKET, AF_ALG, Bluetooth, …
  const buf = Buffer.alloc(prog.length * 8);
  prog.forEach(([code, jt, jf, k], n) => {
    buf.writeUInt16LE(code, n * 8);
    buf.writeUInt8(jt, n * 8 + 2);
    buf.writeUInt8(jf, n * 8 + 3);
    buf.writeUInt32LE(k, n * 8 + 4);
  });
  return buf;
}

/** The program as a printf(1) format of octal escapes (POSIX printf writes \000 as a NUL byte). */
function printfOctal(b: Buffer): string {
  return [...b].map((x) => '\\' + x.toString(8).padStart(3, '0')).join('');
}

/**
 * The guard script: $1 = bwrap, $2 = the filter as printf octal, then the command. fd 3 keeps the original stdin
 * while the pipe from printf becomes fd 9 of the nested bwrap, which reads the whole program before it execs the
 * command (and closes fd 9 first: the command inherits neither).
 */
export const SOCKET_GUARD_SH = 'b=$1; f=$2; shift 2; exec 3<&0; printf "$f" | { exec "$b" --dev-bind / / --die-with-parent --seccomp 9 -- "$@" 9<&0 0<&3 3<&-; }';
export const SOCKET_GUARD_ARGV0 = 'tugline-socket-guard';

let bwrapPathCache: string | null | undefined;
/** bwrap's absolute real path from the HARNESS's PATH (not the command's), or null. */
export function bwrapPath(): string | null {
  if (bwrapPathCache !== undefined) return bwrapPathCache;
  bwrapPathCache = null;
  for (const d of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!d || !path.isAbsolute(d)) continue;
    const p = path.join(d, 'bwrap');
    try {
      fs.accessSync(p, fs.constants.X_OK);
      bwrapPathCache = fs.realpathSync(p);
      break;
    } catch {
      /* next */
    }
  }
  return bwrapPathCache;
}

/** The command line that runs `argv` under the guard, or undefined when this machine cannot build the filter. */
export function socketGuardArgv(argv: string[], o: SocketGuardOptions, bwrap: string | null = bwrapPath(), arch: string = process.arch): string[] | undefined {
  if (!o.unix && !o.otherFamilies) return argv;
  const f = socketGuardFilter(o, arch);
  if (!f || !bwrap) return undefined;
  return ['/bin/sh', '-c', SOCKET_GUARD_SH, SOCKET_GUARD_ARGV0, bwrap, printfOctal(f), ...argv];
}

let availCache: boolean | undefined;
/**
 * Does the guard work here: a bwrap sandbox like the command's that runs the nested filter stage, in which
 * socket(AF_UNIX) is refused and a plain command still runs? Probed once per process (a nested user namespace can
 * be forbidden: then the normal sandbox falls back to hiding the socket directories, and the strict one refuses).
 */
export function socketGuardAvailable(): boolean {
  if (availCache !== undefined) return availCache;
  availCache = false;
  const guard = socketGuardArgv([process.execPath, '-e', "try{require('net').connect('/nonexistent-tugline-probe').on('error',e=>{process.stdout.write(e.code);process.exit(0)})}catch(e){process.stdout.write(String(e.code))}"], { unix: true, otherFamilies: true });
  const bw = bwrapPath();
  if (!guard || !bw) return availCache;
  try {
    const r = spawnSync(bw, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--unshare-net', '--unshare-pid', '--die-with-parent', '--', ...guard], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
    // EACCES: the filter refused the socket; ENOENT would mean the socket was created (no filter)
    availCache = r.status === 0 && r.stdout.trim() === 'EACCES';
  } catch {
    availCache = false;
  }
  return availCache;
}

/**
 * T560/T590: the host's bound pathname unix sockets (from /proc/net/unix: every socket bound in this network namespace,
 * whoever bound it), as real paths that are sockets right now. The normal sandbox (unixSockets "deny") covers each one
 * it can see with an empty file, so connect(2) gets "Connection refused", while the command can still create and use
 * its own sockets (Chromium's process singleton, a test's IPC server). A snapshot: a socket a host process binds while
 * the command runs, in a directory the command can see, is not covered; the strict sandbox refuses unix sockets
 * altogether (the seccomp guard) instead.
 */
export function hostUnixSockets(table = '/proc/net/unix'): string[] {
  let text = '';
  try {
    text = fs.readFileSync(table, 'utf8');
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    const p = cols.length >= 8 ? cols.slice(7).join(' ') : '';
    if (!p.startsWith('/') || p.startsWith('/proc/') || p.startsWith('/dev/')) continue;
    try {
      if (!fs.lstatSync(p).isSocket()) continue;
      out.add(path.join(fs.realpathSync(path.dirname(p)), path.basename(p)));
    } catch {
      /* gone, or not reachable from here */
    }
  }
  return [...out];
}

/** tests only */
export function resetSocketGuardCache(): void {
  availCache = undefined;
  bwrapPathCache = undefined;
}
