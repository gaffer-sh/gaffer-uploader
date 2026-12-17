import { randomBytes } from 'crypto'
import { gunzipSync } from 'zlib'

import {
  BODY_MAX_BYTES,
  PageSource,
  RECORD_MAX_BYTES,
  encodeBatch,
  readRecords
} from '../src/logs/batch'

function source(pages: Record<number, Buffer>): PageSource {
  return {
    size: page => pages[page]?.length,
    read: (page, offset, length) =>
      pages[page].subarray(offset, offset + length)
  }
}

function decode(body: Buffer): {
  records: { page: number; offset: number; data: string }[]
  final?: boolean
} {
  return JSON.parse(gunzipSync(body).toString('utf8'))
}

describe('readRecords', () => {
  it('splits a page into records of at most 512 KiB', () => {
    const page = Buffer.alloc(RECORD_MAX_BYTES * 2 + 10, 'a')
    const { records, done } = readRecords(source({ 1: page }), {
      page: 1,
      offset: 0
    })
    expect(done).toBe(true)
    expect(records.map(r => [r.page, r.offset, r.bytes.length])).toEqual([
      [1, 0, RECORD_MAX_BYTES],
      [1, RECORD_MAX_BYTES, RECORD_MAX_BYTES],
      [1, RECORD_MAX_BYTES * 2, 10]
    ])
  })

  it('moves to the next page at offset 0 once the page is drained and the next exists', () => {
    const pages = { 1: Buffer.from('one\n'), 2: Buffer.from('two\n') }
    const { records } = readRecords(source(pages), { page: 1, offset: 2 })
    expect(records.map(r => [r.page, r.offset, r.bytes.toString()])).toEqual([
      [1, 2, 'e\n'],
      [2, 0, 'two\n']
    ])
  })

  it('waits on a drained page while the next one does not exist', () => {
    expect(
      readRecords(source({ 1: Buffer.from('x') }), { page: 1, offset: 1 })
    ).toEqual({ records: [], done: true })
  })

  it('stops at the raw batch cap and says more may be waiting', () => {
    const page = Buffer.alloc(100, 'a')
    const { records, done } = readRecords(
      source({ 1: page }),
      { page: 1, offset: 0 },
      30
    )
    expect(records.map(r => r.bytes.length)).toEqual([30])
    expect(done).toBe(false)
  })
})

describe('encodeBatch', () => {
  it('sends the byte-order mark and multi-byte bytes raw', () => {
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('2026Z ü\n')])
    const { body } = encodeBatch(
      [{ page: 1, offset: 0, bytes }],
      undefined,
      false
    )
    const record = decode(body).records[0]
    expect(Buffer.from(record.data, 'base64')).toEqual(bytes)
  })

  it('drops trailing records until the gzipped body fits 1 MiB, and then is not final', () => {
    const records = Array.from({ length: 8 }, (_, i) => ({
      page: 1,
      offset: i * RECORD_MAX_BYTES,
      bytes: randomBytes(RECORD_MAX_BYTES)
    }))
    const batch = encodeBatch(records, undefined, true)
    expect(batch.body.length).toBeLessThanOrEqual(BODY_MAX_BYTES)
    expect(batch.count).toBeGreaterThan(0)
    expect(batch.count).toBeLessThan(records.length)
    expect(batch.final).toBe(false)
    expect(decode(batch.body).records).toHaveLength(batch.count)
    expect(decode(batch.body).final).toBeUndefined()
  })

  it('keeps final when everything fits, and an empty batch is a heartbeat', () => {
    const batch = encodeBatch([], undefined, true)
    expect(decode(batch.body)).toEqual({ records: [], final: true })
  })
})
