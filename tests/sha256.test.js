import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { sha256 } from '../scripts/utils/sha256.js'

test('event identity hashing matches SHA-256 for known vectors, UTF-8, and padding boundaries', () => {
  const values = ['', 'abc', 'Призванный волк 🐺', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'x'.repeat(10000)]
  for (const value of values) {
    assert.equal(sha256(value), createHash('sha256').update(value).digest('hex'))
  }
})
