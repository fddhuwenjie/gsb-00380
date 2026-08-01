const TokenType = {
  SOF: '<SOF>',
  EOF: '<EOF>',
  BANG: '!',
  DOLLAR: '$',
  AMP: '&',
  PAREN_L: '(',
  PAREN_R: ')',
  SPREAD: '...',
  COLON: ':',
  EQUALS: '=',
  AT: '@',
  BRACKET_L: '[',
  BRACKET_R: ']',
  BRACE_L: '{',
  PIPE: '|',
  BRACE_R: '}',
  NAME: 'Name',
  INT: 'Int',
  FLOAT: 'Float',
  STRING: 'String',
  BLOCK_STRING: 'BlockString',
  COMMENT: 'Comment',
};

class Lexer {
  constructor(source) {
    this.source = source;
    this.pos = 0;
    this.line = 1;
    this.column = 1;
    this.lastToken = null;
  }

  next() {
    this.lastToken = this.readToken();
    return this.lastToken;
  }

  peek() {
    const token = this.readToken();
    this.pos -= token.value ? token.value.length : 1;
    return token;
  }

  readToken() {
    this.skipWhitespaceAndComments();

    if (this.pos >= this.source.length) {
      return this.createToken(TokenType.EOF, '');
    }

    const char = this.source[this.pos];

    switch (char) {
      case '!': return this.createSingleCharToken(TokenType.BANG);
      case '$': return this.createSingleCharToken(TokenType.DOLLAR);
      case '&': return this.createSingleCharToken(TokenType.AMP);
      case '(': return this.createSingleCharToken(TokenType.PAREN_L);
      case ')': return this.createSingleCharToken(TokenType.PAREN_R);
      case ':': return this.createSingleCharToken(TokenType.COLON);
      case '=': return this.createSingleCharToken(TokenType.EQUALS);
      case '@': return this.createSingleCharToken(TokenType.AT);
      case '[': return this.createSingleCharToken(TokenType.BRACKET_L);
      case ']': return this.createSingleCharToken(TokenType.BRACKET_R);
      case '{': return this.createSingleCharToken(TokenType.BRACE_L);
      case '|': return this.createSingleCharToken(TokenType.PIPE);
      case '}': return this.createSingleCharToken(TokenType.BRACE_R);
      case '.':
        if (this.source[this.pos + 1] === '.' && this.source[this.pos + 2] === '.') {
          this.pos += 3;
          this.column += 3;
          return this.createToken(TokenType.SPREAD, '...');
        }
        throw new SyntaxError(`Unexpected character "." at line ${this.line}, column ${this.column}`);
      case '"':
        if (this.source[this.pos + 1] === '"' && this.source[this.pos + 2] === '"') {
          return this.readBlockString();
        }
        return this.readString();
      case '-':
      case '0': case '1': case '2': case '3': case '4':
      case '5': case '6': case '7': case '8': case '9':
        return this.readNumber();
      default:
        if (this.isNameStart(char)) {
          return this.readName();
        }
        throw new SyntaxError(`Unexpected character "${char}" at line ${this.line}, column ${this.column}`);
    }
  }

  skipWhitespaceAndComments() {
    while (this.pos < this.source.length) {
      const char = this.source[this.pos];
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === ',') {
        this.advanceChar(char);
      } else if (char === '#') {
        while (this.pos < this.source.length && this.source[this.pos] !== '\n' && this.source[this.pos] !== '\r') {
          this.advanceChar(this.source[this.pos]);
        }
      } else {
        break;
      }
    }
  }

  advanceChar(char) {
    this.pos++;
    if (char === '\n') {
      this.line++;
      this.column = 1;
    } else if (char === '\r') {
      if (this.source[this.pos] === '\n') {
        this.pos++;
      }
      this.line++;
      this.column = 1;
    } else {
      this.column++;
    }
  }

  createSingleCharToken(type) {
    const char = this.source[this.pos];
    this.pos++;
    this.column++;
    return this.createToken(type, char);
  }

  createToken(type, value) {
    return {
      kind: type,
      value,
      line: this.line,
      column: this.column,
    };
  }

  isNameStart(char) {
    return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_';
  }

  isNameChar(char) {
    return this.isNameStart(char) || (char >= '0' && char <= '9');
  }

  readName() {
    const start = this.pos;
    while (this.pos < this.source.length && this.isNameChar(this.source[this.pos])) {
      this.advanceChar(this.source[this.pos]);
    }
    return this.createToken(TokenType.NAME, this.source.slice(start, this.pos));
  }

  readNumber() {
    const start = this.pos;
    let isFloat = false;

    if (this.source[this.pos] === '-') {
      this.advanceChar('-');
    }

    if (this.source[this.pos] === '0') {
      this.advanceChar('0');
    } else if (this.source[this.pos] >= '1' && this.source[this.pos] <= '9') {
      while (this.pos < this.source.length && this.source[this.pos] >= '0' && this.source[this.pos] <= '9') {
        this.advanceChar(this.source[this.pos]);
      }
    } else {
      throw new SyntaxError(`Invalid number at line ${this.line}, column ${this.column}`);
    }

    if (this.source[this.pos] === '.') {
      isFloat = true;
      this.advanceChar('.');
      if (this.source[this.pos] < '0' || this.source[this.pos] > '9') {
        throw new SyntaxError(`Invalid float at line ${this.line}, column ${this.column}`);
      }
      while (this.pos < this.source.length && this.source[this.pos] >= '0' && this.source[this.pos] <= '9') {
        this.advanceChar(this.source[this.pos]);
      }
    }

    if (this.source[this.pos] === 'e' || this.source[this.pos] === 'E') {
      isFloat = true;
      this.advanceChar(this.source[this.pos]);
      if (this.source[this.pos] === '+' || this.source[this.pos] === '-') {
        this.advanceChar(this.source[this.pos]);
      }
      if (this.source[this.pos] < '0' || this.source[this.pos] > '9') {
        throw new SyntaxError(`Invalid exponent at line ${this.line}, column ${this.column}`);
      }
      while (this.pos < this.source.length && this.source[this.pos] >= '0' && this.source[this.pos] <= '9') {
        this.advanceChar(this.source[this.pos]);
      }
    }

    return this.createToken(isFloat ? TokenType.FLOAT : TokenType.INT, this.source.slice(start, this.pos));
  }

  readString() {
    this.advanceChar('"');
    let value = '';

    while (this.pos < this.source.length) {
      const char = this.source[this.pos];
      if (char === '"') {
        this.advanceChar('"');
        return this.createToken(TokenType.STRING, value);
      }
      if (char === '\\') {
        this.advanceChar('\\');
        const escapeChar = this.source[this.pos];
        switch (escapeChar) {
          case '"': value += '"'; break;
          case '\\': value += '\\'; break;
          case '/': value += '/'; break;
          case 'b': value += '\b'; break;
          case 'f': value += '\f'; break;
          case 'n': value += '\n'; break;
          case 'r': value += '\r'; break;
          case 't': value += '\t'; break;
          case 'u': {
            const hex = this.source.slice(this.pos + 1, this.pos + 5);
            value += String.fromCharCode(parseInt(hex, 16));
            this.pos += 4;
            this.column += 4;
            break;
          }
          default:
            throw new SyntaxError(`Invalid escape sequence "\\${escapeChar}"`);
        }
        this.advanceChar(escapeChar);
      } else if (char === '\n' || char === '\r') {
        throw new SyntaxError('Unterminated string literal');
      } else {
        value += char;
        this.advanceChar(char);
      }
    }
    throw new SyntaxError('Unterminated string literal');
  }

  readBlockString() {
    this.advanceChar('"');
    this.advanceChar('"');
    this.advanceChar('"');
    let value = '';

    while (this.pos < this.source.length) {
      if (this.source[this.pos] === '"' && this.source[this.pos + 1] === '"' && this.source[this.pos + 2] === '"') {
        this.advanceChar('"');
        this.advanceChar('"');
        this.advanceChar('"');
        return this.createToken(TokenType.BLOCK_STRING, this.dedentBlockString(value));
      }
      if (this.source[this.pos] === '\\' && this.source[this.pos + 1] === '"' && 
          this.source[this.pos + 2] === '"' && this.source[this.pos + 3] === '"') {
        value += '"""';
        this.advanceChar('\\');
        this.advanceChar('"');
        this.advanceChar('"');
        this.advanceChar('"');
      } else {
        const char = this.source[this.pos];
        value += char;
        this.advanceChar(char);
      }
    }
    throw new SyntaxError('Unterminated block string');
  }

  dedentBlockString(raw) {
    const lines = raw.split(/\r\n|[\n\r]/g);
    let commonIndent = Infinity;
    
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const indent = line.match(/^[ \t]*/)[0].length;
      if (indent < line.length && indent < commonIndent) {
        commonIndent = indent;
      }
    }

    if (commonIndent !== Infinity) {
      for (let i = 1; i < lines.length; i++) {
        lines[i] = lines[i].slice(commonIndent);
      }
    }

    while (lines.length > 0 && lines[0].trim() === '') {
      lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }

    return lines.join('\n');
  }
}

export { Lexer, TokenType };
