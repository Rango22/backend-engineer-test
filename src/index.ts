import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import { Pool } from 'pg';
import { createHash } from 'crypto';

const fastify = Fastify({ logger: true });

fastify.setErrorHandler((error, request, reply) => {
  if (error.validation) {
    return reply.status(400).send({ error: error.message || 'Bad Request' });
  }
  fastify.log.error(error);
  return reply.status(500).send({ error: 'Internal server error' });
});

interface Output {
  address: string;
  value: number;
}

interface Input {
  txId: string;
  index: number;
}

interface Transaction {
  id: string;
  inputs: Array<Input>;
  outputs: Array<Output>;
}

interface Block {
  id: string;
  height: number;
  transactions: Array<Transaction>;
}

let pool: Pool;

function computeBlockId(height: number, transactionIds: string[]): string {
  const combined = height + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

async function fetchCurrentHeight(): Promise<number> {
  const result = await pool.query('SELECT MAX(height) as max_height FROM blocks');
  return result.rows[0]?.max_height || 0;
}

async function doInputsExist(inputs: Input[]): Promise<boolean> {
  for (const input of inputs) {
    const result = await pool.query(
      `SELECT 1 FROM transaction_outputs to_out
       WHERE to_out.transaction_id = $1 AND to_out.output_index = $2
       AND NOT EXISTS (
         SELECT 1 FROM transaction_inputs ti
         WHERE ti.spent_tx_id = to_out.transaction_id 
         AND ti.spent_output_index = to_out.output_index
       )`,
      [input.txId, input.index]
    );
    if (result.rows.length === 0) {
      return false;
    }
  }
  return true;
}

async function fetchInputValue(input: Input): Promise<number> {
  const result = await pool.query(
    'SELECT value FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
    [input.txId, input.index]
  );
  const value = result.rows[0]?.value;
  return value ? Number(value) : 0;
}

async function adjustAddressBalance(address: string, delta: number) {
  await pool.query(
    `INSERT INTO address_balances (address, balance) 
     VALUES ($1, $2) 
     ON CONFLICT (address) 
     DO UPDATE SET balance = address_balances.balance + $2`,
    [address, delta]
  );
}

async function executeTransaction(transaction: Transaction, blockHeight: number) {
  for (let i = 0; i < transaction.inputs.length; i++) {
    const input = transaction.inputs[i];
    const inputValue = await fetchInputValue(input);
    const inputAddress = await fetchInputAddress(input);
    await adjustAddressBalance(inputAddress, -inputValue);
    
    await pool.query(
      'INSERT INTO transaction_inputs (transaction_id, input_index, spent_tx_id, spent_output_index, block_height) VALUES ($1, $2, $3, $4, $5)',
      [transaction.id, i, input.txId, input.index, blockHeight]
    );
  }

  for (const output of transaction.outputs) {
    await adjustAddressBalance(output.address, output.value);
  }

  for (let i = 0; i < transaction.outputs.length; i++) {
    const output = transaction.outputs[i];
    await pool.query(
      'INSERT INTO transaction_outputs (transaction_id, output_index, address, value, block_height) VALUES ($1, $2, $3, $4, $5)',
      [transaction.id, i, output.address, output.value, blockHeight]
    );
  }
}

async function fetchInputAddress(input: Input): Promise<string> {
  const result = await pool.query(
    'SELECT address FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
    [input.txId, input.index]
  );
  return result.rows[0]?.address || '';
}

async function initializeTables(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS blocks (
      id TEXT PRIMARY KEY,
      height INTEGER UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS address_balances (
      address TEXT PRIMARY KEY,
      balance BIGINT NOT NULL DEFAULT 0
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS transaction_outputs (
      transaction_id TEXT NOT NULL,
      output_index INTEGER NOT NULL,
      address TEXT NOT NULL,
      value BIGINT NOT NULL,
      block_height INTEGER NOT NULL,
      PRIMARY KEY (transaction_id, output_index)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS transaction_inputs (
      transaction_id TEXT NOT NULL,
      input_index INTEGER NOT NULL,
      spent_tx_id TEXT NOT NULL,
      spent_output_index INTEGER NOT NULL,
      block_height INTEGER NOT NULL,
      PRIMARY KEY (transaction_id, input_index)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rollback_log (
      id SERIAL PRIMARY KEY,
      from_height INTEGER NOT NULL,
      to_height INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

fastify.post('/blocks', async (request: FastifyRequest<{ Body: Block }>, reply: FastifyReply) => {
  try {
    const block = request.body;
    
    if (!block.id || !block.height || !Array.isArray(block.transactions)) {
      return reply.status(400).send({ error: 'Invalid block structure' });
    }

    const currentHeight = await fetchCurrentHeight();
    
    if (block.height !== currentHeight + 1) {
      return reply.status(400).send({ 
        error: `Invalid height. Expected ${currentHeight + 1}, got ${block.height}` 
      });
    }

    const transactionIds = block.transactions.map((tx: Transaction) => tx.id);
    const expectedBlockId = computeBlockId(block.height, transactionIds);
    if (block.id !== expectedBlockId) {
      return reply.status(400).send({ 
        error: 'Invalid block ID. Expected: ' + expectedBlockId 
      });
    }

    for (const transaction of block.transactions) {
      if (transaction.inputs.length > 0) {
        const inputsExist = await doInputsExist(transaction.inputs);
        if (!inputsExist) {
          return reply.status(400).send({ 
            error: `Invalid input reference in transaction ${transaction.id}` 
          });
        }

        let totalInputValue = 0;
        for (const input of transaction.inputs) {
          totalInputValue += await fetchInputValue(input);
        }

        let totalOutputValue = 0;
        for (const output of transaction.outputs) {
          totalOutputValue += output.value;
        }

        if (totalInputValue !== totalOutputValue) {
          return reply.status(400).send({ 
            error: `Input/output mismatch` 
          });
        }
      }
    }

    await pool.query('BEGIN');
    
    try {
      await pool.query(
        'INSERT INTO blocks (id, height) VALUES ($1, $2)',
        [block.id, block.height]
      );

      for (const transaction of block.transactions) {
        await executeTransaction(transaction, block.height);
      }

      await pool.query('COMMIT');
      
      return reply.send({ 
        success: true, 
        message: `Block ${block.height} processed successfully` 
      });
    } catch (error) {
      await pool.query('ROLLBACK');
      throw error;
    }
  } catch (error) {
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

fastify.get('/balance/:address', async (request: FastifyRequest<{ Params: { address: string } }>, reply: FastifyReply) => {
  try {
    const { address } = request.params;
    
    const result = await pool.query(
      'SELECT balance FROM address_balances WHERE address = $1',
      [address]
    );

    const balance = result.rows[0]?.balance ? Number(result.rows[0].balance) : 0;
    return reply.send({ address, balance });
  } catch (error) {
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

fastify.post('/rollback', async (request: FastifyRequest, reply: FastifyReply) => {
  try {
    let height: string | undefined;
    if ((request.query as any)?.height) {
      height = String((request.query as any).height);
    } else {
      const rawUrl = (request as any).raw?.url || (request as any).url || '';
      if (rawUrl) {
        const queryString = rawUrl.includes('?') ? rawUrl.split('?')[1] : '';
        const params = new URLSearchParams(queryString);
        height = params.get('height') || undefined;
      }
    }
    
    if (!height) {
      return reply.status(400).send({ error: 'Invalid height parameter' });
    }
    
    const targetHeight = parseInt(height);
    
    if (isNaN(targetHeight)) {
      return reply.status(400).send({ error: 'Invalid height parameter' });
    }

    const currentHeight = await fetchCurrentHeight();
    
    if (targetHeight < 0) {
      const rollbackDistance = Math.abs(targetHeight);
      if (rollbackDistance > 2000) {
        return reply.status(400).send({ 
          error: 'Rollback distance exceeds maximum' 
        });
      }
    }
    
    const actualTargetHeight = targetHeight < 0 ? currentHeight + targetHeight : targetHeight;
    
    if (actualTargetHeight < 0) {
      return reply.status(400).send({ error: 'Invalid height parameter' });
    }
    
    if (actualTargetHeight >= currentHeight) {
      return reply.status(400).send({ 
        error: `Cannot rollback to height ${actualTargetHeight}. Current height is ${currentHeight}` 
      });
    }

    const rollbackDistance = currentHeight - actualTargetHeight;
    if (rollbackDistance > 2000) {
      return reply.status(400).send({ 
        error: 'Rollback distance exceeds maximum' 
      });
    }

    const blocksToRevert = await pool.query(
      'SELECT * FROM blocks WHERE height > $1 ORDER BY height DESC',
      [actualTargetHeight]
    );

    await pool.query('BEGIN');
    
    try {
      for (const block of blocksToRevert.rows) {
        const transactionInputs = await pool.query(
          'SELECT * FROM transaction_inputs WHERE block_height = $1',
          [block.height]
        );

        for (const input of transactionInputs.rows) {
          const originalOutput = await pool.query(
            'SELECT address, value FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2 AND block_height <= $3',
            [input.spent_tx_id, input.spent_output_index, actualTargetHeight]
          );
          
          if (originalOutput.rows.length > 0) {
            const { address, value } = originalOutput.rows[0];
            await adjustAddressBalance(address, Number(value));
          }
        }

        const transactionOutputs = await pool.query(
          'SELECT * FROM transaction_outputs WHERE block_height = $1',
          [block.height]
        );

        for (const output of transactionOutputs.rows) {
          await adjustAddressBalance(output.address, -Number(output.value));
        }

        await pool.query(
          'DELETE FROM transaction_inputs WHERE block_height = $1',
          [block.height]
        );

        await pool.query(
          'DELETE FROM transaction_outputs WHERE block_height = $1',
          [block.height]
        );

        await pool.query('DELETE FROM blocks WHERE id = $1', [block.id]);
      }

      await pool.query(
        'INSERT INTO rollback_log (from_height, to_height) VALUES ($1, $2)',
        [currentHeight, actualTargetHeight]
      );

      await pool.query('COMMIT');
      
      return reply.send({ 
        success: true, 
        message: `Rolled back to height ${actualTargetHeight}` 
      });
    } catch (error) {
      await pool.query('ROLLBACK');
      fastify.log.error('Rollback transaction error:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      return reply.status(400).send({ error: 'Rollback failed: ' + errorMessage });
    }
  } catch (error) {
    fastify.log.error('Rollback handler error:', error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    // If it's already a validation error, return it as 400, otherwise 500
    if (errorMessage.includes('Invalid') || errorMessage.includes('Cannot rollback') || errorMessage.includes('exceeds maximum')) {
      return reply.status(400).send({ error: errorMessage });
    }
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

async function initialize() {
  console.log('Bootstrapping...');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  pool = new Pool({
    connectionString: databaseUrl
  });

  await initializeTables(pool);
  
  const height = await fetchCurrentHeight();
  console.log(`Current blockchain height: ${height}`);
}

try {
  await initialize();
  await fastify.listen({
    port: 3000,
    host: '0.0.0.0'
  })
  console.log('Server listening on port 3000');
} catch (err) {
  fastify.log.error(err)
  process.exit(1)
};
