import assert from 'node:assert/strict';
import test from 'node:test';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { amountInUnits, testnetConfig } from '../src/rails.mjs';
import { TestnetWrites } from '../src/testnet-writes.mjs';
import { generateWallet } from '../src/wallet.mjs';
import { scratchDirectory } from './helpers.mjs';

test('an interrupted testnet submission retains its budget debit and can resolve on restart', async t => {
  const data = await scratchDirectory(t);
  const wallet = await generateWallet();
  const beganSubmission = Promise.withResolvers();
  const releaseSubmission = Promise.withResolvers();
  const tx = 'a'.repeat(64);
  const cost = amountInUnits('0.03');
  let signed = false;
  const node = {
    wallet, config: testnetConfig(data),
    getConfirmedLength: () => 1,
    handleGetFee: () => cost,
    state: {
      getNodeEntry: async () => ({ balance: bigIntTo16ByteBuffer(amountInUnits('1')) }),
      getSigned: async hash => signed && hash === tx ? Buffer.from('confirmed') : null,
      isWritable: () => false,
    },
    network: { validatorConnectionManager: { connectionCount: () => 1 } },
    prepareTransferOperation: async () => ({ totalDeductedAmount: cost, payload: { tro: { tx } } }),
    submitPreparedTransferOperation: async () => {
      beganSubmission.resolve();
      await releaseSubmission.promise;
      throw new Error('The validator response was lost.');
    },
  };
  const args = { to: wallet.address, amount: '0.01', confirmTnk: '0.03' };
  const writes = new TestnetWrites(data, node);
  await writes.open('0.1');
  const submitted = writes.submit('transfer', args);
  await beganSubmission.promise;
  const writing = await writes.status();
  assert.equal(writing.busy, true);
  assert.equal(writing.used, '0.03');
  assert.equal(writing.transactions.transfer.tx, tx);
  assert.throws(() => writes.submit('transfer', args), /already in progress/);
  const closed = writes.close();
  releaseSubmission.resolve();
  assert.equal((await submitted).status, 'pending');
  await closed;

  const restarted = new TestnetWrites(data, node);
  t.after(() => restarted.close());
  await assert.rejects(restarted.open('0.02'), /cannot be lower/);
  await restarted.open();
  assert.equal((await restarted.status()).remaining, '0.07');
  await assert.rejects(restarted.submit('transfer', args), /Check the previous transaction/);
  signed = true;
  const recovered = await restarted.status();
  assert.equal(recovered.transactions.transfer.status, 'confirmed');
  assert.equal(recovered.used, '0.03');
});
