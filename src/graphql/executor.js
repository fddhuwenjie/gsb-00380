import { Kind } from './parser.js';
import {
  GraphQLNonNull,
  GraphQLList,
  GraphQLScalarType,
  GraphQLEnumType,
  GraphQLInterfaceType,
  GraphQLUnionType,
  GraphQLObjectType,
  GraphQLString,
  getTypeKind,
  TypeKind,
  __Schema,
  __Type,
} from './schema.js';
import { valueFromAST, getVariableValues, GraphQLError } from './values.js';
import { applyFieldDirectives, applyFieldDirectivesAfter } from './directives.js';

class ExecutionContext {
  constructor(options) {
    this.schema = options.schema;
    this.fragments = options.fragments;
    this.rootValue = options.rootValue;
    this.contextValue = options.contextValue;
    this.variableValues = options.variableValues;
    this.errors = [];
    this.metrics = options.metrics || null;
    this.directiveContext = options.directiveContext || null;
  }
}

function collectFields(exeContext, runtimeType, selectionSet, fields, visitedFragmentNames) {
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.Field) {
      const directives = selection.directives || [];
      if (!shouldIncludeNode(exeContext, directives)) {
        continue;
      }
      const responseName = selection.alias ? selection.alias.value : selection.name.value;
      if (!fields[responseName]) {
        fields[responseName] = [];
      }
      fields[responseName].push(selection);
    } else if (selection.kind === Kind.FragmentSpread) {
      const fragName = selection.name.value;
      if (visitedFragmentNames[fragName]) {
        continue;
      }
      visitedFragmentNames[fragName] = true;
      const fragment = exeContext.fragments[fragName];
      if (!fragment) continue;
      
      const directives = selection.directives || [];
      if (!shouldIncludeNode(exeContext, directives)) {
        continue;
      }
      
      if (!doesFragmentTypeApply(exeContext.schema, fragment.typeCondition, runtimeType)) {
        continue;
      }
      collectFields(exeContext, runtimeType, fragment.selectionSet, fields, visitedFragmentNames);
    } else if (selection.kind === Kind.InlineFragment) {
      const directives = selection.directives || [];
      if (!shouldIncludeNode(exeContext, directives)) {
        continue;
      }
      
      if (selection.typeCondition && 
          !doesFragmentTypeApply(exeContext.schema, selection.typeCondition, runtimeType)) {
        continue;
      }
      collectFields(exeContext, runtimeType, selection.selectionSet, fields, visitedFragmentNames);
    }
  }
}

function shouldIncludeNode(exeContext, directives) {
  for (const directive of directives) {
    const name = directive.name.value;
    if (name === 'skip') {
      const arg = directive.arguments.find(a => a.name.value === 'if');
      if (arg) {
        const value = valueFromAST(arg.value, undefined, exeContext.variableValues);
        if (value === true) return false;
      }
    }
    if (name === 'include') {
      const arg = directive.arguments.find(a => a.name.value === 'if');
      if (arg) {
        const value = valueFromAST(arg.value, undefined, exeContext.variableValues);
        if (value !== true) return false;
      }
    }
  }
  return true;
}

function doesFragmentTypeApply(schema, typeCondition, runtimeType) {
  if (!typeCondition) return true;
  const conditionalType = schema.getType(typeCondition.name.value);
  if (!conditionalType) return false;
  if (conditionalType === runtimeType) return true;
  if (conditionalType instanceof GraphQLInterfaceType) {
    const interfaces = runtimeType.getInterfaces ? runtimeType.getInterfaces() : [];
    return interfaces.includes(conditionalType);
  }
  if (conditionalType instanceof GraphQLUnionType) {
    return conditionalType.getTypes().includes(runtimeType);
  }
  return false;
}

function getArgumentValues(argDefs, argNodes, variableValues) {
  const values = {};
  const argNodeMap = {};
  
  for (const arg of argNodes || []) {
    argNodeMap[arg.name.value] = arg.value;
  }

  for (const argDef of argDefs) {
    const argNode = argNodeMap[argDef.name];
    if (!argNode) {
      if (argDef.defaultValue) {
        values[argDef.name] = valueFromAST(argDef.defaultValue, argDef.type, {});
      }
      continue;
    }
    values[argDef.name] = valueFromAST(argNode, argDef.type, variableValues);
  }

  return values;
}

async function executeField(exeContext, parentType, source, fieldNodes, path) {
  const fieldNode = fieldNodes[0];
  const fieldName = fieldNode.name.value;
  const fieldDef = getFieldDef(exeContext.schema, parentType, fieldName);

  if (!fieldDef) {
    exeContext.errors.push(new GraphQLError(
      `Cannot query field "${fieldName}" on type "${parentType.name}".`,
      path,
      { code: 'GRAPHQL_VALIDATION_FAILED' }
    ));
    return null;
  }

  const resolveFn = fieldDef.resolve || defaultResolveFn;
  const info = buildResolveInfo(exeContext, fieldDef, parentType, path);
  const args = getArgumentValues(fieldDef.args || [], fieldNode.arguments, exeContext.variableValues);

  try {
    await applyFieldDirectives(
      exeContext,
      fieldDef,
      fieldNode,
      source,
      args,
      exeContext.contextValue,
      info
    );

    let result = await resolveFn(source, args, exeContext.contextValue, info);

    result = await applyFieldDirectivesAfter(
      exeContext,
      fieldDef,
      fieldNode,
      result,
      source,
      args,
      exeContext.contextValue,
      info
    );

    return completeValueCatchingError(exeContext, fieldDef.type, fieldNodes, info, path, result);
  } catch (error) {
    const graphQLError = new GraphQLError(
      error.message || String(error),
      path,
      error.extensions || { code: 'INTERNAL_SERVER_ERROR' }
    );
    exeContext.errors.push(graphQLError);
    return null;
  }
}

async function completeValueCatchingError(exeContext, returnType, fieldNodes, info, path, result) {
  try {
    return await completeValue(exeContext, returnType, fieldNodes, info, path, result);
  } catch (error) {
    if (error instanceof GraphQLError) {
      exeContext.errors.push(error);
    } else {
      exeContext.errors.push(new GraphQLError(
        error.message || String(error),
        path,
        error.extensions || { code: 'INTERNAL_SERVER_ERROR' }
      ));
    }
    if (returnType instanceof GraphQLNonNull) {
      throw error;
    }
    return null;
  }
}

async function completeValue(exeContext, returnType, fieldNodes, info, path, result) {
  if (returnType instanceof GraphQLNonNull) {
    const completed = await completeValue(exeContext, returnType.ofType, fieldNodes, info, path, result);
    if (completed === null) {
      throw new GraphQLError(
        `Cannot return null for non-nullable field ${info.parentType.name}.${info.fieldName}`,
        path,
        { code: 'INTERNAL_SERVER_ERROR' }
      );
    }
    return completed;
  }

  if (result === null || result === undefined) {
    return null;
  }

  if (returnType instanceof GraphQLList) {
    const itemType = returnType.ofType;
    if (!Array.isArray(result)) {
      result = [result];
    }
    const completed = [];
    for (let i = 0; i < result.length; i++) {
      const itemPath = [...path, i];
      try {
        const completedItem = await completeValueCatchingError(
          exeContext, itemType, fieldNodes, info, itemPath, result[i]
        );
        completed.push(completedItem);
      } catch (error) {
        completed.push(null);
      }
    }
    return completed;
  }

  if (returnType instanceof GraphQLScalarType || returnType instanceof GraphQLEnumType) {
    return returnType.serialize(result);
  }

  let runtimeType = returnType;
  if (returnType instanceof GraphQLInterfaceType || returnType instanceof GraphQLUnionType) {
    runtimeType = await resolveAbstractType(returnType, result, exeContext.contextValue, info);
    if (!runtimeType) {
      throw new GraphQLError(
        `Runtime Object type "${result && result.__typename}" is not a possible type for "${returnType}".`,
        path,
        { code: 'INTERNAL_SERVER_ERROR' }
      );
    }
  }

  if (runtimeType instanceof GraphQLObjectType) {
    return executeSelectionSet(exeContext, runtimeType, result, fieldNodes, path);
  }

  return result;
}

async function resolveAbstractType(abstractType, value, context, info) {
  if (abstractType.resolveType) {
    const typeName = await abstractType.resolveType(value, context, info);
    if (typeName) {
      if (typeof typeName === 'string') {
        return info.schema.getType(typeName);
      }
      return typeName;
    }
  }
  if (value && typeof value === 'object' && value.__typename) {
    return info.schema.getType(value.__typename);
  }
  return null;
}

async function executeSelectionSet(exeContext, runtimeType, rootValue, fieldNodes, path) {
  const selectionSet = {
    kind: Kind.SelectionSet,
    selections: [],
  };
  for (const node of fieldNodes) {
    if (node.selectionSet) {
      selectionSet.selections.push(...node.selectionSet.selections);
    }
  }

  const fields = {};
  collectFields(exeContext, runtimeType, selectionSet, fields, {});

  const results = {};
  const promises = [];

  for (const responseName in fields) {
    const fieldPath = [...path, responseName];
    const fieldNodesForName = fields[responseName];
    const promise = executeField(exeContext, runtimeType, rootValue, fieldNodesForName, fieldPath)
      .then(result => {
        results[responseName] = result;
      });
    promises.push(promise);
  }

  await Promise.all(promises);
  return results;
}

function getFieldDef(schema, parentType, fieldName) {
  const stringType = schema.getType('String') || GraphQLString;
  
  if (fieldName === '__schema') {
    return {
      name: '__schema',
      type: new GraphQLNonNull(__Schema),
      args: [],
      resolve: () => schema,
    };
  }
  if (fieldName === '__type') {
    return {
      name: '__type',
      type: __Type,
      args: [{ name: 'name', type: new GraphQLNonNull(GraphQLString) }],
      resolve: (_, args) => schema.getType(args.name),
    };
  }
  if (fieldName === '__typename') {
    return {
      name: '__typename',
      type: new GraphQLNonNull(GraphQLString),
      resolve: (_, __, ___, info) => info.parentType.name,
    };
  }

  const fields = parentType.getFields();
  return fields[fieldName] || null;
}

function defaultResolveFn(source, args, context, info) {
  if (source == null) return null;
  const fieldName = info.fieldName;
  if (typeof source === 'object') {
    const value = source[fieldName];
    if (typeof value === 'function') {
      return value(args, context, info);
    }
    return value;
  }
  return null;
}

function buildResolveInfo(exeContext, fieldDef, parentType, path) {
  return {
    fieldName: fieldDef.name,
    fieldNodes: [],
    returnType: fieldDef.type,
    parentType,
    path,
    schema: exeContext.schema,
    fragments: exeContext.fragments,
    rootValue: exeContext.rootValue,
    operation: null,
    variableValues: exeContext.variableValues,
  };
}

function collectUsedVariables(node, variableNames = new Set()) {
  if (!node) return variableNames;

  if (node.kind === Kind.Variable) {
    variableNames.add(node.name.value);
  }

  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'object' && item !== null) {
          collectUsedVariables(item, variableNames);
        }
      }
    } else if (typeof value === 'object' && value !== null) {
      collectUsedVariables(value, variableNames);
    }
  }

  return variableNames;
}

async function execute({ schema, document, rootValue, contextValue, variableValues, operationName, metrics, directiveContext }) {
  const errors = [];
  
  let operation;
  const fragments = {};

  for (const def of document.definitions) {
    if (def.kind === Kind.OperationDefinition) {
      if (!operationName) {
        if (operation) {
          return {
            errors: [new GraphQLError('Must provide operation name if query contains multiple operations.')],
            data: null,
          };
        }
        operation = def;
      } else if (def.name && def.name.value === operationName) {
        operation = def;
      }
    } else if (def.kind === Kind.FragmentDefinition) {
      fragments[def.name.value] = def;
    }
  }

  if (!operation) {
    return {
      errors: [new GraphQLError(operationName ? `Unknown operation "${operationName}".` : 'No operation found.')],
      data: null,
    };
  }

  const declaredVariables = new Set();
  const variableDefinitions = operation.variableDefinitions || [];
  for (const varDef of variableDefinitions) {
    declaredVariables.add(varDef.variable.name.value);
  }

  const usedVariables = collectUsedVariables(document);
  for (const varName of usedVariables) {
    if (!declaredVariables.has(varName)) {
      errors.push(new GraphQLError(
        `Variable "$${varName}" is not defined by operation "${operation.name ? operation.name.value : 'anonymous'}".`,
        [],
        { code: 'GRAPHQL_VALIDATION_FAILED' }
      ));
    }
  }

  if (errors.length > 0) {
    return {
      errors: errors.map(e => ({
        message: e.message,
        path: e.path,
        extensions: e.extensions,
      })),
      data: null
    };
  }

  const exeContext = new ExecutionContext({
    schema,
    fragments,
    rootValue,
    contextValue,
    variableValues,
    metrics,
    directiveContext,
  });

  let rootType;
  if (operation.operation === 'query') {
    rootType = schema.getQueryType();
  } else if (operation.operation === 'mutation') {
    rootType = schema.getMutationType();
  } else if (operation.operation === 'subscription') {
    rootType = schema.getSubscriptionType();
  }

  if (!rootType) {
    return {
      errors: [new GraphQLError(`Schema is not configured for ${operation.operation}s.`)],
      data: null,
    };
  }

  let data;
  try {
    data = await executeSelectionSet(
      exeContext,
      rootType,
      rootValue,
      [operation],
      []
    );
  } catch (error) {
    if (error instanceof GraphQLError) {
      exeContext.errors.unshift(error);
    } else {
      exeContext.errors.unshift(new GraphQLError(error.message || String(error), [], error.extensions));
    }
    data = null;
  }

  const result = {};
  if (exeContext.errors.length > 0) {
    result.errors = exeContext.errors.map(e => ({
      message: e.message,
      path: e.path,
      extensions: e.extensions,
    }));
  }
  result.data = data;

  if (exeContext.metrics) {
    result.extensions = result.extensions || {};
    result.extensions.metrics = {
      batched_calls: exeContext.metrics.batched_calls,
      saved_queries: exeContext.metrics.saved_queries,
    };
  }

  return result;
}

export {
  execute,
  executeField,
  executeSelectionSet,
  collectFields,
  getArgumentValues,
  getFieldDef,
  ExecutionContext,
};
