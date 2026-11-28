import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resultToValidatorAction, SENDER_ACTION, shouldEndConnection } from
  'trac-msb/src/core/network/protocols/validators/v1/connectionPolicies.js';
import { NetworkResultCode } from 'trac-msb/src/utils/constants.js';

const doc = import.meta.resolve('trac-msb/docs/v1_result_code_policies.md');

export function documentedPolicies(markdown) {
  return [...markdown.matchAll(/^\| (true|false) \| (true|false) \| (RESULT_CODE_[A-Z_]+) \| (\d+) \|$/gm)]
    .map(([, sender, validator, name, value]) => ({ name, code: Number(value), rotate: sender === 'true', close: validator === 'true' }));
}

async function resultCodes() {
  const rows = documentedPolicies(await readFile(new URL(doc), 'utf8'));
  const expected = Object.fromEntries(rows.map(({ name, code }) => [name, code]));
  assert.equal(rows.length, Object.keys(expected).length, 'Documented result codes must be unique.');
  assert.deepEqual(expected, NetworkResultCode, 'Result code names and numbers must match the V1 policy table.');
  for (const { name, code, rotate, close } of rows) {
    const action = resultToValidatorAction(code);
    const expectedAction = rotate ? SENDER_ACTION.ROTATE
      : name === 'RESULT_CODE_OK' ? SENDER_ACTION.SUCCESS : SENDER_ACTION.NO_ROTATE;
    assert.equal(action, expectedAction, name + ' sender policy');
    assert.equal(shouldEndConnection(code), close, name + ' validator policy');
  }
  return { policies: rows.length };
}

export const resultCodeMission = {
  id: 'v1-result-codes', area: 'transactions', label: 'Compare every V1 result code and its connection policy',
  peers: 1, seconds: 10, writes: 0, tnk: '0',
  passRule: 'Every result-code number, sender rotation policy and validator connection policy matches the pinned MSB docs.',
  run: resultCodes,
};
