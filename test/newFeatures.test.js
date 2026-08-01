import http from 'http';
import crypto from 'crypto';
import { parse } from '../src/graphql/parser.js';
import { analyzeComplexity, analyzeDepth, ComplexityAnalysisError, DepthAnalysisError } from '../src/graphql/complexity.js';
import { SlidingWindowRateLimiter } from '../src/graphql/rateLimiter.js';
import { PersistedQueryStore } from '../src/graphql/persistedQueries.js';
import DataLoader from '../src/graphql/dataloader.js';
import { stitchSchemas, SchemaStitchingError, buildSelectionQuery } from '../src/graphql/stitching.js';
import schema from '../src/schema/index.js';
import store from '../src/db/memoryStore.js';

function graphqlRequest(query, variables = {}, headers = {}) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({ query, variables });

    const options = {
      hostname: 'localhost',
      port: 4000,
      path: '/graphql',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        ...headers,
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode, headers: res.headers, body: JSON.parse(data) });
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

function graphqlRequestPersisted(hash, variables = {}) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      extensions: {
        persistedQuery: {
          sha256Hash: hash,
          version: 1
        }
      },
      variables
    });

    const options = {
      hostname: 'localhost',
      port: 4000,
      path: '/graphql',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode, headers: res.headers, body: JSON.parse(data) });
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runTests() {
  console.log('🧪 Running New Features Tests\n');
  let passed = 0;
  let failed = 0;

  function test(name, fn) {
    return async () => {
      try {
        await fn();
        console.log(`✅ ${name}`);
        passed++;
      } catch (e) {
        console.log(`❌ ${name}`);
        console.log(`   Error: ${e.message}`);
        if (e.stack) console.log(`   Stack: ${e.stack.split('\n').slice(0, 3).join('\n')}`);
        failed++;
      }
    };
  }

  const memoryStoreForTests = {
    persistedQueries: new Map(),
    getPersistedQuery: (hash) => memoryStoreForTests.persistedQueries.get(hash) || null,
    savePersistedQuery: (hash, query) => memoryStoreForTests.persistedQueries.set(hash, query),
  };

  const tests = [
    test('DataLoader: batches multiple load calls within same tick', async () => {
      let batchCallCount = 0;
      let batchKeys = [];

      const loader = new DataLoader(async (keys) => {
        batchCallCount++;
        batchKeys.push([...keys]);
        return keys.map(key => `value_${key}`);
      });

      const results = await Promise.all([
        loader.load('a'),
        loader.load('b'),
        loader.load('c'),
      ]);

      if (batchCallCount !== 1) {
        throw new Error(`Expected 1 batch call, got ${batchCallCount}`);
      }
      if (batchKeys[0].length !== 3) {
        throw new Error(`Expected 3 keys in batch, got ${batchKeys[0].length}`);
      }
      if (results[0] !== 'value_a') {
        throw new Error(`Expected value_a, got ${results[0]}`);
      }
    }),

    test('DataLoader: caches repeated loads', async () => {
      let batchCallCount = 0;

      const loader = new DataLoader(async (keys) => {
        batchCallCount++;
        return keys.map(key => `value_${key}`);
      });

      const result1 = await loader.load('a');
      const result2 = await loader.load('a');

      if (result1 !== result2) {
        throw new Error('Expected same reference from cache');
      }
      if (batchCallCount !== 1) {
        throw new Error(`Expected 1 batch call, got ${batchCallCount}`);
      }
    }),

    test('DataLoader: loadMany returns array of results', async () => {
      const loader = new DataLoader(async (keys) => {
        return keys.map(key => key * 2);
      });

      const results = await loader.loadMany([1, 2, 3]);

      if (results.length !== 3) {
        throw new Error(`Expected 3 results, got ${results.length}`);
      }
      if (results[0] !== 2 || results[1] !== 4 || results[2] !== 6) {
        throw new Error(`Expected [2,4,6], got [${results}]`);
      }
    }),

    test('Complexity: calculates basic field complexity (default 1)', async () => {
      const query = `query { user(id: "1") { name } }`;
      const document = parse(query);
      const result = analyzeComplexity(document, schema, {}, 1000);

      if (result.totalComplexity !== 2) {
        throw new Error(`Expected complexity 2 (user + name), got ${result.totalComplexity}`);
      }
    }),

    test('Complexity: respects @cost directive', async () => {
      const query = `query { user(id: "1") { posts { title } } }`;
      const document = parse(query);
      const result = analyzeComplexity(document, schema, {}, 1000);

      const postsCost = result.complexityBreakdown.find(b => b.field === 'posts');
      if (!postsCost || postsCost.cost < 5) {
        throw new Error(`Expected posts cost >= 5, got ${postsCost ? postsCost.cost : 'not found'}`);
      }
    }),

    test('Complexity: multiplies list fields by first/last parameter', async () => {
      const query = `query { users { posts(first: 20) { title } } }`;
      const document = parse(query);
      const result = analyzeComplexity(document, schema, {}, 1000);

      const postsCost = result.complexityBreakdown.find(b => b.field === 'posts');
      if (!postsCost || postsCost.cost < 100) {
        throw new Error(`Expected posts cost >= 100 (5 * 20), got ${postsCost ? postsCost.cost : 'not found'}`);
      }
    }),

    test('Complexity: throws error when exceeding max complexity', async () => {
      const query = `query { users { posts(first: 200) { title } } }`;
      const document = parse(query);

      let thrown = false;
      try {
        analyzeComplexity(document, schema, {}, 10);
      } catch (e) {
        if (e instanceof ComplexityAnalysisError) {
          thrown = true;
          if (e.extensions.code !== 'QUERY_COMPLEXITY_TOO_HIGH') {
            throw new Error(`Expected QUERY_COMPLEXITY_TOO_HIGH code, got ${e.extensions.code}`);
          }
        }
      }

      if (!thrown) {
        throw new Error('Expected ComplexityAnalysisError to be thrown');
      }
    }),

    test('Depth: calculates query depth', async () => {
      const query = `query { user(id: "1") { posts { title } } }`;
      const document = parse(query);
      const result = analyzeDepth(document, schema, 10);

      if (result.depth !== 2) {
        throw new Error(`Expected depth 2, got ${result.depth}`);
      }
    }),

    test('Depth: throws error when exceeding max depth', async () => {
      const query = `query { user(id: "1") { posts { author { posts { title } } } } }`;
      const document = parse(query);

      let thrown = false;
      try {
        analyzeDepth(document, schema, 2);
      } catch (e) {
        if (e instanceof DepthAnalysisError) {
          thrown = true;
          if (e.extensions.code !== 'QUERY_DEPTH_TOO_HIGH') {
            throw new Error(`Expected QUERY_DEPTH_TOO_HIGH code, got ${e.extensions.code}`);
          }
        }
      }

      if (!thrown) {
        throw new Error('Expected DepthAnalysisError to be thrown');
      }
    }),

    test('Rate Limiter: sliding window allows requests up to limit', async () => {
      const limiter = new SlidingWindowRateLimiter({
        windowMs: 1000,
        maxRequests: 5,
      });

      for (let i = 0; i < 5; i++) {
        const result = limiter.tryAcquire('test-ip');
        if (!result.allowed) {
          throw new Error(`Request ${i + 1} should be allowed`);
        }
      }

      const result = limiter.tryAcquire('test-ip');
      if (result.allowed) {
        throw new Error('Request 6 should be denied');
      }
      if (!result.retryAfter || result.retryAfter <= 0) {
        throw new Error('Expected retryAfter > 0');
      }

      limiter.destroy();
    }),

    test('Rate Limiter: resets after window', async () => {
      const limiter = new SlidingWindowRateLimiter({
        windowMs: 100,
        maxRequests: 2,
      });

      limiter.tryAcquire('test-ip-2');
      limiter.tryAcquire('test-ip-2');

      let result = limiter.tryAcquire('test-ip-2');
      if (result.allowed) {
        throw new Error('Should be rate limited');
      }

      await sleep(150);

      result = limiter.tryAcquire('test-ip-2');
      if (!result.allowed) {
        throw new Error('Should be allowed after window reset');
      }

      limiter.destroy();
    }),

    test('Rate Limiter: tracks different IPs independently', async () => {
      const limiter = new SlidingWindowRateLimiter({
        windowMs: 1000,
        maxRequests: 2,
      });

      limiter.tryAcquire('ip1');
      limiter.tryAcquire('ip1');

      let result = limiter.tryAcquire('ip1');
      if (result.allowed) {
        throw new Error('ip1 should be rate limited');
      }

      result = limiter.tryAcquire('ip2');
      if (!result.allowed) {
        throw new Error('ip2 should not be rate limited');
      }

      limiter.destroy();
    }),

    test('Persisted Queries: generates correct SHA256 hash', async () => {
      const pqStore = new PersistedQueryStore({
        store: memoryStoreForTests,
      });

      const query = '{ user(id: "1") { name } }';
      const hash = pqStore.generateHash(query);

      const expectedHash = crypto
        .createHash('sha256')
        .update(query, 'utf8')
        .digest('hex');

      if (hash !== expectedHash) {
        throw new Error(`Expected hash ${expectedHash}, got ${hash}`);
      }
    }),

    test('Persisted Queries: auto-registers query on first submission (APQ)', async () => {
      const testStore = {
        persistedQueries: new Map(),
        getPersistedQuery: (hash) => testStore.persistedQueries.get(hash) || null,
        savePersistedQuery: (hash, query) => testStore.persistedQueries.set(hash, query),
      };
      const pqStore = new PersistedQueryStore({ store: testStore });

      const query = '{ user(id: "1") { name } }';
      const hash = pqStore.generateHash(query);

      const result = await pqStore.resolveQuery({
        query,
        extensions: { persistedQuery: { sha256Hash: hash, version: 1 } }
      });

      if (!result.isNew) {
        throw new Error('Expected isNew to be true');
      }
      if (result.query !== query) {
        throw new Error('Query mismatch');
      }
      if (testStore.persistedQueries.get(hash) !== query) {
        throw new Error('Query not saved to store');
      }
    }),

    test('Persisted Queries: returns PERSISTED_QUERY_NOT_FOUND for unknown hash', async () => {
      const testStore = {
        persistedQueries: new Map(),
        getPersistedQuery: () => null,
        savePersistedQuery: () => {},
      };
      const pqStore = new PersistedQueryStore({ store: testStore });

      let thrown = false;
      try {
        await pqStore.resolveQuery({
          extensions: { persistedQuery: { sha256Hash: 'unknown-hash', version: 1 } }
        });
      } catch (e) {
        if (e.extensions && e.extensions.code === 'PERSISTED_QUERY_NOT_FOUND') {
          thrown = true;
        }
      }

      if (!thrown) {
        throw new Error('Expected PERSISTED_QUERY_NOT_FOUND error');
      }
    }),

    test('Persisted Queries: forceHashOnly rejects raw queries', async () => {
      const testStore = {
        persistedQueries: new Map(),
        getPersistedQuery: () => null,
        savePersistedQuery: () => {},
      };
      const pqStore = new PersistedQueryStore({
        store: testStore,
        forceHashOnly: true,
      });

      let thrown = false;
      try {
        await pqStore.resolveQuery({ query: '{ __typename }' });
      } catch (e) {
        thrown = true;
      }

      if (!thrown) {
        throw new Error('Expected error when forceHashOnly is true and raw query is sent');
      }
    }),

    test('HTTP: returns complexity and depth in extensions', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            name
            posts {
              title
            }
          }
        }
      `);

      if (!result.body.extensions) {
        throw new Error('Expected extensions in response');
      }
      if (!result.body.extensions.complexity) {
        throw new Error('Expected complexity in extensions');
      }
      if (!result.body.extensions.depth) {
        throw new Error('Expected depth in extensions');
      }
      if (typeof result.body.extensions.complexity.total !== 'number') {
        throw new Error('Expected complexity.total to be a number');
      }
    }),

    test('HTTP: returns metrics (batched_calls, saved_queries) in extensions', async () => {
      const result = await graphqlRequest(`
        query {
          users {
            posts {
              title
            }
          }
        }
      `);

      if (!result.body.extensions || !result.body.extensions.metrics) {
        throw new Error('Expected metrics in extensions');
      }
      const metrics = result.body.extensions.metrics;
      if (typeof metrics.batched_calls !== 'number') {
        throw new Error('Expected batched_calls to be a number');
      }
      if (typeof metrics.saved_queries !== 'number') {
        throw new Error('Expected saved_queries to be a number');
      }
      if (metrics.saved_queries < 0) {
        throw new Error('Expected saved_queries >= 0');
      }
    }),

    test('HTTP: rate limit headers present', async () => {
      const result = await graphqlRequest('{ __typename }');

      if (!result.headers['x-ratelimit-limit']) {
        throw new Error('Expected X-RateLimit-Limit header');
      }
      if (!result.headers['x-ratelimit-remaining']) {
        throw new Error('Expected X-RateLimit-Remaining header');
      }
    }),

    test('Directives: @skip removes field', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            name
            email @skip(if: true)
          }
        }
      `);

      if (result.body.errors) {
        throw new Error(result.body.errors[0].message);
      }
      if (result.body.data.user.email !== undefined) {
        throw new Error('Expected email to be skipped');
      }
      if (!result.body.data.user.name) {
        throw new Error('Expected name to be present');
      }
    }),

    test('Directives: @include includes field when true', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            name
            email @include(if: true)
          }
        }
      `);

      if (result.body.errors) {
        throw new Error(result.body.errors[0].message);
      }
      if (result.body.data.user.email === undefined) {
        throw new Error('Expected email to be included');
      }
    }),

    test('Directives: @auth rejects unauthorized access', async () => {
      const result = await graphqlRequest(`
        query {
          post(id: "1") {
            title
            author {
              name
            }
          }
        }
      `);

      const hasAuthError = result.body.errors && result.body.errors.some(
        e => e.message.includes('Unauthorized') || e.message.includes('role')
      );

      if (!hasAuthError) {
        throw new Error('Expected authorization error for author field');
      }
    }),

    test('Directives: @auth allows access with correct role', async () => {
      const result = await graphqlRequest(`
        query {
          post(id: "1") {
            title
            author {
              name
            }
          }
        }
      `, {}, { 'x-user-role': 'admin' });

      if (result.body.errors) {
        throw new Error(result.body.errors[0].message);
      }
      if (!result.body.data.post.author) {
        throw new Error('Expected author data with admin role');
      }
    }),

    test('HTTP: GET method works', async () => {
      return new Promise((resolve, reject) => {
        const query = encodeURIComponent('{ __typename }');
        const options = {
          hostname: 'localhost',
          port: 4000,
          path: `/graphql?query=${query}`,
          method: 'GET',
        };

        const req = http.request(options, (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            try {
              const result = JSON.parse(data);
              if (result.errors) {
                reject(new Error(result.errors[0].message));
              } else {
                resolve();
              }
            } catch (e) {
              reject(e);
            }
          });
        });

        req.on('error', reject);
        req.end();
      });
    }),

    test('HTTP: Playground route works', async () => {
      return new Promise((resolve, reject) => {
        const options = {
          hostname: 'localhost',
          port: 4000,
          path: '/graphql/playground',
          method: 'GET',
        };

        const req = http.request(options, (res) => {
          if (res.statusCode !== 200) {
            reject(new Error(`Expected 200, got ${res.statusCode}`));
            return;
          }
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            if (data.includes('GraphQL Playground')) {
              resolve();
            } else {
              reject(new Error('Playground HTML not found'));
            }
          });
        });

        req.on('error', reject);
        req.end();
      });
    }),
  ];

  console.log('📡 Testing DataLoader...\n');
  for (let i = 0; i < 3; i++) {
    await tests[i]();
  }

  console.log('\n📊 Testing Complexity and Depth Analysis...\n');
  for (let i = 3; i < 8; i++) {
    await tests[i]();
  }

  console.log('\n🚦 Testing Rate Limiter...\n');
  for (let i = 8; i < 11; i++) {
    await tests[i]();
  }

  console.log('\n🔐 Testing Persisted Queries...\n');
  for (let i = 11; i < 15; i++) {
    await tests[i]();
  }

  console.log('\n🌐 Testing HTTP Integration...\n');
  for (let i = 15; i < tests.length; i++) {
    await tests[i]();
  }

  console.log('\n🔗 Testing Schema Stitching (Unit Tests)...\n');

  const stitchingTests = [
    test('SchemaStitchingError has correct error code', () => {
      const error = new SchemaStitchingError('Test error');
      if (error.extensions.code !== 'SCHEMA_STITCHING_ERROR') {
        throw new Error(`Expected SCHEMA_STITCHING_ERROR code, got ${error.extensions.code}`);
      }
    }),

    test('buildSelectionQuery handles basic fields', () => {
      const info = {
        fieldNodes: [{
          kind: 'Field',
          name: { kind: 'Name', value: 'testField' },
          arguments: [{
            kind: 'Argument',
            name: { kind: 'Name', value: 'id' },
            value: { kind: 'StringValue', value: '123' }
          }],
          selectionSet: {
            kind: 'SelectionSet',
            selections: [
              { kind: 'Field', name: { kind: 'Name', value: 'id' } },
              { kind: 'Field', name: { kind: 'Name', value: 'name' } },
            ]
          }
        }],
        variableValues: {},
      };

      const query = buildSelectionQuery(info, 'testField', 'Query');
      if (!query.includes('testField')) {
        throw new Error('Expected query to include testField');
      }
      if (!query.includes('id') || !query.includes('name')) {
        throw new Error('Expected query to include subfields');
      }
      if (!query.includes('id: "123"')) {
        throw new Error('Expected query to include arguments');
      }
    }),
  ];

  for (const t of stitchingTests) {
    await t();
  }

  console.log(`\n📊 New Features Test Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    process.exit(1);
  } else {
    console.log('\n🎉 All new feature tests passed!');
  }
}

runTests().catch(console.error);
