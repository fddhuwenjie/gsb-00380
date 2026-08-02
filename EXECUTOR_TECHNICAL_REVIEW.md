# EXECUTOR_TECHNICAL_REVIEW

本文只审查 [executor.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js) 及其直接协作模块，不修改业务代码或测试代码。所有结论均引用仓库中的实际函数、分支和测试。

## 1. 架构与职责概览

### 1.1 模块边界

| 模块 | 应负责的内容 | 当前实现证据 |
|---|---|---|
| [parser.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js) | 把 GraphQL 文本解析成 AST；只保留语法结构，不解释 schema 字段或权限 | `parseOperationDefinition` 生成 `selectionSet`、`directives`、`variableDefinitions`，见 [parser.js#L93-L126](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js#L93-L126)；字段节点包含 `alias`、`arguments`、`directives`、`selectionSet`，见 [parser.js#L186-L211](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js#L186-L211) |
| [schema.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js) / [schema/index.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js) | 定义对象类型、字段、wrapper 类型、resolver 和字段定义上的 directive 配置；不负责执行字段 | `Post.author` 被定义为 nullable `UserType`，字段配置上挂有 `@auth(role: "admin")`，resolver 使用 `context.loaders.user` 或 store，见 [schema/index.js#L81-L93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93)；wrapper 类型见 [schema.js#L291-L314](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js#L291-L314) |
| [directives.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js) | 注册 directive 定义和 before/after hook；根据字段定义或查询指令在 resolver 前后执行副作用或权限判断 | `applyFieldDirectives` 同时遍历 `fieldDef.directives` 与 `fieldNode.directives`，见 [directives.js#L128-L190](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L128-L190)；`@auth` hook 在无用户或角色不匹配时抛普通 `Error`，见 [directives.js#L249-L262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) |
| [values.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js) | 变量、字面量和输入对象 coercion；提供 `GraphQLError` | HTTP 层使用 `getVariableValues` 和 `validateVariableValues`，见 [index.js#L162-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L162-L186)；`GraphQLError` 只有 `message`、`path`、`extensions`，见 [values.js#L10-L17](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js#L10-L17) |
| [executor.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js) | 收集字段、判断 `@skip/@include`、调用 directive 与 resolver、完成返回类型、组装结果和错误；必须执行 non-null 冒泡和列表路径语义 | 主链路位于 [executor.js#L398-L520](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398-L520)、[executor.js#L285-L314](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L285-L314)、[executor.js#L135-L267](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L267) |

### 1.2 当前执行架构图

```mermaid
flowchart TD
    A[execute<br/>document + operation] --> B[executeSelectionSet<br/>runtimeType + fieldNodes + path]
    B --> C[collectFields<br/>@skip/@include + fragments]
    C --> D[fields by responseName]
    D --> E[executeField per field]
    E --> F[applyFieldDirectives before]
    F --> G[fieldDef.resolve / defaultResolveFn]
    G --> H[applyFieldDirectivesAfter]
    H --> I[completeValueCatchingError]
    I --> J{returnType}
    J -->|NonNull| K[completeValue inner type]
    J -->|List| L[complete each item]
    J -->|Object/Interface/Union| M[executeSelectionSet]
    J -->|Scalar/Enum| N[serialize]
    K --> I
    L --> I
    M --> B
    E --> O[exeContext.errors]
    B --> P[results object]

    style A fill:#bbdefb,color:#0d47a1
    style E fill:#c8e6c9,color:#1a5e20
    style I fill:#fff3e0,color:#e65100
    style O fill:#ffcdd2,color:#b71c1c
```

## 2. 从 selection set 开始的完整调用链

### 2.1 入口：`execute`

入口函数是 [execute](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398-L520)。

1. 创建局部 `errors` 数组，见 [executor.js#L399](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L399)。
2. 遍历 `document.definitions`，选出 operation，并把 fragment 存入 `fragments`，见 [executor.js#L404-L420](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L404-L420)。
3. 收集 operation 声明的变量名，再递归扫描整个 document 中使用到的变量，见 [executor.js#L429-L444](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L429-L444)。这里只检查“变量是否声明”，不做类型、必填或默认值 coercion。
4. 创建 `ExecutionContext`，保存 `schema`、`fragments`、`rootValue`、`contextValue`、`variableValues`、`metrics`、`directiveContext`，并初始化 `exeContext.errors = []`，见 [executor.js#L19-L29](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L19-L29) 与 [executor.js#L457-L465](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L457-L465)。
5. 根据 operation 选择 root type，见 [executor.js#L467-L481](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L467-L481)。
6. 以 `[operation]` 作为 `fieldNodes`、`[]` 作为根 path 调用 [executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L285-L314)，见 [executor.js#L483-L491](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L483-L491)。

HTTP 层在调用 executor 前已经解析变量、校验变量、分析复杂度和深度、创建每请求 DataLoader 与 user context，见 [index.js#L162-L230](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L162-L230)。但如果直接调用 executor 而不是经过 HTTP/`graphql()`，变量不会自动 coercion。

### 2.2 字段收集：`collectFields` 与 `shouldIncludeNode`

[collectFields](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L32-L75) 接收 `runtimeType`、AST `selectionSet`、输出字段 map 和 fragment 访问集合。

- 对 `Kind.Field`：读取 `selection.directives`，调用 [shouldIncludeNode](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96) 处理 `@skip` 和 `@include`，见 [executor.js#L34-L38](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L34-L38)。通过后按 alias 或字段名作为 responseName 分组，见 [executor.js#L39-L43](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L39-L43)。
- 对 `FragmentSpread`：检查 fragment spread 自身的 `@skip/@include`，再通过 [doesFragmentTypeApply](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L98-L111) 判断 type condition，然后递归收集 fragment 内字段，见 [executor.js#L44-L61](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L44-L61)。
- 对 `InlineFragment`：检查 directives 和 type condition 后递归收集，见 [executor.js#L62-L72](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L62-L72)。

关键边界：

- `collectFields` 只识别内置 `@skip/@include`。字段定义上的 `@auth` 不在这里判断，因为它来自 schema field config 而不是查询 AST。
- 查询字段上的自定义 directive 也不会在字段收集阶段排除字段；它们会在 `executeField` 的 before/after hook 阶段执行。
- `shouldIncludeNode` 用 `valueFromAST(arg.value, undefined, exeContext.variableValues)` 读取 `if` 参数，见 [executor.js#L81-L91](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L81-L91)。它不校验 directive 位置或参数类型。
- FragmentDefinition 自身的 directives 没有被检查；当前只检查 fragment spread 上的 directives。

### 2.3 选择集执行：`executeSelectionSet`

[executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L285-L314) 先把多个 merged field node 的 `selectionSet.selections` 摊平成一个临时 selectionSet，见 [executor.js#L286-L294](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L286-L294)。然后：

1. 调用 `collectFields` 得到 `fields`，见 [executor.js#L296-L297](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L296-L297)。
2. 遍历 responseName，构造 `fieldPath = [...path, responseName]`，见 [executor.js#L302-L304](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L304)。
3. 立即调用 [executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L187)，并在 promise resolve 后写入 `results[responseName]`，见 [executor.js#L305-L308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L308)。
4. `await Promise.all(promises)` 后返回 `results`，见 [executor.js#L312-L313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L312-L313)。

这意味着同一选择集内的所有字段都并发启动。对 query 是合理的，但 mutation 根字段也会并发，违反 GraphQL mutation 根字段顺序执行语义。DataLoader 批处理依赖这种“同一 tick 内同时启动多个 loader.load”的行为；列表内部目前却不是这样，见第 7 节。

### 2.4 字段执行：`executeField`

[executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L187) 是 resolver、directive 和 completion 的汇合点。

1. 只取 `fieldNodes[0]` 作为代表节点，见 [executor.js#L136-L138](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L136-L138)。
2. 通过 [getFieldDef](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L316-L345) 找到 schema 字段定义；找不到时 push validation error 并返回 `null`，见 [executor.js#L140-L147](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L140-L147)。
3. 选择 resolver，构造 info，计算参数，见 [executor.js#L149-L151](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L149-L151)。
4. 按顺序执行：
   - `applyFieldDirectives(...)` before resolver，见 [executor.js#L153-L162](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L162)；
   - `resolveFn(source, args, contextValue, info)`，见 [executor.js#L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164)；
   - `applyFieldDirectivesAfter(...)`，见 [executor.js#L166-L175](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L166-L175)；
   - `completeValueCatchingError(...)`，见 [executor.js#L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177)。
5. 任何错误都被同一个 `catch` 捕获，包装成 `GraphQLError(path, extensions || { code: 'INTERNAL_SERVER_ERROR' })`，push 到 `exeContext.errors`，然后返回 `null`，见 [executor.js#L178-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)。

最后这个 catch 是当前 non-null 语义的核心缺陷之一：它不区分字段类型是否为 `GraphQLNonNull`，即使下层 completion 已经正确 rethrow non-null 错误，也会在这里被吞掉并变成 `null`。

### 2.5 值完成：`completeValueCatchingError` 与 `completeValue`

[completeValueCatchingError](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L189-L207) 是 nullable 边界：

- 调用 `completeValue`，见 [executor.js#L190-L191](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L190-L191)。
- 如果捕获 `GraphQLError`，直接 push；否则包装成 `GraphQLError`，见 [executor.js#L192-L201](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L192-L201)。
- 如果 `returnType instanceof GraphQLNonNull`，rethrow 错误；否则返回 `null`，见 [executor.js#L202-L205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L202-L205)。

[completeValue](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L209-L267) 按类型完成：

- `GraphQLNonNull`：先完成 inner type；如果 inner result 是 `null`，抛 non-null 错误，见 [executor.js#L210-L219](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L219)。
- nullable `null`/`undefined`：直接返回 `null`，见 [executor.js#L222-L224](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L222-L224)。
- `GraphQLList`：把非数组包装成单元素数组，然后逐项完成，见 [executor.js#L226-L244](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L226-L244)。
- scalar/enum：调用 `serialize`，见 [executor.js#L246-L248](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L246-L248)。
- interface/union：解析 runtime type，见 [executor.js#L250-L260](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L250-L260)。
- object：递归 `executeSelectionSet`，见 [executor.js#L262-L264](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L262-L264)。

列表分支存在第二个 non-null 缺陷：每个 item 用 `try/catch` 包裹，捕获错误后无条件 `completed.push(null)`，见 [executor.js#L234-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L234-L241)。如果 `itemType` 是 `GraphQLNonNull`，这个 catch 会把本应继续向上冒泡的错误转换成列表中的 `null`，违反 `[T!]` 语义。

## 3. 关键数据流：errors、path、context、variables、null

### 3.1 errors 在哪里创建、传递和输出

| 位置 | 行为 |
|---|---|
| [executor.js#L399](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L399) | `execute` 局部 `errors`，只用于执行前的变量声明检查 |
| [executor.js#L438-L442](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L438-L442) | 未声明变量错误，path 为 `[]` |
| [ExecutionContext.errors](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L26) | 执行期字段错误的主要数组 |
| [executor.js#L141-L145](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L141-L145) | 字段不存在错误，带 field path |
| [executor.js#L179-L184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L179-L184) | directive/resolver/after hook 错误在这里包装并 push |
| [executor.js#L193-L200](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L200) | completion 错误在这里 push |
| [executor.js#L492-L499](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L492-L499) | 顶层 catch，`unshift` 错误并设置 `data = null`；由于 `executeField` 当前吞掉所有错误，这里很少能接到 non-null 冒泡 |
| [executor.js#L501-L509](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L501-L509) | 最终把 `GraphQLError` 映射成 `{ message, path, extensions }` |

错误顺序当前不稳定：字段并发执行，`exeContext.errors.push(...)` 发生在各 promise 的完成顺序中，不一定是查询文本顺序。

### 3.2 path 在哪里创建、追加和传递

- 根 path 是 `[]`，由 [executor.js#L485-L491](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L485-L491) 传入。
- 字段响应路径追加 responseName，见 [executor.js#L303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303)。
- 列表元素追加数字索引，见 [executor.js#L233](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L233)。
- resolver/directive 错误使用字段 path，见 [executor.js#L181](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L181)。
- completion 错误使用当前 path，见 [executor.js#L198](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L198)。
- non-null 错误复用发生错误的字段 path，见 [executor.js#L213-L217](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L213-L217)。这符合“错误定位在实际出错字段，null 向父级冒泡”的方向。

### 3.3 context 在哪里创建、传递或丢失

HTTP 层每请求创建 context：

- `createLoaders()` 创建 `user`、`post`、`postsByAuthor` loader 和 metrics，见 [index.js#L206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206) 与 [loaders.js#L20-L47](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/loaders.js#L20-L47)。
- `contextValue` 包含 `req`、`res`、`loaders`、`user`，见 [index.js#L209-L214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L209-L214)。
- `directiveContext` 持有全局 `directiveRegistry` 和每请求 `cacheControl`，见 [index.js#L216-L219](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L216-L219)。

executor 内 context 传递到：

- before directive：[executor.js#L160](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L160)；
- resolver：[executor.js#L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164)；
- after directive：[executor.js#L173](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L173)；
- abstract type resolver：[executor.js#L252](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L252)。

容易丢失的点：

- [graphql()](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/index.js#L6-L32) 解构了 `loaders`，并传给 `execute`，见 [graphql/index.js#L7-L20](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/index.js#L7-L20)，但 `execute` 签名不接收 `loaders`，见 [executor.js#L398](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398)。这个 API 参数会被静默忽略；HTTP 路径因为把 loaders 放在 `contextValue` 中才生效。
- `applyFieldDirectives` 返回 `{ cacheControl }`，见 [directives.js#L189](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L189)，但 `executeField` 没有接收返回值，见 [executor.js#L154-L162](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154-L162)。当前只有传入共享 `directiveContext.cacheControl` 的原地修改能保留。
- [buildResolveInfo](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L360-L373) 中 `fieldNodes: []` 且 `operation: null`，resolver/directive 通过 info 读取字段节点或 operation 时会丢信息。

### 3.4 variables 在哪里进入、转换和绕过

- HTTP 层调用 `getVariableValues(schema, operation, variables || {})` 做 coercion，见 [index.js#L162-L174](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L162-L174)。
- HTTP 层再调用 `validateVariableValues`，见 [index.js#L176-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L176-L186)。
- executor 只是把传入的 `variableValues` 存入 `ExecutionContext`，见 [executor.js#L457-L465](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L457-L465)。
- 参数通过 [getArgumentValues](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L113-L133) 使用 `valueFromAST(argNode, argDef.type, variableValues)` 转换，见 [executor.js#L121-L130](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L121-L130)。
- `@skip/@include` 通过 `valueFromAST(..., exeContext.variableValues)` 读取变量，见 [executor.js#L83-L90](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L83-L90)。
- directive 参数转换在 [directives.js#L106-L126](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L106-L126)。

缺口：executor 自身 import 了 `getVariableValues`，见 [executor.js#L16](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L16)，但没有使用。因此直接调用 `execute` 时，变量类型错误、缺失必填变量和默认值可能被延迟到参数/指令阶段，甚至产生不一致结果。

### 3.5 null 在哪里产生、返回或应冒泡

| 位置 | null 语义 |
|---|---|
| [defaultResolveFn](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L347-L358) | `source == null` 返回 `null`；对象字段不存在时返回 `undefined`，后续在 nullable completion 中变成 `null` |
| [executor.js#L146](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L146) | 字段不存在返回 `null` |
| [executor.js#L185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L185) | 所有 resolver/directive/completion 错误都返回 `null`，不考虑 non-null |
| [executor.js#L205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L205) | nullable completion 错误返回 `null` |
| [executor.js#L222-L224](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L222-L224) | nullable 类型遇到 `null`/`undefined` 直接返回 `null` |
| [executor.js#L212-L218](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L212-L218) | non-null 类型发现 `completed === null` 时本应抛错冒泡 |
| [executor.js#L240](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L240) | 列表元素错误被压成 `null`，包括 non-null item 错误 |

## 4. `test/newFeatures.test.js` 中字段级 `@auth` 失败用例根因追踪

### 4.1 测试覆盖事实

[newFeatures.test.js](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js) 当前只有一个明确的 `@auth` 失败用例：无角色 header 访问 `post.author`，见 [newFeatures.test.js#L527-L546](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L527-L546)。同文件还有一个 admin 成功用例，见 [newFeatures.test.js#L548-L566](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L548-L566)。

代码中的 `@auth` hook 实际有两个失败分支：

1. `!context.user`：未认证，见 [directives.js#L254-L256](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L254-L256)；
2. `user.role !== requiredRole`：已认证但角色错误，见 [directives.js#L258-L260](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L258-L260)。

现有测试只断言第一个分支。第二个分支需要用 `x-user-role: user` 之类的错误角色请求补充测试。

### 4.2 查询和 schema 事实

失败用例查询：

```graphql
query {
  post(id: "1") {
    title
    author {
      name
    }
  }
}
```

对应 schema：

- `Query.post` 返回 nullable `PostType`，resolver 为 `store.getPost(args.id)`，见 [schema/index.js#L151-L158](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L151-L158)。
- `Post.author` 返回 nullable `UserType`，字段定义上有 `@auth(role: "admin")`，resolver 使用 `context.loaders.user.load(post.authorId)` 或 `store.getUser(post.authorId)`，见 [schema/index.js#L81-L93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93)。
- HTTP 无 `x-user-role` header 时 `contextValue.user = null`，见 [index.js#L209-L214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L209-L214)。
- 错误角色 header 时 `contextValue.user = { role: "user" }`，仍不等于 `"admin"`。

### 4.3 parser、schema、directive、executor 的职责分离

- parser：正确生成 `post`、`title`、`author`、`name` 的字段 AST；查询文本中没有 `@auth`，所以 parser 不会也不应该产生权限判断。
- schema：正确声明 `Post.author.directives` 中包含字段定义级 `@auth`，并把字段类型标为 nullable `UserType`。
- directive：`applyFieldDirectives` 在字段定义 directive 循环中找到 `auth`，读取参数 `role = "admin"`，调用 `authHooks.before`，见 [directives.js#L162-L180](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L162-L180)。
- executor：负责调用 directive、捕获 hook 错误、记录 path、决定字段结果是否为 `null` 或继续冒泡。

### 4.4 未认证分支逐步追踪

1. 根选择集收集到 `post`。
2. `executeField` 解析 `post`，resolver 返回 id 为 `"1"` 的 post。
3. `completeValue(PostType)` 进入对象分支，递归执行 `post` 的子选择集。
4. 子选择集并发收集 `title` 和 `author`。
5. 对 `author`，`fieldPath` 是 `["post", "author"]`，见 [executor.js#L303-L305](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303-L305)。
6. `executeField` 调用 `applyFieldDirectives`，见 [executor.js#L153-L162](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L162)。
7. `applyFieldDirectives` 遍历 `fieldDef.directives`，找到 `auth` 并执行 hook，见 [directives.js#L162-L180](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L162-L180)。
8. `authHooks.before` 读取 `context.user`，因为无 header 所以为 `null`，抛出普通 `Error("Unauthorized: Authentication required")`，见 [directives.js#L250-L256](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L250-L256)。
9. 异常回到 `executeField` 的 catch，被包装为：
   - `message: "Unauthorized: Authentication required"`；
   - `path: ["post", "author"]`；
   - `extensions: { code: "INTERNAL_SERVER_ERROR" }`，因为原始 `Error` 没有 `extensions`；
   见 [executor.js#L178-L184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L184)。
10. `executeField` 返回 `null`，见 [executor.js#L185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L185)。
11. 因为错误发生在 resolver 调用之前，`Post.author` resolver 不会执行，`author { name }` 子选择集也不会执行。
12. `Post.author` 是 nullable，所以当前 `data.post.author = null` 是正确结果；错误应出现在 `errors[].path = ["post", "author"]`。

实际运行证据与上述一致：无 header 响应包含 `errors[0].path = ["post","author"]`、`data.post.author = null`，但错误码是 `INTERNAL_SERVER_ERROR`。

### 4.5 错误角色分支逐步追踪

该分支与未认证分支只有第 8 步不同：

1. HTTP 层把 `x-user-role: user` 转成 `contextValue.user = { role: "user" }`，见 [index.js#L209-L214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L209-L214)。
2. `authHooks.before` 通过 `!user` 检查，但在 `user.role !== requiredRole` 分支抛出 `Error('Forbidden: Requires role "admin"')`，见 [directives.js#L258-L260](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L258-L260)。
3. executor 的最小错误分支仍是 [executor.js#L178-L185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)：普通错误被包装为 `INTERNAL_SERVER_ERROR`，字段返回 `null`。
4. 因为 `Post.author` 是 nullable，数据形状仍正确；但错误语义不正确，应该是授权类错误码，而不是内部服务错误。

### 4.6 最小错误分支结论

- 拒绝访问的根因不在 parser，也不在 schema 类型系统；根因是 `@auth` before hook 按设计抛错。
- executor 的最小问题分支是 [executor.js#L178-L185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)：它把所有异常都归为 `INTERNAL_SERVER_ERROR`，并对 non-null 和 nullable 字段一律返回 `null`。
- 对当前 `Post.author: UserType` nullable 场景，`author = null` 是正确的；错误分类不正确。如果同样的 `@auth` 放在 non-null 字段上，当前实现会返回非法的 non-null `null`，这是第 5 节的同一根因。
- directive 模块也有问题：`authHooks` 抛的是普通 `Error`，没有 `GraphQLError` 和授权错误码，见 [directives.js#L249-L262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262)。

## 5. non-null 列表中第二个元素的 non-null 子字段抛错：手工推演

### 5.1 假设的最小 schema 和查询

```graphql
type Query {
  items: [Item!]!
}

type Item {
  name: String!
}
```

```graphql
query {
  items {
    name
  }
}
```

resolver 行为：

- `Query.items` 返回 `[{ id: 1, name: "a" }, { id: 2, name: "b" }]`；
- 第一个 `Item.name` 正常返回 `"a"`；
- 第二个 `Item.name` 抛错 `boom`。

### 5.2 规范期望

- `boom` 是字段 `items[1].name` 的执行错误，所以 `errors[0].path` 应为 `["items", 1, "name"]`。
- `name` 是 `String!`，错误后该字段不能为 `null`，因此其父对象 `items[1]` 必须变为 `null`。
- 列表元素类型是 `Item!`，列表不能包含 `null`，因此整个列表 `items` 必须变为 `null`。
- 字段 `items` 是 `[Item!]!`，不能返回 `null`，因此根字段无法满足 non-null，最终 `data` 必须为 `null`。

期望结果：

```json
{
  "errors": [
    {
      "message": "boom",
      "path": ["items", 1, "name"],
      "extensions": { "code": "INTERNAL_SERVER_ERROR" }
    }
  ],
  "data": null
}
```

### 5.3 当前实现的实际结果

用等价的最小内存 schema 直接调用 [execute](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398-L520) 复现，当前返回：

```json
{
  "errors": [
    {
      "message": "boom",
      "path": ["items", 1, "name"],
      "extensions": { "code": "INTERNAL_SERVER_ERROR" }
    }
  ],
  "data": {
    "items": [
      { "name": "a" },
      { "name": null }
    ]
  }
}
```

这同时违反三层约束：

1. `name: String!` 位置出现了 `null`；
2. `Item!` 列表元素本应触发父级冒泡；
3. `[Item!]!` 根字段本应使 `data = null`。

### 5.4 逐行对照当前实现

1. `executeField(items)` 调用 resolver 得到数组，然后调用 `completeValueCatchingError`，见 [executor.js#L164-L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164-L177)。
2. `items` 返回类型是 `GraphQLNonNull(GraphQLList(GraphQLNonNull(Item)))`。`completeValue` 进入 NonNull 分支，递归完成 inner list，见 [executor.js#L210-L211](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L211)。
3. List 分支得到 `itemType = GraphQLNonNull(Item)`，遍历第二个元素时构造 `itemPath = ["items", 1]`，见 [executor.js#L226-L237](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L226-L237)。
4. 完成 `Item!` 时进入 object 分支，递归执行该 item 的选择集，见 [executor.js#L262-L264](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L262-L264)。
5. item 选择集中执行 `name`，path 为 `["items", 1, "name"]`。resolver 抛错。
6. 错误进入 `executeField` 的 catch，push 错误后直接返回 `null`，见 [executor.js#L178-L185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)。这是第一处断点：`name` 是 `String!`，错误应让父对象 `Item` 失败，但这里把字段结果固定为 `null` 并完成了对象选择集。
7. `executeSelectionSet` 把 `results.name = null` 并返回 `{ name: null }`，见 [executor.js#L305-L313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L313)。
8. 返回到 `Item!` 的 NonNull 包装时，`completed` 是对象而不是 `null`，所以 [executor.js#L212-L218](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L212-L218) 的 non-null 检查不会触发。这是第二处断点：non-null 检查只看当前字段是否返回 `null`，无法感知子选择集中的 non-null 字段已经失败。
9. 列表分支收到 item 对象并 push 到数组，见 [executor.js#L235-L238](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L235-L238)。
10. 如果子字段不是抛错而是 resolver 返回 `null`，`completeValueCatchingError(String!)` 会在 [executor.js#L202-L204](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L202-L204) rethrow，但列表 catch 又在 [executor.js#L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 把错误压成 `null`。因此即使修复 `executeField`，列表 catch 仍会阻断 `[T!]` 冒泡。

结论：必须同时修正“字段级 non-null 错误向上抛”和“列表 non-null item 错误不被转成 null”两个分支，才能得到规范结果。

## 6. 风险排序与相互影响

### 风险 1：non-null 冒泡被吞，返回非法数据（最高）

证据：

- `executeField` catch 无条件返回 `null`：[executor.js#L178-L185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)。
- 列表 catch 无条件把 item 错误转成 `null`：[executor.js#L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241)。
- NonNull 只检查当前 completed 值是否为 `null`：[executor.js#L210-L219](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L219)。

影响：

- 客户端可能在 `String!`、`Item!`、`[Item!]!` 位置收到 `null`。
- `@auth`、DataLoader、resolver、scalar serialization 的错误都可能被限制在局部，而没有按 non-null 向上冒泡。
- 这是数据完整性问题，优先级高于错误码或性能。

### 风险 2：mutation 根字段并发执行

证据：`executeSelectionSet` 不区分 query/mutation，始终为每个字段创建 promise 并 `Promise.all`，见 [executor.js#L300-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L300-L312)。

影响：

- 多个 mutation root field 应按顺序执行，但当前会同时启动。
- 依赖前一个 mutation 副作用的后一个 mutation 可能读到旧数据。
- 修复 non-null 时如果引入 rejection 传播，也必须明确 mutation 串行语义，否则会放大竞态。

### 风险 3：字段并发导致错误顺序和结果 key 顺序不稳定

证据：

- 每个字段 resolve 后才写入 `results[responseName]`，见 [executor.js#L305-L308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L308)。
- 错误在异步 catch 中 `push`，见 [executor.js#L184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L184) 与 [executor.js#L194-L200](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L194-L200)。

影响：

- 慢字段先完成时先写入 object key，JSON key 顺序可能随 resolver 耗时变化。
- 多个字段错误时，`errors` 顺序取决于 promise 完成顺序，快照测试会偶发失败。
- query 字段仍应并发以保证 DataLoader 批处理，不能用串行执行来换取顺序。

### 风险 4：directive 时机与错误分类不清

证据：

- before directive 在 resolver 前执行：[executor.js#L153-L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L164)。
- after directive 在 resolver 后、completion 前执行：[executor.js#L166-L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L166-L177)。
- `authHooks` 抛普通错误：[directives.js#L249-L262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262)。
- executor 统一包装成 `INTERNAL_SERVER_ERROR`：[executor.js#L179-L183](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L179-L183)。
- `applyFieldDirectives` 对 query directives 和 schema field directives 都执行 hook，但没有校验 directive location，见 [directives.js#L135-L187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L135-L187)。

影响：

- 未认证/越权会被误报为内部错误。
- 未来如果查询中写 `@auth`，即使其 location 是 `FIELD_DEFINITION`，hook 也可能执行。
- after hook 可在 completion 前改写结果；若它抛错，也必须进入同一 non-null 传播逻辑。

### 风险 5：列表逐项串行完成，破坏跨 item 的 DataLoader 批处理

证据：

- 列表使用 `for` 循环并在每次循环 `await completeValueCatchingError(...)`，见 [executor.js#L232-L237](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L237)。
- `Post.author` resolver 在每个 item 内调用 `context.loaders.user.load(post.authorId)`，见 [schema/index.js#L87-L91](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L87-L91)。
- DataLoader 默认用 microtask 调度批次，见 [dataloader.js#L7](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L7) 和 [dataloader.js#L21-L37](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L21-L37)。

影响：

- 处理 `posts { author { name } }` 时，第一个 post 的 author 子树完成后才开始第二个 post，导致每个 author loader 可能单独成批。
- 为了修复 DataLoader 批处理，列表 item 应并发启动；但并发后错误顺序和 non-null rejection 需要重新设计。
- 一旦 non-null 冒泡导致父级置空，已经启动的 DataLoader 批次仍会继续执行；这通常不影响正确性，但会浪费工作并可能继续向 `errors` 追加错误。

### 风险 6：executor 自身不做变量 coercion/validation

证据：executor import 了 `getVariableValues` 但未使用，见 [executor.js#L16](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L16)；创建 `ExecutionContext` 时直接使用传入变量，见 [executor.js#L457-L465](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L457-L465)。

影响：HTTP 路径相对安全，但直接执行器调用、订阅事件执行和测试辅助路径可能绕过变量校验。

### 风险 7：info 不完整，影响 resolver/directive 生态

证据：[buildResolveInfo](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L360-L373) 设置 `fieldNodes: []`、`operation: null`。

影响：需要读取选择集或 operation 的 directive/resolver 会得到错误信息。这与字段收集、after hook 和未来的 stitching/DataLoader 优化都有交互。

## 7. 最小修复顺序与每一步应增加的测试

### 阶段 1：修复 non-null 传播（必须先做）

目标：让 resolver/directive/scalar/list 的错误在 non-null 边界正确 rethrow，直到遇到 nullable 父级或根 data。

最小修复点：

1. `executeField` 不应在所有情况下都返回 `null`。字段 resolver/directive 错误记录后，需要按 `fieldDef.type` 决定：nullable 返回 `null`，non-null rethrow。
2. `completeValueCatchingError` 的 NonNull rethrow 不能再被 `executeField` 吞掉。
3. `executeSelectionSet` 需要能感知子字段 non-null rejection：其他同级别字段可以继续执行或等待，但一旦有 non-null 字段失败，父对象必须返回 `null`/rethrow。
4. 列表分支不能在 [executor.js#L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 无条件 push `null`；nullable item 返回 `null`，non-null item 必须 rethrow。
5. 避免重复生成 non-null 错误：原始字段错误已经记录时，冒泡过程不应再额外添加一条“Cannot return null”错误；只有 resolver 正常返回 `null` 且字段为 non-null 时才生成该错误。

必须增加的测试：

- `String!` 子字段 resolver 抛错，父对象是 nullable：父对象为 `null`，错误 path 是子字段 path。
- `String!` 子字段 resolver 返回 `null`：生成 non-null 错误并冒泡。
- `[Item!]!` 第二个元素的 non-null 子字段抛错：断言 `data === null`，错误 path 为 `["items", 1, "name"]`，且不能出现 `{ "name": null }`。
- `[Item!]` nullable 列表字段、同样错误：断言 `data.items === null`，根 data 对象保留。
- `[Item]!` 中第二个元素的 nullable 子字段抛错：列表保留，第二个元素为 `null`。
- 字段定义级 `@auth` 加在 non-null 字段上：未授权时 null 必须冒泡到最近 nullable 父级或根 data，不能在 non-null 位置留下 `null`。

### 阶段 2：修复 directive 错误语义和位置约束

目标：权限错误不再被归类为内部错误，并确保 directive 在正确位置执行。

最小修复点：

1. 让 `authHooks` 抛 `GraphQLError` 或等价错误，携带 `UNAUTHENTICATED`/`FORBIDDEN` 之类的 extensions。
2. executor 保留已有 `GraphQLError.extensions`，不要无条件覆盖成 `INTERNAL_SERVER_ERROR`。
3. `applyFieldDirectives` 应区分 query directive 与 field definition directive 的 location；至少不能对 location 不匹配的 directive 执行业务 hook。
4. 修正 `buildResolveInfo.fieldNodes` 和 `operation`，供 before/after hook 使用。

必须增加的测试：

- 无 header 访问 `Post.author`：断言 `errors[0].path = ["post","author"]`、`extensions.code = "UNAUTHENTICATED"`、`data.post.author = null`。
- `x-user-role: user` 访问 `Post.author`：断言 `extensions.code = "FORBIDDEN"`、message 为角色错误、path 正确。这是当前 [newFeatures.test.js](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js) 缺失的第二个失败分支。
- 查询中错误放置 `@auth`：根据项目选择，断言返回 validation 错误，或断言 hook 不执行；不要默默执行位置错误的 directive。
- after hook 读取 `info.fieldNodes`：断言能拿到真实字段节点。

### 阶段 3：修复 mutation 顺序，同时保留 query 并发

目标：mutation 根字段串行，query 字段仍并发以支持 DataLoader。

最小修复点：

1. 把 operation 放进 `ExecutionContext` 或传给 `executeSelectionSet`。
2. 根 mutation selection set 按字段顺序串行执行；nested object field 仍按 query 语义并发。
3. 构造返回结果时按 responseName 顺序赋值，避免 key 顺序随 resolver 完成时间变化。

必须增加的测试：

- 一个 mutation 中包含两个 root field，第二个依赖第一个的副作用或共享计数器；断言执行顺序稳定。
- query 中两个慢字段仍可并发完成；可用执行时间窗口断言。
- 多个字段同时报错时，断言 errors 顺序有确定策略（建议按查询字段顺序稳定输出）。

### 阶段 4：并发列表项并恢复 DataLoader 批处理

目标：列表内同名字段能在同一 tick 内启动，从而让 DataLoader 合批，同时不破坏 non-null 语义。

最小修复点：

1. 在 non-null 传播逻辑稳定后，把列表 item 的启动从串行 `for await` 改为并发收集结果。
2. 使用与 `executeSelectionSet` 一致的错误聚合策略：等待所有 item，收集错误；non-null item 失败时让列表字段失败。
3. 确保 rejected DataLoader promise 的错误能进入字段错误路径，并按 non-null/nullability 冒泡。

必须增加的测试：

- 查询 `posts { author { id name } }`，断言 `user` DataLoader 对所有 post author 只触发一个批次或按预期合批。
- 列表中第二个 item 的 DataLoader reject：nullable item 返回 `null`，non-null item 冒泡。
- 一个 item 失败后，其他 item 的错误仍被记录并输出；断言错误 path 包含正确索引。

### 阶段 5：补齐 executor 输入校验和 info 数据

目标：让 executor 自身成为可靠边界，而不是依赖 HTTP 层先做所有变量处理。

最小修复点：

1. 在 `execute` 内统一调用变量 coercion/validation，或明确文档化要求调用方负责并删除未使用 import。
2. 修正 `collectUsedVariables` 的 operation/fragment 作用域。
3. 检查 merged field nodes 的参数一致性；至少不要只使用第一个 field node 的参数而忽略其他同名字段。
4. 补齐 `buildResolveInfo` 的 `fieldNodes`、`operation`、`path` 对象形态（如项目需要兼容标准 info）。

必须增加的测试：

- 直接调用 `execute`，缺失必填变量：返回 `BAD_USER_INPUT`，`data: null`。
- fragment 中声明变量但未被当前 operation 使用：不应错误归因到当前 operation。
- 同 responseName 的 merged field 参数不一致：应返回明确验证错误。
- resolver/directive 读取 `info.fieldNodes.length` 和 `info.operation.operation`：断言返回真实值。

## 8. 最重要结论

1. 当前最严重的问题不是 `@auth` 拒绝本身，而是 [executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 和列表 [catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 吞掉 non-null 错误，导致 executor 可能返回违反 schema 的 `null`。
2. 字段级 `@auth` 的拒绝发生在 resolver 之前的 directive before hook；当前 nullable `Post.author` 返回 `null` 是正确的，但错误被错误分类为 `INTERNAL_SERVER_ERROR`。
3. 对 `[Item!]!` 第二个元素的 non-null 子字段抛错，规范期望是 `data: null` 且错误 path 为 `["items", 1, "name"]`；当前实际返回 `[{ "name": "a" }, { "name": null }]`。
4. 最小修复顺序必须是：先修 non-null 传播，再修 directive 错误码/位置，再修 mutation 顺序，最后优化列表并发和 DataLoader 批处理；否则后两项会放大数据正确性和错误顺序问题。

## 9. 根因复核与最小修复边界

### 9.1 复核方法与证据

本轮未修改业务代码或测试代码，只重新读取真实代码路径，并用一次性 `node --input-type=module` 脚本直接调用 [parse](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js)、[execute](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398-L520) 与仓库内 [schema](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js)，核验结果如下：

- `contextValue.user = null` 时，返回错误 `Unauthorized: Authentication required`，path 为 `["post","author"]`，`data.post.author = null`。
- `contextValue.user = { role: "user" }` 时，返回错误 `Forbidden: Requires role "admin"`，path 为 `["post","author"]`，`data.post.author = null`。
- `contextValue.user = { role: "admin" }` 时，没有错误，返回 `data.post.author.name = "Alice"`。
- 最小 `[Item!]! -> Item.name: String!` 抛错场景中，当前返回 `data.items = [{"name":"a"},{"name":null}]`，错误 path 为 `["items",1,"name"]`。
- 额外核验 `Child.name: String!` 返回 `null` 的对象路径时，发现同一个 non-null 错误会被重复记录；这说明当前错误传播除了被吞，还存在重复 push 的问题。

需要修正上一轮措辞：[newFeatures.test.js](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js) 当前只有一个明确的 `@auth` 失败测试，即未认证分支，见 [newFeatures.test.js#L527-L546](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L527-L546)；错误角色分支只存在于 [authHooks](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) 的代码路径中，现有测试没有单独覆盖。上一轮“两个失败用例”应理解为“两个失败分支”，不是文件中已有两个红测。

### 9.2 真实调用路径复核

```mermaid
sequenceDiagram
    participant P as parser
    participant S as schema
    participant D as directives
    participant E as executor.executeField
    participant C as completeValue / SelectionSet

    P->>P: parseField 生成字段 AST、查询 directives、selectionSet
    S->>S: Post.author 声明 type=UserType 且 fieldDef.directives=[@auth]
    E->>E: executeSelectionSet 为 author 追加 fieldPath ["post","author"]
    E->>D: applyFieldDirectives(fieldDef.directives)
    D-->>E: authHooks.before 抛普通 Error
    E->>E: catch 中 new GraphQLError(error.message, path, extensions)
    E->>E: exeContext.errors.push(graphQLError)
    E->>E: return null
    Note over E,C: Post.author 是 nullable，null 停留在这里；<br/>若是 non-null，本应继续向父级冒泡
```

字段级 directive 当前执行阶段的复核结论：

1. parser 只解析查询文本上的 directives。字段节点中 `directives = this.parseDirectives()` 发生在 [parser.js#L199-L209](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js#L199-L209)。当前查询 `author { name }` 没有写 `@auth`，所以 parser 产出的 `author` 字段 AST 不包含 `@auth`。
2. schema 持有字段级 directive 配置。`Post.author` 的 `type: UserType`、`directives: [{ name: "auth", role: "admin" }]` 和 resolver 定义在 [schema/index.js#L81-L93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93)。
3. 字段收集阶段只处理 `@skip/@include`。`collectFields` 调用 `shouldIncludeNode` 决定字段是否进入执行 map，见 [executor.js#L32-L43](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L32-L43) 与 [executor.js#L77-L96](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96)。字段定义上的 `@auth` 不在这里执行。
4. 字段级 `@auth` 在 resolver 之前执行。`executeField` 先 `await applyFieldDirectives(...)`，然后才 `await resolveFn(...)`，见 [executor.js#L153-L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L164)。
5. `applyFieldDirectives` 先遍历查询 directives，再遍历 `fieldDef.directives`，并对注册了 before hook 的 directive 执行 hook，见 [directives.js#L135-L187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L135-L187)。
6. `@auth` 的两个失败分支都在 before hook 内：无 user 抛 `Unauthorized`，角色不匹配抛 `Forbidden`，见 [directives.js#L249-L260](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L260)。

错误对象进入结果的复核结论：

- `authHooks.before` 抛出的是普通 `Error`，不是 [GraphQLError](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js#L10-L17)，因此没有 path 和授权错误扩展。
- 错误在 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 被转换成 `new GraphQLError(error.message || String(error), path, error.extensions || { code: 'INTERNAL_SERVER_ERROR' })`。
- 该 GraphQLError 被 push 到 `exeContext.errors`，最后在 [execute 结果映射](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L501-L509) 输出为 `{ message, path, extensions }`。
- 因此 `@auth` 错误的 `extensions.code` 当前是 `INTERNAL_SERVER_ERROR`，不是认证/授权语义码。

`errors.path` 形成位置的复核结论：

- 根 path 是 [execute](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L485-L491) 传入的 `[]`。
- 对象字段 path 在 [executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L305) 中通过 `const fieldPath = [...path, responseName]` 形成。
- 列表元素 path 在 [completeValue 列表分支](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L237) 中通过 `const itemPath = [...path, i]` 形成。
- `@auth` 错误发生在 `author` 字段执行阶段，所以 path 使用已经形成的 `["post","author"]`；它不会进入 `author.name`，因为 resolver 和子选择集没有执行。

non-null 子字段失败后 null 冒泡父级的复核结论：

- 如果失败字段是 `items[1].name: String!`，错误 path 应保持 `["items",1,"name"]`。
- `name` 不能为 `null`，所以父对象 `items[1]` 必须变为 `null`。
- 如果列表元素类型是 `Item!`，列表不能包含 `null`，所以父列表 `items` 必须变为 `null`。
- 如果字段 `items` 自身是 `[Item!]!`，字段不能为 `null`，所以冒泡继续到最近的 nullable 父级；若根字段就是该 non-null 字段，则最终 `data = null`。
- 当前实现停在 `{ name: null }`，因为 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 直接返回 `null`，而 [executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L313) 只把它当普通字段结果写入对象。

### 9.3 逐项复核表

| 场景 | 入口 | 实际分支 | 当前结果 | 规范期望 | 根因归属 | 最小修复位置 | 不应改动的边界 |
|---|---|---|---|---|---|---|---|
| 无用户访问 `Post.author` | HTTP/直接 executor 执行到 `post.author` | [authHooks.before](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L254-L256) 抛普通 `Error`，被 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 捕获 | `errors[0].path=["post","author"]`，`data.post.author=null`，`code=INTERNAL_SERVER_ERROR` | nullable `Post.author` 可以为 `null`；path 正确；错误应是认证类，而不是内部错误 | directive 抛错缺少 GraphQLError/extensions；executor 把普通错误归类为内部错误 | [authHooks](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) 抛出带授权扩展的错误；executor 保留已有 extensions | 不应把 parser 改成识别 schema 字段上的 `@auth`；不应改 `Post.author` 为 non-null；不应让 resolver 自己处理权限 |
| 错误角色访问 `Post.author` | 同上，context user 为非 admin | [authHooks.before](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L258-L260) 抛 `Forbidden`，executor 同一路径包装 | `errors[0].path=["post","author"]`，`data.post.author=null`，`code=INTERNAL_SERVER_ERROR` | nullable 字段为 `null`；错误码应为 forbidden/forbidden access | 同一场景的第二个 hook 分支；现有测试未单独覆盖该分支 | directive 抛错误类型；executor 保留 extensions；补一条错误角色测试 | 不应要求 parser 产生权限判断；不应在 schema resolver 中重复角色判断 |
| admin 访问 `Post.author` | executor before hook 通过 | `authHooks.before` 不抛错；随后执行 [Post.author resolver](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L87-L92) | 返回 `data.post.author.name="Alice"` | 行为正确 | 无需修复 | 保持现有时机：before hook 在 resolver 前 | 不应为了修错误分类而改变通过场景的 resolver 行为 |
| `[Item!]!` 第二个元素的 `name: String!` 抛错 | [completeValue](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L209-L267) 完成列表和对象 | 子字段错误进入 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 返回 `null`；列表 catch 在 [executor.js#L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 也吞错 | `data.items=[{"name":"a"},{"name":null}]`，错误 path 正确 | `data=null`，错误 path 仍为 `["items",1,"name"]` | executor non-null 传播：字段错误不能无条件返回 `null`；non-null item 错误不能被列表 catch 转成 `null` | [executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)、[completeValue NonNull](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L219)、[completeValue List](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L243)、[executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L299-L313) | 不应通过修改 schema 把 `String!`、`Item!` 或 `[Item!]!` 改松来让当前输出合法；不应改变 parser 的 AST 结构 |
| non-null 子字段 resolver 返回 `null` 而不是抛错 | completion 进入 `String!` NonNull 包装 | [completeValueCatchingError](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L189-L207) 对 NonNull rethrow，但对象字段外层又被 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 吞为 `null` | 复核中出现重复 errors，且父对象是否为 `null` 取决于类型组合；传播不可靠 | 记录一次字段错误，path 指向出错字段；null 按 non-null 包装向上冒泡 | executor 的错误记录职责和传播职责耦合，导致重复 push/重复 catch | 统一字段执行与 completion 的错误边界，确保同一原始错误只记录一次，并由 NonNull 边界决定 rethrow | 不应让 parser 或 schema 阻止 resolver 返回 `null`；这是 executor completion 责任 |
| `@skip/@include` 字段判断 | [collectFields](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L32-L75) | [shouldIncludeNode](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96) 直接基于查询 directive 判断是否收集字段 | 字段不进入 `fields`，后续 resolver/directive 不执行 | 行为方向正确；这是查询执行内置指令，不是字段定义权限 | 不是本次 `@auth` 根因 | 暂不作为最小修复项，除非后续补 directive location 校验 | 不应把字段定义级 `@auth` 提前到字段收集阶段处理；它需要 fieldDef、args、context 和 info |
| 字段级 directive location 校验 | `applyFieldDirectives` 执行 query/field directives | [directives.js#L135-L187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L135-L187) 不校验 directive definition 的 `locations` | 查询中误写字段定义级 directive 时可能执行 hook | 位置不匹配的 directive 不应执行其运行时 hook | directive registry/executor 协作缺口，不是 parser 语法问题 | 在 directive 执行层增加 location 匹配或验证；保留 parser 只解析语法 | 不应让 parser 读取 schema directive definition 来决定 AST 解析，也不应删除现有 `@skip/@include` 收集逻辑 |

### 9.4 最小修复边界

可以改且应该优先改的 executor 边界：

1. [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)：记录字段执行错误后，必须按 `fieldDef.type` 的 nullability 决定返回 `null` 还是 rethrow，不能无条件吞错。
2. [completeValueCatchingError](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L189-L207)：保留“NonNull rethrow、nullable 返回 null”的边界，但要避免与 `executeField` 重复记录同一个错误。
3. [completeValue NonNull](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L219)：只在 inner completion 正常得到 `null` 且字段不允许 null 时生成 non-null 错误；不要为已经记录过的原始 resolver/directive 错误重复造错。
4. [completeValue List](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L243)：item 类型为 NonNull 时，item completion 的 rejection 必须继续向外抛，不能在 [executor.js#L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 无条件 push `null`。
5. [executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L313)：需要处理某个字段 promise 因 non-null 冒泡而 reject 的情况；父对象不能继续返回包含非法 null 的 object。

可以改但排在 non-null 之后的 directive 边界：

1. [authHooks](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) 应抛携带认证/授权 extensions 的错误对象。
2. [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 应保留传入错误已有 `extensions`，而不是只在普通 `Error` 上默认 `INTERNAL_SERVER_ERROR`。
3. [applyFieldDirectives](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L128-L190) 应校验 directive location，避免把 `FIELD_DEFINITION` directive 当作查询字段 directive 执行。

明确不应该改动的 parser/schema 行为：

- 不应修改 [parseField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js#L186-L211) 让 parser 解释字段定义级 `@auth`；parser 没有 schema、context、变量运行时值和 resolver 信息。
- 不应修改 schema 中 [Post.author](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93) 的 nullability 来掩盖 executor 冒泡问题；当前 nullable `UserType` 正是判断授权失败应停在 `author` 的关键。
- 不应把 `@auth` 权限逻辑移入 [Post.author resolver](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L87-L92) 作为最小修复；directive before hook 已经是现有设计中的权限执行点，问题是错误类型和 non-null 传播。
- 不应为了让 `[Item!]!` 场景通过而把测试 schema 或仓库 schema 的 non-null 包装改松；规范期望是 null 冒泡到正确父级，而不是消灭 non-null 约束。

### 9.5 对后续修复的直接指导

最小修复应先让下列断言成立，再进入性能或顺序优化：

1. `Post.author` 未认证：`data.post.author === null`，`errors[0].path` 等于 `["post","author"]`，错误扩展能区分未认证。
2. `Post.author` 错误角色：`data.post.author === null`，`errors[0].path` 等于 `["post","author"]`，错误扩展能区分无权限；这也是现有测试缺失的分支。
3. `items: [Item!]!` 中第二个 `name: String!` 抛错：`data === null`，错误数量为 1，`errors[0].path` 等于 `["items",1,"name"]`，响应中不能出现 `{ "name": null }`。
4. nullable 父对象包裹 non-null 子字段抛错：父对象为 `null`，错误 path 仍是具体子字段，且同一错误不重复出现。
5. nullable 列表元素的子字段抛错：只把该元素置为 `null`，不影响列表其他元素；non-null 列表元素失败时才让列表冒泡。

## 10. 并发执行与 DataLoader 风险矩阵

### 10.1 当前并发模型与 DataLoader 生命周期

同一 selection set 的执行模型由 [executeSelectionSet](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L285-L314) 决定：

1. `collectFields` 完成后，按 `for (const responseName in fields)` 遍历字段，见 [executor.js#L302-L305](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L305)。
2. 每个字段都立即调用 `executeField(...)`，不等待前一个字段完成；返回的 promise 被 push 到 `promises`，见 [executor.js#L305-L309](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L309)。
3. 最后 `await Promise.all(promises)`，见 [executor.js#L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L312)。

因此，同一 selection set 内多个 resolver 是**并行启动**，不是串行启动。由于 [executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L187) 当前捕获所有字段错误并返回 `null`，每个 promise 通常都会 resolve；字段完成时才在 `.then` 中写入 `results[responseName]`，见 [executor.js#L305-L308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L308)。

错误顺序由 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 中 `exeContext.errors.push(...)` 的发生时刻决定，而不是查询文本字段顺序决定。只读脚本中让 `a` 晚失败、`b` 早失败时，实际输出顺序为：

```json
{
  "errors": [
    { "message": "b early", "path": ["b"] },
    { "message": "a late", "path": ["a"] }
  ],
  "data": { "b": null, "a": null }
}
```

这说明 Promise 完成顺序会影响 `errors` 数组顺序，也会影响 object key 被赋值的时机。

列表模型不同。[completeValue](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L209-L267) 的 list 分支使用普通 `for` 循环，并在每次循环中 `await completeValueCatchingError(...)`，见 [executor.js#L232-L237](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L237)。这表示列表元素是**按索引串行完成**：第 0 项及其子选择集完成后，才开始第 1 项。它能把第 1 项的错误限制在第 1 项位置，但会破坏跨 item 的 DataLoader 合批。

DataLoader 生命周期由 HTTP 层和 loader 工厂共同保证：

- 每个 HTTP 请求调用一次 [createLoaders](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/loaders.js#L20-L47)，见 [index.js#L206-L214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206-L214)。
- `createLoaders` 每次都 `new DataLoader(...)` 和 `new LoaderMetrics()`，见 [loaders.js#L20-L46](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/loaders.js#L20-L46)。
- `DataLoader` 实例内部维护 `_batch` 和 `_cache`，见 [dataloader.js#L2-L8](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L2-L8)。
- `load(key)` 在同一批次未 dispatch 前把 key 和 callback 放入当前 `_batch`，并用 microtask 调度 `_dispatchBatch`，见 [dataloader.js#L21-L37](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L21-L37)。
- 成功或失败的 promise 都会进入缓存，见 [dataloader.js#L39-L43](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L39-L43)；局部失败通过返回 `Error` 实例变成单个 key 的 rejected promise，见 [dataloader.js#L107-L115](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L107-L115)。

只读核验显示两次 `createLoaders()` 返回的 `user`、`post`、`metrics` 都不是同一引用。因此在 HTTP 请求路径中，队列、缓存、批次和 metrics 严格绑定到单次请求；但 DataLoader 本身没有“请求”概念，如果调用方复用同一个 `contextValue.loaders` 跨请求或跨 execute 调用，缓存和 rejected promise 也会跨边界复用。

### 10.2 四个场景的手工推演矩阵

| 场景 | 调用时序 | 规范期望 data | 规范期望 errors.path | 错误顺序与批次边界 | 当前代码能保证的行为 |
|---|---|---|---|---|---|
| 列表第二项失败 | `Query.items resolver` 返回数组；list 分支按索引 0、1、2 串行完成；第 0 项子树完成后进入第 1 项；第 1 项子字段 resolver 抛错；错误在字段层记录并返回 `null`；第 2 项继续完成 | 若字段为 nullable list、nullable item、子字段 nullable，则第 1 项为 `null`，其他项保留；若 item 或 list 为 non-null，null 应按前两轮确认的 non-null 边界继续冒泡到最近 nullable 父级 | `["items",1,"failedField"]` | 列表串行保证错误按索引顺序出现，但这不是通用查询字段顺序保证；每个 item 内部的异步 sibling 仍可能按完成顺序 push 错误 | 当前可保证第 1 项错误不污染第 0、2 项的成功值；但 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 会吞 non-null 错误，列表 catch 也会把 non-null item 错误压成 `null`，因此可能输出非法 `null` |
| 两个 sibling 以相反顺序失败 | `executeSelectionSet` 同一 tick 内同时启动字段 `a` 和 `b`；`b` resolver 先 reject/throw，先进入 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185)；`a` 后进入 catch | 两个 nullable sibling 分别为 `null`，父对象保留；若任一 sibling 为 non-null，父对象应为 `null` 或继续向上冒泡 | `a` 的错误 path 为 `["a"]`，`b` 的错误 path 为 `["b"]` | 规范不要求 errors 数组按完成时间排序；稳定实现应按查询字段顺序输出。当前由完成顺序决定，脚本实测 `b early` 在 `a late` 前 | 当前两个字段并行启动；Promise.all 不会因一个 sibling 失败而取消另一个 sibling；两个错误都会进入 `errors`；但 object key 赋值顺序也随完成时间变化 |
| DataLoader 局部失败 | 父选择集或 item resolver 同步调用多个 `loader.load(key)`，把 key 加入同一 `_batch`；microtask 中 `_batchLoadFn(keys)` 返回数组，其中某个位置是 `Error`；DataLoader 只 reject 对应 callback，其他 callback resolve，见 [dataloader.js#L107-L115](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L107-L115) | 只有加载失败的字段或 item 为 `null`/触发冒泡；同批次其他 key 的字段保持成功；如果字段或 item 是 non-null，则按 non-null 边界冒泡 | 失败字段路径，例如 `["items",1,"user"]` | 一个批次可同时包含成功和失败结果；失败 promise 会缓存，同一请求内再次 `load(bad)` 会复用 rejected promise | 当失败发生在 item 子字段 resolver 时，当前可隔离到该 item，脚本实测得到 `errors.path=["items",1,"user"]` 且其他 item 保留；但如果根字段 resolver 直接 `Promise.all([loader.load(...)])`，整个根字段会因为 Promise.all reject 而变成 `null`，这不是 DataLoader 局部失败问题，而是 resolver 聚合方式问题 |
| `@auth` 拒绝与 loader 同时出现 | 同 selection set 中其他字段同步调用 loader；受保护字段进入 `executeField` 后先执行 `applyFieldDirectives`，再执行 resolver，见 [executor.js#L153-L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L164)；`authHooks.before` 抛错会阻止该字段 resolver 调用 loader | 未授权字段在 nullable 时为 `null`，其他 sibling 的 loader 结果独立保留；若未授权字段为 non-null，null 应冒泡到最近 nullable 父级 | 未授权字段 path，例如 `["posts",0,"author"]` | loader 是否成批取决于其他字段/item 是否在同一同步批次窗口内调用 `load`；被 `@auth` 拒绝的字段不会调用自己的 loader，因此不会把 key 加入批次 | 脚本对 `posts { id author { id name } }` 设置 `user:null` 后，产生三条 `["posts",i,"author"]` 错误，`user` loader 批次为 0；这证明 `@auth` 在 loader 前拒绝。但列表串行仍会使其他 loader 分批，且授权错误当前被标记为 `INTERNAL_SERVER_ERROR` |

### 10.3 场景逐条对照

#### 场景一：列表第二项失败

以字段 `items: [Item]` 且 `Item.failedField: String` 为例：

1. `completeValue` 发现返回类型是 list，进入 list 分支，见 [executor.js#L226-L244](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L226-L244)。
2. `i=0` 时构造 `itemPath=["items",0]` 并 await 第 0 项完成。
3. `i=1` 时构造 `itemPath=["items",1]`，如果第 1 项子字段 resolver 抛错，错误在该子字段的 [executeField catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 中记录，path 为 `["items",1,"failedField"]`。
4. 因为 `await` 位于循环体内，第 2 项直到第 1 项 settle 后才启动。

当前行为保证：

- 第 1 项失败不会直接覆盖第 0 项或第 2 项的结果对象。
- 错误索引 path 能正确形成。

当前行为不保证：

- non-null 冒泡正确：第 1 项 non-null 子字段失败后，[executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L185) 返回 `null`，父对象仍作为成功值返回；列表 [catch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 还会把 non-null item 错误压成 `null`。
- 高性能批次：串行 await 使不同 item 的 loader.load 落在不同 microtask 批次。

#### 场景二：两个 sibling 以相反顺序失败

以查询 `{ a b }` 且 `a` resolver 延迟 30ms 抛错、`b` 延迟 5ms 抛错为例：

1. `executeSelectionSet` 在同一轮 for 循环中启动 `executeField(a)` 和 `executeField(b)`，见 [executor.js#L302-L309](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L309)。
2. `b` 先完成，先执行 catch 中的 `exeContext.errors.push(graphQLError)`。
3. `a` 后完成，后 push。
4. `Promise.all` 等待两者都 settle 后返回 results。

当前行为保证：

- sibling 之间不会因为一个失败而阻止另一个启动或完成。
- 每个错误带各自 field path。

当前行为不保证：

- errors 顺序稳定为查询顺序。
- non-null sibling 失败后父对象正确置空；当前 promise 被 `.then(results[responseName]=result)` 消费，父选择集把 rejection 变成普通 null 结果。
- mutation 根字段顺序执行；当前 mutation selection set 仍使用同一并发模型。

#### 场景三：DataLoader 局部失败

局部失败的关键是 batch function 返回与 keys 等长的数组，并用 `Error` 表示单个 key 失败，而不是整体 throw。当前 DataLoader 在 [_dispatchBatch](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L76-L121) 中逐位处理结果：

- `value instanceof Error` 时只 reject 该位 callback，见 [dataloader.js#L107-L112](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L107-L112)。
- 其他值 resolve 对应 callback，见 [dataloader.js#L113-L114](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L113-L114)。
- 如果 batch function 整体 throw，则所有 callbacks 被同一个错误 reject，见 [dataloader.js#L116-L119](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L116-L119)。

只读脚本中，`Item.user` resolver 对每个 item 调用 `loader.load(item.userId)`，bad key 对应错误 path `["items",1,"user"]`，其他 item 的 user 正常返回。这说明：

- DataLoader 支持局部失败语义。
- executor 在 nullable item 子字段上能把错误限制到该 item。
- 但如果 resolver 使用 `Promise.all(loader.load(...))` 聚合多个 loader promise，一个失败会使整个聚合 reject，错误会停在聚合 resolver 所在字段，而不是分散到各个 item。

此外，失败 promise 会进入 DataLoader 缓存。脚本先 attach rejection handler 再执行查询，可避免未处理 rejection；如果业务代码直接返回 rejected loader promise 而没有 await/catch，当前 executor 会在字段完成时消费它，但缓存中的 rejected promise 仍会在同请求后续同 key load 中复用。

#### 场景四：`@auth` 拒绝与 loader 同时出现

以 `posts { id author { id name } }` 且 `context.user = null` 为例：

1. `posts` resolver 返回 post 列表。
2. list 分支串行处理每个 post。
3. 对每个 post 的 `author` 字段，[executeField](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L187) 先调用 [applyFieldDirectives](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L128-L190)。
4. [authHooks.before](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) 因 `!context.user` 抛错。
5. `Post.author` resolver 中的 `context.loaders.user.load(post.authorId)` 不会执行，见 [schema/index.js#L87-L91](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L87-L91)。

只读脚本结果：

- errors 有三条，path 分别是 `["posts",0,"author"]`、`["posts",1,"author"]`、`["posts",2,"author"]`。
- data 中每个 post 的 `author` 为 `null`。
- `batches` 为空，`batchCalls` 为 0。

这证明字段级 directive 在 loader 之前执行，未授权不会把 author id 放入 user loader 批次。但该场景仍然受两个已有问题影响：

- 错误码是 `INTERNAL_SERVER_ERROR`，不是认证错误。
- 列表是串行完成；即使未来把 `@auth` 改为通过后触发 loader，当前串行列表也会把本来可合并的 author loader 拆成多个批次。只读脚本在 admin 场景下实测三个 posts 产生两个 user 批次：`[["1"],["2"]]`，原因是第 0 项和第 2 项 authorId 相同，但第 1 项的 await 打断了同一同步批次窗口；第 0 项缓存命中了后续第 2 项，所以 `saved_queries` 为 0 而不是 1 个批次包含全部 key。

### 10.4 DataLoader 请求边界结论

| 边界问题 | 当前结论 | 证据 |
|---|---|---|
| HTTP 请求内是否新建 loader | 是，每个请求调用一次 `createLoaders()` | [index.js#L206-L214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206-L214) |
| 队列是否跨 HTTP 请求共享 | HTTP 路径不共享；每次 `new DataLoader` 都有独立 `_batch` | [loaders.js#L20-L46](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/loaders.js#L20-L46)、[dataloader.js#L2-L8](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L2-L8) |
| 缓存是否跨 HTTP 请求共享 | HTTP 路径不共享；缓存在 DataLoader 实例的 `Map` 中 | [dataloader.js#L5](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L5)、[dataloader.js#L39-L43](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L39-L43) |
| metrics 是否跨请求共享 | 不共享；每次 `createLoaders()` 创建新 `LoaderMetrics` | 只读脚本显示 `sameMetrics=false` |
| 失败结果是否会被缓存 | 会；rejected promise 与 resolved promise 一样写入缓存 | [dataloader.js#L39-L43](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L39-L43) |
| executor 是否强制每请求 loader | 不强制；executor 只使用 `contextValue.loaders`，如果调用方复用 context，缓存会跨 execute 调用 | [executor.js#L160-L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L160-L164) |

### 10.5 对修复顺序的影响

1. non-null 传播修复必须早于列表并发优化。当前 sibling 并发和列表串行都把错误吞成 `null`；在这种状态下直接改成列表并发，只会增加错误顺序和 rejected promise 组合的不确定性。
2. 修复 non-null 时，`executeSelectionSet` 必须支持某个字段 promise reject 后让父级失败，同时继续等待 sibling 完成以收集所有错误；否则 sibling 错误会丢失，或父级过早返回。
3. 错误顺序应在所有字段和列表 item settle 后统一排序，建议按 responseName 和数组索引的查询顺序输出；不要依赖异步 resolver 完成顺序。
4. DataLoader 合批优化应放在 non-null 和错误顺序之后。列表 item 应先同步启动到“发起 loader.load”的阶段，再等待结果，才能让多个 item 的 key 进入同一 microtask 批次。
5. 不能通过把 `Promise.all` 改成“一个失败立即拒绝”来修 non-null，因为这会丢失 sibling errors，也会让 DataLoader 局部失败无法完整收集。
6. 不能通过关闭 DataLoader cache 来规避 rejected promise 缓存；这会破坏同请求内重复 key 命中，正确做法是让 executor/resolver 明确消费 rejected promise，并在需要时提供 `clear`/`clearAll` 给业务层。
