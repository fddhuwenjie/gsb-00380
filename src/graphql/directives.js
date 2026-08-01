import { valueFromAST } from './values.js';

let GraphQLString, GraphQLNonNull, GraphQLInt, GraphQLBoolean;

function setTypeRefs(refs) {
  GraphQLString = refs.GraphQLString;
  GraphQLNonNull = refs.GraphQLNonNull;
  GraphQLInt = refs.GraphQLInt;
  GraphQLBoolean = refs.GraphQLBoolean;
}

class DirectiveRegistry {
  constructor() {
    this._directives = new Map();
    this._hooks = new Map();
    this._initialized = false;
  }

  registerDirective(directiveDef, hooks = {}) {
    this._directives.set(directiveDef.name, directiveDef);
    if (hooks.before || hooks.after) {
      this._hooks.set(directiveDef.name, hooks);
    }
  }

  getDirective(name) {
    if (!this._initialized) this._ensureInitialized();
    return this._directives.get(name) || null;
  }

  getHooks(name) {
    if (!this._initialized) this._ensureInitialized();
    return this._hooks.get(name) || null;
  }

  getAllDirectives() {
    if (!this._initialized) this._ensureInitialized();
    return Array.from(this._directives.values());
  }

  hasHook(name) {
    if (!this._initialized) this._ensureInitialized();
    return this._hooks.has(name);
  }

  _ensureInitialized() {
    if (this._initialized) return;
    if (!GraphQLString) {
      throw new Error('DirectiveRegistry not initialized. Call initDirectives() first.');
    }
    initializeBuiltInDirectives(this);
    initializeCustomDirectives(this);
    this._initialized = true;
  }
}

const directiveRegistry = new DirectiveRegistry();

function initializeBuiltInDirectives(registry) {
  const builtInDirectives = [
    {
      name: 'skip',
      description: 'Directs the executor to skip this field or fragment when the `if` argument is true.',
      locations: ['FIELD', 'FRAGMENT_SPREAD', 'INLINE_FRAGMENT'],
      args: [
        { name: 'if', type: new GraphQLNonNull(GraphQLBoolean), defaultValue: null }
      ]
    },
    {
      name: 'include',
      description: 'Directs the executor to include this field or fragment only when the `if` argument is true.',
      locations: ['FIELD', 'FRAGMENT_SPREAD', 'INLINE_FRAGMENT'],
      args: [
        { name: 'if', type: new GraphQLNonNull(GraphQLBoolean), defaultValue: null }
      ]
    },
    {
      name: 'deprecated',
      description: 'Marks an element of a GraphQL schema as no longer supported.',
      locations: ['FIELD_DEFINITION', 'ARGUMENT_DEFINITION', 'INPUT_FIELD_DEFINITION', 'ENUM_VALUE'],
      args: [
        { name: 'reason', type: GraphQLString, defaultValue: { kind: 'StringValue', value: 'No longer supported' } }
      ]
    },
  ];

  for (const dir of builtInDirectives) {
    registry.registerDirective(dir);
  }

  return builtInDirectives;
}

let builtInDirectives = null;

function getBuiltInDirectives() {
  if (!builtInDirectives) {
    if (!GraphQLString) {
      throw new Error('Directive system not initialized. Call initDirectives() first.');
    }
    builtInDirectives = initializeBuiltInDirectives(new DirectiveRegistry());
  }
  return builtInDirectives;
}

function getDirectiveArgs(directiveNode, directiveDef, variableValues) {
  const args = {};
  const argNodeMap = {};
  
  for (const arg of directiveNode.arguments || []) {
    argNodeMap[arg.name.value] = arg.value;
  }

  for (const argDef of directiveDef.args || []) {
    const argNode = argNodeMap[argDef.name];
    if (!argNode) {
      if (argDef.defaultValue !== null && argDef.defaultValue !== undefined) {
        args[argDef.name] = valueFromAST(argDef.defaultValue, argDef.type, {});
      }
      continue;
    }
    args[argDef.name] = valueFromAST(argNode, argDef.type, variableValues);
  }

  return args;
}

async function applyFieldDirectives(exeContext, fieldDef, fieldNode, source, args, context, info) {
  const fieldDirectives = fieldDef.directives || [];
  const queryDirectives = fieldNode.directives || [];
  const variableValues = exeContext.variableValues;
  const registry = exeContext.directiveContext?.registry || directiveRegistry;
  const cacheControl = exeContext.directiveContext?.cacheControl || { maxAge: null };

  for (const directiveNode of queryDirectives) {
    const directiveName = directiveNode.name.value;
    const directiveDef = registry.getDirective(directiveName);
    if (!directiveDef) continue;

    const directiveArgs = getDirectiveArgs(directiveNode, directiveDef, variableValues);
    const hooks = registry.getHooks(directiveName);

    if (hooks?.before) {
      await hooks.before({
        directiveArgs,
        source,
        args,
        context,
        info,
        fieldDef,
        fieldNode,
      });
    }

    if (directiveName === 'cacheControl') {
      if (directiveArgs.maxAge !== undefined) {
        cacheControl.maxAge = Math.max(cacheControl.maxAge || 0, directiveArgs.maxAge);
      }
    }
  }

  for (const directiveNode of fieldDirectives) {
    const directiveName = directiveNode.name.value;
    const directiveDef = registry.getDirective(directiveName);
    if (!directiveDef) continue;

    const directiveArgs = getDirectiveArgs(directiveNode, directiveDef, variableValues);
    const hooks = registry.getHooks(directiveName);

    if (hooks?.before) {
      await hooks.before({
        directiveArgs,
        source,
        args,
        context,
        info,
        fieldDef,
        fieldNode,
      });
    }

    if (directiveName === 'cacheControl') {
      if (directiveArgs.maxAge !== undefined) {
        cacheControl.maxAge = Math.max(cacheControl.maxAge || 0, directiveArgs.maxAge);
      }
    }
  }

  return { cacheControl };
}

async function applyFieldDirectivesAfter(exeContext, fieldDef, fieldNode, result, source, args, context, info) {
  const fieldDirectives = fieldDef.directives || [];
  const queryDirectives = fieldNode.directives || [];
  const variableValues = exeContext.variableValues;
  const registry = exeContext.directiveContext?.registry || directiveRegistry;

  for (const directiveNode of queryDirectives) {
    const directiveName = directiveNode.name.value;
    const directiveDef = registry.getDirective(directiveName);
    if (!directiveDef) continue;

    const directiveArgs = getDirectiveArgs(directiveNode, directiveDef, variableValues);
    const hooks = registry.getHooks(directiveName);

    if (hooks?.after) {
      result = await hooks.after({
        directiveArgs,
        result,
        source,
        args,
        context,
        info,
        fieldDef,
        fieldNode,
      });
    }
  }

  for (const directiveNode of fieldDirectives) {
    const directiveName = directiveNode.name.value;
    const directiveDef = registry.getDirective(directiveName);
    if (!directiveDef) continue;

    const directiveArgs = getDirectiveArgs(directiveNode, directiveDef, variableValues);
    const hooks = registry.getHooks(directiveName);

    if (hooks?.after) {
      result = await hooks.after({
        directiveArgs,
        result,
        source,
        args,
        context,
        info,
        fieldDef,
        fieldNode,
      });
    }
  }

  return result;
}

let authDirective = null;
let cacheControlDirective = null;
let costDirective = null;

const authHooks = {
  before: ({ directiveArgs, context }) => {
    const requiredRole = directiveArgs.role;
    const user = context.user;
    
    if (!user) {
      throw new Error('Unauthorized: Authentication required');
    }
    
    if (user.role !== requiredRole) {
      throw new Error(`Forbidden: Requires role "${requiredRole}"`);
    }
  }
};

function initializeCustomDirectives(registry) {
  authDirective = {
    name: 'auth',
    description: 'Requires the user to have a specific role to access this field.',
    locations: ['FIELD_DEFINITION'],
    args: [
      { name: 'role', type: new GraphQLNonNull(GraphQLString), defaultValue: null }
    ]
  };

  cacheControlDirective = {
    name: 'cacheControl',
    description: 'Controls caching behavior for this field.',
    locations: ['FIELD_DEFINITION', 'FIELD'],
    args: [
      { name: 'maxAge', type: GraphQLInt, defaultValue: null }
    ]
  };

  costDirective = {
    name: 'cost',
    description: 'Defines the complexity cost for this field.',
    locations: ['FIELD_DEFINITION'],
    args: [
      { name: 'complexity', type: new GraphQLNonNull(GraphQLInt), defaultValue: null }
    ]
  };

  registry.registerDirective(authDirective, authHooks);
  registry.registerDirective(cacheControlDirective);
  registry.registerDirective(costDirective);
}

function initDirectives(typeRefs) {
  setTypeRefs(typeRefs);
  directiveRegistry._ensureInitialized();
}

export {
  DirectiveRegistry,
  directiveRegistry,
  getDirectiveArgs,
  applyFieldDirectives,
  applyFieldDirectivesAfter,
  initDirectives,
  setTypeRefs,
  getBuiltInDirectives,
  authHooks,
};
