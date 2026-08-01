import http from 'http';
import https from 'https';
import { parse } from './parser.js';
import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
  GraphQLID,
  GraphQLList,
  GraphQLNonNull,
  GraphQLScalarType,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInterfaceType,
  GraphQLUnionType,
  TypeKind,
} from './schema.js';

class SchemaStitchingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaStitchingError';
    this.extensions = { code: 'SCHEMA_STITCHING_ERROR' };
  }
}

class RemoteSchemaExecutor {
  constructor(endpoint) {
    this.endpoint = endpoint;
    const url = new URL(endpoint);
    this.httpModule = url.protocol === 'https:' ? https : http;
    this.hostname = url.hostname;
    this.port = url.port || (url.protocol === 'https:' ? 443 : 80);
    this.path = url.pathname + url.search;
  }

  execute(query, variables = {}) {
    return new Promise((resolve, reject) => {
      const postData = JSON.stringify({ query, variables });

      const options = {
        hostname: this.hostname,
        port: this.port,
        path: this.path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      };

      const req = this.httpModule.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      });

      req.on('error', reject);
      req.write(postData);
      req.end();
    });
  }

  async introspect() {
    const introspectionQuery = `
      query IntrospectionQuery {
        __schema {
          queryType { name }
          mutationType { name }
          subscriptionType { name }
          types {
            kind
            name
            description
            fields(includeDeprecated: true) {
              name
              description
              args {
                name
                description
                type {
                  kind
                  name
                  ofType {
                    kind
                    name
                    ofType {
                      kind
                      name
                      ofType {
                        kind
                        name
                      }
                    }
                  }
                }
                defaultValue
              }
              type {
                kind
                name
                ofType {
                  kind
                  name
                  ofType {
                    kind
                    name
                    ofType {
                      kind
                      name
                    }
                  }
                }
              }
              isDeprecated
              deprecationReason
            }
            inputFields {
              name
              description
              type {
                kind
                name
                ofType {
                  kind
                  name
                  ofType {
                    kind
                      name
                      ofType {
                        kind
                        name
                      }
                    }
                  }
              }
              defaultValue
            }
            interfaces {
              kind
              name
              ofType {
                kind
                name
              }
            }
            enumValues(includeDeprecated: true) {
              name
              description
              isDeprecated
              deprecationReason
            }
            possibleTypes {
              kind
              name
              ofType {
                kind
                name
              }
            }
          }
          directives {
            name
            description
            locations
            args {
              name
              description
              type {
                kind
                name
                ofType {
                  kind
                  name
                  ofType {
                    kind
                      name
                      ofType {
                        kind
                        name
                      }
                    }
                  }
                }
              defaultValue
            }
          }
        }
      }
    `;

    const result = await this.execute(introspectionQuery);
    if (result.errors) {
      throw new SchemaStitchingError(`Introspection failed: ${JSON.stringify(result.errors)}`);
    }
    return result.data.__schema;
  }
}

function introspectionTypeToGraphQLType(introspectionType, typeMap, builtInTypes) {
  if (!introspectionType) return null;

  const kind = introspectionType.kind;

  if (kind === 'NON_NULL') {
    const ofType = introspectionTypeToGraphQLType(introspectionType.ofType, typeMap, builtInTypes);
    return ofType ? new GraphQLNonNull(ofType) : null;
  }

  if (kind === 'LIST') {
    const ofType = introspectionTypeToGraphQLType(introspectionType.ofType, typeMap, builtInTypes);
    return ofType ? new GraphQLList(ofType) : null;
  }

  const name = introspectionType.name;
  if (builtInTypes[name]) {
    return builtInTypes[name];
  }

  if (typeMap[name]) {
    return typeMap[name];
  }

  return null;
}

function createTypeFromIntrospection(introspectionType, typeMap, builtInTypes, remoteExecutor, remoteSchema) {
  const name = introspectionType.name;
  const kind = introspectionType.kind;

  if (builtInTypes[name]) {
    return builtInTypes[name];
  }

  if (typeMap[name]) {
    return typeMap[name];
  }

  if (kind === TypeKind.SCALAR) {
    const scalar = new GraphQLScalarType({
      name,
      description: introspectionType.description,
    });
    typeMap[name] = scalar;
    return scalar;
  }

  if (kind === TypeKind.ENUM) {
    const enumType = new GraphQLEnumType({
      name,
      description: introspectionType.description,
      values: (introspectionType.enumValues || []).map(v => ({
        name: v.name,
        value: v.name,
        description: v.description,
        deprecationReason: v.deprecationReason,
      })),
    });
    typeMap[name] = enumType;
    return enumType;
  }

  if (kind === TypeKind.INPUT_OBJECT) {
    const inputType = new GraphQLInputObjectType({
      name,
      description: introspectionType.description,
      fields: () => {
        const fields = {};
        for (const field of introspectionType.inputFields || []) {
          fields[field.name] = {
            name: field.name,
            description: field.description,
            type: introspectionTypeToGraphQLType(field.type, typeMap, builtInTypes),
            defaultValue: field.defaultValue ? JSON.parse(field.defaultValue) : undefined,
          };
        }
        return fields;
      },
    });
    typeMap[name] = inputType;
    return inputType;
  }

  if (kind === TypeKind.INTERFACE) {
    const interfaceType = new GraphQLInterfaceType({
      name,
      description: introspectionType.description,
      fields: () => {
        const fields = {};
        for (const field of introspectionType.fields || []) {
          fields[field.name] = {
            name: field.name,
            description: field.description,
            type: introspectionTypeToGraphQLType(field.type, typeMap, builtInTypes),
            args: (field.args || []).map(arg => ({
              name: arg.name,
              description: arg.description,
              type: introspectionTypeToGraphQLType(arg.type, typeMap, builtInTypes),
              defaultValue: arg.defaultValue ? JSON.parse(arg.defaultValue) : undefined,
            })),
            deprecationReason: field.deprecationReason,
          };
        }
        return fields;
      },
    });
    typeMap[name] = interfaceType;
    return interfaceType;
  }

  if (kind === TypeKind.UNION) {
    const unionType = new GraphQLUnionType({
      name,
      description: introspectionType.description,
      types: () => {
        return (introspectionType.possibleTypes || []).map(t => {
          if (t.kind === TypeKind.OBJECT) {
            return createTypeFromIntrospection(
              remoteSchema.types.find(rt => rt.name === t.name),
              typeMap,
              builtInTypes,
              remoteExecutor,
              remoteSchema
            );
          }
          return introspectionTypeToGraphQLType(t, typeMap, builtInTypes);
        }).filter(Boolean);
      },
    });
    typeMap[name] = unionType;
    return unionType;
  }

  if (kind === TypeKind.OBJECT) {
    const isRootType = name === 'Query' || name === 'Mutation' || name === 'Subscription';

    const objectType = new GraphQLObjectType({
      name,
      description: introspectionType.description,
      interfaces: () => {
        return (introspectionType.interfaces || []).map(iface => {
          const ifaceType = remoteSchema.types.find(t => t.name === iface.name);
          if (ifaceType) {
            return createTypeFromIntrospection(ifaceType, typeMap, builtInTypes, remoteExecutor, remoteSchema);
          }
          return introspectionTypeToGraphQLType(iface, typeMap, builtInTypes);
        }).filter(Boolean);
      },
      fields: () => {
        const fields = {};
        for (const field of introspectionType.fields || []) {
          fields[field.name] = {
            name: field.name,
            description: field.description,
            type: introspectionTypeToGraphQLType(field.type, typeMap, builtInTypes),
            args: (field.args || []).map(arg => ({
              name: arg.name,
              description: arg.description,
              type: introspectionTypeToGraphQLType(arg.type, typeMap, builtInTypes),
              defaultValue: arg.defaultValue ? JSON.parse(arg.defaultValue) : undefined,
            })),
            deprecationReason: field.deprecationReason,
            resolve: isRootType ? createRemoteResolver(field.name, remoteExecutor, name) : undefined,
          };
        }
        return fields;
      },
    });

    typeMap[name] = objectType;
    return objectType;
  }

  return null;
}

function createRemoteResolver(fieldName, remoteExecutor, operationType) {
  return async (source, args, context, info) => {
    const query = buildSelectionQuery(info, fieldName, operationType);
    const result = await remoteExecutor.execute(query, info.variableValues);

    if (result.errors) {
      const error = result.errors[0];
      throw new Error(error.message);
    }

    return result.data ? result.data[fieldName] : null;
  };
}

function buildSelectionQuery(info, fieldName, operationType) {
  const fieldNodes = info.fieldNodes || [];
  if (fieldNodes.length === 0) {
    return `${operationType.toLowerCase()} { ${fieldName} }`;
  }

  const fieldNode = fieldNodes[0];
  const selectionSet = fieldNode.selectionSet;

  let selections = '';
  if (selectionSet) {
    selections = printSelectionSet(selectionSet);
  }

  const args = printArguments(fieldNode.arguments || []);

  return `${operationType.toLowerCase()} { ${fieldName}${args}${selections} }`;
}

function printSelectionSet(selectionSet, indent = '') {
  if (!selectionSet || !selectionSet.selections || selectionSet.selections.length === 0) {
    return '';
  }

  const innerIndent = indent + '  ';
  let str = ' {\n';

  for (const selection of selectionSet.selections) {
    if (selection.kind === 'Field') {
      const name = selection.alias ? `${selection.alias.value}: ${selection.name.value}` : selection.name.value;
      const args = printArguments(selection.arguments || []);
      const subSelection = printSelectionSet(selection.selectionSet, innerIndent);
      str += `${innerIndent}${name}${args}${subSelection}\n`;
    } else if (selection.kind === 'InlineFragment') {
      const typeCondition = selection.typeCondition ? ` on ${selection.typeCondition.name.value}` : '';
      const subSelection = printSelectionSet(selection.selectionSet, innerIndent);
      str += `${innerIndent}...${typeCondition}${subSelection}\n`;
    } else if (selection.kind === 'FragmentSpread') {
      str += `${innerIndent}...${selection.name.value}\n`;
    }
  }

  str += `${indent}}`;
  return str;
}

function printArguments(args) {
  if (!args || args.length === 0) return '';

  const argStrs = args.map(arg => {
    const name = arg.name.value;
    const value = printValue(arg.value);
    return `${name}: ${value}`;
  });

  return `(${argStrs.join(', ')})`;
}

function printValue(value) {
  if (!value) return 'null';

  switch (value.kind) {
    case 'IntValue':
    case 'FloatValue':
    case 'BooleanValue':
      return value.value;
    case 'StringValue':
      return `"${value.value}"`;
    case 'NullValue':
      return 'null';
    case 'EnumValue':
      return value.value;
    case 'Variable':
      return `$${value.name.value}`;
    case 'ListValue':
      return `[${value.values.map(printValue).join(', ')}]`;
    case 'ObjectValue':
      return `{ ${value.fields.map(f => `${f.name.value}: ${printValue(f.value)}`).join(', ')} }`;
    default:
      return 'null';
  }
}

async function stitchSchemas(mainSchema, remoteSchemasConfig = []) {
  const builtInTypes = {
    String: GraphQLString,
    Int: GraphQLInt,
    Float: GraphQLFloat,
    Boolean: GraphQLBoolean,
    ID: GraphQLID,
  };

  const typeMap = { ...mainSchema.getTypeMap() };
  const remoteFieldMap = {};
  const remoteExecutors = [];

  for (const remoteConfig of remoteSchemasConfig) {
    const executor = new RemoteSchemaExecutor(remoteConfig.url);
    remoteExecutors.push(executor);

    const introspectionSchema = await executor.introspect();
    const remoteSchema = introspectionSchema;

    const queryTypeName = remoteSchema.queryType?.name;
    const mutationTypeName = remoteSchema.mutationType?.name;
    const subscriptionTypeName = remoteSchema.subscriptionType?.name;

    for (const introspectionType of remoteSchema.types) {
      const typeName = introspectionType.name;

      if (typeName.startsWith('__')) continue;
      if (builtInTypes[typeName]) continue;

      const existingType = typeMap[typeName];

      if (!existingType) {
        const newType = createTypeFromIntrospection(
          introspectionType,
          typeMap,
          builtInTypes,
          executor,
          remoteSchema
        );
        if (newType) {
          typeMap[typeName] = newType;
        }
      } else if (existingType instanceof GraphQLObjectType && typeName !== 'Query' && typeName !== 'Mutation' && typeName !== 'Subscription') {
        const newType = introspectionType;
        const existingFields = existingType.getFields();
        const newFields = newType.fields || [];

        for (const newField of newFields) {
          if (existingFields[newField.name]) {
            throw new SchemaStitchingError(
              `Field "${newField.name}" already exists on type "${typeName}" from another schema. Field name conflict detected.`
            );
          }

          existingFields[newField.name] = {
            name: newField.name,
            description: newField.description,
            type: introspectionTypeToGraphQLType(newField.type, typeMap, builtInTypes),
            args: (newField.args || []).map(arg => ({
              name: arg.name,
              description: arg.description,
              type: introspectionTypeToGraphQLType(arg.type, typeMap, builtInTypes),
              defaultValue: arg.defaultValue ? JSON.parse(arg.defaultValue) : undefined,
            })),
            deprecationReason: newField.deprecationReason,
            resolve: createRemoteResolver(newField.name, executor, 'Query'),
          };

          if (!remoteFieldMap[typeName]) {
            remoteFieldMap[typeName] = {};
          }
          remoteFieldMap[typeName][newField.name] = executor;
        }
      }
    }

    const mainQueryType = mainSchema.getQueryType();
    const mainQueryFields = mainQueryType.getFields();
    const remoteQueryType = remoteSchema.types.find(t => t.name === queryTypeName);

    if (remoteQueryType) {
      for (const field of remoteQueryType.fields || []) {
        if (mainQueryFields[field.name]) {
          throw new SchemaStitchingError(
            `Query field "${field.name}" already exists from another schema. Field name conflict detected.`
          );
        }

        mainQueryFields[field.name] = {
          name: field.name,
          description: field.description,
          type: introspectionTypeToGraphQLType(field.type, typeMap, builtInTypes),
          args: (field.args || []).map(arg => ({
            name: arg.name,
            description: arg.description,
            type: introspectionTypeToGraphQLType(arg.type, typeMap, builtInTypes),
            defaultValue: arg.defaultValue ? JSON.parse(arg.defaultValue) : undefined,
          })),
          deprecationReason: field.deprecationReason,
          resolve: createRemoteResolver(field.name, executor, 'Query'),
        };

        if (!remoteFieldMap['Query']) {
          remoteFieldMap['Query'] = {};
        }
        remoteFieldMap['Query'][field.name] = executor;
      }
    }

    if (mutationTypeName) {
      const mainMutationType = mainSchema.getMutationType();
      if (mainMutationType) {
        const mainMutationFields = mainMutationType.getFields();
        const remoteMutationType = remoteSchema.types.find(t => t.name === mutationTypeName);

        if (remoteMutationType) {
          for (const field of remoteMutationType.fields || []) {
            if (mainMutationFields[field.name]) {
              throw new SchemaStitchingError(
                `Mutation field "${field.name}" already exists from another schema. Field name conflict detected.`
              );
            }

            mainMutationFields[field.name] = {
              name: field.name,
              description: field.description,
              type: introspectionTypeToGraphQLType(field.type, typeMap, builtInTypes),
              args: (field.args || []).map(arg => ({
                name: arg.name,
                description: arg.description,
                type: introspectionTypeToGraphQLType(arg.type, typeMap, builtInTypes),
                defaultValue: arg.defaultValue ? JSON.parse(arg.defaultValue) : undefined,
              })),
              deprecationReason: field.deprecationReason,
              resolve: createRemoteResolver(field.name, executor, 'Mutation'),
            };

            if (!remoteFieldMap['Mutation']) {
              remoteFieldMap['Mutation'] = {};
            }
            remoteFieldMap['Mutation'][field.name] = executor;
          }
        }
      }
    }
  }

  const allTypes = Object.values(typeMap).filter(t => !t.name.startsWith('__'));

  const stitchedSchema = new GraphQLSchema({
    query: mainSchema.getQueryType(),
    mutation: mainSchema.getMutationType(),
    subscription: mainSchema.getSubscriptionType(),
    types: allTypes,
  });

  stitchedSchema._remoteFieldMap = remoteFieldMap;
  stitchedSchema._remoteExecutors = remoteExecutors;

  return stitchedSchema;
}

export {
  SchemaStitchingError,
  RemoteSchemaExecutor,
  stitchSchemas,
  createRemoteResolver,
  buildSelectionQuery,
};
