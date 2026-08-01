import { Lexer, TokenType } from './lexer.js';

const Kind = {
  Name: 'Name',
  Document: 'Document',
  OperationDefinition: 'OperationDefinition',
  VariableDefinition: 'VariableDefinition',
  Variable: 'Variable',
  SelectionSet: 'SelectionSet',
  Field: 'Field',
  Argument: 'Argument',
  FragmentSpread: 'FragmentSpread',
  InlineFragment: 'InlineFragment',
  FragmentDefinition: 'FragmentDefinition',
  IntValue: 'IntValue',
  FloatValue: 'FloatValue',
  StringValue: 'StringValue',
  BooleanValue: 'BooleanValue',
  NullValue: 'NullValue',
  EnumValue: 'EnumValue',
  ListValue: 'ListValue',
  ObjectValue: 'ObjectValue',
  ObjectField: 'ObjectField',
  Directive: 'Directive',
  NamedType: 'NamedType',
  ListType: 'ListType',
  NonNullType: 'NonNullType',
  SchemaDefinition: 'SchemaDefinition',
  OperationTypeDefinition: 'OperationTypeDefinition',
  ScalarTypeDefinition: 'ScalarTypeDefinition',
  ObjectTypeDefinition: 'ObjectTypeDefinition',
  FieldDefinition: 'FieldDefinition',
  InputValueDefinition: 'InputValueDefinition',
  InterfaceTypeDefinition: 'InterfaceTypeDefinition',
  UnionTypeDefinition: 'UnionTypeDefinition',
  EnumTypeDefinition: 'EnumTypeDefinition',
  EnumValueDefinition: 'EnumValueDefinition',
  InputObjectTypeDefinition: 'InputObjectTypeDefinition',
};

class Parser {
  constructor(source) {
    this.lexer = new Lexer(source);
    this.token = this.lexer.next();
  }

  parse() {
    return this.parseDocument();
  }

  parseDocument() {
    const definitions = [];
    while (this.token.kind !== TokenType.EOF) {
      definitions.push(this.parseDefinition());
    }
    return {
      kind: Kind.Document,
      definitions,
    };
  }

  parseDefinition() {
    if (this.token.kind === TokenType.BRACE_L) {
      return this.parseOperationDefinition();
    }
    if (this.token.kind === TokenType.NAME) {
      switch (this.token.value) {
        case 'query':
        case 'mutation':
        case 'subscription':
          return this.parseOperationDefinition();
        case 'fragment':
          return this.parseFragmentDefinition();
        case 'schema':
          return this.parseSchemaDefinition();
        case 'scalar':
          return this.parseScalarTypeDefinition();
        case 'type':
          return this.parseObjectTypeDefinition();
        case 'interface':
          return this.parseInterfaceTypeDefinition();
        case 'union':
          return this.parseUnionTypeDefinition();
        case 'enum':
          return this.parseEnumTypeDefinition();
        case 'input':
          return this.parseInputObjectTypeDefinition();
      }
    }
    throw new Error(`Unexpected token: ${this.token.value} at line ${this.token.line}`);
  }

  parseOperationDefinition() {
    let operation = 'query';
    let name = null;
    let variableDefinitions = [];
    let directives = [];

    if (this.token.kind === TokenType.NAME) {
      operation = this.token.value;
      this.expect(TokenType.NAME);

      if (this.token.kind === TokenType.NAME) {
        name = this.parseName();
      }
    }

    if (this.token.kind === TokenType.PAREN_L) {
      variableDefinitions = this.parseVariableDefinitions();
    }

    if (this.token.kind === TokenType.AT) {
      directives = this.parseDirectives();
    }

    const selectionSet = this.parseSelectionSet();

    return {
      kind: Kind.OperationDefinition,
      operation,
      name,
      variableDefinitions,
      directives,
      selectionSet,
    };
  }

  parseVariableDefinitions() {
    const variables = [];
    this.expect(TokenType.PAREN_L);
    while (this.token.kind !== TokenType.PAREN_R) {
      variables.push(this.parseVariableDefinition());
    }
    this.expect(TokenType.PAREN_R);
    return variables;
  }

  parseVariableDefinition() {
    const variable = this.parseVariable();
    this.expect(TokenType.COLON);
    const type = this.parseTypeReference();
    let defaultValue = null;
    if (this.token.kind === TokenType.EQUALS) {
      this.expect(TokenType.EQUALS);
      defaultValue = this.parseValueLiteral(true);
    }
    const directives = this.parseDirectives();
    return {
      kind: Kind.VariableDefinition,
      variable,
      type,
      defaultValue,
      directives,
    };
  }

  parseVariable() {
    this.expect(TokenType.DOLLAR);
    const name = this.parseName();
    return {
      kind: Kind.Variable,
      name,
    };
  }

  parseSelectionSet() {
    const selections = [];
    this.expect(TokenType.BRACE_L);
    while (this.token.kind !== TokenType.BRACE_R) {
      selections.push(this.parseSelection());
    }
    this.expect(TokenType.BRACE_R);
    return {
      kind: Kind.SelectionSet,
      selections,
    };
  }

  parseSelection() {
    if (this.token.kind === TokenType.SPREAD) {
      return this.parseFragment();
    }
    return this.parseField();
  }

  parseField() {
    let alias = null;
    const name = this.parseName();

    if (this.token.kind === TokenType.COLON) {
      this.expect(TokenType.COLON);
      alias = name;
      return {
        ...this.parseField(),
        alias,
      };
    }

    const args = this.token.kind === TokenType.PAREN_L ? this.parseArguments() : [];
    const directives = this.parseDirectives();
    const selectionSet = this.token.kind === TokenType.BRACE_L ? this.parseSelectionSet() : null;

    return {
      kind: Kind.Field,
      alias,
      name,
      arguments: args,
      directives,
      selectionSet,
    };
  }

  parseArguments() {
    const args = [];
    this.expect(TokenType.PAREN_L);
    while (this.token.kind !== TokenType.PAREN_R) {
      args.push(this.parseArgument());
    }
    this.expect(TokenType.PAREN_R);
    return args;
  }

  parseArgument() {
    const name = this.parseName();
    this.expect(TokenType.COLON);
    const value = this.parseValueLiteral(false);
    return {
      kind: Kind.Argument,
      name,
      value,
    };
  }

  parseFragment() {
    this.expect(TokenType.SPREAD);

    if (this.token.kind === TokenType.NAME && this.token.value !== 'on') {
      const name = this.parseName();
      const directives = this.parseDirectives();
      return {
        kind: Kind.FragmentSpread,
        name,
        directives,
      };
    }

    const directives = this.parseDirectives();
    let typeCondition = null;

    if (this.token.kind === TokenType.NAME && this.token.value === 'on') {
      this.expect(TokenType.NAME);
      typeCondition = this.parseNamedType();
    }

    const selectionSet = this.parseSelectionSet();

    return {
      kind: Kind.InlineFragment,
      typeCondition,
      directives,
      selectionSet,
    };
  }

  parseFragmentDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    if (this.token.value === 'on') {
      this.expect(TokenType.NAME);
    }
    const typeCondition = this.parseNamedType();
    const directives = this.parseDirectives();
    const selectionSet = this.parseSelectionSet();
    return {
      kind: Kind.FragmentDefinition,
      name,
      typeCondition,
      directives,
      selectionSet,
    };
  }

  parseValueLiteral(isConst) {
    const token = this.token;

    switch (token.kind) {
      case TokenType.INT:
        this.expect(TokenType.INT);
        return { kind: Kind.IntValue, value: token.value };
      case TokenType.FLOAT:
        this.expect(TokenType.FLOAT);
        return { kind: Kind.FloatValue, value: token.value };
      case TokenType.STRING:
      case TokenType.BLOCK_STRING:
        this.expect(token.kind);
        return { kind: Kind.StringValue, value: token.value, block: token.kind === TokenType.BLOCK_STRING };
      case TokenType.NAME:
        if (token.value === 'true' || token.value === 'false') {
          this.expect(TokenType.NAME);
          return { kind: Kind.BooleanValue, value: token.value === 'true' };
        }
        if (token.value === 'null') {
          this.expect(TokenType.NAME);
          return { kind: Kind.NullValue };
        }
        this.expect(TokenType.NAME);
        return { kind: Kind.EnumValue, value: token.value };
      case TokenType.BRACKET_L:
        return this.parseList(isConst);
      case TokenType.BRACE_L:
        return this.parseObject(isConst);
      case TokenType.DOLLAR:
        if (!isConst) {
          return this.parseVariable();
        }
        throw new Error(`Unexpected variable in const context at line ${token.line}`);
      default:
        throw new Error(`Unexpected token for value literal: ${token.kind} at line ${token.line}`);
    }
  }

  parseList(isConst) {
    const values = [];
    this.expect(TokenType.BRACKET_L);
    while (this.token.kind !== TokenType.BRACKET_R) {
      values.push(this.parseValueLiteral(isConst));
    }
    this.expect(TokenType.BRACKET_R);
    return {
      kind: Kind.ListValue,
      values,
    };
  }

  parseObject(isConst) {
    const fields = [];
    this.expect(TokenType.BRACE_L);
    while (this.token.kind !== TokenType.BRACE_R) {
      fields.push(this.parseObjectField(isConst));
    }
    this.expect(TokenType.BRACE_R);
    return {
      kind: Kind.ObjectValue,
      fields,
    };
  }

  parseObjectField(isConst) {
    const name = this.parseName();
    this.expect(TokenType.COLON);
    const value = this.parseValueLiteral(isConst);
    return {
      kind: Kind.ObjectField,
      name,
      value,
    };
  }

  parseDirectives() {
    const directives = [];
    while (this.token.kind === TokenType.AT) {
      directives.push(this.parseDirective());
    }
    return directives;
  }

  parseDirective() {
    this.expect(TokenType.AT);
    const name = this.parseName();
    const args = this.token.kind === TokenType.PAREN_L ? this.parseArguments() : [];
    return {
      kind: Kind.Directive,
      name,
      arguments: args,
    };
  }

  parseTypeReference() {
    let type;
    if (this.token.kind === TokenType.BRACKET_L) {
      this.expect(TokenType.BRACKET_L);
      const innerType = this.parseTypeReference();
      this.expect(TokenType.BRACKET_R);
      type = {
        kind: Kind.ListType,
        type: innerType,
      };
    } else {
      type = this.parseNamedType();
    }
    if (this.token.kind === TokenType.BANG) {
      this.expect(TokenType.BANG);
      return {
        kind: Kind.NonNullType,
        type,
      };
    }
    return type;
  }

  parseNamedType() {
    const name = this.parseName();
    return {
      kind: Kind.NamedType,
      name,
    };
  }

  parseName() {
    const token = this.expect(TokenType.NAME);
    return {
      kind: Kind.Name,
      value: token.value,
    };
  }

  parseSchemaDefinition() {
    this.expect(TokenType.NAME);
    const directives = this.parseDirectives();
    this.expect(TokenType.BRACE_L);
    const operationTypes = [];
    while (this.token.kind !== TokenType.BRACE_R) {
      operationTypes.push(this.parseOperationTypeDefinition());
    }
    this.expect(TokenType.BRACE_R);
    return {
      kind: Kind.SchemaDefinition,
      directives,
      operationTypes,
    };
  }

  parseOperationTypeDefinition() {
    const operation = this.expect(TokenType.NAME).value;
    this.expect(TokenType.COLON);
    const type = this.parseNamedType();
    return {
      kind: Kind.OperationTypeDefinition,
      operation,
      type,
    };
  }

  parseScalarTypeDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    const directives = this.parseDirectives();
    return {
      kind: Kind.ScalarTypeDefinition,
      name,
      directives,
    };
  }

  parseObjectTypeDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    const interfaces = this.parseImplementsInterfaces();
    const directives = this.parseDirectives();
    const fields = this.token.kind === TokenType.BRACE_L ? this.parseFieldsDefinition() : [];
    return {
      kind: Kind.ObjectTypeDefinition,
      name,
      interfaces,
      directives,
      fields,
    };
  }

  parseImplementsInterfaces() {
    const types = [];
    if (this.token.kind === TokenType.NAME && this.token.value === 'implements') {
      this.expect(TokenType.NAME);
      if (this.token.kind === TokenType.AMP) {
        this.expect(TokenType.AMP);
      }
      types.push(this.parseNamedType());
      while (this.token.kind === TokenType.AMP) {
        this.expect(TokenType.AMP);
        types.push(this.parseNamedType());
      }
    }
    return types;
  }

  parseFieldsDefinition() {
    const fields = [];
    this.expect(TokenType.BRACE_L);
    while (this.token.kind !== TokenType.BRACE_R) {
      fields.push(this.parseFieldDefinition());
    }
    this.expect(TokenType.BRACE_R);
    return fields;
  }

  parseFieldDefinition() {
    const name = this.parseName();
    const args = this.token.kind === TokenType.PAREN_L ? this.parseArgumentDefinitions() : [];
    this.expect(TokenType.COLON);
    const type = this.parseTypeReference();
    const directives = this.parseDirectives();
    return {
      kind: Kind.FieldDefinition,
      name,
      arguments: args,
      type,
      directives,
    };
  }

  parseArgumentDefinitions() {
    const args = [];
    this.expect(TokenType.PAREN_L);
    while (this.token.kind !== TokenType.PAREN_R) {
      args.push(this.parseInputValueDefinition());
    }
    this.expect(TokenType.PAREN_R);
    return args;
  }

  parseInputValueDefinition() {
    const name = this.parseName();
    this.expect(TokenType.COLON);
    const type = this.parseTypeReference();
    let defaultValue = null;
    if (this.token.kind === TokenType.EQUALS) {
      this.expect(TokenType.EQUALS);
      defaultValue = this.parseValueLiteral(true);
    }
    const directives = this.parseDirectives();
    return {
      kind: Kind.InputValueDefinition,
      name,
      type,
      defaultValue,
      directives,
    };
  }

  parseInterfaceTypeDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    const directives = this.parseDirectives();
    const fields = this.token.kind === TokenType.BRACE_L ? this.parseFieldsDefinition() : [];
    return {
      kind: Kind.InterfaceTypeDefinition,
      name,
      directives,
      fields,
    };
  }

  parseUnionTypeDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    const directives = this.parseDirectives();
    const types = this.token.kind === TokenType.EQUALS ? this.parseUnionMemberTypes() : [];
    return {
      kind: Kind.UnionTypeDefinition,
      name,
      directives,
      types,
    };
  }

  parseUnionMemberTypes() {
    const types = [];
    this.expect(TokenType.EQUALS);
    if (this.token.kind === TokenType.PIPE) {
      this.expect(TokenType.PIPE);
    }
    types.push(this.parseNamedType());
    while (this.token.kind === TokenType.PIPE) {
      this.expect(TokenType.PIPE);
      types.push(this.parseNamedType());
    }
    return types;
  }

  parseEnumTypeDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    const directives = this.parseDirectives();
    const values = this.token.kind === TokenType.BRACE_L ? this.parseEnumValuesDefinition() : [];
    return {
      kind: Kind.EnumTypeDefinition,
      name,
      directives,
      values,
    };
  }

  parseEnumValuesDefinition() {
    const values = [];
    this.expect(TokenType.BRACE_L);
    while (this.token.kind !== TokenType.BRACE_R) {
      values.push(this.parseEnumValueDefinition());
    }
    this.expect(TokenType.BRACE_R);
    return values;
  }

  parseEnumValueDefinition() {
    const name = this.parseName();
    const directives = this.parseDirectives();
    return {
      kind: Kind.EnumValueDefinition,
      name,
      directives,
    };
  }

  parseInputObjectTypeDefinition() {
    this.expect(TokenType.NAME);
    const name = this.parseName();
    const directives = this.parseDirectives();
    const fields = this.token.kind === TokenType.BRACE_L ? this.parseInputFieldsDefinition() : [];
    return {
      kind: Kind.InputObjectTypeDefinition,
      name,
      directives,
      fields,
    };
  }

  parseInputFieldsDefinition() {
    const fields = [];
    this.expect(TokenType.BRACE_L);
    while (this.token.kind !== TokenType.BRACE_R) {
      fields.push(this.parseInputValueDefinition());
    }
    this.expect(TokenType.BRACE_R);
    return fields;
  }

  expect(kind) {
    const token = this.token;
    if (token.kind !== kind) {
      throw new Error(`Expected ${kind}, got ${token.kind} ("${token.value}") at line ${token.line}, column ${token.column}`);
    }
    this.token = this.lexer.next();
    return token;
  }
}

function parse(source) {
  return new Parser(source).parse();
}

export { parse, Parser, Kind };
