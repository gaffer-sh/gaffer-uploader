/**
 * The entrypoint for the `logs` sub-action.
 */
import { run } from './main'

// Exit 0 whatever happens: log streaming never fails the job.
// eslint-disable-next-line @typescript-eslint/no-floating-promises
run().finally(() => process.exit(0))
