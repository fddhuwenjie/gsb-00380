import crypto from 'crypto';
import store from '../db/memoryStore.js';

class PersistedQueryStore {
  constructor(options = {}) {
    this.store = options.store || store;
    this.forceHashOnly = options.forceHashOnly || false;
  }

  generateHash(query) {
    return crypto
      .createHash('sha256')
      .update(query, 'utf8')
      .digest('hex');
  }

  async getQuery(hash) {
    return this.store.getPersistedQuery(hash);
  }

  async saveQuery(hash, query) {
    this.store.savePersistedQuery(hash, query);
  }

  async resolveQuery(body) {
    const { query, extensions } = body;
    const persistedQuery = extensions?.persistedQuery;

    if (persistedQuery) {
      const { sha256Hash } = persistedQuery;
      
      if (!sha256Hash) {
        throw new PersistedQueryError('Persisted query hash is required');
      }

      if (query) {
        const generatedHash = this.generateHash(query);
        if (generatedHash !== sha256Hash) {
          throw new PersistedQueryError('Provided sha does not match query');
        }
        await this.saveQuery(sha256Hash, query);
        return { query, hash: sha256Hash, isNew: true };
      }

      const storedQuery = await this.getQuery(sha256Hash);
      if (!storedQuery) {
        throw new PersistedQueryNotFoundError(sha256Hash);
      }

      return { query: storedQuery, hash: sha256Hash, isNew: false };
    }

    if (this.forceHashOnly) {
      throw new PersistedQueryError('Only persisted queries are allowed');
    }

    if (query) {
      const hash = this.generateHash(query);
      const existing = await this.getQuery(hash);
      if (!existing) {
        await this.saveQuery(hash, query);
      }
      return { query, hash, isNew: !existing };
    }

    throw new PersistedQueryError('Query is required');
  }
}

class PersistedQueryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PersistedQueryError';
    this.extensions = { code: 'BAD_USER_INPUT' };
  }
}

class PersistedQueryNotFoundError extends Error {
  constructor(hash) {
    super(`Persisted query not found for hash: ${hash}`);
    this.name = 'PersistedQueryNotFoundError';
    this.extensions = { code: 'PERSISTED_QUERY_NOT_FOUND' };
  }
}

export { PersistedQueryStore, PersistedQueryError, PersistedQueryNotFoundError };
