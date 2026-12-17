require('./sourcemap-register.js');/******/ (() => { // webpackBootstrap
/******/ 	"use strict";
/******/ 	var __webpack_modules__ = ({

/***/ 988:
/***/ ((__unused_webpack_module, exports, __nccwpck_require__) => {


Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.BATCH_MAX_RAW_BYTES = exports.BODY_MAX_BYTES = exports.RECORD_MAX_BYTES = void 0;
exports.readRecords = readRecords;
exports.encodeBatch = encodeBatch;
const zlib_1 = __nccwpck_require__(106);
/** Raw bytes per record, before base64. */
exports.RECORD_MAX_BYTES = 512 * 1024;
/** Request body as sent, after gzip. */
exports.BODY_MAX_BYTES = 1024 * 1024;
/** Raw bytes per batch: base64 grows them by 4/3 and the server decodes at most 8 MiB of JSON. */
exports.BATCH_MAX_RAW_BYTES = 5 * 1024 * 1024;
/**
 * Reads records from `from` onward: whole pages in order, a page only after
 * the previous one is drained and the next one exists. `done` is false when
 * the raw cap stopped it, so more may be waiting.
 */
function readRecords(source, from, maxRawBytes = exports.BATCH_MAX_RAW_BYTES) {
    const records = [];
    let { page, offset } = from;
    let total = 0;
    while (total < maxRawBytes) {
        const size = source.size(page);
        if (size === undefined)
            return { records, done: true };
        if (offset >= size) {
            if (source.size(page + 1) === undefined)
                return { records, done: true };
            page += 1;
            offset = 0;
            continue;
        }
        const length = Math.min(size - offset, exports.RECORD_MAX_BYTES, maxRawBytes - total);
        const bytes = source.read(page, offset, length);
        if (bytes.length === 0)
            return { records, done: true };
        records.push({ page, offset, bytes });
        offset += bytes.length;
        total += bytes.length;
    }
    return { records, done: false };
}
/**
 * Gzips the batch JSON, dropping trailing records until the body fits
 * `BODY_MAX_BYTES`. `final` survives only when every record fits.
 */
function encodeBatch(records, steps, final) {
    let count = records.length;
    for (;;) {
        const isFinal = final && count === records.length;
        const json = JSON.stringify({
            records: records.slice(0, count).map(r => ({
                page: r.page,
                offset: r.offset,
                data: r.bytes.toString('base64')
            })),
            ...(steps ? { steps } : {}),
            ...(isFinal ? { final: true } : {})
        });
        const body = (0, zlib_1.gzipSync)(json);
        if (body.length <= exports.BODY_MAX_BYTES || count <= 1)
            return { body, count, final: isFinal };
        count = Math.floor((count * exports.BODY_MAX_BYTES * 0.9) / body.length);
        count = Math.max(1, count);
    }
}


/***/ }),

/***/ 269:
/***/ ((__unused_webpack_module, exports, __nccwpck_require__) => {


Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.Reader = exports.READER_ENV = exports.MAX_LIFETIME_MS = exports.FINAL_ATTEMPTS = exports.MAX_BACKOFF_MS = exports.HEARTBEAT_MS = exports.SEND_MS = exports.SCAN_MS = void 0;
exports.takeToken = takeToken;
exports.readJson = readJson;
/**
 * Follows the runner's own `_diag/pages` files for one job and streams the
 * job-wide pages to Gaffer's `records_url`, with step boundaries taken from
 * the per-step files. Ported from the spike `scripts/spike/runner-diag-tail.mjs`
 * in gaffer-sh/gaffer (GAF-936).
 */
const fs_1 = __nccwpck_require__(896);
const path_1 = __nccwpck_require__(928);
const batch_1 = __nccwpck_require__(988);
exports.SCAN_MS = 250;
exports.SEND_MS = 2000;
exports.HEARTBEAT_MS = 30_000;
exports.MAX_BACKOFF_MS = 30_000;
/** Attempts per batch while sending the final drain (503 `archive_failed`, network errors). */
exports.FINAL_ATTEMPTS = 6;
/** The job token lasts 7 hours; a hosted job at most 6. */
exports.MAX_LIFETIME_MS = 7 * 60 * 60 * 1000;
/** Env vars main hands the detached reader. */
exports.READER_ENV = {
    recordsUrl: 'GAFFER_CI_LOG_RECORDS_URL',
    /** A 0600 file holding the job token; the reader deletes it once read. */
    jobTokenFile: 'GAFFER_CI_LOG_JOB_TOKEN_FILE',
    pagesDir: 'GAFFER_CI_LOG_PAGES_DIR',
    jobRecordId: 'GAFFER_CI_LOG_JOB_RECORD_ID',
    workerPid: 'GAFFER_CI_LOG_WORKER_PID'
};
/** `<timeline id>_<record id>_<page>.log`, as the runner's PagingLogger names them. */
const PAGE_FILE = /^[0-9a-f-]+_([0-9a-f-]+)_(\d+)\.log$/i;
const LINE_TIMESTAMP = /^\uFEFF?(\S+Z) (.*)$/;
/** A job-page line: the runner's 28-character timestamp, a space, the text. */
const JOB_LINE = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z (.*?)\r?$/;
/** The first line of the first post step: from here on, only actions' post code runs. */
const POST_JOB_LINE = 'Post job cleanup.';
/** The runner's last line for a job, written by "Complete job". */
const LAST_LINE = 'Cleaning up orphan processes';
const STEP_HEAD_BYTES = 4096;
class Reader {
    options;
    pages = new Map();
    steps = new Map();
    acked = { page: 1, offset: 0 };
    bytes = 0;
    stopped = false;
    sentSteps = '[]';
    lastSentAt;
    backoffMs = 1000;
    log;
    sleep;
    now;
    /** How far the line watcher has read, and the unfinished line it holds. */
    watched = { page: 1, offset: 0 };
    partial = Buffer.alloc(0);
    inGroup = false;
    postJob = false;
    woken = false;
    wakeNap = () => { };
    constructor(options) {
        this.options = options;
        // A log write that throws (e.g. ENOSPC) must not stop the final batch.
        this.log = message => {
            try {
                options.log?.(message);
            }
            catch {
                // ignored
            }
        };
        this.sleep =
            options.sleep ??
                (async (ms) => new Promise(resolve => setTimeout(resolve, ms)));
        this.now = options.now ?? Date.now;
        this.lastSentAt = this.now();
    }
    size(page) {
        const fd = this.pages.get(page);
        return fd === undefined ? undefined : (0, fs_1.fstatSync)(fd).size;
    }
    read(page, offset, length) {
        const buffer = Buffer.alloc(length);
        const read = (0, fs_1.readSync)(this.pages.get(page), buffer, 0, length, offset);
        return buffer.subarray(0, read);
    }
    /** Opens new page files before the runner deletes them, and tracks step files. */
    scan() {
        let names;
        try {
            names = (0, fs_1.readdirSync)(this.options.pagesDir);
        }
        catch {
            return;
        }
        const live = new Set();
        for (const name of names) {
            const match = PAGE_FILE.exec(name);
            if (!match)
                continue;
            const [, recordId, pageText] = match;
            const page = Number(pageText);
            if (recordId === this.options.jobRecordId) {
                if (!this.pages.has(page) && page >= this.acked.page) {
                    const fd = this.open(name);
                    if (fd !== null)
                        this.pages.set(page, fd);
                }
                continue;
            }
            live.add(recordId);
            if (!this.steps.has(recordId)) {
                this.steps.set(recordId, {
                    fd: this.open(name),
                    seenAt: this.now(),
                    step: { recordId, name: null, startedAt: null, endedAt: null }
                });
            }
        }
        for (const file of this.steps.values()) {
            if (file.step.endedAt !== null)
                continue;
            if (!live.has(file.step.recordId))
                this.endStep(file);
            else if (file.step.startedAt === null)
                describeStep(file, false);
        }
    }
    /** Ends every step still open, as the job is over. */
    endSteps() {
        for (const file of this.steps.values()) {
            if (file.step.endedAt === null)
                this.endStep(file);
        }
    }
    /**
     * Sends what is new. Not final: returns once caught up or after one failed
     * attempt. Final: drains everything in as many batches as it takes, marks
     * only the last one final, and retries each a bounded number of times.
     */
    async flush(final) {
        let attempts = 0;
        while (!this.stopped) {
            const { records, done } = (0, batch_1.readRecords)(this, this.acked);
            const stepsJson = JSON.stringify(this.stepList());
            const stepsChanged = stepsJson !== this.sentSteps;
            const quiet = this.now() - this.lastSentAt >=
                (this.options.heartbeatMs ?? exports.HEARTBEAT_MS);
            if (!final && records.length === 0 && !stepsChanged && !quiet)
                return;
            const batch = (0, batch_1.encodeBatch)(records, stepsChanged ? this.stepList() : undefined, final && done);
            const outcome = await this.post(batch.body, batch.final);
            if (outcome === 'sent') {
                attempts = 0;
                if (stepsChanged)
                    this.sentSteps = stepsJson;
                if (batch.final)
                    this.stopped = true;
                continue;
            }
            if (outcome === 'rewind')
                continue;
            if (outcome === 'stop')
                return;
            attempts += 1;
            if (final && attempts >= exports.FINAL_ATTEMPTS) {
                this.log(`giving up on the final batch after ${attempts} attempts`);
                this.stopped = true;
                return;
            }
            if (!final)
                return;
        }
    }
    /**
     * Reads the job page's new lines. Returns true once the runner's last line
     * appears after the post-job phase began, outside any `##[group]`. Wakes the
     * sender when the post-job phase begins, so only a few lines are left at the end.
     */
    watchLines() {
        if (this.watched.page < this.acked.page) {
            this.watched = this.acked;
            this.partial = Buffer.alloc(0);
        }
        const { records } = (0, batch_1.readRecords)(this, this.watched);
        for (const record of records) {
            const next = {
                page: record.page,
                offset: record.offset + record.bytes.length
            };
            if (record.page !== this.watched.page)
                this.partial = Buffer.alloc(0);
            this.watched = next;
            let bytes = Buffer.concat([this.partial, record.bytes]);
            for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10)) {
                const text = JOB_LINE.exec(bytes.subarray(0, newline).toString('utf8'))?.[1];
                bytes = bytes.subarray(newline + 1);
                if (text === undefined)
                    continue;
                if (text.startsWith('##[group]'))
                    this.inGroup = true;
                else if (text.startsWith('##[endgroup]'))
                    this.inGroup = false;
                else if (this.inGroup)
                    continue;
                else if (text === POST_JOB_LINE && !this.postJob) {
                    this.postJob = true;
                    this.wake();
                }
                else if (text === LAST_LINE && this.postJob)
                    return true;
            }
            // A long unfinished line can't be one we look for; 'x' keeps its tail from matching.
            this.partial = bytes.length > 4096 ? Buffer.from('x') : Buffer.from(bytes);
        }
        return false;
    }
    /** Follows the job until its last line appears or the runner's worker exits, then sends the rest with `final: true`. */
    async run() {
        const deadline = this.now() + exports.MAX_LIFETIME_MS;
        let over = false;
        const scanning = (async () => {
            while (!over && !this.stopped) {
                const ended = this.options.isJobOver() || this.now() > deadline;
                this.scan();
                if (this.watchLines() || ended) {
                    over = true;
                    this.wake();
                }
                else
                    await this.sleep(this.options.scanMs ?? exports.SCAN_MS);
            }
        })();
        while (!over && !this.stopped) {
            await this.flush(false);
            if (!over)
                await this.nap(this.options.sendMs ?? exports.SEND_MS);
        }
        await scanning;
        this.endSteps();
        await this.flush(true);
        this.closeAll();
        this.log(`done: ${this.bytes} bytes acknowledged`);
    }
    /** Ends the sender's current or next nap early. */
    wake() {
        this.woken = true;
        this.wakeNap();
    }
    async nap(ms) {
        if (!this.woken)
            await Promise.race([
                this.sleep(ms),
                new Promise(resolve => (this.wakeNap = resolve))
            ]);
        this.woken = false;
    }
    stepList() {
        return [...this.steps.values()].map(file => file.step);
    }
    async post(body, final) {
        let reply;
        try {
            reply = await this.options.send(body);
        }
        catch (error) {
            this.log(`network error: ${error.message}`);
            return this.backoff();
        }
        const json = (reply.json ?? {});
        this.log(`${reply.status} ${json.error ?? ''} at ${this.acked.page}:${this.acked.offset}${final ? ' final' : ''}`);
        if (reply.status === 200 && json.expected) {
            this.acknowledge(json.expected, json.bytes);
            return 'sent';
        }
        if (reply.status === 409 && json.expected) {
            // The same position again would resend the same batch forever.
            if (samePosition(json.expected, this.acked))
                return this.backoff();
            this.acked = json.expected;
            return 'rewind';
        }
        if (reply.status === 429)
            return this.backoff(json.retry_after_ms);
        if (reply.status >= 500)
            return this.backoff();
        this.stopped = true;
        return 'stop';
    }
    async backoff(waitMs) {
        await this.sleep(waitMs ?? this.backoffMs);
        this.backoffMs = Math.min(this.backoffMs * 2, exports.MAX_BACKOFF_MS);
        return 'retry';
    }
    acknowledge(expected, bytes) {
        this.acked = expected;
        if (typeof bytes === 'number')
            this.bytes = bytes;
        this.lastSentAt = this.now();
        this.backoffMs = 1000;
        for (const [page, fd] of this.pages) {
            if (page < expected.page) {
                (0, fs_1.closeSync)(fd);
                this.pages.delete(page);
            }
        }
    }
    endStep(file) {
        describeStep(file, true);
        file.step.startedAt ??= new Date(file.seenAt).toISOString();
        file.step.endedAt = new Date(this.now()).toISOString();
        if (file.fd !== null)
            (0, fs_1.closeSync)(file.fd);
        file.fd = null;
    }
    open(name) {
        try {
            return (0, fs_1.openSync)((0, path_1.join)(this.options.pagesDir, name), 'r');
        }
        catch {
            return null;
        }
    }
    closeAll() {
        for (const fd of this.pages.values())
            (0, fs_1.closeSync)(fd);
        this.pages.clear();
        for (const file of this.steps.values()) {
            if (file.fd !== null)
                (0, fs_1.closeSync)(file.fd);
            file.fd = null;
        }
    }
}
exports.Reader = Reader;
/** Reads the job token main left for the reader, then deletes the file. */
function takeToken(file) {
    try {
        return (0, fs_1.readFileSync)(file, 'utf8');
    }
    finally {
        (0, fs_1.rmSync)(file, { force: true });
    }
}
/** A reply's JSON body, or null when it has none. */
async function readJson(response) {
    try {
        return await response.json();
    }
    catch {
        return null;
    }
}
function samePosition(a, b) {
    return a.page === b.page && a.offset === b.offset;
}
/**
 * Takes the step's start time from the timestamp on its first line, and its
 * name from a leading `##[group]` (e.g. `Run npm test`). Needs a whole first
 * line unless `force`.
 */
function describeStep(file, force) {
    if (file.fd === null || file.step.startedAt !== null)
        return;
    const buffer = Buffer.alloc(STEP_HEAD_BYTES);
    const read = (0, fs_1.readSync)(file.fd, buffer, 0, STEP_HEAD_BYTES, 0);
    const text = buffer.subarray(0, read).toString('utf8');
    const newline = text.indexOf('\n');
    if (newline < 0 && !force)
        return;
    const match = LINE_TIMESTAMP.exec((newline < 0 ? text : text.slice(0, newline)).replace(/\r$/, ''));
    if (!match)
        return;
    const at = new Date(match[1]);
    if (!Number.isNaN(at.getTime()))
        file.step.startedAt = at.toISOString();
    if (match[2].startsWith('##[group]'))
        file.step.name = match[2].slice('##[group]'.length).trim() || null;
}


/***/ }),

/***/ 896:
/***/ ((module) => {

module.exports = require("fs");

/***/ }),

/***/ 928:
/***/ ((module) => {

module.exports = require("path");

/***/ }),

/***/ 106:
/***/ ((module) => {

module.exports = require("zlib");

/***/ })

/******/ 	});
/************************************************************************/
/******/ 	// The module cache
/******/ 	var __webpack_module_cache__ = {};
/******/ 	
/******/ 	// The require function
/******/ 	function __nccwpck_require__(moduleId) {
/******/ 		// Check if module is in cache
/******/ 		var cachedModule = __webpack_module_cache__[moduleId];
/******/ 		if (cachedModule !== undefined) {
/******/ 			return cachedModule.exports;
/******/ 		}
/******/ 		// Create a new module (and put it into the cache)
/******/ 		var module = __webpack_module_cache__[moduleId] = {
/******/ 			// no module.id needed
/******/ 			// no module.loaded needed
/******/ 			exports: {}
/******/ 		};
/******/ 	
/******/ 		// Execute the module function
/******/ 		var threw = true;
/******/ 		try {
/******/ 			__webpack_modules__[moduleId](module, module.exports, __nccwpck_require__);
/******/ 			threw = false;
/******/ 		} finally {
/******/ 			if(threw) delete __webpack_module_cache__[moduleId];
/******/ 		}
/******/ 	
/******/ 		// Return the exports of the module
/******/ 		return module.exports;
/******/ 	}
/******/ 	
/************************************************************************/
/******/ 	/* webpack/runtime/compat */
/******/ 	
/******/ 	if (typeof __nccwpck_require__ !== 'undefined') __nccwpck_require__.ab = __dirname + "/";
/******/ 	
/************************************************************************/
var __webpack_exports__ = {};
// This entry need to be wrapped in an IIFE because it uses a non-standard name for the exports (exports).
(() => {
var exports = __webpack_exports__;

Object.defineProperty(exports, "__esModule", ({ value: true }));
/**
 * Entry of the detached reader process that `logs` main spawns. Its stdout
 * goes to a file under RUNNER_TEMP, never to the job log. It gets the job
 * token from a 0600 file it deletes on start, never from env or argv.
 */
const fs_1 = __nccwpck_require__(896);
const reader_1 = __nccwpck_require__(269);
// A full disk must not crash the reader through an unhandled stream error.
process.stdout.on('error', () => { });
process.stderr.on('error', () => { });
function log(message) {
    try {
        console.log(`${new Date().toISOString()} ${message}`);
    }
    catch {
        // ignored: logging never stops the reader
    }
}
async function follow() {
    const env = process.env;
    const recordsUrl = env[reader_1.READER_ENV.recordsUrl];
    const jobToken = (0, reader_1.takeToken)(env[reader_1.READER_ENV.jobTokenFile]);
    const workerPid = env[reader_1.READER_ENV.workerPid];
    const reader = new reader_1.Reader({
        pagesDir: env[reader_1.READER_ENV.pagesDir],
        jobRecordId: env[reader_1.READER_ENV.jobRecordId],
        isJobOver: () => !(0, fs_1.existsSync)(`/proc/${workerPid}`),
        send: async (body) => {
            const response = await fetch(recordsUrl, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${jobToken}`,
                    'content-type': 'application/json',
                    'content-encoding': 'gzip'
                },
                body: new Uint8Array(body),
                signal: AbortSignal.timeout(30_000)
            });
            return {
                status: response.status,
                json: await (0, reader_1.readJson)(response)
            };
        },
        log
    });
    log(`following ${env[reader_1.READER_ENV.pagesDir]} for worker ${workerPid}`);
    await reader.run();
}
async function main() {
    try {
        await follow();
    }
    catch (error) {
        log(`fatal: ${error.message}`);
        process.exit(1);
    }
}
// eslint-disable-next-line @typescript-eslint/no-floating-promises
main();

})();

module.exports = __webpack_exports__;
/******/ })()
;
//# sourceMappingURL=index.js.map