import { test } from 'node:test'
import assert from 'node:assert/strict'
import { greet } from './hello.js'
test('greets the developer', () => assert.equal(greet('Corey'), 'Hello, Corey!'))
