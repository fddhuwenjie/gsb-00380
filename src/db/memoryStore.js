class MemoryStore {
  constructor() {
    this.users = new Map();
    this.posts = new Map();
    this.userIdCounter = 1;
    this.postIdCounter = 1;
    this._initializeSampleData();
  }

  _initializeSampleData() {
    const user1 = this.createUser({ name: 'Alice', email: 'alice@example.com' });
    const user2 = this.createUser({ name: 'Bob', email: 'bob@example.com' });
    
    this.createPost({ title: 'First Post', content: 'Hello World!', authorId: user1.id });
    this.createPost({ title: 'Second Post', content: 'GraphQL is awesome!', authorId: user1.id });
    this.createPost({ title: 'Bob\'s Post', content: 'Hi there!', authorId: user2.id });
  }

  createUser({ name, email }) {
    const id = String(this.userIdCounter++);
    const user = { id, name, email };
    this.users.set(id, user);
    return user;
  }

  getUser(id) {
    return this.users.get(id) || null;
  }

  getUsers() {
    return Array.from(this.users.values());
  }

  updateUser(id, { name, email }) {
    const user = this.users.get(id);
    if (!user) return null;
    if (name !== undefined) user.name = name;
    if (email !== undefined) user.email = email;
    this.users.set(id, user);
    return user;
  }

  deleteUser(id) {
    const user = this.users.get(id);
    if (!user) return false;
    
    for (const [postId, post] of this.posts) {
      if (post.authorId === id) {
        this.posts.delete(postId);
      }
    }
    
    this.users.delete(id);
    return true;
  }

  createPost({ title, content, authorId }) {
    if (!this.users.has(authorId)) {
      throw new Error(`User with id ${authorId} does not exist`);
    }
    const id = String(this.postIdCounter++);
    const post = { id, title, content, authorId, createdAt: new Date().toISOString() };
    this.posts.set(id, post);
    return post;
  }

  getPost(id) {
    return this.posts.get(id) || null;
  }

  getPosts() {
    return Array.from(this.posts.values()).sort((a, b) => 
      new Date(b.createdAt) - new Date(a.createdAt)
    );
  }

  getPostsByAuthor(authorId) {
    return Array.from(this.posts.values())
      .filter(p => p.authorId === authorId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  updatePost(id, { title, content }) {
    const post = this.posts.get(id);
    if (!post) return null;
    if (title !== undefined) post.title = title;
    if (content !== undefined) post.content = content;
    this.posts.set(id, post);
    return post;
  }

  deletePost(id) {
    return this.posts.delete(id);
  }

  getUsersByIds(ids) {
    return ids.map(id => this.users.get(id) || null);
  }

  getPostsByIds(ids) {
    return ids.map(id => this.posts.get(id) || null);
  }

  getPostsByAuthorIds(authorIds) {
    const result = {};
    for (const authorId of authorIds) {
      result[authorId] = Array.from(this.posts.values())
        .filter(p => p.authorId === authorId)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return result;
  }

  createPersistedQueriesTable() {
    if (!this.persistedQueries) {
      this.persistedQueries = new Map();
    }
  }

  savePersistedQuery(hash, query) {
    if (!this.persistedQueries) {
      this.createPersistedQueriesTable();
    }
    this.persistedQueries.set(hash, query);
  }

  getPersistedQuery(hash) {
    if (!this.persistedQueries) {
      return null;
    }
    return this.persistedQueries.get(hash) || null;
  }
}

const store = new MemoryStore();
store.createPersistedQueriesTable();
export default store;
