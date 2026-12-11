import {
  Transaction,
  type Connection,
  type Keypair,
  type TransactionInstruction,
} from '@solana/web3.js';
import { confirmSignatureByPolling } from './chain.js';

export async function submitTaskVaultInstruction(
  connection: Connection,
  instruction: TransactionInstruction | TransactionInstruction[],
  signer: Keypair,
  coSigners: Keypair[] = [],
): Promise<string> {
  const latest = await connection.getLatestBlockhash('confirmed');
  const transaction = new Transaction({
    feePayer: signer.publicKey,
    recentBlockhash: latest.blockhash,
  }).add(...(Array.isArray(instruction) ? instruction : [instruction]));
  const signature = await connection.sendTransaction(transaction, [signer, ...coSigners], {
    maxRetries: 3,
  });
  await confirmSignatureByPolling(connection, signature, latest.lastValidBlockHeight);
  return signature;
}
