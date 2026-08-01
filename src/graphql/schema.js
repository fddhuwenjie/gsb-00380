import { parse, Kind } from './parser.js';
import { directiveRegistry, initDirectives } from './directives.js';

const TypeKind = {
  SCALAR: 'SCALAR',
  OBJECT: 'OBJECT',
  INTERFACE: 'INTERFACE',
  UNION: 'UNION',
  ENUM: 'ENUM',
  INPUT_OBJECT: 'INPUT_OBJECT',
  LIST: 'LIST',
  NON_NULL: 'NON_NULL',
};

function getTypeKind(type) {
  if (!type) return null;
  return type.kind || null;
}

class GraphQLSchema {
  constructor(config) {
    this.queryType = config.query || null;
    this.mutationType = config.mutation || null;
    this.subscriptionType = config.subscription || null;
    this.types = config.types || [];
    this._directives = config.directives || null;
    this._typeMap = this.buildTypeMap();
  }

  get directives() {
    if (this._directives) {
      return this._directives;
    }
    return directiveRegistry.getAllDirectives();
  }

  set directives(value) {
    this._directives = value;
  }

  getDefaultDirectives() {
    return directiveRegistry.getAllDirectives();
  }

  buildTypeMap() {
    const typeMap = {};
    const allTypes = [
      this.queryType,
      this.mutationType,
      this.subscriptionType,
      ...this.types,
      GraphQLString,
      GraphQLInt,
      GraphQLFloat,
      GraphQLBoolean,
      GraphQLID,
      __Schema,
      __Type,
      __Field,
      __InputValue,
      __EnumValue,
      __Directive,
      __TypeKind,
      __DirectiveLocation,
    ].filter(Boolean);

    for (const type of allTypes) {
      this.extractTypes(type, typeMap);
    }

    return typeMap;
  }

  extractTypes(type, typeMap) {
    if (!type) return;
    if (type instanceof GraphQLList) {
      this.extractTypes(type.ofType, typeMap);
      return;
    }
    if (type instanceof GraphQLNonNull) {
      this.extractTypes(type.ofType, typeMap);
      return;
    }
    if (type.name && !typeMap[type.name]) {
      typeMap[type.name] = type;
      if (type.getFields) {
        const fields = type.getFields();
        for (const fieldName in fields) {
          const field = fields[fieldName];
          this.extractTypes(field.type, typeMap);
          for (const arg of field.args || []) {
            this.extractTypes(arg.type, typeMap);
          }
        }
      }
      if (type.getInterfaces) {
        for (const iface of type.getInterfaces()) {
          this.extractTypes(iface, typeMap);
        }
      }
      if (type.getTypes) {
        for (const t of type.getTypes()) {
          this.extractTypes(t, typeMap);
        }
      }
      if (type.getValues) {
        for (const val of type.getValues()) {
        }
      }
    }
  }

  getType(name) {
    return this._typeMap[name];
  }

  getTypeMap() {
    return this._typeMap;
  }

  getQueryType() {
    return this.queryType;
  }

  getMutationType() {
    return this.mutationType;
  }

  getSubscriptionType() {
    return this.subscriptionType;
  }
}

class GraphQLScalarType {
  constructor(config) {
    this.name = config.name;
    this.description = config.description;
    this.serialize = config.serialize || ((v) => v);
    this.parseValue = config.parseValue || ((v) => v);
    this.parseLiteral = config.parseLiteral || this.defaultParseLiteral.bind(this);
    this.kind = TypeKind.SCALAR;
  }

  defaultParseLiteral(ast) {
    if (ast.kind === Kind.StringValue) return ast.value;
    if (ast.kind === Kind.IntValue) return parseInt(ast.value, 10);
    if (ast.kind === Kind.FloatValue) return parseFloat(ast.value);
    if (ast.kind === Kind.BooleanValue) return ast.value;
    if (ast.kind === Kind.NullValue) return null;
    return null;
  }

  toString() {
    return this.name;
  }
}

class GraphQLObjectType {
  constructor(config) {
    this.name = config.name;
    this.description = config.description;
    this._fields = config.fields;
    this._interfaces = config.interfaces || [];
    this.isTypeOf = config.isTypeOf;
    this.kind = TypeKind.OBJECT;
  }

  getFields() {
    if (typeof this._fields === 'function') {
      this._fields = this._fields();
    }
    for (const [name, field] of Object.entries(this._fields)) {
      if (!field.name) {
        field.name = name;
      }
    }
    return this._fields;
  }

  getInterfaces() {
    if (typeof this._interfaces === 'function') {
      this._interfaces = this._interfaces();
    }
    return this._interfaces;
  }

  toString() {
    return this.name;
  }
}

class GraphQLInterfaceType {
  constructor(config) {
    this.name = config.name;
    this.description = config.description;
    this._fields = config.fields;
    this.resolveType = config.resolveType;
    this.kind = TypeKind.INTERFACE;
  }

  getFields() {
    if (typeof this._fields === 'function') {
      this._fields = this._fields();
    }
    for (const [name, field] of Object.entries(this._fields)) {
      if (!field.name) {
        field.name = name;
      }
    }
    return this._fields;
  }

  toString() {
    return this.name;
  }
}

class GraphQLUnionType {
  constructor(config) {
    this.name = config.name;
    this.description = config.description;
    this._types = config.types;
    this.resolveType = config.resolveType;
    this.kind = TypeKind.UNION;
  }

  getTypes() {
    if (typeof this._types === 'function') {
      this._types = this._types();
    }
    return this._types;
  }

  toString() {
    return this.name;
  }
}

class GraphQLEnumType {
  constructor(config) {
    this.name = config.name;
    this.description = config.description;
    this._values = config.values;
    this.kind = TypeKind.ENUM;
  }

  getValues() {
    return this._values;
  }

  serialize(value) {
    const enumValue = this._values.find(v => v.value === value || v.name === value);
    return enumValue ? enumValue.value : null;
  }

  parseValue(value) {
    const enumValue = this._values.find(v => v.value === value || v.name === value);
    return enumValue ? enumValue.value : null;
  }

  toString() {
    return this.name;
  }
}

class GraphQLInputObjectType {
  constructor(config) {
    this.name = config.name;
    this.description = config.description;
    this._fields = config.fields;
    this.kind = TypeKind.INPUT_OBJECT;
  }

  getFields() {
    if (typeof this._fields === 'function') {
      this._fields = this._fields();
    }
    for (const [name, field] of Object.entries(this._fields)) {
      if (!field.name) {
        field.name = name;
      }
    }
    return this._fields;
  }

  toString() {
    return this.name;
  }
}

class GraphQLList {
  constructor(type) {
    this.ofType = type;
    this.kind = TypeKind.LIST;
  }

  toString() {
    return `[${this.ofType}]`;
  }
}

class GraphQLNonNull {
  constructor(type) {
    if (type instanceof GraphQLNonNull) {
      throw new Error('Cannot wrap NonNull in NonNull');
    }
    this.ofType = type;
    this.kind = TypeKind.NON_NULL;
  }

  toString() {
    return `${this.ofType}!`;
  }
}

const GraphQLString = new GraphQLScalarType({
  name: 'String',
  description: 'The `String` scalar type represents textual data, represented as UTF-8 character sequences.',
  serialize: (value) => String(value),
  parseValue: (value) => String(value),
  parseLiteral: (ast) => {
    if (ast.kind === Kind.StringValue) return ast.value;
    return null;
  }
});

const GraphQLInt = new GraphQLScalarType({
  name: 'Int',
  description: 'The `Int` scalar type represents non-fractional signed whole numeric values.',
  serialize: (value) => {
    const num = Number(value);
    if (!Number.isInteger(num) || num < -2147483648 || num > 2147483647) {
      throw new Error(`Int cannot represent non-integer value: ${value}`);
    }
    return num;
  },
  parseValue: (value) => {
    const num = Number(value);
    if (!Number.isInteger(num) || num < -2147483648 || num > 2147483647) {
      throw new Error(`Int cannot represent non-integer value: ${value}`);
    }
    return num;
  },
  parseLiteral: (ast) => {
    if (ast.kind === Kind.IntValue) {
      const num = parseInt(ast.value, 10);
      if (num >= -2147483648 && num <= 2147483647) return num;
    }
    throw new Error(`Int cannot represent value: ${ast.value}`);
  }
});

const GraphQLFloat = new GraphQLScalarType({
  name: 'Float',
  description: 'The `Float` scalar type represents signed double-precision fractional values.',
  serialize: (value) => Number(value),
  parseValue: (value) => Number(value),
  parseLiteral: (ast) => {
    if (ast.kind === Kind.IntValue || ast.kind === Kind.FloatValue) {
      return parseFloat(ast.value);
    }
    throw new Error(`Float cannot represent value: ${ast.value}`);
  }
});

const GraphQLBoolean = new GraphQLScalarType({
  name: 'Boolean',
  description: 'The `Boolean` scalar type represents `true` or `false`.',
  serialize: (value) => Boolean(value),
  parseValue: (value) => Boolean(value),
  parseLiteral: (ast) => {
    if (ast.kind === Kind.BooleanValue) return ast.value;
    throw new Error(`Boolean cannot represent value: ${ast.value}`);
  }
});

const GraphQLID = new GraphQLScalarType({
  name: 'ID',
  description: 'The `ID` scalar type represents a unique identifier.',
  serialize: (value) => String(value),
  parseValue: (value) => {
    if (typeof value === 'string') return value;
    throw new Error(`ID cannot represent non-string value: ${typeof value}. ID must be a string.`);
  },
  parseLiteral: (ast) => {
    if (ast.kind === Kind.StringValue) return ast.value;
    if (ast.kind === Kind.IntValue) return ast.value;
    throw new Error(`ID cannot represent value of type: ${ast.kind}`);
  }
});

const __TypeKind = new GraphQLEnumType({
  name: '__TypeKind',
  description: 'An enum describing what kind of type a given `__Type` is.',
  values: [
    { name: 'SCALAR', value: 'SCALAR', description: 'Indicates this type is a scalar.' },
    { name: 'OBJECT', value: 'OBJECT', description: 'Indicates this type is an object.' },
    { name: 'INTERFACE', value: 'INTERFACE', description: 'Indicates this type is an interface.' },
    { name: 'UNION', value: 'UNION', description: 'Indicates this type is a union.' },
    { name: 'ENUM', value: 'ENUM', description: 'Indicates this type is an enum.' },
    { name: 'INPUT_OBJECT', value: 'INPUT_OBJECT', description: 'Indicates this type is an input object.' },
    { name: 'LIST', value: 'LIST', description: 'Indicates this type is a list.' },
    { name: 'NON_NULL', value: 'NON_NULL', description: 'Indicates this type is a non-null.' },
  ]
});

const __DirectiveLocation = new GraphQLEnumType({
  name: '__DirectiveLocation',
  description: 'A Directive can be adjacent to many parts of the GraphQL language.',
  values: [
    { name: 'QUERY', value: 'QUERY' },
    { name: 'MUTATION', value: 'MUTATION' },
    { name: 'SUBSCRIPTION', value: 'SUBSCRIPTION' },
    { name: 'FIELD', value: 'FIELD' },
    { name: 'FRAGMENT_DEFINITION', value: 'FRAGMENT_DEFINITION' },
    { name: 'FRAGMENT_SPREAD', value: 'FRAGMENT_SPREAD' },
    { name: 'INLINE_FRAGMENT', value: 'INLINE_FRAGMENT' },
    { name: 'VARIABLE_DEFINITION', value: 'VARIABLE_DEFINITION' },
    { name: 'SCHEMA', value: 'SCHEMA' },
    { name: 'SCALAR', value: 'SCALAR' },
    { name: 'OBJECT', value: 'OBJECT' },
    { name: 'FIELD_DEFINITION', value: 'FIELD_DEFINITION' },
    { name: 'ARGUMENT_DEFINITION', value: 'ARGUMENT_DEFINITION' },
    { name: 'INTERFACE', value: 'INTERFACE' },
    { name: 'UNION', value: 'UNION' },
    { name: 'ENUM', value: 'ENUM' },
    { name: 'ENUM_VALUE', value: 'ENUM_VALUE' },
    { name: 'INPUT_OBJECT', value: 'INPUT_OBJECT' },
    { name: 'INPUT_FIELD_DEFINITION', value: 'INPUT_FIELD_DEFINITION' },
  ]
});

const __Field = new GraphQLObjectType({
  name: '__Field',
  description: 'Object and Interface types are described by a list of Fields.',
  fields: () => ({
    name: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: (field) => field.name,
    },
    description: {
      type: GraphQLString,
      resolve: (field) => field.description || null,
    },
    args: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(__InputValue))),
      resolve: (field) => field.args || [],
    },
    type: {
      type: new GraphQLNonNull(__Type),
      resolve: (field) => field.type,
    },
    isDeprecated: {
      type: new GraphQLNonNull(GraphQLBoolean),
      resolve: (field) => !!field.deprecationReason,
    },
    deprecationReason: {
      type: GraphQLString,
      resolve: (field) => field.deprecationReason || null,
    },
  })
});

const __InputValue = new GraphQLObjectType({
  name: '__InputValue',
  description: 'Arguments provided to Fields or Directives.',
  fields: () => ({
    name: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: (arg) => arg.name,
    },
    description: {
      type: GraphQLString,
      resolve: (arg) => arg.description || null,
    },
    type: {
      type: new GraphQLNonNull(__Type),
      resolve: (arg) => arg.type,
    },
    defaultValue: {
      type: GraphQLString,
      resolve: (arg) => {
        if (arg.defaultValue === undefined || arg.defaultValue === null) return null;
        return JSON.stringify(arg.defaultValue);
      },
    },
  })
});

const __EnumValue = new GraphQLObjectType({
  name: '__EnumValue',
  description: 'One possible value for a given Enum.',
  fields: () => ({
    name: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: (value) => value.name,
    },
    description: {
      type: GraphQLString,
      resolve: (value) => value.description || null,
    },
    isDeprecated: {
      type: new GraphQLNonNull(GraphQLBoolean),
      resolve: (value) => !!value.deprecationReason,
    },
    deprecationReason: {
      type: GraphQLString,
      resolve: (value) => value.deprecationReason || null,
    },
  })
});

const __Type = new GraphQLObjectType({
  name: '__Type',
  description: 'The fundamental unit of any GraphQL Schema is the type.',
  fields: () => ({
    kind: {
      type: new GraphQLNonNull(__TypeKind),
      resolve: (type) => getTypeKind(type),
    },
    name: {
      type: GraphQLString,
      resolve: (type) => type.name || null,
    },
    description: {
      type: GraphQLString,
      resolve: (type) => type.description || null,
    },
    fields: {
      type: new GraphQLList(new GraphQLNonNull(__Field)),
      args: [{ name: 'includeDeprecated', type: GraphQLBoolean, defaultValue: { kind: Kind.BooleanValue, value: false } }],
      resolve: (type, args) => {
        const kind = getTypeKind(type);
        if (kind === TypeKind.OBJECT || kind === TypeKind.INTERFACE) {
          const fields = Object.values(type.getFields());
          return args.includeDeprecated ? fields : fields.filter(f => !f.deprecationReason);
        }
        return null;
      }
    },
    interfaces: {
      type: new GraphQLList(new GraphQLNonNull(__Type)),
      resolve: (type) => {
        const kind = getTypeKind(type);
        if (kind === TypeKind.OBJECT && type.getInterfaces) {
          return type.getInterfaces();
        }
        return null;
      }
    },
    possibleTypes: {
      type: new GraphQLList(new GraphQLNonNull(__Type)),
      resolve: (type) => {
        const kind = getTypeKind(type);
        if (kind === TypeKind.INTERFACE || kind === TypeKind.UNION) {
          if (kind === TypeKind.UNION && type.getTypes) {
            return type.getTypes();
          }
          if (kind === TypeKind.INTERFACE) {
            return [];
          }
        }
        return null;
      }
    },
    enumValues: {
      type: new GraphQLList(new GraphQLNonNull(__EnumValue)),
      args: [{ name: 'includeDeprecated', type: GraphQLBoolean, defaultValue: { kind: Kind.BooleanValue, value: false } }],
      resolve: (type, args) => {
        const kind = getTypeKind(type);
        if (kind === TypeKind.ENUM) {
          const values = type.getValues();
          return args.includeDeprecated ? values : values.filter(v => !v.deprecationReason);
        }
        return null;
      }
    },
    inputFields: {
      type: new GraphQLList(new GraphQLNonNull(__InputValue)),
      resolve: (type) => {
        const kind = getTypeKind(type);
        if (kind === TypeKind.INPUT_OBJECT) {
          return Object.values(type.getFields());
        }
        return null;
      }
    },
    ofType: {
      type: __Type,
      resolve: (type) => {
        const kind = getTypeKind(type);
        if (kind === TypeKind.LIST || kind === TypeKind.NON_NULL) {
          return type.ofType;
        }
        return null;
      }
    },
  })
});

const __Directive = new GraphQLObjectType({
  name: '__Directive',
  description: 'A Directive provides a way to describe alternate runtime execution.',
  fields: () => ({
    name: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: (dir) => dir.name,
    },
    description: {
      type: GraphQLString,
      resolve: (dir) => dir.description || null,
    },
    locations: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(__DirectiveLocation))),
      resolve: (dir) => dir.locations,
    },
    args: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(__InputValue))),
      resolve: (dir) => dir.args || [],
    },
    isRepeatable: {
      type: new GraphQLNonNull(GraphQLBoolean),
      resolve: (dir) => !!dir.isRepeatable,
    },
  })
});

const __Schema = new GraphQLObjectType({
  name: '__Schema',
  description: 'A GraphQL Schema defines the capabilities of a GraphQL server.',
  fields: () => ({
    description: {
      type: GraphQLString,
      resolve: (schema) => schema.description || null,
    },
    types: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(__Type))),
      resolve: (schema) => Object.values(schema.getTypeMap()),
    },
    queryType: {
      type: new GraphQLNonNull(__Type),
      resolve: (schema) => schema.getQueryType(),
    },
    mutationType: {
      type: __Type,
      resolve: (schema) => schema.getMutationType() || null,
    },
    subscriptionType: {
      type: __Type,
      resolve: (schema) => schema.getSubscriptionType() || null,
    },
    directives: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(__Directive))),
      resolve: (schema) => schema.directives,
    },
  })
});

function buildSchema(sdl) {
  const ast = parse(sdl);
  const typeDefs = new Map();
  let queryTypeName = null;
  let mutationTypeName = null;
  let subscriptionTypeName = null;

  for (const def of ast.definitions) {
    if (def.kind === Kind.SchemaDefinition) {
      for (const opType of def.operationTypes) {
        const typeName = opType.type.name.value;
        if (opType.operation === 'query') queryTypeName = typeName;
        if (opType.operation === 'mutation') mutationTypeName = typeName;
        if (opType.operation === 'subscription') subscriptionTypeName = typeName;
      }
    } else if (def.kind === Kind.ScalarTypeDefinition) {
      const name = def.name.value;
      typeDefs.set(name, { kind: 'scalar', def });
    } else if (def.kind === Kind.ObjectTypeDefinition) {
      const name = def.name.value;
      typeDefs.set(name, { kind: 'object', def });
    } else if (def.kind === Kind.InterfaceTypeDefinition) {
      const name = def.name.value;
      typeDefs.set(name, { kind: 'interface', def });
    } else if (def.kind === Kind.UnionTypeDefinition) {
      const name = def.name.value;
      typeDefs.set(name, { kind: 'union', def });
    } else if (def.kind === Kind.EnumTypeDefinition) {
      const name = def.name.value;
      typeDefs.set(name, { kind: 'enum', def });
    } else if (def.kind === Kind.InputObjectTypeDefinition) {
      const name = def.name.value;
      typeDefs.set(name, { kind: 'input', def });
    }
  }

  if (!queryTypeName) {
    if (typeDefs.has('Query')) queryTypeName = 'Query';
  }

  const builtInScalars = {
    String: GraphQLString,
    Int: GraphQLInt,
    Float: GraphQLFloat,
    Boolean: GraphQLBoolean,
    ID: GraphQLID,
  };

  const types = [];
  const typeMap = new Map();

  for (const [name, info] of typeDefs) {
    if (builtInScalars[name]) {
      typeMap.set(name, builtInScalars[name]);
      continue;
    }

    if (info.kind === 'scalar') {
      const scalar = new GraphQLScalarType({
        name,
        description: getDescription(info.def),
      });
      typeMap.set(name, scalar);
      types.push(scalar);
    } else if (info.kind === 'enum') {
      const enumType = new GraphQLEnumType({
        name,
        description: getDescription(info.def),
        values: info.def.values.map(v => ({
          name: v.name.value,
          value: v.name.value,
          description: getDescription(v),
        })),
      });
      typeMap.set(name, enumType);
      types.push(enumType);
    }
  }

  function convertType(astType) {
    if (astType.kind === Kind.NonNullType) {
      return new GraphQLNonNull(convertType(astType.type));
    }
    if (astType.kind === Kind.ListType) {
      return new GraphQLList(convertType(astType.type));
    }
    const name = astType.name.value;
    if (builtInScalars[name]) return builtInScalars[name];
    if (typeMap.has(name)) return typeMap.get(name);
    return null;
  }

  function getDescription(def) {
    if (def.directives) {
      const desc = def.directives.find(d => d.name.value === 'doc');
      if (desc) return desc.arguments[0].value.value;
    }
    return null;
  }

  for (const [name, info] of typeDefs) {
    if (builtInScalars[name]) continue;
    if (typeMap.has(name)) continue;

    if (info.kind === 'interface') {
      const interfaceType = new GraphQLInterfaceType({
        name,
        description: getDescription(info.def),
        fields: () => {
          const fields = {};
          for (const field of info.def.fields) {
            fields[field.name.value] = {
              name: field.name.value,
              description: getDescription(field),
              type: convertType(field.type),
              args: field.arguments.map(arg => ({
                name: arg.name.value,
                description: getDescription(arg),
                type: convertType(arg.type),
                defaultValue: arg.defaultValue,
              })),
            };
          }
          return fields;
        },
      });
      typeMap.set(name, interfaceType);
      types.push(interfaceType);
    }
  }

  for (const [name, info] of typeDefs) {
    if (builtInScalars[name]) continue;
    if (typeMap.has(name)) continue;

    if (info.kind === 'object') {
      const objectType = new GraphQLObjectType({
        name,
        description: getDescription(info.def),
        interfaces: () => {
          return info.def.interfaces.map(iface => {
            const ifaceName = iface.name.value;
            return typeMap.get(ifaceName);
          }).filter(Boolean);
        },
        fields: () => {
          const fields = {};
          for (const field of info.def.fields) {
            fields[field.name.value] = {
              name: field.name.value,
              description: getDescription(field),
              type: convertType(field.type),
              args: field.arguments.map(arg => ({
                name: arg.name.value,
                description: getDescription(arg),
                type: convertType(arg.type),
                defaultValue: arg.defaultValue,
              })),
            };
          }
          return fields;
        },
      });
      typeMap.set(name, objectType);
      types.push(objectType);
    } else if (info.kind === 'input') {
      const inputType = new GraphQLInputObjectType({
        name,
        description: getDescription(info.def),
        fields: () => {
          const fields = {};
          for (const field of info.def.fields) {
            fields[field.name.value] = {
              name: field.name.value,
              description: getDescription(field),
              type: convertType(field.type),
              defaultValue: field.defaultValue,
            };
          }
          return fields;
        },
      });
      typeMap.set(name, inputType);
      types.push(inputType);
    } else if (info.kind === 'union') {
      const unionType = new GraphQLUnionType({
        name,
        description: getDescription(info.def),
        types: () => info.def.types.map(t => typeMap.get(t.name.value)).filter(Boolean),
      });
      typeMap.set(name, unionType);
      types.push(unionType);
    }
  }

  const schema = new GraphQLSchema({
    query: typeMap.get(queryTypeName),
    mutation: mutationTypeName ? typeMap.get(mutationTypeName) : null,
    subscription: subscriptionTypeName ? typeMap.get(subscriptionTypeName) : null,
    types,
  });

  return { schema, typeMap };
}

initDirectives({
  GraphQLString,
  GraphQLNonNull,
  GraphQLInt,
  GraphQLBoolean,
});

export {
  GraphQLSchema,
  GraphQLScalarType,
  GraphQLObjectType,
  GraphQLInterfaceType,
  GraphQLUnionType,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
  GraphQLID,
  TypeKind,
  getTypeKind,
  buildSchema,
  __Schema,
  __Type,
  __Field,
  __InputValue,
  __EnumValue,
  __Directive,
  __TypeKind,
  __DirectiveLocation,
};
