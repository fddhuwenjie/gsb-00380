import { Kind } from './parser.js';
import {
  GraphQLNonNull,
  GraphQLList,
  GraphQLScalarType,
  GraphQLEnumType,
  GraphQLInputObjectType,
} from './schema.js';

class GraphQLError extends Error {
  constructor(message, path, extensions) {
    super(message);
    this.name = 'GraphQLError';
    this.path = path || [];
    this.extensions = extensions || {};
  }
}

function valueFromAST(ast, type, variables) {
  if (type instanceof GraphQLNonNull) {
    if (ast.kind === Kind.NullValue) {
      throw new GraphQLError(
        `Expected non-nullable type "${type}" not to be null`,
        [],
        { code: 'BAD_USER_INPUT' }
      );
    }
    return valueFromAST(ast, type.ofType, variables);
  }

  if (!ast || ast.kind === Kind.NullValue) {
    return null;
  }

  if (ast.kind === Kind.Variable) {
    const varName = ast.name.value;
    if (!variables || !(varName in variables)) {
      return null;
    }
    return variables[varName];
  }

  if (type instanceof GraphQLList) {
    const itemType = type.ofType;
    if (ast.kind === Kind.ListValue) {
      return ast.values.map((valueAst, index) => 
        valueFromAST(valueAst, itemType, variables)
      );
    }
    return [valueFromAST(ast, itemType, variables)];
  }

  if (type instanceof GraphQLInputObjectType) {
    if (ast.kind !== Kind.ObjectValue) {
      throw new GraphQLError(
        `Expected type "${type}", found ${ast.kind}`,
        [],
        { code: 'BAD_USER_INPUT' }
      );
    }

    const fields = type.getFields();
    const result = {};
    const astFields = {};
    
    for (const field of ast.fields) {
      astFields[field.name.value] = field.value;
    }

    for (const fieldName in fields) {
      const field = fields[fieldName];
      const fieldAst = astFields[fieldName];
      
      if (!fieldAst) {
        if (field.defaultValue) {
          result[fieldName] = valueFromAST(field.defaultValue, field.type, variables);
        } else if (field.type instanceof GraphQLNonNull) {
          throw new GraphQLError(
            `Field "${fieldName}" of required type "${field.type}" was not provided.`,
            [],
            { code: 'BAD_USER_INPUT' }
          );
        }
        continue;
      }

      result[fieldName] = valueFromAST(fieldAst, field.type, variables);
    }

    return result;
  }

  if (type instanceof GraphQLScalarType) {
    try {
      return type.parseLiteral(ast, variables);
    } catch (e) {
      throw new GraphQLError(
        `Expected type "${type}", found ${ast.kind}${ast.value ? ` "${ast.value}"` : ''}. ${e.message}`,
        [],
        { code: 'BAD_USER_INPUT' }
      );
    }
  }

  if (type instanceof GraphQLEnumType) {
    if (ast.kind === Kind.EnumValue) {
      const enumValue = type.getValues().find(v => v.name === ast.value);
      if (enumValue) {
        return enumValue.value;
      }
    }
    throw new GraphQLError(
      `Expected type "${type}", found ${ast.kind}${ast.value ? ` "${ast.value}"` : ''}`,
      [],
      { code: 'BAD_USER_INPUT' }
    );
  }

  if (!type) {
    if (ast.kind === Kind.BooleanValue) return ast.value;
    if (ast.kind === Kind.StringValue) return ast.value;
    if (ast.kind === Kind.IntValue) return parseInt(ast.value, 10);
    if (ast.kind === Kind.FloatValue) return parseFloat(ast.value);
    if (ast.kind === Kind.NullValue) return null;
    if (ast.kind === Kind.EnumValue) return ast.value;
  }

  return null;
}

function validateVariableValues(schema, operation, variableValues) {
  const errors = [];
  const variableDefinitions = operation.variableDefinitions || [];

  for (const varDef of variableDefinitions) {
    const varName = varDef.variable.name.value;
    const varType = astToType(varDef.type, schema);
    
    if (!varType) {
      errors.push(new GraphQLError(
        `Variable "$${varName}" has unknown type.`,
        [],
        { code: 'BAD_USER_INPUT' }
      ));
      continue;
    }

    if (!(varName in variableValues)) {
      if (varDef.defaultValue) {
        continue;
      }
      if (varType instanceof GraphQLNonNull) {
        errors.push(new GraphQLError(
          `Variable "$${varName}" of required type "${varType}" was not provided.`,
          [],
          { code: 'BAD_USER_INPUT' }
        ));
      }
      continue;
    }

    const value = variableValues[varName];
    const validationErrors = validateValue(value, varType, [`$${varName}`]);
    errors.push(...validationErrors);
  }

  return errors;
}

function validateValue(value, type, path = []) {
  const errors = [];

  if (type instanceof GraphQLNonNull) {
    if (value === null || value === undefined) {
      errors.push(new GraphQLError(
        `Expected non-nullable type "${type}" at ${path.join('.')} not to be null`,
        path,
        { code: 'BAD_USER_INPUT' }
      ));
      return errors;
    }
    return validateValue(value, type.ofType, path);
  }

  if (value === null || value === undefined) {
    return errors;
  }

  if (type instanceof GraphQLList) {
    const itemType = type.ofType;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateValue(value[i], itemType, [...path, i]));
      }
    } else {
      errors.push(...validateValue(value, itemType, path));
    }
    return errors;
  }

  if (type instanceof GraphQLInputObjectType) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(new GraphQLError(
        `Expected type "${type}" to be an object at ${path.join('.')}`,
        path,
        { code: 'BAD_USER_INPUT' }
      ));
      return errors;
    }

    const fields = type.getFields();
    for (const fieldName in fields) {
      const field = fields[fieldName];
      const fieldValue = value[fieldName];
      const fieldPath = [...path, fieldName];

      if (fieldValue === undefined) {
        if (field.defaultValue) {
          continue;
        }
        if (field.type instanceof GraphQLNonNull) {
          errors.push(new GraphQLError(
            `Field "${fieldName}" of required type "${field.type}" was not provided at ${path.join('.')}`,
            fieldPath,
            { code: 'BAD_USER_INPUT' }
          ));
        }
        continue;
      }

      errors.push(...validateValue(fieldValue, field.type, fieldPath));
    }

    return errors;
  }

  if (type instanceof GraphQLScalarType) {
    try {
      type.parseValue(value);
    } catch (e) {
      errors.push(new GraphQLError(
        `Expected type "${type}" at ${path.join('.')}. ${e.message}`,
        path,
        { code: 'BAD_USER_INPUT' }
      ));
    }
    return errors;
  }

  if (type instanceof GraphQLEnumType) {
    const valid = type.getValues().some(v => v.value === value || v.name === value);
    if (!valid) {
      errors.push(new GraphQLError(
        `Expected type "${type}" at ${path.join('.')}, found "${value}"`,
        path,
        { code: 'BAD_USER_INPUT' }
      ));
    }
    return errors;
  }

  return errors;
}

function astToType(astType, schema) {
  if (astType.kind === Kind.NonNullType) {
    return new GraphQLNonNull(astToType(astType.type, schema));
  }
  if (astType.kind === Kind.ListType) {
    return new GraphQLList(astToType(astType.type, schema));
  }
  const typeName = astType.name.value;
  return schema.getType(typeName);
}

function getVariableValues(schema, operation, inputs) {
  const variableValues = {};
  const variableDefinitions = operation.variableDefinitions || [];

  for (const varDef of variableDefinitions) {
    const varName = varDef.variable.name.value;
    const varType = astToType(varDef.type, schema);

    if (!(varName in inputs)) {
      if (varDef.defaultValue) {
        variableValues[varName] = valueFromAST(varDef.defaultValue, varType, {});
      }
      continue;
    }

    const value = inputs[varName];
    
    if (value === null && varType instanceof GraphQLNonNull) {
      throw new GraphQLError(
        `Variable "$${varName}" of required type "${varType}" was not provided.`,
        [],
        { code: 'BAD_USER_INPUT' }
      );
    }

    if (value === null) {
      variableValues[varName] = null;
      continue;
    }

    const errors = validateValue(value, varType, [`$${varName}`]);
    if (errors.length > 0) {
      throw errors[0];
    }

    variableValues[varName] = coerceValue(value, varType);
  }

  return variableValues;
}

function coerceValue(value, type) {
  if (type instanceof GraphQLNonNull) {
    return coerceValue(value, type.ofType);
  }
  if (value === null) return null;
  if (type instanceof GraphQLList) {
    const itemType = type.ofType;
    if (Array.isArray(value)) {
      return value.map(v => coerceValue(v, itemType));
    }
    return [coerceValue(value, itemType)];
  }
  if (type instanceof GraphQLInputObjectType) {
    const fields = type.getFields();
    const result = {};
    for (const fieldName in fields) {
      const field = fields[fieldName];
      if (fieldName in value) {
        result[fieldName] = coerceValue(value[fieldName], field.type);
      } else if (field.defaultValue) {
        result[fieldName] = valueFromAST(field.defaultValue, field.type, {});
      }
    }
    return result;
  }
  if (type instanceof GraphQLScalarType || type instanceof GraphQLEnumType) {
    return type.parseValue(value);
  }
  return value;
}

export {
  valueFromAST,
  validateVariableValues,
  validateValue,
  astToType,
  getVariableValues,
  coerceValue,
  GraphQLError,
};
