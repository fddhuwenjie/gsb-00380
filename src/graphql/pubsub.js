class PubSub {
  constructor() {
    this.subscriptions = new Map();
    this.subIdCounter = 1;
  }

  subscribe(eventName, callback) {
    const id = this.subIdCounter++;
    if (!this.subscriptions.has(eventName)) {
      this.subscriptions.set(eventName, new Map());
    }
    this.subscriptions.get(eventName).set(id, callback);
    
    return () => {
      this.unsubscribe(eventName, id);
    };
  }

  unsubscribe(eventName, id) {
    const eventSubs = this.subscriptions.get(eventName);
    if (eventSubs) {
      eventSubs.delete(id);
      if (eventSubs.size === 0) {
        this.subscriptions.delete(eventName);
      }
    }
  }

  publish(eventName, payload) {
    const eventSubs = this.subscriptions.get(eventName);
    if (eventSubs) {
      for (const callback of eventSubs.values()) {
        try {
          callback(payload);
        } catch (error) {
          console.error(`Error in subscription callback for ${eventName}:`, error);
        }
      }
    }
  }

  asyncIterator(eventName) {
    const pullQueue = [];
    const pushQueue = [];
    let listening = true;

    const pushValue = (value) => {
      if (pullQueue.length > 0) {
        pullQueue.shift()({ value, done: false });
      } else {
        pushQueue.push(value);
      }
    };

    const unsubscribe = this.subscribe(eventName, (payload) => {
      pushValue(payload);
    });

    const pullValue = () => {
      return new Promise((resolve) => {
        if (pushQueue.length > 0) {
          resolve({ value: pushQueue.shift(), done: false });
        } else {
          pullQueue.push(resolve);
        }
      });
    };

    return {
      next() {
        if (!listening) {
          return Promise.resolve({ done: true });
        }
        return pullValue();
      },
      return() {
        listening = false;
        unsubscribe();
        return Promise.resolve({ done: true });
      },
      throw(error) {
        listening = false;
        unsubscribe();
        return Promise.reject(error);
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }
}

const pubsub = new PubSub();
export default pubsub;
