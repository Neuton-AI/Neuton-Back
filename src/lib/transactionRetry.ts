import { getDatabaseErrorCode } from './dbErrors.js';

export async function retryTransaction<T>(
  operation: () => Promise<T>,
): Promise<T> {
  let attempts = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      attempts++;
      const code = getDatabaseErrorCode(error);
      if (attempts >= 12 || (code !== '40001' && code !== '40P01')) {
        throw error;
      }
    }
  }
}
