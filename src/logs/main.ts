/**
 * `gaffer-sh/gaffer-uploader/logs`: opens the job's log stream on Gaffer,
 * exports GAFFER_CI_JOB_KEY, starts the detached reader and returns. Every
 * path prints exactly one notice and exits 0: log streaming never fails a job.
 */
import * as core from '@actions/core'
import { spawn } from 'child_process'
import {
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { READER_ENV, readJson } from './reader'

const DEFAULT_API_URL = 'https://app.gaffer.sh'
const JOB_RECORD_ID = /^[\w-]{1,128}$/
const WORKER_JOB_ID = /Job ID ([0-9a-f-]{36})/i
const FIRST_ACK_WAIT_MS = 10_000

type Env = Record<string, string | undefined>

export interface RunnerJob {
  workerPid: string
  pagesDir: string
  jobRecordId: string
}

interface OpenReply {
  id: string
  ci_job_key: string
  job_token: string
  records_url: string
}

/** Finds this job's Runner.Worker, its `_diag/pages` folder and job record id, or why it can't. */
export function findRunnerJob(
  env: Env,
  platform: string = process.platform,
  procDir = '/proc'
): RunnerJob | string {
  if (platform !== 'linux') return `the runner is ${platform}, not Linux`
  if (env.RUNNER_ENVIRONMENT !== 'github-hosted')
    return 'the runner is not GitHub-hosted'
  for (const pid of readdirSync(procDir).filter(name => /^\d+$/.test(name))) {
    let diag: string
    try {
      if (
        !readFileSync(join(procDir, pid, 'cmdline'), 'utf8').includes(
          'Runner.Worker'
        )
      )
        continue
      diag = join(
        dirname(dirname(readlinkSync(join(procDir, pid, 'exe')))),
        '_diag'
      )
    } catch {
      continue
    }
    const jobRecordId = readJobRecordId(diag)
    if (!jobRecordId) return 'the runner log names no job id'
    return { workerPid: pid, pagesDir: join(diag, 'pages'), jobRecordId }
  }
  return 'the runner log is not visible from this job (container jobs are not supported)'
}

/** The `Job ID <guid>` line of the newest Worker log: the job's timeline record id, which names its page files. */
function readJobRecordId(diag: string): string | null {
  try {
    const logs = readdirSync(diag)
      .filter(name => name.startsWith('Worker_') && name.endsWith('.log'))
      .sort()
    for (const name of logs.reverse()) {
      const id = WORKER_JOB_ID.exec(readFileSync(join(diag, name), 'utf8'))?.[1]
      if (id && JOB_RECORD_ID.test(id) && existsSync(join(diag, 'pages')))
        return id.toLowerCase()
    }
  } catch {
    return null
  }
  return null
}

/** The runner's OIDC token for `audience`, or null without `id-token: write` (e.g. a fork PR). */
export async function fetchOidcToken(
  env: Env,
  audience: string
): Promise<string | null> {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!requestUrl || !requestToken) return null
  const url = new URL(requestUrl)
  url.searchParams.set('audience', audience)
  const response = await fetch(url, {
    headers: { authorization: `bearer ${requestToken}` },
    signal: AbortSignal.timeout(15_000)
  })
  if (!response.ok) return null
  const value = ((await response.json()) as { value?: string }).value
  return value || null
}

/** The `POST /api/v1/ci-logs/jobs` body. A project token must carry the run; OIDC carries it in the token. */
export function openBody(
  env: Env,
  jobRecordId: string,
  projectToken: boolean
): Record<string, unknown> {
  return {
    job_record_id: jobRecordId,
    ...(projectToken
      ? {
          ci_run_id: env.GITHUB_RUN_ID,
          ci_run_attempt: Number(env.GITHUB_RUN_ATTEMPT || '1')
        }
      : {}),
    job_name: env.GITHUB_JOB,
    workflow: env.GITHUB_WORKFLOW,
    branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
    commit_sha: env.GITHUB_SHA
  }
}

/** Opens the stream; returns the reply or why log streaming is off. */
export async function openJob(
  apiUrl: string,
  bearer: string,
  body: Record<string, unknown>
): Promise<OpenReply | string> {
  let response: Response
  try {
    response = await fetch(`${apiUrl}/api/v1/ci-logs/jobs`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000)
    })
  } catch {
    return `could not reach ${apiUrl}`
  }
  if (response.status === 402)
    return "the organization's Gaffer storage is full (402)"
  if (!response.ok)
    return `Gaffer did not open the job log (${response.status} ${response.statusText})`
  const reply = (await readJson(response)) as OpenReply | null
  if (!reply?.job_token || !reply.records_url)
    return 'Gaffer sent an unexpected reply'
  return reply
}

function spawnReader(
  env: Env,
  job: RunnerJob,
  reply: OpenReply,
  statusFile: string
): void {
  const temp = env.RUNNER_TEMP || tmpdir()
  const out = openSync(join(temp, 'gaffer-ci-log-reader.log'), 'a')
  const childEnv: Env = {
    ...env,
    [READER_ENV.recordsUrl]: reply.records_url,
    [READER_ENV.jobToken]: reply.job_token,
    [READER_ENV.pagesDir]: job.pagesDir,
    [READER_ENV.jobRecordId]: job.jobRecordId,
    [READER_ENV.workerPid]: job.workerPid,
    [READER_ENV.statusFile]: statusFile
  }
  // The runner kills processes carrying this job's tracking id at "Complete job", before the final flush.
  delete childEnv.RUNNER_TRACKING_ID
  spawn(process.execPath, [join(__dirname, 'reader', 'index.js')], {
    detached: true,
    env: childEnv,
    stdio: ['ignore', out, out]
  }).unref()
}

async function waitForFirstAck(statusFile: string): Promise<number> {
  for (let waited = 0; waited < FIRST_ACK_WAIT_MS; waited += 250) {
    if (existsSync(statusFile))
      return Number(readFileSync(statusFile, 'utf8')) || 0
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return 0
}

/** Does the work and returns the one notice to print. */
export async function start(
  env: Env = process.env,
  platform: string = process.platform,
  procDir = '/proc'
): Promise<string> {
  const job = findRunnerJob(env, platform, procDir)
  if (typeof job === 'string') return off(job)

  const apiUrl = (core.getInput('api_url') || DEFAULT_API_URL).replace(
    /\/+$/,
    ''
  )
  const uploadToken = core.getInput('gaffer_upload_token')
  const bearer = uploadToken || (await fetchOidcToken(env, apiUrl))
  if (!bearer)
    return off(
      'no credentials: set gaffer_upload_token or grant `permissions: id-token: write`'
    )
  core.setSecret(bearer)

  const reply = await openJob(
    apiUrl,
    bearer,
    openBody(env, job.jobRecordId, Boolean(uploadToken))
  )
  if (typeof reply === 'string') return off(reply)
  core.setSecret(reply.job_token)
  core.exportVariable('GAFFER_CI_JOB_KEY', reply.ci_job_key)

  const statusFile = join(env.RUNNER_TEMP || tmpdir(), 'gaffer-ci-log-status')
  rmSync(statusFile, { force: true })
  spawnReader(env, job, reply, statusFile)
  const bytes = await waitForFirstAck(statusFile)
  return `Gaffer log streaming is on: job log ${reply.id}, ${bytes} bytes acknowledged so far`
}

function off(reason: string): string {
  return `Gaffer log streaming is off: ${reason}`
}

export async function run(): Promise<void> {
  let message: string
  try {
    message = await start()
  } catch (error) {
    message = off(error instanceof Error ? error.message : String(error))
  }
  core.notice(message)
}
