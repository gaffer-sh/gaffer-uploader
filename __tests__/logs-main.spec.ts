import * as core from '@actions/core'
import { ChildProcess, spawn } from 'child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  fetchOidcToken,
  findRunnerJob,
  openBody,
  openJob,
  run,
  start
} from '../src/logs/main'
import { READER_ENV } from '../src/logs/reader'

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn()
}))

const JOB = '19552f07-eae4-5736-999b-1eb674c83d89'
const HOSTED = { RUNNER_ENVIRONMENT: 'github-hosted' }

let root: string
let proc: string
let diag: string

function fakeWorker(
  workerLog = `[2026-12-17 00:12:41Z INFO JobRunner] Job ID ${JOB}\n`
): void {
  const bin = join(root, 'runner', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'Runner.Worker'), '')
  mkdirSync(join(diag, 'pages'), { recursive: true })
  writeFileSync(join(diag, 'Worker_20261217-001241-utc.log'), workerLog)
  mkdirSync(join(proc, '2330'))
  writeFileSync(
    join(proc, '2330', 'cmdline'),
    `${bin}/Runner.Worker\0spawnclient\0`
  )
  symlinkSync(join(bin, 'Runner.Worker'), join(proc, '2330', 'exe'))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gaffer-logs-main-'))
  proc = join(root, 'proc')
  diag = join(root, 'runner', '_diag')
  mkdirSync(join(proc, '1'), { recursive: true })
  writeFileSync(join(proc, '1', 'cmdline'), '/sbin/init\0')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  jest.restoreAllMocks()
  delete process.env.INPUT_API_URL
  delete process.env.INPUT_GAFFER_UPLOAD_TOKEN
})

describe('findRunnerJob (environment gate)', () => {
  it('is off on anything but Linux', () => {
    expect(findRunnerJob(HOSTED, 'darwin', proc)).toBe(
      'the runner is darwin, not Linux'
    )
    expect(findRunnerJob(HOSTED, 'win32', proc)).toBe(
      'the runner is win32, not Linux'
    )
  })

  it('is off on a self-hosted runner', () => {
    expect(
      findRunnerJob({ RUNNER_ENVIRONMENT: 'self-hosted' }, 'linux', proc)
    ).toBe('the runner is not GitHub-hosted')
  })

  it('is off in a container job, where Runner.Worker is not visible', () => {
    expect(findRunnerJob(HOSTED, 'linux', proc)).toMatch(
      /container jobs are not supported/
    )
  })

  it('is off when the worker log names no job id', () => {
    fakeWorker('nothing here\n')
    expect(findRunnerJob(HOSTED, 'linux', proc)).toBe(
      'the runner log names no job id'
    )
  })

  it('finds the worker, its pages folder and the job record id', () => {
    fakeWorker()
    expect(findRunnerJob(HOSTED, 'linux', proc)).toEqual({
      workerPid: '2330',
      pagesDir: join(diag, 'pages'),
      jobRecordId: JOB
    })
  })
})

describe('the open request', () => {
  const env = {
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_JOB: 'test',
    GITHUB_WORKFLOW: 'CI',
    GITHUB_REF_NAME: '7/merge',
    GITHUB_HEAD_REF: 'feature',
    GITHUB_SHA: 'abc'
  }

  it('carries the run with a project token', () => {
    expect(openBody(env, JOB, true)).toEqual({
      job_record_id: JOB,
      ci_run_id: '123',
      ci_run_attempt: 2,
      job_name: 'test',
      workflow: 'CI',
      branch: 'feature',
      commit_sha: 'abc'
    })
  })

  it('leaves the run to the OIDC token', () => {
    expect(openBody(env, JOB, false)).not.toHaveProperty('ci_run_id')
    expect(openBody(env, JOB, false)).not.toHaveProperty('ci_run_attempt')
  })

  it('posts with the bearer and returns the reply', async () => {
    const reply = {
      id: 'log_1',
      ci_job_key: JOB,
      job_token: 'jt',
      expires_at: '2026-12-17T07:00:00Z',
      records_url: 'https://app.gaffer.sh/api/v1/ci-logs/jobs/log_1/records'
    }
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(reply), { status: 200 }))
    expect(
      await openJob('https://app.gaffer.sh', 'gfr_x', { job_record_id: JOB })
    ).toEqual(reply)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://app.gaffer.sh/api/v1/ci-logs/jobs')
    expect((init?.headers as Record<string, string>).authorization).toBe(
      'Bearer gfr_x'
    )
  })

  it('turns 402, other errors and an unreachable server into a reason', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response('{"reason":"quota_exceeded"}', { status: 402 })
      )
      .mockResolvedValueOnce(
        new Response('', { status: 403, statusText: 'Forbidden' })
      )
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
    expect(await openJob('https://x', 't', {})).toMatch(
      /storage is full \(402\)/
    )
    expect(await openJob('https://x', 't', {})).toMatch(/\(403 Forbidden\)/)
    expect(await openJob('http://127.0.0.1:9', 't', {})).toBe(
      'could not reach http://127.0.0.1:9'
    )
  })

  it('asks the runner for an OIDC token with the Gaffer origin as audience', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"value":"eyJ.a.b"}', { status: 200 }))
    const token = await fetchOidcToken(
      {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions/x?api-version=2.0',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'rt'
      },
      'https://preview.gaffer.sh'
    )
    expect(token).toBe('eyJ.a.b')
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe(
      'https://token.actions/x?api-version=2.0&audience=https%3A%2F%2Fpreview.gaffer.sh'
    )
    expect((init?.headers as Record<string, string>).authorization).toBe(
      'bearer rt'
    )
  })

  it('has no OIDC token without id-token: write', async () => {
    expect(await fetchOidcToken({}, 'https://app.gaffer.sh')).toBeNull()
  })
})

describe('run', () => {
  it('prints one notice and does not fail when unsupported', async () => {
    const notice = jest.spyOn(core, 'notice').mockImplementation()
    const failed = jest.spyOn(core, 'setFailed').mockImplementation()
    await run()
    expect(notice).toHaveBeenCalledTimes(1)
    expect(notice.mock.calls[0][0]).toMatch(/^Gaffer log streaming is off: /)
    expect(failed).not.toHaveBeenCalled()
  })

  it('is off with no credentials (a fork PR without a token or id-token)', async () => {
    fakeWorker()
    const fetchMock = jest.spyOn(global, 'fetch')
    expect(await start(HOSTED, 'linux', proc)).toBe(
      'Gaffer log streaming is off: no credentials: set gaffer_upload_token or grant `permissions: id-token: write`'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is off when the open fails, and exports nothing', async () => {
    fakeWorker()
    process.env.INPUT_GAFFER_UPLOAD_TOKEN = 'gfr_x'
    jest.spyOn(core, 'setSecret').mockImplementation()
    const exported = jest.spyOn(core, 'exportVariable').mockImplementation()
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
    process.env.INPUT_API_URL = 'http://127.0.0.1:9'
    expect(await start(HOSTED, 'linux', proc)).toBe(
      'Gaffer log streaming is off: could not reach http://127.0.0.1:9'
    )
    expect(exported).not.toHaveBeenCalled()
  })

  it('starts the reader without secrets in its env and prints the notice at once', async () => {
    fakeWorker()
    const temp = join(root, 'temp')
    mkdirSync(temp)
    process.env.INPUT_GAFFER_UPLOAD_TOKEN = 'gfr_x'
    jest.spyOn(core, 'setSecret').mockImplementation()
    jest.spyOn(core, 'exportVariable').mockImplementation()
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'log_1',
          ci_job_key: JOB,
          job_token: 'jt_secret',
          records_url: 'https://x/records'
        }),
        { status: 200 }
      )
    )
    const spawned = jest
      .mocked(spawn)
      .mockReturnValue({ unref: () => {} } as ChildProcess)
    const env = {
      ...HOSTED,
      PATH: '/usr/bin',
      HOME: '/home/runner',
      RUNNER_TEMP: temp,
      RUNNER_TRACKING_ID: 'github_1',
      INPUT_GAFFER_UPLOAD_TOKEN: 'gfr_x',
      ACTIONS_RUNTIME_TOKEN: 'rt',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'it',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token',
      GITHUB_TOKEN: 'ghs_x'
    }
    expect(await start(env, 'linux', proc)).toBe(
      'Gaffer log streaming is on: job log log_1'
    )
    const childEnv = spawned.mock.calls[0][2]?.env as Record<string, string>
    expect(Object.keys(childEnv).sort()).toEqual(
      [
        'HOME',
        'PATH',
        READER_ENV.recordsUrl,
        READER_ENV.jobTokenFile,
        READER_ENV.pagesDir,
        READER_ENV.jobRecordId,
        READER_ENV.workerPid
      ].sort()
    )
    expect(JSON.stringify(spawned.mock.calls[0])).not.toContain('jt_secret')
    const tokenFile = childEnv[READER_ENV.jobTokenFile]
    expect(readFileSync(tokenFile, 'utf8')).toBe('jt_secret')
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
  })

  it('exports no job key when the reader fails to start', async () => {
    fakeWorker()
    const temp = join(root, 'temp')
    mkdirSync(temp)
    process.env.INPUT_GAFFER_UPLOAD_TOKEN = 'gfr_x'
    jest.spyOn(core, 'setSecret').mockImplementation()
    const exported = jest.spyOn(core, 'exportVariable').mockImplementation()
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'log_1',
          ci_job_key: JOB,
          job_token: 'jt',
          records_url: 'https://x/records'
        }),
        { status: 200 }
      )
    )
    jest.mocked(spawn).mockImplementation(() => {
      throw new Error('spawn EAGAIN')
    })
    // run() turns this rejection into `Gaffer log streaming is off: spawn EAGAIN`.
    await expect(
      start({ ...HOSTED, RUNNER_TEMP: temp }, 'linux', proc)
    ).rejects.toThrow('spawn EAGAIN')
    expect(exported).not.toHaveBeenCalled()
  })
})
