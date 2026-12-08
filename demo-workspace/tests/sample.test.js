import assert from 'node:assert/strict';
import { add, divide, multiply, subtract } from '../src/calculator.js';

assert.equal(add(2, 3), 5);
assert.equal(subtract(10, 4), 6);
assert.equal(multiply(3, 7), 21);
assert.equal(divide(12, 3), 4);
assert.throws(() => divide(1, 0), /Division by zero/);

console.log('demo-workspace sample.test.js passed');
