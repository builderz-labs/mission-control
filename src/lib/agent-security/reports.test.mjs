import { test } from 'node:test'
import { registerCases } from './cases.mjs'

registerCases((name, run) => test(name, t => run({ onTestFinished: cleanup => t.after(cleanup) })))
