// Toy worker v2: same behavior, marks items with 'v2:'.
import { makeToyWorker } from './toy-worker.ts'
export default makeToyWorker({ prefix: 'v2:' })
