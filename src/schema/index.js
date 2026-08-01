import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLInputObjectType,
  GraphQLNonNull,
  GraphQLList,
  GraphQLString,
  GraphQLInt,
  GraphQLID,
  GraphQLBoolean,
} from '../graphql/schema.js';
import store from '../db/memoryStore.js';
import pubsub from '../graphql/pubsub.js';

const POST_CREATED = 'POST_CREATED';
const POST_UPDATED = 'POST_UPDATED';
const POST_DELETED = 'POST_DELETED';
const USER_CREATED = 'USER_CREATED';
const USER_UPDATED = 'USER_UPDATED';
const USER_DELETED = 'USER_DELETED';

const UserType = new GraphQLObjectType({
  name: 'User',
  description: 'A user of the system',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLID),
      description: 'The unique identifier of the user',
    },
    name: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'The name of the user',
    },
    email: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'The email address of the user',
      directives: [
        { kind: 'Directive', name: { kind: 'Name', value: 'deprecated' }, arguments: [{ name: { kind: 'Name', value: 'reason' }, value: { kind: 'StringValue', value: 'Use username instead' } }] }
      ],
      deprecationReason: 'Use username instead',
    },
    posts: {
      type: new GraphQLList(new GraphQLNonNull(PostType)),
      description: 'The posts written by this user',
      directives: [
        { kind: 'Directive', name: { kind: 'Name', value: 'cost' }, arguments: [{ name: { kind: 'Name', value: 'complexity' }, value: { kind: 'IntValue', value: '5' } }] }
      ],
      resolve: (user, _args, context) => {
        if (context.loaders && context.loaders.postsByAuthor) {
          return context.loaders.postsByAuthor.load(user.id);
        }
        return store.getPostsByAuthor(user.id);
      },
    },
  }),
});

const PostType = new GraphQLObjectType({
  name: 'Post',
  description: 'A blog post',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLID),
      description: 'The unique identifier of the post',
    },
    title: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'The title of the post',
      directives: [
        { kind: 'Directive', name: { kind: 'Name', value: 'cacheControl' }, arguments: [{ name: { kind: 'Name', value: 'maxAge' }, value: { kind: 'IntValue', value: '3600' } }] }
      ],
    },
    content: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'The content of the post',
    },
    authorId: {
      type: new GraphQLNonNull(GraphQLID),
      description: 'The ID of the post author',
    },
    author: {
      type: UserType,
      description: 'The author of the post',
      directives: [
        { kind: 'Directive', name: { kind: 'Name', value: 'auth' }, arguments: [{ name: { kind: 'Name', value: 'role' }, value: { kind: 'StringValue', value: 'admin' } }] }
      ],
      resolve: (post, _args, context) => {
        if (context.loaders && context.loaders.user) {
          return context.loaders.user.load(post.authorId);
        }
        return store.getUser(post.authorId);
      },
    },
    createdAt: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'The timestamp when the post was created',
    },
  }),
});

const CreateUserInput = new GraphQLInputObjectType({
  name: 'CreateUserInput',
  fields: () => ({
    name: { type: new GraphQLNonNull(GraphQLString) },
    email: { type: new GraphQLNonNull(GraphQLString) },
  }),
});

const UpdateUserInput = new GraphQLInputObjectType({
  name: 'UpdateUserInput',
  fields: () => ({
    name: { type: GraphQLString },
    email: { type: GraphQLString },
  }),
});

const CreatePostInput = new GraphQLInputObjectType({
  name: 'CreatePostInput',
  fields: () => ({
    title: { type: new GraphQLNonNull(GraphQLString) },
    content: { type: new GraphQLNonNull(GraphQLString) },
    authorId: { type: new GraphQLNonNull(GraphQLID) },
  }),
});

const UpdatePostInput = new GraphQLInputObjectType({
  name: 'UpdatePostInput',
  fields: () => ({
    title: { type: GraphQLString },
    content: { type: GraphQLString },
  }),
});

const QueryType = new GraphQLObjectType({
  name: 'Query',
  description: 'The root query type',
  fields: () => ({
    user: {
      type: UserType,
      description: 'Get a user by ID',
      args: [
        { name: 'id', type: new GraphQLNonNull(GraphQLID) },
      ],
      resolve: (_, args) => store.getUser(args.id),
    },
    users: {
      type: new GraphQLList(new GraphQLNonNull(UserType)),
      description: 'Get all users',
      resolve: () => store.getUsers(),
    },
    post: {
      type: PostType,
      description: 'Get a post by ID',
      args: [
        { name: 'id', type: new GraphQLNonNull(GraphQLID) },
      ],
      resolve: (_, args) => store.getPost(args.id),
    },
    posts: {
      type: new GraphQLList(new GraphQLNonNull(PostType)),
      description: 'Get all posts, newest first',
      resolve: () => store.getPosts(),
    },
  }),
});

const MutationType = new GraphQLObjectType({
  name: 'Mutation',
  description: 'The root mutation type',
  fields: () => ({
    createUser: {
      type: new GraphQLNonNull(UserType),
      description: 'Create a new user',
      args: [
        { name: 'input', type: new GraphQLNonNull(CreateUserInput) },
      ],
      resolve: (_, args) => {
        const user = store.createUser(args.input);
        pubsub.publish(USER_CREATED, { userCreated: user });
        return user;
      },
    },
    updateUser: {
      type: UserType,
      description: 'Update an existing user',
      args: [
        { name: 'id', type: new GraphQLNonNull(GraphQLID) },
        { name: 'input', type: new GraphQLNonNull(UpdateUserInput) },
      ],
      resolve: (_, args) => {
        const user = store.updateUser(args.id, args.input);
        if (user) {
          pubsub.publish(USER_UPDATED, { userUpdated: user });
        }
        return user;
      },
    },
    deleteUser: {
      type: GraphQLBoolean,
      description: 'Delete a user',
      args: [
        { name: 'id', type: new GraphQLNonNull(GraphQLID) },
      ],
      resolve: (_, args) => {
        const success = store.deleteUser(args.id);
        if (success) {
          pubsub.publish(USER_DELETED, { userId: args.id });
        }
        return success;
      },
    },
    createPost: {
      type: new GraphQLNonNull(PostType),
      description: 'Create a new post',
      args: [
        { name: 'input', type: new GraphQLNonNull(CreatePostInput) },
      ],
      resolve: (_, args) => {
        const post = store.createPost(args.input);
        pubsub.publish(POST_CREATED, { newPost: post });
        return post;
      },
    },
    updatePost: {
      type: PostType,
      description: 'Update an existing post',
      args: [
        { name: 'id', type: new GraphQLNonNull(GraphQLID) },
        { name: 'input', type: new GraphQLNonNull(UpdatePostInput) },
      ],
      resolve: (_, args) => {
        const post = store.updatePost(args.id, args.input);
        if (post) {
          pubsub.publish(POST_UPDATED, { postUpdated: post });
        }
        return post;
      },
    },
    deletePost: {
      type: GraphQLBoolean,
      description: 'Delete a post',
      args: [
        { name: 'id', type: new GraphQLNonNull(GraphQLID) },
      ],
      resolve: (_, args) => {
        const success = store.deletePost(args.id);
        if (success) {
          pubsub.publish(POST_DELETED, { postId: args.id });
        }
        return success;
      },
    },
  }),
});

const SubscriptionType = new GraphQLObjectType({
  name: 'Subscription',
  description: 'The root subscription type',
  fields: () => ({
    newPost: {
      type: PostType,
      description: 'Subscribe to new posts',
      args: [],
      subscribe: () => pubsub.asyncIterator(POST_CREATED),
      resolve: (payload) => payload.newPost,
    },
    postUpdated: {
      type: PostType,
      description: 'Subscribe to post updates',
      subscribe: () => pubsub.asyncIterator(POST_UPDATED),
      resolve: (payload) => payload.postUpdated,
    },
    postDeleted: {
      type: GraphQLID,
      description: 'Subscribe to post deletions',
      subscribe: () => pubsub.asyncIterator(POST_DELETED),
      resolve: (payload) => payload.postId,
    },
    userCreated: {
      type: UserType,
      description: 'Subscribe to new users',
      subscribe: () => pubsub.asyncIterator(USER_CREATED),
      resolve: (payload) => payload.userCreated,
    },
    userUpdated: {
      type: UserType,
      description: 'Subscribe to user updates',
      subscribe: () => pubsub.asyncIterator(USER_UPDATED),
      resolve: (payload) => payload.userUpdated,
    },
    userDeleted: {
      type: GraphQLID,
      description: 'Subscribe to user deletions',
      subscribe: () => pubsub.asyncIterator(USER_DELETED),
      resolve: (payload) => payload.userId,
    },
  }),
});

const schema = new GraphQLSchema({
  query: QueryType,
  mutation: MutationType,
  subscription: SubscriptionType,
  types: [UserType, PostType, CreateUserInput, UpdateUserInput, CreatePostInput, UpdatePostInput],
});

export default schema;
