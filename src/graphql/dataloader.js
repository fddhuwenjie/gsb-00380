class DataLoader {
  constructor(batchLoadFn, options = {}) {
    this._batchLoadFn = batchLoadFn;
    this._maxBatchSize = options.maxBatchSize || Infinity;
    this._cache = options.cache !== false ? new Map() : null;
    this._batch = null;
    this._batchScheduleFn = options.batchScheduleFn || (fn => Promise.resolve().then(fn));
  }

  load(key) {
    if (key == null) {
      throw new Error('DataLoader must be called with a key, but got null or undefined.');
    }

    const cacheKey = this._cacheKeyFn ? this._cacheKeyFn(key) : key;

    if (this._cache && this._cache.has(cacheKey)) {
      return this._cache.get(cacheKey);
    }

    const promise = new Promise((resolve, reject) => {
      if (!this._batch) {
        this._batch = {
          hasDispatched: false,
          keys: [],
          callbacks: [],
        };
        this._batchScheduleFn(() => this._dispatchBatch());
      }

      this._batch.keys.push(key);
      this._batch.callbacks.push({ resolve, reject });

      if (this._batch.keys.length >= this._maxBatchSize) {
        this._dispatchBatch();
      }
    });

    if (this._cache) {
      this._cache.set(cacheKey, promise);
    }

    return promise;
  }

  loadMany(keys) {
    return Promise.all(keys.map(key => this.load(key)));
  }

  clear(key) {
    const cacheKey = this._cacheKeyFn ? this._cacheKeyFn(key) : key;
    if (this._cache) {
      this._cache.delete(cacheKey);
    }
    return this;
  }

  clearAll() {
    if (this._cache) {
      this._cache.clear();
    }
    return this;
  }

  prime(key, value) {
    const cacheKey = this._cacheKeyFn ? this._cacheKeyFn(key) : key;
    if (this._cache && !this._cache.has(cacheKey)) {
      const promise = value instanceof Error
        ? Promise.reject(value)
        : Promise.resolve(value);
      this._cache.set(cacheKey, promise);
    }
    return this;
  }

  async _dispatchBatch() {
    const batch = this._batch;
    if (!batch || batch.hasDispatched) {
      return;
    }

    batch.hasDispatched = true;
    this._batch = null;

    const keys = batch.keys;
    const callbacks = batch.callbacks;

    if (keys.length === 0) {
      return;
    }

    try {
      const batchPromise = this._batchLoadFn(keys);
      const values = await batchPromise;

      if (!Array.isArray(values)) {
        throw new Error('DataLoader must be constructed with a function which returns ' +
          'Promise<Array>, but the function returned: ' + typeof values);
      }

      if (values.length !== keys.length) {
        throw new Error('DataLoader must be constructed with a function which returns ' +
          `Promise<Array> of the same length as the array of keys. ` +
          `Keys: ${keys.length}, Values: ${values.length}`);
      }

      for (let i = 0; i < values.length; i++) {
        const value = values[i];
        const callback = callbacks[i];
        if (value instanceof Error) {
          callback.reject(value);
        } else {
          callback.resolve(value);
        }
      }
    } catch (error) {
      for (const callback of callbacks) {
        callback.reject(error);
      }
    }
  }
}

export default DataLoader;
