// The single git choke point. Every git process this extension spawns goes
// through runGit: the binary resolves once per call through Bun.which (PATH
// reads live here, so the git-absent posture is one injectable fake, never
// module mocking), and GIT_OPTIONAL_LOCKS=0 rides EVERY invocation -- plain
// `git status` rewrites .git/index and its index.lock races the user's own
// git commands. Fixed argv arrays only: no shell, no
// interpolation of user text (the fence-is-argv doctrine, utils/exec-plan.ts).

export interface GitResult {
  code: number;
  /** Raw stdout bytes; callers decode. Blob reads must never round-trip text. */
  stdout: Uint8Array;
  stderr: Uint8Array;
}

/** `null` = git is not runnable at all (binary missing / spawn refused). */
export type RunGit = (
  argv: string[],
  opts?: { cwd?: string },
) => Promise<GitResult | null>;

const utf8 = new TextDecoder(); // lossy by design: JSON transport is lossy too

export function decodeText(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

/** The real runner (the DI default). `null` on a missing binary or a spawn
 *  the OS refused -- both read as "git absent" upstream. */
export async function runGit(
  argv: string[],
  opts: { cwd?: string } = {},
): Promise<GitResult | null> {
  const bin = Bun.which("git");
  if (!bin) return null;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([bin, ...argv], {
      cwd: opts.cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return null; // spawn refused (binary raced away): reads as git-absent
  }
  const stdout = await readBytes(proc.stdout);
  const stderr = await readBytes(proc.stderr);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

async function readBytes(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
): Promise<Uint8Array> {
  if (typeof stream !== "object" || stream === null) return new Uint8Array();
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export interface GitVersion {
  text: string; // "2.56.0"
  major: number;
  minor: number;
}

/** porcelain v2 is stable from git 2.11; older git
 *  means the feature registers nothing at all, no v1-parsing shim in v1. */
export const MIN_PORCELAIN_V2 = { major: 2, minor: 11 };

export async function probeGitVersion(
  run: RunGit,
): Promise<GitVersion | null> {
  const r = await run(["--version"]);
  if (!r || r.code !== 0) return null;
  const m = /git version (\d+)\.(\d+)/.exec(decodeText(r.stdout));
  if (!m) return null;
  return { text: `${m[1]}.${m[2]}`, major: Number(m[1]), minor: Number(m[2]) };
}

export function supportsPorcelainV2(v: GitVersion): boolean {
  return (
    v.major > MIN_PORCELAIN_V2.major ||
    (v.major === MIN_PORCELAIN_V2.major && v.minor >= MIN_PORCELAIN_V2.minor)
  );
}
