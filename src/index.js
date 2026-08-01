import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

import { graphql, subscribe } from './graphql/index.js';
import { parse } from './graphql/parser.js';
import { getVariableValues, validateVariableValues, GraphQLError } from './graphql/values.js';
import SubscriptionServer from './server/graphqlWs.js';
import schema from './schema/index.js';
import { createLoaders } from './graphql/loaders.js';
import store from './db/memoryStore.js';
import { directiveRegistry } from './graphql/directives.js';
import { PersistedQueryStore, PersistedQueryError, PersistedQueryNotFoundError } from './graphql/persistedQueries.js';
import { rateLimiter, SlidingWindowRateLimiter } from './graphql/rateLimiter.js';
import { analyzeComplexity, analyzeDepth, ComplexityAnalysisError, DepthAnalysisError } from './graphql/complexity.js';
import { stitchSchemas } from './graphql/stitching.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = createServer(app);
const PORT = process.env.PORT || 4000;
const MAX_COMPLEXITY = parseInt(process.env.MAX_COMPLEXITY) || 1000;
const MAX_DEPTH = parseInt(process.env.MAX_DEPTH) || 10;
const FORCE_HASH_ONLY = process.env.FORCE_HASH_ONLY === 'true';

const persistedQueryStore = new PersistedQueryStore({
  forceHashOnly: FORCE_HASH_ONLY,
});

const remoteSchemasConfig = [];

app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress || '127.0.0.1';
  const result = rateLimiter.tryAcquire(ip);

  res.setHeader('X-RateLimit-Limit', rateLimiter.maxRequests);
  res.setHeader('X-RateLimit-Remaining', result.remaining);

  if (!result.allowed) {
    res.setHeader('Retry-After', result.retryAfter);
    return res.status(429).json({
      errors: [{
        message: `Rate limit exceeded. Try again in ${result.retryAfter} seconds.`,
        extensions: { code: 'RATE_LIMIT_EXCEEDED' },
      }],
      data: null,
    });
  }

  next();
});

app.get('/', (req, res) => {
  res.redirect('/graphql/playground');
});

app.get('/graphql/playground', (req, res) => {
  const playgroundPath = path.join(__dirname, 'server', 'playground.html');
  fs.readFile(playgroundPath, 'utf8', (err, content) => {
    if (err) {
      res.status(500).send('Error loading playground');
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.send(content);
  });
});

async function getClientIp(req) {
  return req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'] || '127.0.0.1';
}

async function executeGraphQLRequest(req, res, body) {
  try {
    const { query, variables, operationName, extensions } = body;

    let resolvedQuery = query;
    let queryHash = null;
    let isPersistedQuery = false;

    try {
      const resolved = await persistedQueryStore.resolveQuery(body);
      resolvedQuery = resolved.query;
      queryHash = resolved.hash;
      isPersistedQuery = resolved.isNew !== undefined;
    } catch (error) {
      if (error instanceof PersistedQueryNotFoundError) {
        return res.status(200).json({
          errors: [{
            message: error.message,
            extensions: error.extensions,
          }],
          data: null,
        });
      }
      if (error instanceof PersistedQueryError) {
        return res.status(400).json({
          errors: [{
            message: error.message,
            extensions: error.extensions,
          }],
          data: null,
        });
      }
      throw error;
    }

    if (!resolvedQuery) {
      return res.status(400).json({
        errors: [{ message: 'Query is required' }],
      });
    }

    let document;
    try {
      document = parse(resolvedQuery);
    } catch (error) {
      return res.status(400).json({
        errors: [{
          message: error.message,
          path: [],
          extensions: { code: 'SYNTAX_ERROR' },
        }],
        data: null,
      });
    }

    let operation;
    const fragments = {};

    for (const def of document.definitions) {
      if (def.kind === 'OperationDefinition') {
        if (!operationName) {
          if (operation) {
            return res.status(400).json({
              errors: [{ message: 'Must provide operation name if query contains multiple operations.' }],
            });
          }
          operation = def;
        } else if (def.name && def.name.value === operationName) {
          operation = def;
        }
      } else if (def.kind === 'FragmentDefinition') {
        fragments[def.name.value] = def;
      }
    }

    if (!operation) {
      return res.status(400).json({
        errors: [{ message: operationName ? `Unknown operation "${operationName}".` : 'No operation found.' }],
      });
    }

    let coercedVariableValues;
    try {
      coercedVariableValues = getVariableValues(schema, operation, variables || {});
    } catch (error) {
      return res.status(400).json({
        errors: [{
          message: error.message,
          path: error.path,
          extensions: error.extensions,
        }],
        data: null,
      });
    }

    const validationErrors = validateVariableValues(schema, operation, coercedVariableValues);
    if (validationErrors.length > 0) {
      return res.status(400).json({
        errors: validationErrors.map(e => ({
          message: e.message,
          path: e.path,
          extensions: e.extensions,
        })),
        data: null,
      });
    }

    let complexityResult;
    let depthResult;
    try {
      complexityResult = analyzeComplexity(document, schema, coercedVariableValues, MAX_COMPLEXITY);
      depthResult = analyzeDepth(document, schema, MAX_DEPTH);
    } catch (error) {
      if (error instanceof ComplexityAnalysisError || error instanceof DepthAnalysisError) {
        return res.status(400).json({
          errors: [{
            message: error.message,
            extensions: error.extensions,
          }],
          data: null,
        });
      }
      throw error;
    }

    const { loaders, metrics } = createLoaders();
    const cacheControl = { maxAge: null };

    const contextValue = {
      req,
      res,
      loaders,
      user: req.headers['x-user-role'] ? { role: req.headers['x-user-role'] } : null,
    };

    const directiveContext = {
      registry: directiveRegistry,
      cacheControl,
    };

    const result = await graphql({
      schema,
      source: resolvedQuery,
      rootValue: {},
      contextValue,
      variableValues: coercedVariableValues,
      operationName,
      metrics,
      directiveContext,
    });

    if (complexityResult || depthResult || queryHash) {
      result.extensions = result.extensions || {};
      if (complexityResult) {
        result.extensions.complexity = {
          total: complexityResult.totalComplexity,
          max: MAX_COMPLEXITY,
          breakdown: complexityResult.complexityBreakdown,
        };
      }
      if (depthResult) {
        result.extensions.depth = {
          actual: depthResult.depth,
          max: MAX_DEPTH,
        };
      }
      if (queryHash) {
        result.extensions.persistedQuery = {
          hash: queryHash,
          isPersisted: isPersistedQuery,
        };
      }
    }

    if (cacheControl.maxAge !== null && cacheControl.maxAge > 0) {
      res.setHeader('Cache-Control', `public, max-age=${cacheControl.maxAge}`);
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.json(result);
  } catch (error) {
    console.error('Unexpected error:', error);
    res.status(500).json({
      errors: [{
        message: error.message || 'Internal server error',
        path: [],
        extensions: error.extensions || { code: 'INTERNAL_SERVER_ERROR' },
      }],
      data: null,
    });
  }
}

app.get('/graphql', async (req, res) => {
  const { query, variables, operationName, extensions } = req.query;

  let parsedVariables = {};
  if (variables) {
    try {
      parsedVariables = JSON.parse(variables);
    } catch (e) {
      return res.status(400).json({
        errors: [{ message: 'Variables must be valid JSON' }],
        data: null,
      });
    }
  }

  let parsedExtensions = {};
  if (extensions) {
    try {
      parsedExtensions = JSON.parse(extensions);
    } catch (e) {
      return res.status(400).json({
        errors: [{ message: 'Extensions must be valid JSON' }],
        data: null,
      });
    }
  }

  const body = {
    query,
    variables: parsedVariables,
    operationName,
    extensions: parsedExtensions,
  };

  await executeGraphQLRequest(req, res, body);
});

app.post('/graphql', async (req, res) => {
  await executeGraphQLRequest(req, res, req.body);
});

const wss = new WebSocketServer({
  server,
  path: '/graphql',
});

const subscriptionServer = new SubscriptionServer({
  schema,
  rootValue: {},
  context: async ({ request, socket }) => ({
    request,
    socket,
  }),
});

wss.on('connection', (socket, request) => {
  const protocol = request.headers['sec-websocket-protocol'];

  if (protocol !== 'graphql-transport-ws') {
    socket.close(1002, 'Protocol not supported');
    return;
  }

  subscriptionServer.handleConnection(socket, request);
});

async function startServer() {
  try {
    if (remoteSchemasConfig.length > 0) {
      console.log('🔗 Stitching remote schemas...');
      const stitchedSchema = await stitchSchemas(schema, remoteSchemasConfig);
      subscriptionServer.schema = stitchedSchema;
      console.log('✅ Schema stitching complete');
    }
  } catch (error) {
    console.error('❌ Schema stitching failed:', error.message);
  }

  server.listen(PORT, () => {
    console.log(`
  🚀 GraphQL Server is running!

  HTTP Endpoint:  http://localhost:${PORT}/graphql
  Playground:     http://localhost:${PORT}/graphql/playground
  WebSocket:      ws://localhost:${PORT}/graphql

  Configuration:
    - Max Complexity: ${MAX_COMPLEXITY}
    - Max Depth: ${MAX_DEPTH}
    - Force Hash Only: ${FORCE_HASH_ONLY}
    - Rate Limit: ${rateLimiter.maxRequests}/${rateLimiter.windowMs / 1000}s

  Sample Queries:

  # Get user with posts (with DataLoader batching)
  query {
    user(id: "1") {
      name
      posts {
        title
        content
      }
    }
  }

  # Persisted Query (APQ style)
  POST /graphql
  {
    "extensions": {
      "persistedQuery": {
        "sha256Hash": "<sha256 of query>",
        "version": 1
      }
    },
    "variables": {}
  }

  # With @skip directive
  query {
    user(id: "1") {
      name
      email @skip(if: true)
    }
  }

  # With @cost directive (complexity calculation)
  query {
    users {
      posts(first: 5) {
        title
      }
    }
  }
  `);
  });
}

startServer().catch(console.error);
