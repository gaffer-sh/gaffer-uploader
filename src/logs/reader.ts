/**
 * Follows the runner's own `_diag/pages` files for one job and streams the
 * job-wide pages to Gaffer's `records_url`, with step boundaries taken from
 * the per-step files. Ported from the spike `scripts/spike/runner-diag-tail.mjs`
 * in gaffer-sh/gaffer (GAF-936).
 */
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync
} from 'fs'
import { join } from 'path'

import {
  CiJobStep,
  PageSource,
  Position,
  encodeBatch,
  readRecords
} from './batch'

export const SCAN_MS = 250
export const SEND_MS = 2000
export const HEARTBEAT_MS = 30_000
export const MAX_BACKOFF_MS = 30_000
/** Attempts per batch while sending the final drain (503 `archive_failed`, network errors). */
export const FINAL_ATTEMPTS = 6
/** The job token lasts 7 hours; a hosted job at most 6. */
export const MAX_LIFETIME_MS = 7 * 60 * 60 * 1000

/** Env vars main hands the detached reader. */
export const READER_ENV = {
  recordsUrl: 'GAFFER_CI_LOG_RECORDS_URL',
  /** A 0600 file holding the job token; the reader deletes it once read. */
  jobTokenFile: 'GAFFER_CI_LOG_JOB_TOKEN_FILE',
  pagesDir: 'GAFFER_CI_LOG_PAGES_DIR',
  jobRecordId: 'GAFFER_CI_LOG_JOB_RECORD_ID',
  workerPid: 'GAFFER_CI_LOG_WORKER_PID'
} as const

/** `<timeline id>_<record id>_<page>.log`, as the runner's PagingLogger names them. */
const PAGE_FILE = /^[0-9a-f-]+_([0-9a-f-]+)_(\d+)\.log$/i
const LINE_TIMESTAMP = /^\uFEFF?(\S+Z) (.*)$/
/** A job-page line: the runner's 28-character timestamp, a space, the text. */
const JOB_LINE = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z (.*?)\r?$/
/** The first line of the first post step: from here on, only actions' post code runs. */
const POST_JOB_LINE = 'Post job cleanup.'
/** The runner's last line for a job, written by "Complete job". */
const LAST_LINE = 'Cleaning up orphan processes'
const STEP_HEAD_BYTES = 4096

export interface Reply {
  status: number
  json: unknown
}

export interface ReaderOptions {
  pagesDir: string
  jobRecordId: string
  isJobOver: () => boolean
  /** POSTs one gzipped batch; rejects on a network error. */
  send: (body: Buffer) => Promise<Reply>
  log?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  scanMs?: number
  sendMs?: number
  heartbeatMs?: number
}

interface StepFile {
  fd: number | null
  seenAt: number
  step: CiJobStep
}

type Outcome = 'sent' | 'rewind' | 'retry' | 'stop'

export class Reader implements PageSource {
  readonly pages = new Map<number, number>()
  readonly steps = new Map<string, StepFile>()
  acked: Position = { page: 1, offset: 0 }
  bytes = 0
  stopped = false
  private sentSteps = '[]'
  private lastSentAt: number
  private backoffMs = 1000
  private readonly log: (message: string) => void
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  /** How far the line watcher has read, and the unfinished line it holds. */
  private watched: Position = { page: 1, offset: 0 }
  private partial = Buffer.alloc(0)
  private inGroup = false
  private postJob = false
  private woken = false
  private wakeNap: () => void = () => {}

  constructor(private readonly options: ReaderOptions) {
    // A log write that throws (e.g. ENOSPC) must not stop the final batch.
    this.log = message => {
      try {
        options.log?.(message)
      } catch {
        // ignored
      }
    }
    this.sleep =
      options.sleep ??
      (async ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.now = options.now ?? Date.now
    this.lastSentAt = this.now()
  }

  size(page: number): number | undefined {
    const fd = this.pages.get(page)
    return fd === undefined ? undefined : fstatSync(fd).size
  }

  read(page: number, offset: number, length: number): Buffer {
    const buffer = Buffer.alloc(length)
    const read = readSync(
      this.pages.get(page) as number,
      buffer,
      0,
      length,
      offset
    )
    return buffer.subarray(0, read)
  }

  /** Opens new page files before the runner deletes them, and tracks step files. */
  scan(): void {
    let names: string[]
    try {
      names = readdirSync(this.options.pagesDir)
    } catch {
      return
    }
    const live = new Set<string>()
    for (const name of names) {
      const match = PAGE_FILE.exec(name)
      if (!match) continue
      const [, recordId, pageText] = match
      const page = Number(pageText)
      if (recordId === this.options.jobRecordId) {
        if (!this.pages.has(page) && page >= this.acked.page) {
          const fd = this.open(name)
          if (fd !== null) this.pages.set(page, fd)
        }
        continue
      }
      live.add(recordId)
      if (!this.steps.has(recordId)) {
        this.steps.set(recordId, {
          fd: this.open(name),
          seenAt: this.now(),
          step: { recordId, name: null, startedAt: null, endedAt: null }
        })
      }
    }
    for (const file of this.steps.values()) {
      if (file.step.endedAt !== null) continue
      if (!live.has(file.step.recordId)) this.endStep(file)
      else if (file.step.startedAt === null) describeStep(file, false)
    }
  }

  /** Ends every step still open, as the job is over. */
  endSteps(): void {
    for (const file of this.steps.values()) {
      if (file.step.endedAt === null) this.endStep(file)
    }
  }

  /**
   * Sends what is new. Not final: returns once caught up or after one failed
   * attempt. Final: drains everything in as many batches as it takes, marks
   * only the last one final, and retries each a bounded number of times.
   */
  async flush(final: boolean): Promise<void> {
    let attempts = 0
    while (!this.stopped) {
      const { records, done } = readRecords(this, this.acked)
      const stepsJson = JSON.stringify(this.stepList())
      const stepsChanged = stepsJson !== this.sentSteps
      const quiet =
        this.now() - this.lastSentAt >=
        (this.options.heartbeatMs ?? HEARTBEAT_MS)
      if (!final && records.length === 0 && !stepsChanged && !quiet) return
      const batch = encodeBatch(
        records,
        stepsChanged ? this.stepList() : undefined,
        final && done
      )
      const outcome = await this.post(batch.body, batch.final)
      if (outcome === 'sent') {
        attempts = 0
        if (stepsChanged) this.sentSteps = stepsJson
        if (batch.final) this.stopped = true
        continue
      }
      if (outcome === 'rewind') continue
      if (outcome === 'stop') return
      attempts += 1
      if (final && attempts >= FINAL_ATTEMPTS) {
        this.log(`giving up on the final batch after ${attempts} attempts`)
        this.stopped = true
        return
      }
      if (!final) return
    }
  }

  /**
   * Reads the job page's new lines. Returns true once the runner's last line
   * appears after the post-job phase began, outside any `##[group]`. Wakes the
   * sender when the post-job phase begins, so only a few lines are left at the end.
   */
  watchLines(): boolean {
    if (this.watched.page < this.acked.page) {
      this.watched = this.acked
      this.partial = Buffer.alloc(0)
    }
    const { records } = readRecords(this, this.watched)
    for (const record of records) {
      const next = {
        page: record.page,
        offset: record.offset + record.bytes.length
      }
      if (record.page !== this.watched.page) this.partial = Buffer.alloc(0)
      this.watched = next
      let bytes = Buffer.concat([this.partial, record.bytes])
      for (
        let newline = bytes.indexOf(10);
        newline >= 0;
        newline = bytes.indexOf(10)
      ) {
        const text = JOB_LINE.exec(
          bytes.subarray(0, newline).toString('utf8')
        )?.[1]
        bytes = bytes.subarray(newline + 1)
        if (text === undefined) continue
        if (text.startsWith('##[group]')) this.inGroup = true
        else if (text.startsWith('##[endgroup]')) this.inGroup = false
        else if (this.inGroup) continue
        else if (text === POST_JOB_LINE && !this.postJob) {
          this.postJob = true
          this.wake()
        } else if (text === LAST_LINE && this.postJob) return true
      }
      // A long unfinished line can't be one we look for; 'x' keeps its tail from matching.
      this.partial = bytes.length > 4096 ? Buffer.from('x') : Buffer.from(bytes)
    }
    return false
  }

  /** Follows the job until its last line appears or the runner's worker exits, then sends the rest with `final: true`. */
  async run(): Promise<void> {
    const deadline = this.now() + MAX_LIFETIME_MS
    let over = false
    const scanning = (async () => {
      while (!over && !this.stopped) {
        const ended = this.options.isJobOver() || this.now() > deadline
        this.scan()
        if (this.watchLines() || ended) {
          over = true
          this.wake()
        } else await this.sleep(this.options.scanMs ?? SCAN_MS)
      }
    })()
    while (!over && !this.stopped) {
      await this.flush(false)
      if (!over) await this.nap(this.options.sendMs ?? SEND_MS)
    }
    await scanning
    this.endSteps()
    await this.flush(true)
    this.closeAll()
    this.log(`done: ${this.bytes} bytes acknowledged`)
  }

  /** Ends the sender's current or next nap early. */
  private wake(): void {
    this.woken = true
    this.wakeNap()
  }

  private async nap(ms: number): Promise<void> {
    if (!this.woken)
      await Promise.race([
        this.sleep(ms),
        new Promise<void>(resolve => (this.wakeNap = resolve))
      ])
    this.woken = false
  }

  private stepList(): CiJobStep[] {
    return [...this.steps.values()].map(file => file.step)
  }

  private async post(body: Buffer, final: boolean): Promise<Outcome> {
    let reply: Reply
    try {
      reply = await this.options.send(body)
    } catch (error) {
      this.log(`network error: ${(error as Error).message}`)
      return this.backoff()
    }
    const json = (reply.json ?? {}) as {
      expected?: Position
      bytes?: number
      retry_after_ms?: number
      error?: string
    }
    this.log(
      `${reply.status} ${json.error ?? ''} at ${this.acked.page}:${this.acked.offset}${final ? ' final' : ''}`
    )
    if (reply.status === 200 && json.expected) {
      this.acknowledge(json.expected, json.bytes)
      return 'sent'
    }
    if (reply.status === 409 && json.expected) {
      // The same position again would resend the same batch forever.
      if (samePosition(json.expected, this.acked)) return this.backoff()
      this.acked = json.expected
      return 'rewind'
    }
    if (reply.status === 429) return this.backoff(json.retry_after_ms)
    if (reply.status >= 500) return this.backoff()
    this.stopped = true
    return 'stop'
  }

  private async backoff(waitMs?: number): Promise<Outcome> {
    await this.sleep(waitMs ?? this.backoffMs)
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS)
    return 'retry'
  }

  private acknowledge(expected: Position, bytes: number | undefined): void {
    this.acked = expected
    if (typeof bytes === 'number') this.bytes = bytes
    this.lastSentAt = this.now()
    this.backoffMs = 1000
    for (const [page, fd] of this.pages) {
      if (page < expected.page) {
        closeSync(fd)
        this.pages.delete(page)
      }
    }
  }

  private endStep(file: StepFile): void {
    describeStep(file, true)
    file.step.startedAt ??= new Date(file.seenAt).toISOString()
    file.step.endedAt = new Date(this.now()).toISOString()
    if (file.fd !== null) closeSync(file.fd)
    file.fd = null
  }

  private open(name: string): number | null {
    try {
      return openSync(join(this.options.pagesDir, name), 'r')
    } catch {
      return null
    }
  }

  private closeAll(): void {
    for (const fd of this.pages.values()) closeSync(fd)
    this.pages.clear()
    for (const file of this.steps.values()) {
      if (file.fd !== null) closeSync(file.fd)
      file.fd = null
    }
  }
}

/** Reads the job token main left for the reader, then deletes the file. */
export function takeToken(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } finally {
    rmSync(file, { force: true })
  }
}

/** A reply's JSON body, or null when it has none. */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function samePosition(a: Position, b: Position): boolean {
  return a.page === b.page && a.offset === b.offset
}

/**
 * Takes the step's start time from the timestamp on its first line, and its
 * name from a leading `##[group]` (e.g. `Run npm test`). Needs a whole first
 * line unless `force`.
 */
function describeStep(file: StepFile, force: boolean): void {
  if (file.fd === null || file.step.startedAt !== null) return
  const buffer = Buffer.alloc(STEP_HEAD_BYTES)
  const read = readSync(file.fd, buffer, 0, STEP_HEAD_BYTES, 0)
  const text = buffer.subarray(0, read).toString('utf8')
  const newline = text.indexOf('\n')
  if (newline < 0 && !force) return
  const match = LINE_TIMESTAMP.exec(
    (newline < 0 ? text : text.slice(0, newline)).replace(/\r$/, '')
  )
  if (!match) return
  const at = new Date(match[1])
  if (!Number.isNaN(at.getTime())) file.step.startedAt = at.toISOString()
  if (match[2].startsWith('##[group]'))
    file.step.name = match[2].slice('##[group]'.length).trim() || null
}
