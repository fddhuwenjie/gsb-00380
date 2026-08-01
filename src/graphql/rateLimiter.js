class SlidingWindowRateLimiter {
  constructor(options = {}) {
    this.windowMs = options.windowMs || 60000;
    this.maxRequests = options.maxRequests || 100;
    this.clients = new Map();
    this.cleanupInterval = setInterval(() => this.cleanup(), this.windowMs);
  }

  getClientKey(ip) {
    return ip;
  }

  tryAcquire(ip) {
    const key = this.getClientKey(ip);
    const now = Date.now();
    const windowStart = now - this.windowMs;

    let client = this.clients.get(key);
    if (!client) {
      client = { requests: [] };
      this.clients.set(key, client);
    }

    client.requests = client.requests.filter(time => time > windowStart);

    if (client.requests.length >= this.maxRequests) {
      const oldestRequest = client.requests[0];
      const retryAfter = Math.ceil((oldestRequest + this.windowMs - now) / 1000);
      return { allowed: false, retryAfter, remaining: 0 };
    }

    client.requests.push(now);
    const remaining = this.maxRequests - client.requests.length;
    return { allowed: true, retryAfter: 0, remaining };
  }

  getRemaining(ip) {
    const key = this.getClientKey(ip);
    const client = this.clients.get(key);
    if (!client) return this.maxRequests;
    const now = Date.now();
    const windowStart = now - this.windowMs;
    client.requests = client.requests.filter(time => time > windowStart);
    return this.maxRequests - client.requests.length;
  }

  cleanup() {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    for (const [key, client] of this.clients) {
      client.requests = client.requests.filter(time => time > windowStart);
      if (client.requests.length === 0) {
        this.clients.delete(key);
      }
    }
  }

  destroy() {
    clearInterval(this.cleanupInterval);
    this.clients.clear();
  }
}

const rateLimiter = new SlidingWindowRateLimiter({
  windowMs: 60000,
  maxRequests: 100,
});

export { SlidingWindowRateLimiter, rateLimiter };
export default rateLimiter;
