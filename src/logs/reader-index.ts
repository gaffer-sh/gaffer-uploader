/**
 * Entry of the detached reader process that `logs` main spawns. Its stdout
 * goes to a file under RUNNER_TEMP, never to the job log. It gets the job
 * token from a 0600 file it deletes on start, never from env or argv.
 */
import { existsSync } from 'fs'

import { READER_ENV, Reader, readJson, takeToken } from './reader'

// A full disk must not crash the reader through an unhandled stream error.
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

function log(message: string): void {
  try {
    console.log(`${new Date().toISOString()} ${message}`)
  } catch {
    // ignored: logging never stops the reader
  }
}

async function follow(): Promise<void> {
  const env = process.env
  const recordsUrl = env[READER_ENV.recordsUrl] as string
  const jobToken = takeToken(env[READER_ENV.jobTokenFile] as string)
  const workerPid = env[READER_ENV.workerPid]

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
    log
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
