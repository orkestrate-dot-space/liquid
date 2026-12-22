// The data dir's lock, <dir>/core.lock: one live core per dir. It holds the pid of the core that took it. A lock whose pid
// is dead, or that does not hold a pid (not written by a core), is left over and is replaced.
import { closeSync, linkSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'

/** Whether a process with this pid exists (EPERM: it exists, it belongs to someone else). */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Creates the lock with its pid already in it: the pid goes to a temp file, which is then linked to the lock's path. The
 *  link is atomic and fails if the lock exists, so no other core can ever read a lock that is empty because it is being
 *  written (which it would take for a crash leftover and replace). */
const create = (path: string): void => {
  const tmp = `${path}.${process.pid}.tmp`
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, String(process.pid))
  } finally {
    closeSync(fd)
  }
  try {
    linkSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Takes the dir's lock for this process. Throws when a live core (this process's included) holds it. */
export function takeLock(path: string, dir: string): void {
  try {
    create(path)
    return
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const text = readFileSync(path, 'utf8').trim()
  const pid = /^\d+$/.test(text) ? Number(text) : NaN
  if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
    throw new Error(`liquid core: another core (pid ${pid}) is running on ${dir}`)
  }
  // Left by a crash: replace it, once.
  rmSync(path, { force: true })
  create(path)
}

/** Removes the lock, but only while it still holds this process's pid. */
export function releaseLock(path: string): void {
  try {
    if (readFileSync(path, 'utf8').trim() === String(process.pid)) rmSync(path, { force: true })
  } catch {
    // no lock file: nothing to release
  }
}
