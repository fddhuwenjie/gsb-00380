import DataLoader from './dataloader.js';
import store from '../db/memoryStore.js';

class LoaderMetrics {
  constructor() {
    this.batched_calls = 0;
    this.saved_queries = 0;
    this._originalCalls = 0;
    this._batchCalls = 0;
  }

  recordBatch(originalCount) {
    this._originalCalls += originalCount;
    this._batchCalls++;
    this.batched_calls = this._batchCalls;
    this.saved_queries = this._originalCalls - this._batchCalls;
  }
}

function createLoaders() {
  const metrics = new LoaderMetrics();

  const userLoader = new DataLoader(async (ids) => {
    metrics.recordBatch(ids.length);
    const users = store.getUsersByIds(ids);
    return ids.map(id => users.find(u => u && u.id === id) || null);
  });

  const postLoader = new DataLoader(async (ids) => {
    metrics.recordBatch(ids.length);
    const posts = store.getPostsByIds(ids);
    return ids.map(id => posts.find(p => p && p.id === id) || null);
  });

  const postsByAuthorLoader = new DataLoader(async (authorIds) => {
    metrics.recordBatch(authorIds.length);
    const postsByAuthor = store.getPostsByAuthorIds(authorIds);
    return authorIds.map(authorId => postsByAuthor[authorId] || []);
  });

  return {
    user: userLoader,
    post: postLoader,
    postsByAuthor: postsByAuthorLoader,
    metrics,
  };
}

export { createLoaders, LoaderMetrics };
export default createLoaders;
