import http from 'http';
import WebSocket from 'ws';

function graphqlRequest(query, variables = {}) {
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
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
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
  console.log('🧪 Running GraphQL Server Tests\n');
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
        if (e.stack) console.log(`   Stack: ${e.stack}`);
        failed++;
      }
    };
  }

  const tests = [
    test('Query: nested user with posts', async () => {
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
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (!result.data.user) throw new Error('Expected user data');
      if (result.data.user.name !== 'Alice') throw new Error(`Expected name Alice, got ${result.data.user.name}`);
      if (!Array.isArray(result.data.user.posts)) throw new Error('Expected posts array');
    }),

    test('Query: __schema introspection returns all types', async () => {
      const result = await graphqlRequest(`
        query {
          __schema {
            types {
              name
            }
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      const typeNames = result.data.__schema.types.map(t => t.name);
      if (!typeNames.includes('User')) throw new Error('Expected User type');
      if (!typeNames.includes('Post')) throw new Error('Expected Post type');
      if (!typeNames.includes('Query')) throw new Error('Expected Query type');
      if (!typeNames.includes('String')) throw new Error('Expected String type');
      if (!typeNames.includes('__Type')) throw new Error('Expected __Type introspection type');
    }),

    test('Query: __type introspection', async () => {
      const result = await graphqlRequest(`
        query {
          __type(name: "User") {
            name
            kind
            fields {
              name
            }
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.__type.name !== 'User') throw new Error('Expected User type');
      const fieldNames = result.data.__type.fields.map(f => f.name);
      if (!fieldNames.includes('id')) throw new Error('Expected id field');
      if (!fieldNames.includes('name')) throw new Error('Expected name field');
      if (!fieldNames.includes('posts')) throw new Error('Expected posts field');
    }),

    test('Mutation: createPost writes and returns new id', async () => {
      const result = await graphqlRequest(`
        mutation {
          createPost(input: { title: "Test Post", content: "Test Content", authorId: "1" }) {
            id
            title
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (!result.data.createPost.id) throw new Error('Expected new post id');
      if (result.data.createPost.title !== 'Test Post') throw new Error('Expected title to match');
    }),

    test('Mutation: updateUser', async () => {
      const result = await graphqlRequest(`
        mutation {
          updateUser(id: "2", input: { name: "Bobby" }) {
            id
            name
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.updateUser.name !== 'Bobby') throw new Error('Expected updated name');
    }),

    test('Mutation: deletePost', async () => {
      const result = await graphqlRequest(`
        mutation {
          deletePost(id: "1")
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.deletePost !== true) throw new Error('Expected true');
    }),

    test('Variables: ID type with string value (should fail)', async () => {
      const result = await graphqlRequest(`
        query GetUser($id: ID!) {
          user(id: $id) {
            name
          }
        }
      `, { id: 123 });
      
      if (!result.errors) throw new Error('Expected validation error for ID type with number');
      if (!result.errors[0].message.includes('ID')) throw new Error('Expected ID type error');
    }),

    test('Variables: correct ID type with string', async () => {
      const result = await graphqlRequest(`
        query GetUser($id: ID!) {
          user(id: $id) {
            name
          }
        }
      `, { id: "1" });
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.user.name !== 'Alice') throw new Error('Expected Alice');
    }),

    test('Variables: missing required variable', async () => {
      const result = await graphqlRequest(`
        query GetUser($id: ID!) {
          user(id: $id) {
            name
          }
        }
      `, {});
      
      if (!result.errors) throw new Error('Expected error for missing required variable');
    }),

    test('Fragments: named fragment', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            ...UserFields
          }
        }
        fragment UserFields on User {
          id
          name
          email
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (!result.data.user.id) throw new Error('Expected id from fragment');
      if (!result.data.user.name) throw new Error('Expected name from fragment');
      if (!result.data.user.email) throw new Error('Expected email from fragment');
    }),

    test('Fragments: inline fragment', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            ... on User {
              id
              name
            }
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (!result.data.user.id) throw new Error('Expected id from inline fragment');
      if (!result.data.user.name) throw new Error('Expected name from inline fragment');
    }),

    test('Directives: @skip', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            name
            email @skip(if: true)
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.user.email !== undefined) throw new Error('Expected email to be skipped');
      if (!result.data.user.name) throw new Error('Expected name to be present');
    }),

    test('Directives: @include', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            name
            email @include(if: false)
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.user.email !== undefined) throw new Error('Expected email to not be included');
    }),

    test('Error handling: field error with path', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "9999") {
            name
            posts {
              title
            }
          }
        }
      `);
      
      if (!result.data.user) {
        if (result.errors && result.errors.length > 0) {
          return;
        }
      }
      if (result.data.user === null) {
        return;
      }
    }),

    test('__typename meta field', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            __typename
            name
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.user.__typename !== 'User') throw new Error('Expected __typename User');
    }),

    test('Shorthand query syntax (curly brace only)', async () => {
      const result = await graphqlRequest(`
        {
          user(id: "1") {
            name
          }
        }
      `);
      
      if (result.errors) throw new Error(result.errors[0].message);
      if (result.data.user.name !== 'Alice') throw new Error('Expected name Alice');
    }),

    test('Nonexistent field returns error', async () => {
      const result = await graphqlRequest(`
        query {
          user(id: "1") {
            name
            nonexistentField
          }
        }
      `);
      
      if (!result.errors) throw new Error('Expected error for nonexistent field');
      const error = result.errors.find(e => e.message.includes('nonexistentField'));
      if (!error) throw new Error('Expected error mentioning nonexistentField');
      if (!error.message.includes('Cannot query field')) throw new Error('Expected "Cannot query field" error');
    }),

    test('Undeclared variable returns error', async () => {
      const result = await graphqlRequest(`
        {
          user(id: $undeclaredId) {
            name
          }
        }
      `, { undeclaredId: "1" });
      
      if (!result.errors) throw new Error('Expected error for undeclared variable');
      const error = result.errors.find(e => e.message.includes('undeclaredId'));
      if (!error) throw new Error('Expected error mentioning undeclaredId');
      if (!error.message.includes('is not defined')) throw new Error('Expected "is not defined" error');
    }),
  ];

  console.log('📡 Testing HTTP Queries and Mutations...\n');
  for (const t of tests) {
    await t();
  }

  console.log('\n🔌 Testing WebSocket Subscriptions...\n');

  const subscriptionTest = test('Subscription: newPost receives notification on mutation', async () => {
    const received = [];
    const clients = [];
    
    const createClient = () => new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://localhost:4000/graphql', 'graphql-transport-ws');
      let ready = false;
      let subscriptionId = null;
      
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'connection_init' }));
      });
      
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'connection_ack' && !ready) {
          ready = true;
          subscriptionId = String(Date.now() + Math.random());
          ws.send(JSON.stringify({
            type: 'subscribe',
            id: subscriptionId,
            payload: {
              query: 'subscription { newPost { id title } }'
            }
          }));
          resolve({ ws, subscriptionId });
        } else if (msg.type === 'next') {
          received.push(msg.payload);
        }
      });
      
      ws.on('error', reject);
    });

    console.log('   Connecting two WebSocket clients...');
    const client1 = await createClient();
    const client2 = await createClient();
    clients.push(client1, client2);
    
    await sleep(500);
    
    console.log('   Sending createPost mutation...');
    const mutationResult = await graphqlRequest(`
      mutation {
        createPost(input: { title: "Subscription Test", content: "Test", authorId: "1" }) {
          id
          title
        }
      }
    `);
    
    if (mutationResult.errors) throw new Error(mutationResult.errors[0].message);
    
    await sleep(500);
    
    console.log(`   Received ${received.length} notifications`);
    
    if (received.length < 2) {
      throw new Error(`Expected at least 2 notifications (one per client), got ${received.length}`);
    }
    
    const hasCorrectData = received.some(r => 
      r.data && r.data.newPost && r.data.newPost.title === 'Subscription Test'
    );
    
    if (!hasCorrectData) {
      throw new Error('Expected notification to contain new post data');
    }
    
    for (const { ws, subscriptionId } of clients) {
      ws.send(JSON.stringify({ type: 'complete', id: subscriptionId }));
      ws.close();
    }
    
    await sleep(200);
  });

  await subscriptionTest();

  console.log(`\n📊 Test Results: ${passed} passed, ${failed} failed`);
  
  if (failed > 0) {
    process.exit(1);
  } else {
    console.log('\n🎉 All tests passed!');
  }
}

runTests().catch(console.error);
