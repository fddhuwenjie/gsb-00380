import { Kind } from './parser.js';
import { GraphQLList, GraphQLNonNull } from './schema.js';
import { valueFromAST } from './values.js';
import { directiveRegistry } from './directives.js';

class ComplexityAnalysisError extends Error {
  constructor(message, code = 'QUERY_COMPLEXITY_TOO_HIGH') {
    super(message);
    this.name = 'ComplexityAnalysisError';
    this.extensions = { code };
  }
}

class DepthAnalysisError extends Error {
  constructor(message, code = 'QUERY_DEPTH_TOO_HIGH') {
    super(message);
    this.name = 'DepthAnalysisError';
    this.extensions = { code };
  }
}

function getFieldCost(fieldDef, args, variableValues) {
  const directives = fieldDef.directives || [];
  let complexity = 1;

  for (const directive of directives) {
    if (directive.name && directive.name.value === 'cost') {
      const complexityArg = directive.arguments?.find(a => a.name.value === 'complexity');
      if (complexityArg) {
        const value = valueFromAST(complexityArg.value, undefined, variableValues);
        if (typeof value === 'number') {
          complexity = value;
        }
      }
    }
  }

  let multiplier = 1;
  if (fieldDef.type) {
    let type = fieldDef.type;
    while (type instanceof GraphQLNonNull || type instanceof GraphQLList) {
      if (type instanceof GraphQLList) {
        const firstArg = args.find(a => a.name.value === 'first');
        const lastArg = args.find(a => a.name.value === 'last');
        
        let limit = 10;
        if (firstArg) {
          const val = valueFromAST(firstArg.value, undefined, variableValues);
          if (typeof val === 'number') limit = val;
        } else if (lastArg) {
          const val = valueFromAST(lastArg.value, undefined, variableValues);
          if (typeof val === 'number') limit = val;
        }
        multiplier = limit;
        break;
      }
      type = type.ofType;
    }
  }

  return complexity * multiplier;
}

function analyzeComplexity(document, schema, variableValues = {}, maxComplexity = 1000) {
  let totalComplexity = 0;
  const complexityBreakdown = [];

  for (const def of document.definitions) {
    if (def.kind === Kind.OperationDefinition) {
      let rootType;
      if (def.operation === 'query') {
        rootType = schema.getQueryType();
      } else if (def.operation === 'mutation') {
        rootType = schema.getMutationType();
      } else if (def.operation === 'subscription') {
        rootType = schema.getSubscriptionType();
      }

      if (rootType && def.selectionSet) {
        const result = calculateSelectionSetComplexity(
          def.selectionSet,
          rootType,
          schema,
          variableValues,
          [],
          []
        );
        totalComplexity += result.complexity;
        complexityBreakdown.push(...result.breakdown);
      }
    }
  }

  if (totalComplexity > maxComplexity) {
    throw new ComplexityAnalysisError(
      `Query complexity of ${totalComplexity} exceeds maximum allowed complexity of ${maxComplexity}`
    );
  }

  return { totalComplexity, complexityBreakdown };
}

function calculateSelectionSetComplexity(selectionSet, parentType, schema, variableValues, path, fragments) {
  let complexity = 0;
  const breakdown = [];

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.Field) {
      const fieldName = selection.name.value;
      const responseName = selection.alias ? selection.alias.value : fieldName;
      const currentPath = [...path, responseName];

      if (fieldName.startsWith('__')) {
        continue;
      }

      const fields = parentType.getFields ? parentType.getFields() : {};
      const fieldDef = fields[fieldName];

      if (fieldDef) {
        const fieldArgs = selection.arguments || [];
        const fieldCost = getFieldCost(fieldDef, fieldArgs, variableValues);
        complexity += fieldCost;
        breakdown.push({
          path: currentPath.join('.'),
          field: fieldName,
          cost: fieldCost,
        });

        if (selection.selectionSet) {
          let returnType = fieldDef.type;
          while (returnType instanceof GraphQLNonNull || returnType instanceof GraphQLList) {
            returnType = returnType.ofType;
          }

          if (returnType && returnType.getFields) {
            const subResult = calculateSelectionSetComplexity(
              selection.selectionSet,
              returnType,
              schema,
              variableValues,
              currentPath,
              fragments
            );
            complexity += subResult.complexity;
            breakdown.push(...subResult.breakdown);
          }
        }
      }
    } else if (selection.kind === Kind.FragmentSpread) {
      const fragName = selection.name.value;
      const fragment = fragments[fragName];
      if (fragment && fragment.selectionSet) {
        const subResult = calculateSelectionSetComplexity(
          fragment.selectionSet,
          parentType,
          schema,
          variableValues,
          path,
          fragments
        );
        complexity += subResult.complexity;
        breakdown.push(...subResult.breakdown);
      }
    } else if (selection.kind === Kind.InlineFragment && selection.selectionSet) {
      const subResult = calculateSelectionSetComplexity(
        selection.selectionSet,
        parentType,
        schema,
        variableValues,
        path,
        fragments
      );
      complexity += subResult.complexity;
      breakdown.push(...subResult.breakdown);
    }
  }

  return { complexity, breakdown };
}

function analyzeDepth(document, schema, maxDepth = 10) {
  let maxDepthFound = 0;

  for (const def of document.definitions) {
    if (def.kind === Kind.OperationDefinition) {
      let rootType;
      if (def.operation === 'query') {
        rootType = schema.getQueryType();
      } else if (def.operation === 'mutation') {
        rootType = schema.getMutationType();
      } else if (def.operation === 'subscription') {
        rootType = schema.getSubscriptionType();
      }

      if (rootType && def.selectionSet) {
        const depth = calculateSelectionSetDepth(
          def.selectionSet,
          rootType,
          schema,
          0,
          {}
        );
        if (depth > maxDepthFound) {
          maxDepthFound = depth;
        }
      }
    }
  }

  if (maxDepthFound > maxDepth) {
    throw new DepthAnalysisError(
      `Query depth of ${maxDepthFound} exceeds maximum allowed depth of ${maxDepth}`
    );
  }

  return { depth: maxDepthFound };
}

function calculateSelectionSetDepth(selectionSet, parentType, schema, currentDepth, visitedFragments) {
  let maxDepth = currentDepth;

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.Field) {
      const fieldName = selection.name.value;

      if (fieldName.startsWith('__')) {
        continue;
      }

      if (selection.selectionSet) {
        const fields = parentType.getFields ? parentType.getFields() : {};
        const fieldDef = fields[fieldName];

        if (fieldDef) {
          let returnType = fieldDef.type;
          while (returnType instanceof GraphQLNonNull || returnType instanceof GraphQLList) {
            returnType = returnType.ofType;
          }

          if (returnType && returnType.getFields) {
            const subDepth = calculateSelectionSetDepth(
              selection.selectionSet,
              returnType,
              schema,
              currentDepth + 1,
              visitedFragments
            );
            if (subDepth > maxDepth) {
              maxDepth = subDepth;
            }
          }
        }
      }
    } else if (selection.kind === Kind.FragmentSpread) {
      const fragName = selection.name.value;
      if (!visitedFragments[fragName]) {
        visitedFragments[fragName] = true;
        const fragments = schema._fragments || {};
        const fragment = fragments[fragName];
        if (fragment && fragment.selectionSet) {
          const subDepth = calculateSelectionSetDepth(
            fragment.selectionSet,
            parentType,
            schema,
            currentDepth,
            visitedFragments
          );
          if (subDepth > maxDepth) {
            maxDepth = subDepth;
          }
        }
      }
    } else if (selection.kind === Kind.InlineFragment && selection.selectionSet) {
      const subDepth = calculateSelectionSetDepth(
        selection.selectionSet,
        parentType,
        schema,
        currentDepth,
        visitedFragments
      );
      if (subDepth > maxDepth) {
        maxDepth = subDepth;
      }
    }
  }

  return maxDepth;
}

export {
  analyzeComplexity,
  analyzeDepth,
  ComplexityAnalysisError,
  DepthAnalysisError,
  getFieldCost,
};
