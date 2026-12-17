import { randomBytes } from 'crypto'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gunzipSync } from 'zlib'

import { BATCH_MAX_RAW_BYTES, CiJobStep, Position } from '../src/logs/batch'
import {
  FINAL_ATTEMPTS,
  Reader,
  Reply,
  SCAN_MS,
  SEND_MS,
  takeToken
} from '../src/logs/reader'

const TIMELINE = '3b8f6383-f07d-8aee-8474-e0fe38ee9fb0'
const JOB = '19552f07-eae4-5736-999b-1eb674c83d89'
const STEP = 'a613e735-aba1-40a4-a088-f975095f135b'
const BOM = '\uFEFF'

/** A job-page line with the runner's timestamp. */
function line(text: string): string {
  return `2026-12-17T03:29:07.5693167Z ${text}\n`
}
const POST_JOB = line('Post job cleanup.')
const LAST = line('Cleaning up orphan processes')

interface Batch {
  records: { page: number; offset: number; data: string }[]
  steps?: CiJobStep[]
  final?: boolean
}

/** Accepts batches in order like the server's `placeRecord`, unless a reply is queued. */
class FakeServer {
  expected: Position = { page: 1, offset: 0 }
  bytes = 0
  log = ''
  batches: Batch[] = []
  queued: (Reply | Error)[] = []

  send = async (body: Buffer): Promise<Reply> => {
    const batch = JSON.parse(gunzipSync(body).toString('utf8')) as Batch
    this.batches.push(batch)
    const next = this.queued.shift()
    if (next instanceof Error) throw next
    if (next) return next
    for (const record of batch.records) {
      const data = Buffer.from(record.data, 'base64')
      const sameSpot =
        record.page === this.expected.page &&
        record.offset === this.expected.offset
      const nextPage =
        record.page === this.expected.page + 1 && record.offset === 0
      if (!sameSpot && !nextPage)
        return {
          status: 409,
          json: { error: 'offset_mismatch', expected: this.expected }
        }
      this.log += data.toString('utf8')
      this.bytes += data.length
      this.expected = { page: record.page, offset: record.offset + data.length }
    }
    return { status: 200, json: { expected: this.expected, bytes: this.bytes } }
  }
}

let dir: string
let server: FakeServer
let clock: number
let slept: number[]

function page(n: number, text: string, record = JOB): string {
  const file = join(dir, `${TIMELINE}_${record}_${n}.log`)
  appendFileSync(file, text)
  return file
}

function reader(
  overrides: Partial<ConstructorParameters<typeof Reader>[0]> = {}
): Reader {
  return new Reader({
    pagesDir: dir,
    jobRecordId: JOB,
    isJobOver: () => false,
    send: server.send,
    sleep: async ms => {
      slept.push(ms)
    },
    now: () => clock,
    ...overrides
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gaffer-logs-'))
  server = new FakeServer()
  clock = 1_000_000
  slept = []
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('Reader', () => {
  it('sends job pages raw (BOM included) and acknowledges positions', async () => {
    page(1, `${BOM}2026-12-17T00:00:00.0000000Z hello ü\n`)
    const r = reader()
    r.scan()
    await r.flush(false)
    expect(server.log).toBe(`${BOM}2026-12-17T00:00:00.0000000Z hello ü\n`)
    expect(r.acked).toEqual(server.expected)
    expect(r.bytes).toBe(server.bytes)
  })

  it('ignores per-step pages as records', async () => {
    page(1, 'job\n')
    page(1, `${BOM}2026-12-17T00:00:01.0000000Z ##[group]Run npm test\n`, STEP)
    const r = reader()
    r.scan()
    await r.flush(false)
    expect(server.log).toBe('job\n')
  })

  it('keeps reading a page through its handle after the runner deletes it, and follows a rotation', async () => {
    const first = page(1, 'a\n')
    const r = reader()
    r.scan()
    appendFileSync(first, 'b\n')
    page(2, 'c\n')
    r.scan()
    rmSync(first)
    await r.flush(false)
    expect(server.log).toBe('a\nb\nc\n')
    expect(r.acked).toEqual({ page: 2, offset: 2 })
    expect([...r.pages.keys()]).toEqual([2])
  })

  it('on 409 resumes from the expected position', async () => {
    page(1, 'abcdef')
    const r = reader()
    r.scan()
    r.acked = { page: 1, offset: 4 }
    await r.flush(false)
    expect(server.batches.map(b => b.records[0].offset)).toEqual([4, 0])
    expect(server.log).toBe('abcdef')
  })

  it('on 429 waits retry_after_ms and resends without advancing', async () => {
    page(1, 'abc')
    server.queued.push({
      status: 429,
      json: { error: 'rate_limited', retry_after_ms: 1234 }
    })
    const r = reader()
    r.scan()
    await r.flush(false)
    expect(slept).toEqual([1234])
    expect(r.acked).toEqual({ page: 1, offset: 0 })
    await r.flush(false)
    expect(server.log).toBe('abc')
  })

  it('on a network error backs off and resends from the acknowledged position', async () => {
    page(1, 'abc')
    server.queued.push(new Error('ECONNREFUSED'))
    const r = reader()
    r.scan()
    await r.flush(false)
    expect(slept).toEqual([1000])
    expect(r.acked).toEqual({ page: 1, offset: 0 })
    await r.flush(false)
    expect(server.batches.map(b => b.records[0].offset)).toEqual([0, 0])
    expect(server.log).toBe('abc')
  })

  it.each([
    [413, 'budget_exceeded'],
    [410, 'finished'],
    [404, 'unopened']
  ])('on %i stops for good', async (status, error) => {
    page(1, 'abc')
    server.queued.push({ status, json: { error } })
    const r = reader()
    r.scan()
    await r.flush(false)
    page(1, 'more')
    await r.flush(false)
    await r.flush(true)
    expect(r.stopped).toBe(true)
    expect(server.batches).toHaveLength(1)
  })

  it('resends the same final batch on 503, a bounded number of times', async () => {
    page(1, 'abc')
    server.queued.push({ status: 503, json: { error: 'archive_failed' } })
    const r = reader()
    r.scan()
    await r.flush(true)
    expect(server.batches).toHaveLength(2)
    expect(server.batches[0]).toEqual(server.batches[1])
    expect(server.batches[1].final).toBe(true)
    expect(r.stopped).toBe(true)

    const again = new FakeServer()
    again.queued = Array.from({ length: 20 }, () => ({
      status: 503,
      json: { error: 'archive_failed' }
    }))
    const r2 = reader({ send: again.send })
    r2.scan()
    await r2.flush(true)
    expect(again.batches).toHaveLength(FINAL_ATTEMPTS)
    expect(r2.stopped).toBe(true)
  })

  it('drains more than 5 MiB pending at the end in order, and marks only the last batch final', async () => {
    const text = Array.from(
      { length: 120_000 },
      (_, i) => `line ${i} ${'x'.repeat(i % 97)}\n`
    ).join('')
    expect(Buffer.byteLength(text)).toBeGreaterThan(BATCH_MAX_RAW_BYTES)
    page(1, text)
    page(2, 'tail\n')
    const r = reader()
    r.scan()
    await r.flush(true)
    expect(server.log).toBe(`${text}tail\n`)
    expect(server.batches.length).toBeGreaterThan(1)
    expect(server.batches.map(b => b.final === true)).toEqual([
      ...Array(server.batches.length - 1).fill(false),
      true
    ])
    expect(r.stopped).toBe(true)
  })

  it('keeps sending when the encoder drops records to fit 1 MiB, and marks only the last batch final', async () => {
    const bytes = randomBytes(1536 * 1024)
    appendFileSync(join(dir, `${TIMELINE}_${JOB}_1.log`), bytes)
    const r = reader()
    r.scan()
    await r.flush(true)
    const sent = server.batches.flatMap(b =>
      b.records.map(record => Buffer.from(record.data, 'base64'))
    )
    expect(Buffer.concat(sent)).toEqual(bytes)
    expect(server.batches.length).toBeGreaterThan(1)
    expect(server.batches.filter(b => b.final)).toHaveLength(1)
    expect(server.batches.at(-1)?.final).toBe(true)
  })

  it('caps the retries of each request, not the number of batches in the final drain', async () => {
    page(1, 'x'.repeat(BATCH_MAX_RAW_BYTES * 2))
    let calls = 0
    // Every batch fails FINAL_ATTEMPTS - 1 times before it goes through.
    const r = reader({
      send: async body => {
        calls += 1
        if (calls % FINAL_ATTEMPTS === 0) return server.send(body)
        return { status: 503, json: { error: 'archive_failed' } }
      }
    })
    r.scan()
    await r.flush(true)
    expect(server.bytes).toBe(BATCH_MAX_RAW_BYTES * 2)
    expect(server.batches.length).toBeGreaterThan(1)
    expect(server.batches.at(-1)?.final).toBe(true)
  })

  it('keeps going when its log throws (a full disk)', async () => {
    page(1, 'abc')
    server.queued.push(new Error('ECONNRESET'))
    const r = reader({
      log: () => {
        throw new Error('ENOSPC: no space left on device')
      }
    })
    r.scan()
    await r.flush(true)
    expect(server.log).toBe('abc')
    expect(server.batches.at(-1)?.final).toBe(true)
  })

  it('sends a heartbeat after 30 s of quiet, and nothing before', async () => {
    page(1, 'abc')
    const r = reader()
    r.scan()
    await r.flush(false)
    clock += 29_000
    await r.flush(false)
    expect(server.batches).toHaveLength(1)
    clock += 1_000
    await r.flush(false)
    expect(server.batches).toHaveLength(2)
    expect(server.batches[1].records).toEqual([])
  })

  it('records step boundaries from the per-step files', async () => {
    page(1, 'job\n')
    const stepFile = page(1, '', STEP)
    const r = reader()
    r.scan()
    appendFileSync(
      stepFile,
      `${BOM}2026-12-17T00:00:01.2339171Z ##[group]Run npm test\nmore\n`
    )
    r.scan()
    await r.flush(false)
    expect(server.batches[0].steps).toEqual([
      {
        recordId: STEP,
        name: 'Run npm test',
        startedAt: '2026-12-17T00:00:01.233Z',
        endedAt: null
      }
    ])
    rmSync(stepFile)
    clock = Date.parse('2026-12-17T00:00:05Z')
    r.scan()
    await r.flush(false)
    expect(server.batches[1].steps?.[0].endedAt).toBe(
      '2026-12-17T00:00:05.000Z'
    )
    await r.flush(false)
    expect(server.batches).toHaveLength(2)
  })

  it('runs until the job is over, then sends the rest with final: true', async () => {
    const file = page(1, 'start\n')
    let checks = 0
    const r = reader({
      isJobOver: () => {
        checks += 1
        if (checks === 3) appendFileSync(file, 'Complete job\n')
        return checks > 3
      }
    })
    await r.run()
    expect(server.log).toBe('start\nComplete job\n')
    expect(server.batches.at(-1)?.final).toBe(true)
    expect(r.stopped).toBe(true)
    expect(r.pages.size).toBe(0)
  })

  it('without the last line, still ends when the worker exits (fallback)', async () => {
    const file = page(1, POST_JOB)
    let checks = 0
    const r = reader({
      isJobOver: () => {
        checks += 1
        if (checks === 3) appendFileSync(file, line('Cleaning up orphans'))
        return checks > 3
      }
    })
    await r.run()
    expect(server.log).toBe(POST_JOB + line('Cleaning up orphans'))
    expect(server.batches.filter(b => b.final)).toHaveLength(1)
    expect(server.batches.at(-1)?.final).toBe(true)
  })

  it('ends on the last line mid-sleep within one scan interval, not at the 2 s tick', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-17T03:29:07Z') })
    try {
      const file = page(1, `${BOM}${line('build output')}${POST_JOB}`)
      const r = new Reader({
        pagesDir: dir,
        jobRecordId: JOB,
        isJobOver: () => false,
        send: server.send
      })
      const done = r.run()
      // The post-job phase wakes the sender once; it then naps 2 s.
      await jest.advanceTimersByTimeAsync(500)
      const before = server.batches.length
      expect(server.batches.some(b => b.final)).toBe(false)
      appendFileSync(file, LAST)
      await jest.advanceTimersByTimeAsync(SCAN_MS)
      await done
      expect(server.batches.length).toBeGreaterThan(before)
      expect(server.batches.at(-1)?.final).toBe(true)
      expect(server.log).toBe(`${BOM}${line('build output')}${POST_JOB}${LAST}`)
      expect(Date.now() - Date.parse('2026-12-17T03:29:07Z')).toBeLessThan(
        SEND_MS
      )
    } finally {
      jest.useRealTimers()
    }
  })

  it('sends what it has as soon as the post-job phase begins', async () => {
    jest.useFakeTimers({ now: 0 })
    try {
      const file = page(1, line('a'))
      const r = new Reader({
        pagesDir: dir,
        jobRecordId: JOB,
        isJobOver: () => false,
        send: server.send
      })
      const done = r.run()
      await jest.advanceTimersByTimeAsync(10)
      appendFileSync(file, POST_JOB)
      await jest.advanceTimersByTimeAsync(SCAN_MS)
      expect(server.log).toBe(line('a') + POST_JOB)
      appendFileSync(file, LAST)
      await jest.advanceTimersByTimeAsync(SCAN_MS)
      await done
    } finally {
      jest.useRealTimers()
    }
  })

  it.each([
    [
      'echoed by a step before the post-job phase',
      `${line('Run echo')}${LAST}`
    ],
    [
      'inside a ##[group] after the post-job phase began',
      `${POST_JOB}${line('##[group]Run x')}${LAST}${line('##[endgroup]')}`
    ],
    [
      'with trailing text',
      `${POST_JOB}${line('Cleaning up orphan processes!')}`
    ],
    ['without a runner timestamp', `${POST_JOB}Cleaning up orphan processes\n`]
  ])('does not end the stream on the text %s', async (_, text) => {
    const file = page(1, text)
    let checks = 0
    const r = reader({
      isJobOver: () => {
        checks += 1
        if (checks === 3) appendFileSync(file, line('still running'))
        return checks > 3
      }
    })
    await r.run()
    expect(server.log).toBe(text + line('still running'))
    expect(server.batches.filter(b => b.final)).toHaveLength(1)
  })

  it('drains more than 5 MiB with the last line on the last page, ending in exactly one final batch', async () => {
    const text = Array.from({ length: 120_000 }, (_, i) =>
      line(`line ${i} ${'x'.repeat(i % 97)}`)
    ).join('')
    expect(Buffer.byteLength(text)).toBeGreaterThan(BATCH_MAX_RAW_BYTES)
    page(1, text)
    page(2, `${POST_JOB}${line('git config')}${LAST}`)
    const r = reader()
    await r.run()
    expect(server.log).toBe(`${text}${POST_JOB}${line('git config')}${LAST}`)
    expect(server.batches.filter(b => b.final)).toHaveLength(1)
    expect(server.batches.at(-1)?.final).toBe(true)
  })

  it('writes nothing for a page file name it does not know', () => {
    writeFileSync(join(dir, 'Worker_1.log'), 'x')
    const r = reader()
    r.scan()
    expect(r.pages.size).toBe(0)
    expect(r.steps.size).toBe(0)
  })
})

describe('takeToken', () => {
  it('reads the token file and deletes it', () => {
    const file = join(dir, 'token')
    writeFileSync(file, 'jt_secret', { mode: 0o600 })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(takeToken(file)).toBe('jt_secret')
    expect(existsSync(file)).toBe(false)
  })
})
