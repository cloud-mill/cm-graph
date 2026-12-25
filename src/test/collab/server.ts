/**
 * The real sync server, run as it is deployed: the `cloudmill-sync` binary on a port of its own. For the tests that
 * put the editor's own code on one end of a wire and the real server on the other (`*.itest.ts`, `npm run test:sync`).
 *
 * The binary is built by `cargo build` in `server/`, which `npm run test:sync` does first.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const BINARY = resolve(__dirname, '../../../server/target/debug/cloudmill-sync')

/** A port nothing is listening on, as the operating system hands them out. */
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer()
    probe.once('error', fail)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => (address && typeof address === 'object' ? done(address.port) : fail(new Error('no port'))))
    })
  })
}

/** A directory for a server that keeps its rooms on disk. Removed by `drop`. */
export function dataDir(): { path: string; drop(): void } {
  const path = mkdtempSync(join(tmpdir(), 'cloudmill-sync-test-'))
  return { path, drop: () => rmSync(path, { recursive: true, force: true }) }
}

export interface Running {
  url: string
  port: number
  /** Ask it to stop, as a deploy would (SIGTERM), and wait until it has. */
  stop(): Promise<void>
  /** Stop it dead, as a crash or a pulled plug would (SIGKILL). */
  kill(): Promise<void>
}

export interface ServerOptions {
  /** the port to listen on; a free one if not given */
  port?: number
  /** where to keep rooms; in memory if not given */
  data?: string
  /** `CLOUDMILL_SYNC_*` settings beyond the address and the storage */
  env?: Record<string, string>
}

export async function startServer(options: ServerOptions = {}): Promise<Running> {
  if (!existsSync(BINARY)) throw new Error(`The sync server has not been built: run \`cargo build\` in server/ (looked for ${BINARY})`)
  const port = options.port ?? (await freePort())
  const url = `http://127.0.0.1:${port}`
  const child: ChildProcess = spawn(BINARY, [], {
    env: {
      PATH: process.env.PATH ?? '',
      CLOUDMILL_SYNC_ADDR: `127.0.0.1:${port}`,
      ...(options.data ? { CLOUDMILL_SYNC_DATA: options.data } : { CLOUDMILL_SYNC_EPHEMERAL: '1' }),
      // the tests make rooms far faster than anybody shares blueprints
      CLOUDMILL_SYNC_ROOMS_PER_MINUTE: '100000',
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let said = ''
  child.stdout?.on('data', (chunk) => { said += chunk })
  child.stderr?.on('data', (chunk) => { said += chunk })
  let exited = false
  const gone = new Promise<void>((done) => child.once('exit', () => { exited = true; done() }))
  // it is up when it answers
  for (let tries = 0; ; tries++) {
    if (exited) throw new Error(`The sync server stopped as it started:\n${said}`)
    try { if ((await fetch(url + '/healthz')).ok) break } catch { /* not listening yet */ }
    if (tries > 400) { child.kill('SIGKILL'); throw new Error(`The sync server did not come up on ${url}:\n${said}`) }
    await new Promise((r) => setTimeout(r, 25))
  }
  const end = (signal: NodeJS.Signals) => async () => { if (!exited) child.kill(signal); await gone }
  return { url, port, stop: end('SIGTERM'), kill: end('SIGKILL') }
}
