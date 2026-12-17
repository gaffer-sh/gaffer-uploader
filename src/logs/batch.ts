import { gzipSync } from 'zlib'

/** Raw bytes per record, before base64. */
export const RECORD_MAX_BYTES = 512 * 1024
/** Request body as sent, after gzip. */
export const BODY_MAX_BYTES = 1024 * 1024
/** Raw bytes per batch: base64 grows them by 4/3 and the server decodes at most 8 MiB of JSON. */
export const BATCH_MAX_RAW_BYTES = 5 * 1024 * 1024

export interface Position {
  page: number
  offset: number
}

export interface RawRecord extends Position {
  bytes: Buffer
}

/** Matches `CiJobStep` in the Gaffer dashboard (`shared/types/ci-job-log.ts`). */
export interface CiJobStep {
  recordId: string
  name: string | null
  startedAt: string | null
  endedAt: string | null
}

/** The job-wide page files, read through handles the reader holds open. */
export interface PageSource {
  /** Bytes in the page now, or undefined when the page is not open. */
  size(page: number): number | undefined
  read(page: number, offset: number, length: number): Buffer
}

/**
 * Reads records from `from` onward: whole pages in order, a page only after
 * the previous one is drained and the next one exists. `done` is false when
 * the raw cap stopped it, so more may be waiting.
 */
export function readRecords(
  source: PageSource,
  from: Position,
  maxRawBytes = BATCH_MAX_RAW_BYTES
): { records: RawRecord[]; done: boolean } {
  const records: RawRecord[] = []
  let { page, offset } = from
  let total = 0
  while (total < maxRawBytes) {
    const size = source.size(page)
    if (size === undefined) return { records, done: true }
    if (offset >= size) {
      if (source.size(page + 1) === undefined) return { records, done: true }
      page += 1
      offset = 0
      continue
    }
    const length = Math.min(
      size - offset,
      RECORD_MAX_BYTES,
      maxRawBytes - total
    )
    const bytes = source.read(page, offset, length)
    if (bytes.length === 0) return { records, done: true }
    records.push({ page, offset, bytes })
    offset += bytes.length
    total += bytes.length
  }
  return { records, done: false }
}

export interface EncodedBatch {
  body: Buffer
  /** How many of the given records the body carries. */
  count: number
  final: boolean
}

/**
 * Gzips the batch JSON, dropping trailing records until the body fits
 * `BODY_MAX_BYTES`. `final` survives only when every record fits.
 */
export function encodeBatch(
  records: RawRecord[],
  steps: CiJobStep[] | undefined,
  final: boolean
): EncodedBatch {
  let count = records.length
  for (;;) {
    const isFinal = final && count === records.length
    const json = JSON.stringify({
      records: records.slice(0, count).map(r => ({
        page: r.page,
        offset: r.offset,
        data: r.bytes.toString('base64')
      })),
      ...(steps ? { steps } : {}),
      ...(isFinal ? { final: true } : {})
    })
    const body = gzipSync(json)
    if (body.length <= BODY_MAX_BYTES || count <= 1)
      return { body, count, final: isFinal }
    count = Math.floor((count * BODY_MAX_BYTES * 0.9) / body.length)
    count = Math.max(1, count)
  }
}
