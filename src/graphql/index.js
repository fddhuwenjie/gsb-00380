import { parse, Kind } from './parser.js';
import { execute, collectFields, getArgumentValues } from './executor.js';
import { getVariableValues, validateVariableValues, GraphQLError } from './values.js';
import { GraphQLObjectType, GraphQLNonNull, GraphQLList } from './schema.js';

async function graphql(options) {
  const { schema, source, rootValue, contextValue, variableValues, operationName, metrics, loaders, directiveContext } = options;
  
  try {
    const document = parse(source);
    return execute({
      schema,
      document,
      rootValue,
      contextValue,
      variableValues: variableValues || {},
      operationName,
      metrics,
      loaders,
      directiveContext,
    });
  } catch (error) {
    return {
      errors: [{
        message: error.message,
        path: [],
        extensions: error.extensions || { code: 'SYNTAX_ERROR' },
      }],
      data: null,
    };
  }
}

async function subscribe(options) {
  const { schema, document, rootValue, contextValue, variableValues, operationName } = options;

  try {
    const errors = [];
    const parsedDocument = typeof document === 'string' ? parse(document) : document;
    
    let operation;
    const fragments = {};

    for (const def of parsedDocument.definitions) {
      if (def.kind === Kind.OperationDefinition) {
        if (!operationName) {
          if (operation) {
            return {
              errors: [new GraphQLError('Must provide operation name if query contains multiple operations.')],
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
      };
    }

    const declaredVariables = new Set();
    const variableDefinitions = operation.variableDefinitions || [];
    for (const varDef of variableDefinitions) {
      declaredVariables.add(varDef.variable.name.value);
    }

    function collectUsedVariables(node, variableNames = new Set()) {
      if (!node) return variableNames;
      if (node.kind === 'Variable') {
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

    const usedVariables = collectUsedVariables(parsedDocument);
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
      return { errors };
    }

    if (operation.operation !== 'subscription') {
      return {
        errors: [new GraphQLError('Operation is not a subscription.')],
      };
    }

    const rootType = schema.getSubscriptionType();
    if (!rootType) {
      return {
        errors: [new GraphQLError('Schema is not configured for subscriptions.')],
      };
    }

    let coercedVariableValues;
    try {
      coercedVariableValues = getVariableValues(schema, operation, variableValues || {});
    } catch (error) {
      return { errors: [error] };
    }

    const validationErrors = validateVariableValues(schema, operation, coercedVariableValues);
    if (validationErrors.length > 0) {
      return { errors: validationErrors };
    }

    const exeContext = {
      schema,
      fragments,
      rootValue,
      contextValue,
      variableValues: coercedVariableValues,
      errors: [],
    };

    const fields = {};
    collectFields(exeContext, rootType, operation.selectionSet, fields, {});

    const responseNames = Object.keys(fields);
    if (responseNames.length !== 1) {
      return {
        errors: [new GraphQLError('Subscription must have exactly one root field.')],
      };
    }

    const responseName = responseNames[0];
    const fieldNodes = fields[responseName];
    const fieldNode = fieldNodes[0];
    const fieldName = fieldNode.name.value;
    const fieldsObj = rootType.getFields();
    const fieldDef = fieldsObj[fieldName];

    if (!fieldDef) {
      return {
        errors: [new GraphQLError(`Field "${fieldName}" does not exist on type "${rootType.name}".`)],
      };
    }

    if (!fieldDef.subscribe) {
      return {
        errors: [new GraphQLError(`Field "${fieldName}" is not subscribable.`)],
      };
    }

    const info = {
      fieldName,
      fieldNodes,
      returnType: fieldDef.type,
      parentType: rootType,
      path: [responseName],
      schema,
      fragments,
      rootValue,
      operation,
      variableValues: coercedVariableValues,
    };

    const args = getFieldArgs(fieldDef, fieldNode, coercedVariableValues);
    const iterator = await fieldDef.subscribe(rootValue, args, contextValue, info);

    if (iterator.errors) {
      return iterator;
    }

    return {
      async next() {
        const result = await iterator.next();
        if (result.done) {
          return { done: true };
        }
        
        const resolvedValue = fieldDef.resolve 
          ? await fieldDef.resolve(result.value, args, contextValue, info)
          : result.value;

        const executionResult = await execute({
          schema,
          document: parsedDocument,
          rootValue: { [fieldName]: resolvedValue },
          contextValue,
          variableValues: coercedVariableValues,
          operationName,
        });

        return { value: executionResult, done: false };
      },
      async return() {
        if (iterator.return) {
          await iterator.return();
        }
        return { done: true };
      },
      async throw(error) {
        if (iterator.throw) {
          await iterator.throw(error);
        }
        return { done: true };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  } catch (error) {
    return {
      errors: [{
        message: error.message,
        path: [],
        extensions: error.extensions || { code: 'SUBSCRIPTION_ERROR' },
      }],
    };
  }
}

function getFieldArgs(fieldDef, fieldNode, variableValues) {
  return getArgumentValues(fieldDef.args || [], fieldNode.arguments || [], variableValues);
}

export { graphql, subscribe, GraphQLError };
