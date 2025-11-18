import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { Pool } from 'pg';
import { createHash } from 'crypto';

const testDatabaseUrl = process.env.DATABASE_URL || 'postgres://myuser:mypassword@localhost:5432/mydatabase';
let pool: Pool;

function computeBlockId(height: number, transactionIds: string[]): string {
  const combined = height + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

async function sendRequest(method: string, path: string, body?: any) {
  const url = `http://localhost:3000${path}`;
  const options: RequestInit = {
    method,
    headers: {
      'Content-Type': 'application/json',
    },
  };
  
  if (body) {
    options.body = JSON.stringify(body);
  }
  
  return fetch(url, options);
}

async function resetDatabase() {
  await pool.query('DELETE FROM rollback_log');
  await pool.query('DELETE FROM transaction_inputs');
  await pool.query('DELETE FROM transaction_outputs');
  await pool.query('DELETE FROM address_balances');
  await pool.query('DELETE FROM blocks');
}

beforeEach(async () => {
  pool = new Pool({ connectionString: testDatabaseUrl });
  await resetDatabase();
});

afterEach(async () => {
  await pool.end();
});

describe('Blockchain Indexer API', () => {
  describe('POST /blocks', () => {
    test('should process valid first block', async () => {
      const block = {
        id: computeBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await sendRequest('POST', '/blocks', block);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
    });

    test('should reject invalid height', async () => {
      const block = {
        id: computeBlockId(2, ['tx1']),
        height: 2,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await sendRequest('POST', '/blocks', block);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Invalid height');
    });

    test('should reject invalid block ID', async () => {
      const block = {
        id: 'invalid_id',
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await sendRequest('POST', '/blocks', block);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Invalid block ID');
    });

    test('should reject input/output mismatch', async () => {
      const firstBlock = {
        id: computeBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await sendRequest('POST', '/blocks', firstBlock);

      const secondBlock = {
        id: computeBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [{ address: 'addr2', value: 15 }]
        }]
      };

      const response = await sendRequest('POST', '/blocks', secondBlock);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Input/output mismatch');
    });

    test('should process valid transaction chain', async () => {
      const firstBlock = {
        id: computeBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      let response = await sendRequest('POST', '/blocks', firstBlock);
      expect(response.status).toBe(200);

      const secondBlock = {
        id: computeBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      response = await sendRequest('POST', '/blocks', secondBlock);
      expect(response.status).toBe(200);
    });
  });

  describe('GET /balance/:address', () => {
    test('should return 0 for non-existent address', async () => {
      const response = await sendRequest('GET', '/balance/nonexistent');
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.balance).toBe(0);
    });

    test('should return correct balance after transactions', async () => {
      const firstBlock = {
        id: computeBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await sendRequest('POST', '/blocks', firstBlock);

      let response = await sendRequest('GET', '/balance/addr1');
      let data = await response.json();
      expect(data.balance).toBe(10);

      const secondBlock = {
        id: computeBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      await sendRequest('POST', '/blocks', secondBlock);

      response = await sendRequest('GET', '/balance/addr1');
      data = await response.json();
      expect(data.balance).toBe(0);

      response = await sendRequest('GET', '/balance/addr2');
      data = await response.json();
      expect(data.balance).toBe(4);

      response = await sendRequest('GET', '/balance/addr3');
      data = await response.json();
      expect(data.balance).toBe(6);
    });
  });

  describe('POST /rollback', () => {
    test('should rollback to previous height', async () => {
      const firstBlock = {
        id: computeBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await sendRequest('POST', '/blocks', firstBlock);

      const secondBlock = {
        id: computeBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      await sendRequest('POST', '/blocks', secondBlock);

      const response = await sendRequest('POST', '/rollback?height=1');
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);

      let balanceResponse = await sendRequest('GET', '/balance/addr1');
      let balanceData = await balanceResponse.json();
      expect(balanceData.balance).toBe(10);

      balanceResponse = await sendRequest('GET', '/balance/addr2');
      balanceData = await balanceResponse.json();
      expect(balanceData.balance).toBe(0);

      balanceResponse = await sendRequest('GET', '/balance/addr3');
      balanceData = await balanceResponse.json();
      expect(balanceData.balance).toBe(0);
    });

    test('should reject rollback to current or future height', async () => {
      const response = await sendRequest('POST', '/rollback?height=1');
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Cannot rollback');
    });

    test('should reject rollback distance > 2000', async () => {
      const response = await sendRequest('POST', '/rollback?height=-1000');
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Rollback distance exceeds maximum');
    });

    test('should correctly rollback complex transaction chain (README example)', async () => {
      const firstBlock = {
        id: computeBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };
      await sendRequest('POST', '/blocks', firstBlock);

      const secondBlock = {
        id: computeBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };
      await sendRequest('POST', '/blocks', secondBlock);

      const thirdBlock = {
        id: computeBlockId(3, ['tx3']),
        height: 3,
        transactions: [{
          id: 'tx3',
          inputs: [{ txId: 'tx2', index: 1 }],
          outputs: [
            { address: 'addr4', value: 2 },
            { address: 'addr5', value: 2 },
            { address: 'addr6', value: 2 }
          ]
        }]
      };
      await sendRequest('POST', '/blocks', thirdBlock);

      let response = await sendRequest('GET', '/balance/addr1');
      expect((await response.json()).balance).toBe(0);
      response = await sendRequest('GET', '/balance/addr2');
      expect((await response.json()).balance).toBe(4);
      response = await sendRequest('GET', '/balance/addr3');
      expect((await response.json()).balance).toBe(0);
      response = await sendRequest('GET', '/balance/addr4');
      expect((await response.json()).balance).toBe(2);

      const rollbackResponse = await sendRequest('POST', '/rollback?height=2');
      expect(rollbackResponse.status).toBe(200);

      response = await sendRequest('GET', '/balance/addr1');
      expect((await response.json()).balance).toBe(0);
      response = await sendRequest('GET', '/balance/addr2');
      expect((await response.json()).balance).toBe(4);
      response = await sendRequest('GET', '/balance/addr3');
      expect((await response.json()).balance).toBe(6);
      response = await sendRequest('GET', '/balance/addr4');
      expect((await response.json()).balance).toBe(0);
    });
  });
});
