import { parse } from '../graphql/parser.js';
import { subscribe } from '../graphql/index.js';
import { getVariableValues, validateVariableValues, GraphQLError } from '../graphql/values.js';

const GQL_COMPLETE = 'complete';
const GQL_CONNECTION_ACK = 'connection_ack';
const GQL_CONNECTION_ERROR = 'connection_error';
const GQL_DATA = 'next';
const GQL_ERROR = 'error';
const GQL_START = 'subscribe';
const GQL_STOP = 'complete';
const GQL_PING = 'ping';
const GQL_PONG = 'pong';

class SubscriptionServer {
  constructor(options) {
    this.schema = options.schema;
    this.rootValue = options.rootValue;
    this.context = options.context || (() => ({}));
    this.subscriptions = new Map();
    this.nextId = 1;
  }

  handleConnection(socket, request) {
    const connectionSubscriptions = new Map();
    let closed = false;

    socket.on('message', async (data) => {
      if (closed) return;

      try {
        const message = JSON.parse(data.toString());
        await this.handleMessage(socket, message, connectionSubscriptions, request);
      } catch (error) {
        this.sendError(socket, null, error.message);
      }
    });

    socket.on('close', () => {
      closed = true;
      for (const [id, iterator] of connectionSubscriptions) {
        if (iterator.return) {
          iterator.return().catch(() => {});
        }
      }
      connectionSubscriptions.clear();
    });

    socket.on('error', (error) => {
      console.error('WebSocket error:', error);
    });
  }

  async handleMessage(socket, message, connectionSubscriptions, request) {
    switch (message.type) {
      case 'connection_init':
        this.send(socket, { type: GQL_CONNECTION_ACK });
        break;

      case GQL_START: {
        const id = message.id;
        if (connectionSubscriptions.has(id)) {
          this.sendError(socket, id, `Subscription for id ${id} already exists`);
          return;
        }

        try {
          const contextValue = await this.context({ request, socket });
          const document = typeof message.payload.query === 'string'
            ? parse(message.payload.query)
            : message.payload.query;

          const iterator = await subscribe({
            schema: this.schema,
            document,
            rootValue: this.rootValue,
            contextValue,
            variableValues: message.payload.variables,
            operationName: message.payload.operationName,
          });

          if (iterator.errors) {
            this.send(socket, {
              type: GQL_ERROR,
              id,
              payload: iterator.errors.map(e => ({
                message: e.message,
                path: e.path,
                extensions: e.extensions,
              })),
            });
            return;
          }

          connectionSubscriptions.set(id, iterator);
          this.runSubscription(socket, id, iterator, connectionSubscriptions);
        } catch (error) {
          this.sendError(socket, id, error.message);
        }
        break;
      }

      case GQL_STOP: {
        const id = message.id;
        const iterator = connectionSubscriptions.get(id);
        if (iterator) {
          if (iterator.return) {
            iterator.return().catch(() => {});
          }
          connectionSubscriptions.delete(id);
        }
        break;
      }

      case GQL_PING:
        this.send(socket, { type: GQL_PONG });
        break;

      default:
        console.warn('Unknown message type:', message.type);
    }
  }

  async runSubscription(socket, id, iterator, connectionSubscriptions) {
    try {
      for await (const result of iterator) {
        if (!connectionSubscriptions.has(id)) {
          break;
        }
        this.send(socket, {
          type: GQL_DATA,
          id,
          payload: result,
        });
      }
      if (connectionSubscriptions.has(id)) {
        this.send(socket, { type: GQL_COMPLETE, id });
        connectionSubscriptions.delete(id);
      }
    } catch (error) {
      if (connectionSubscriptions.has(id)) {
        this.sendError(socket, id, error.message);
        connectionSubscriptions.delete(id);
      }
    }
  }

  send(socket, message) {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  sendError(socket, id, message) {
    this.send(socket, {
      type: GQL_ERROR,
      id,
      payload: [{ message }],
    });
  }
}

export default SubscriptionServer;
