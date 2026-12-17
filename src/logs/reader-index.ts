/**
 * Entry of the detached reader process that `logs` main spawns. Its stdout
 * goes to a file under RUNNER_TEMP, never to the job log, and never carries
 * a token.
 */
import { existsSync, writeFileSync } from 'fs'

import { READER_ENV, Reader, readJson } from './reader'

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`)
}

async function follow(): Promise<void> {
  const env = process.env
  const recordsUrl = env[READER_ENV.recordsUrl] as string
  const jobToken = env[READER_ENV.jobToken] as string
  delete env[READER_ENV.jobToken]
  const workerPid = env[READER_ENV.workerPid]
  const statusFile = env[READER_ENV.statusFile]

  const reader = new Reader({
    pagesDir: env[READER_ENV.pagesDir] as string,
    jobRecordId: env[READER_ENV.jobRecordId] as string,
    isJobOver: () => !existsSync(`/proc/${workerPid}`),
    send: async body => {
      const response = await fetch(recordsUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jobToken}`,
          'content-type': 'application/json',
          'content-encoding': 'gzip'
        },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(30_000)
      })
      return {
        status: response.status,
        json: await readJson(response)
      }
    },
    log,
    onAck: bytes => {
      if (statusFile) writeFileSync(statusFile, String(bytes))
    }
  })
  log(`following ${env[READER_ENV.pagesDir]} for worker ${workerPid}`)
  await reader.run()
}

async function main(): Promise<void> {
  try {
    await follow()
  } catch (error) {
    log(`fatal: ${(error as Error).message}`)
    process.exit(1)
  }
}

// eslint-disable-next-line @typescript-eslint/no-floating-promises
main()
